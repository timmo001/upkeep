/**
 * What an answered pull request card does, on the machine with its folder.
 * Approve pushes the card's commit, never forcing it, and opens the pull
 * request, or writes the edit while GitHub still has what the card showed.
 * GitHub is looked at before each step, so a run cut off halfway finishes what
 * it began rather than doing it twice. Anything that isn't as the card said
 * stops it, and it asks again.
 */
import { Service as GitHubData } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type {
  Held as HeldItem,
  PullBlank,
  PullCard,
  PullFill,
  PullGathered,
  SettlePull,
} from "@upkeep/api/held/Schema";
import { fillBlanks, refill, tick } from "@upkeep/api/held/pull";
import { StepFailed, type StepOutcome } from "@upkeep/api/steps";
import {
  Api,
  GitHub,
  type GitHubError,
  GitHubNetworkError,
} from "@timmo001/effect-gh";
import {
  DateTime,
  Effect,
  Option,
  Predicate,
  Result,
  Schema,
  Semaphore,
} from "effect";
import {
  asUser,
  changeOf,
  contains,
  inFolder,
  othersOn,
  Pull,
  remote,
} from "../../checkouts/pull.ts";
import * as Git from "../../checkouts/Git.ts";
import { reasonOf } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";

/** GitHub's clock and the server's can differ by this much. */
const skew = 5 * 60 * 1000;

/** Stops an approval, with what's there now where it could be read. */
class AskAgain extends Schema.TaggedError<AskAgain>()("AskAgain", {
  message: Schema.String,
  gathered: Schema.optionalKey(Schema.Any),
}) {}

const askAgain = (message: string, gathered?: PullGathered) =>
  new AskAgain({ message, ...(gathered !== undefined && { gathered }) });

/** A lost connection has no message of its own. */
const why = (error: { readonly message: string } | GitHubError) =>
  error instanceof GitHubNetworkError ? reasonOf(error) : error.message;

// Two runs for one approval take turns, so the second finds it done
const oneAtATime = Semaphore.makeUnsafe(1);

type Done = NonNullable<SettlePull["done"]>;

const open = Effect.fnUntraced(function* (
  item: HeldItem,
  card: PullCard,
  body: string,
  blanks: ReadonlyArray<PullBlank>,
) {
  const git = yield* Git.make;
  const github = yield* asUser;
  const held = yield* Held;
  const { commit, folder, mergeBase } = card;

  // Only for showing how far it got: what's done is read from GitHub
  const step = (step: "pushed") =>
    held.settlePull({ held: item.id, step }).pipe(Effect.ignore);

  if (commit === undefined || folder === undefined || mergeBase === undefined)
    return yield* askAgain("The card has no commit to push");

  const answered =
    item.answer === undefined
      ? 0
      : DateTime.toEpochMillis(item.answer.at) - skew;

  // A blank's number may have come in since a run that was cut off opened it
  const unfilled = (text: string) =>
    blanks.reduce(
      (rest, { repo, number }) =>
        number === undefined ? rest : rest.replaceAll(`${repo}#${number}`, ""),
      text,
    );

  // The one this approval opened, when a run was cut off after it did
  const mine = Effect.gen(function* () {
    return (yield* github.from(card.repo, card.headRepo, card.branch)).find(
      (pull) =>
        pull.title === card.title &&
        unfilled(pull.body ?? "") === unfilled(body) &&
        pull.base.ref === card.base &&
        Date.parse(pull.created_at) >= answered,
    );
  });

  const done = (pull: Pull): Done => ({
    number: pull.number,
    url: pull.html_url,
    ...(blanks.length > 0 && {
      filled:
        (pull.body ?? "") === body
          ? blanks.flatMap(({ name, number }) =>
              number === undefined ? [] : [{ name, number }],
            )
          : [],
    }),
    ...(pull.head.sha !== commit && {
      note: `The branch moved as it opened: it shows ${pull.head.sha.slice(0, 8)}, not ${commit.slice(0, 8)}`,
    }),
  });

  const before = yield* mine;

  if (before !== undefined) return done(before);

  const at = inFolder(folder);

  if (
    (yield* git.attempt(["cat-file", "-e", `${commit}^{commit}`], at))
      .exitCode !== 0
  )
    return yield* askAgain(`The commit ${commit.slice(0, 8)} is gone`);

  const change = yield* changeOf(folder, card.repo, card.base, commit);
  const head = yield* github.head(card.headRepo, card.branch);

  const { from: _was, others: _had, ...kept } = card;

  const others =
    head !== undefined && !(yield* contains(folder, commit, head))
      ? yield* othersOn(folder, card.headRepo, card.branch, commit, head)
      : undefined;

  /** The card as it reads now, for asking again. */
  const now: PullGathered = {
    card: {
      ...kept,
      ...(head !== undefined && { from: head }),
      ...(others !== undefined && { others }),
      mergeBase: change.mergeBase,
      files: change.files,
    },
    commits: change.commits,
    diff: change.diff,
  };

  if (change.mergeBase !== mergeBase)
    return yield* askAgain(
      `${card.base} has moved, so the pull request would show a different change. Nothing was pushed`,
      now,
    );

  const standing = (yield* github.from(
    card.repo,
    card.headRepo,
    card.branch,
  )).find((pull) => pull.state === "open" && pull.base.ref === card.base);

  if (standing !== undefined)
    return yield* askAgain(
      `${standing.html_url} is already open from this branch`,
      now,
    );

  if (head !== commit) {
    if (head === undefined && card.from !== undefined)
      return yield* askAgain(
        `${card.headRepo}:${card.branch} was deleted on GitHub. Nothing was pushed`,
        now,
      );

    if (others !== undefined)
      return yield* askAgain(
        `${card.headRepo}:${card.branch} is now at ${head}, which ${commit.slice(0, 8)} doesn't contain. Nothing was pushed`,
        now,
      );

    const token = yield* github.token(card.headRepo);

    // No `+` and no lease: git itself refuses anything but new or forward
    const pushed = yield* git.attempt(
      [
        "push",
        "--no-force",
        "--no-follow-tags",
        "--no-verify",
        "--recurse-submodules=no",
        remote(card.headRepo),
        `${commit}:refs/heads/${card.branch}`,
      ],
      {
        ...at,
        ...(Option.isSome(token) && { token: token.value, onlyToken: true }),
      },
    );

    if (pushed.exitCode !== 0)
      return yield* askAgain(
        `The push was refused: ${pushed.stderr.trim().slice(-500)}`,
        now,
      );

    if ((yield* github.head(card.headRepo, card.branch)) !== commit)
      return yield* askAgain(
        `${card.headRepo}:${card.branch} isn't at ${commit.slice(0, 8)} after the push`,
      );
  }

  yield* step("pushed");
  const [owner = ""] = card.headRepo.split("/");

  return yield* Api.json(
    {
      endpoint: `repos/${card.repo}/pulls`,
      method: "POST",
      body: {
        title: card.title,
        body,
        head: `${owner}:${card.branch}`,
        ...(card.headRepo !== card.repo && { head_repo: card.headRepo }),
        base: card.base,
        draft: card.draft,
      },
    },
    Pull,
  ).pipe(
    Effect.provideService(GitHub, github.client),
    Effect.map(done),
    // A lost reply may have opened it
    Effect.catch((error) =>
      Effect.flatMap(mine, (pull) =>
        pull === undefined
          ? Effect.fail(
              askAgain(
                `The branch is pushed, but GitHub didn't open the pull request: ${why(error)}`,
              ),
            )
          : Effect.succeed(done(pull)),
      ),
    ),
  );
});

const edit = Effect.fnUntraced(function* (
  card: PullCard,
  number: number,
  body: string,
) {
  const github = yield* asUser;
  const { before } = card;

  if (before === undefined)
    return yield* askAgain("The card has nothing to compare with");

  const pull = yield* github.pull(card.repo, number);

  const now = {
    title: pull.title,
    body: pull.body ?? "",
    base: pull.base.ref,
  };

  const after = { title: card.title, body, base: card.base };
  const done: Done = { number, url: pull.html_url };
  const parts = ["title", "body", "base"] as const;

  // Written already, by a run that was cut off
  if (parts.every((part) => now[part] === after[part])) return done;

  const { before: _before, ...rest } = card;

  if (parts.some((part) => now[part] !== before[part]))
    return yield* askAgain(
      "It was edited on GitHub since the card, so nothing was written. The change below is against what's there now",
      { card: { ...rest, before: now }, commits: [], diff: "" },
    );

  yield* Api.json(
    {
      endpoint: `repos/${card.repo}/pulls/${number}`,
      method: "PATCH",
      body: Object.fromEntries(
        parts.flatMap((part) =>
          after[part] === before[part] ? [] : [[part, after[part]]],
        ),
      ),
    },
    Pull,
  ).pipe(
    Effect.provideService(GitHub, github.client),
    Effect.mapError((error) =>
      askAgain(`GitHub didn't take the edit: ${why(error)}`),
    ),
  );

  return done;
});

/**
 * Writes blanks into an open pull request: false, with nothing written, when its
 * text was changed since Upkeep wrote it.
 */
const writeBlanks = Effect.fnUntraced(function* (fill: PullFill) {
  const github = yield* asUser;
  const current = (yield* github.pull(fill.repo, fill.number)).body ?? "";
  const next = refill(current, fill.sent, fill.text);

  if (next === undefined) return false;

  if (next !== current)
    yield* Api.json(
      {
        endpoint: `repos/${fill.repo}/pulls/${fill.number}`,
        method: "PATCH",
        body: { body: next },
      },
      Pull,
    ).pipe(Effect.provideService(GitHub, github.client));

  return true;
});

const outcome = (summary: string): StepOutcome => ({
  outcome: "done",
  summary,
  findings: [],
  outputs: [],
  agent: false,
});

export const settlePull = Effect.fn("review-settle.pull")(function* (
  { item, choice }: { readonly item: HeldItem; readonly choice: string },
  card: PullCard,
) {
  const held = yield* Held;
  const sessions = yield* Sessions;
  const inbox = yield* Inbox;
  const github = yield* GitHubData;
  const runLog = yield* RunLog;
  const session = item.about.session;

  const tell = (message: string) =>
    session === undefined
      ? Effect.void
      : sessions
          .wake({ session, reason: "held", message })
          .pipe(
            Effect.catchCause((cause) =>
              runLog.warn(`Couldn't tell the agent: ${String(cause)}`),
            ),
          );

  const named =
    card.number === undefined
      ? `the pull request "${card.title}" on ${card.repo}`
      : `the edit of ${card.repo}#${card.number}`;

  /** The work's thread hears what became of the card it was told was waiting. */
  const say = (body: string) =>
    item.about.thread === undefined
      ? Effect.void
      : inbox
          .send({
            subject: item.about.thread,
            standing: true,
            coordinator: item.coordinator,
            body,
          })
          .pipe(
            Effect.catchCause((cause) =>
              runLog.warn(`Couldn't say so in the thread: ${String(cause)}`),
            ),
          );

  const failed = (message: string) =>
    new StepFailed({ step: "review-settle", message, transient: true });

  /** Writes what's now known into open pull requests, and says what stays empty. */
  const fillOpen = Effect.gen(function* () {
    const { fills } = yield* held
      .pullFills({ held: item.id })
      .pipe(Effect.mapError((each) => failed(why(each))));

    for (const fill of fills) {
      const at = `${fill.repo}#${fill.number}`;

      const inThread = (body: string) =>
        fill.thread === undefined
          ? Effect.void
          : inbox
              .send({
                subject: fill.thread,
                standing: true,
                coordinator: fill.coordinator,
                body,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  runLog.warn(
                    `Couldn't say so in the thread: ${String(cause)}`,
                  ),
                ),
              );

      if (fill.dropped.length > 0)
        yield* inThread(
          `The blank ${fill.dropped.join(", ")} in ${at} stays empty: its pull request was dropped.`,
        );

      if (fill.filled.length === 0) continue;

      const names = fill.filled.map((blank) => blank.name).join(", ");

      yield* writeBlanks(fill).pipe(
        Effect.flatMap((written) =>
          written
            ? held
                .settlePull({ held: fill.held, filled: fill.filled })
                .pipe(
                  Effect.andThen(
                    inThread(`Filled in the blank ${names} in ${at}.`),
                  ),
                )
            : inThread(
                `The blank ${names} in ${at} stays empty: the text was edited on GitHub after Upkeep wrote it.`,
              ),
        ),
        Effect.catch((error) =>
          inThread(
            `The blank ${names} in ${at} stays empty: it couldn't be written (${why(error)}).`,
          ),
        ),
      );
    }
  });

  if (choice === "drop") {
    yield* tell(`The user dropped ${named}. Nothing was pushed or changed.`);
    yield* say(`Dropped ${named}. Nothing was pushed or changed.`);
    yield* fillOpen;

    return outcome("Dropped");
  }

  if (choice === "revise-resume") {
    const notes = (item.answer?.notes ?? []).map(
      (note) =>
        `- ${note.path === undefined ? "The text" : `${note.path} (${note.side ?? "new"})`}, line ${note.line}: ${note.text}`,
    );

    yield* tell(
      `The user sent back ${named}. Nothing was pushed or changed. Their notes:\n\n${[item.answer?.text ?? "", notes.join("\n")].filter((part) => part !== "").join("\n\n")}\n\nMake the changes and hand it in again with held.hold.`,
    );

    yield* say(
      `Sent back ${named} to the agent. Nothing was pushed or changed.`,
    );

    return outcome("Sent back to the agent");
  }

  return yield* oneAtATime.withPermit(
    Effect.gen(function* () {
      // Read again in turn: another run of this may have just finished
      const detail = yield* held
        .detail({ held: item.id })
        .pipe(Effect.mapError((each) => failed(why(each))));

      const now = detail?.pull;

      if (detail === null || now === undefined || now.outcome !== undefined) {
        // A run cut off after it was recorded may not have filled them yet
        if (now?.outcome?._tag === "Done") yield* fillOpen;

        return outcome("Already done");
      }

      const ticked = item.answer?.ticked ?? [];

      const { blanks } = yield* held
        .pullFills({ held: item.id })
        .pipe(Effect.mapError((each) => failed(why(each))));

      const body = fillBlanks(tick(now.body, ticked), blanks);

      const result = yield* (
        now.number === undefined
          ? open(item, now, body, blanks)
          : edit(now, now.number, body)
      ).pipe(Effect.result);

      if (Result.isFailure(result)) {
        const error = result.failure;
        const message = why(error);

        const next = yield* held
          .settlePull({
            held: item.id,
            again: {
              why: message,
              ...(Predicate.isTagged(error, "AskAgain") &&
                error.gathered !== undefined && { gathered: error.gathered }),
            },
          })
          .pipe(Effect.mapError((each) => failed(why(each))));

        yield* tell(
          `Not done: ${named}. ${message}. It's waiting for the user again (${next.id}).`,
        );
        yield* say(`Not done: ${named}. ${message}.`);

        return outcome(`Asked again: ${message}`);
      }

      let done: Done = result.success;
      const link = `[${card.repo}#${done.number}](${done.url})`;

      const step = (step: "opened" | "shepherd" | "told") =>
        held
          .settlePull({ held: item.id, step, url: done.url })
          .pipe(Effect.ignore);

      yield* step("opened");

      if (now.shepherd)
        done = yield* github
          .shepherdAdd({ repo: now.repo, number: done.number })
          .pipe(
            Effect.andThen(step("shepherd")),
            Effect.as(done),
            Effect.catchCause((cause) =>
              Effect.succeed({
                ...done,
                note: `${done.note === undefined ? "" : `${done.note}. `}Shepherd didn't take it: ${String(cause).slice(0, 200)}`,
              }),
            ),
          );

      const unticked = now.boxes.filter((box) => !ticked.includes(box.line));

      const empty = blanks
        .filter((blank) => blank.number === undefined)
        .map(
          (blank) =>
            ` The blank ${blank.name} is empty until Upkeep opens the pull request from ${blank.headRepo}:${blank.branch}.`,
        )
        .join("");

      const said = `${now.number === undefined ? "Opened" : "Edited"} ${link}, as approved.${unticked.length === 0 ? "" : ` Left unticked: ${unticked.map((box) => box.label).join("; ")}.`}${done.note === undefined ? "" : ` ${done.note}.`}${empty}`;

      // Told before it's recorded: a run cut off here says it again, never not at all
      yield* tell(said);
      yield* step("told");
      yield* say(said);

      yield* held
        .settlePull({ held: item.id, done })
        .pipe(Effect.mapError((each) => failed(why(each))));

      yield* fillOpen;

      return outcome(said);
    }),
  );
});
