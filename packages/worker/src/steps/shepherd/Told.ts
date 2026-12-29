/**
 * What the Inbox hears about a fix. A held fix approved from a thread gets one
 * line there on what happened, so an approval never goes quiet. A fix that
 * lands on something a person asked for also tells the user what's theirs to
 * answer, since Shepherd never answers people: in that thread, or else in one
 * for the pull request. The GitHub side is reported as it really went.
 */
import type { Held } from "@upkeep/api/held/Schema";
import type { CoordinatorId, RepoSlug, RunId } from "@upkeep/api/ids";
import type { Send } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect } from "effect";
import { clip, code, link, literal, prose } from "../../door/Markdown.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { quoteOf } from "./Explain.ts";
import { displayName, partsOf } from "./PullRequests.ts";
import { sentence, type Outcome } from "./Ready.ts";
import type { ShepherdStore } from "./Store.ts";
import * as Talk from "./Talk.ts";

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const said = (performed: Talk.Performed) => {
  const failures = (action: Talk.Say["action"]) =>
    performed.failed.filter((each) => each.action === action).length;

  const done = [
    ...(performed.resolved.length === 0
      ? []
      : [
          `resolved ${counted(performed.resolved.length, "thread", "threads")}`,
        ]),
    ...(performed.replied === 0
      ? []
      : [`posted ${counted(performed.replied, "reply", "replies")}`]),
  ].join(" and ");

  const missed = [
    ...(failures("resolve") === 0
      ? []
      : [`resolve ${counted(failures("resolve"), "thread", "threads")}`]),
    ...(failures("reply") === 0
      ? []
      : [`post ${counted(failures("reply"), "reply", "replies")}`]),
  ].join(" or ");

  return [
    ...(done === "" ? [] : [`${done[0]?.toUpperCase()}${done.slice(1)}.`]),
    ...(missed === "" ? [] : [`Couldn't ${missed} on GitHub.`]),
    ...(performed.kept.length === 0
      ? []
      : [`Left ${counted(performed.kept.length, "thread", "threads")} open.`]),
    ...(performed.withheld.length === 0
      ? []
      : [
          `Didn't post ${counted(performed.withheld.length, "reply", "replies")}.`,
        ]),
    ...(done === "" &&
    missed === "" &&
    performed.kept.length === 0 &&
    performed.withheld.length === 0
      ? ["Nothing to resolve or reply to."]
      : []),
  ].join(" ");
};

/**
 * The line for a fix that was pushed; `ready` is what became of its draft,
 * which what's said of the `entries` still open says better.
 */
export const pushed = (
  pr: string,
  performed: Talk.Performed,
  ready: Outcome | null,
  entries: ReadonlyArray<Left>,
) => {
  const draft =
    ready === null || awaited(ready, entries) ? null : sentence(ready);

  return [
    `Pushed the approved fix to ${pr}.`,
    said(performed),
    ...(draft === null ? [] : [draft]),
  ].join(" ");
};

/** The line for an approved fix that pushed nothing. */
export const notPushed = (pr: string, what: string) =>
  `Nothing was pushed to ${pr}: ${what}. The comments are still open on GitHub.`;

/** A bare `#123` in what GitHub or the agent wrote means this repository's. */
const full = (repo: RepoSlug, text: string) =>
  text.replace(/(?<![\w&/#])#(\d+)\b/g, `${repo}#$1`);

/** A person's item as the user is told of it. */
export interface Left {
  readonly key: string;
  readonly url: string | undefined;
  /** Whether it's still waiting for an answer, rather than fixed and resolved. */
  readonly open: boolean;
  readonly markdown: string;
}

/** What people raised in the items a fix took up, and what became of each. */
export const left = (input: {
  readonly repo: RepoSlug;
  readonly items: ReadonlyArray<Talk.Item>;
  readonly talk: ReadonlyArray<Talk.Say>;
  readonly voices: Talk.Voices;
  readonly performed: Talk.Performed;
}): ReadonlyArray<Left> => {
  const { repo, performed, talk } = input;
  const voices = new Map([...input.voices, ...performed.joined]);

  const open = new Set(
    Talk.stillOpen(input.items, talk, input.voices, performed),
  );

  return input.items.flatMap((item): ReadonlyArray<Left> => {
    const voice = voices.get(item.key);

    if (voice?.of !== "person") return [];

    // Whoever spoke after the agent read the thread is the one to quote
    const newer = performed.since.get(item.key);
    const person = newer ?? voice.person;
    const by = person?.login ?? item.by ?? item.author;
    const quote = person === null ? item.quote : quoteOf(person.body);
    const url = person?.url ?? item.url;
    const kind = partsOf(item.key)?.kind;
    const says = talk.filter((say) => say.key === item.key);
    const told = says.find((say) => say.action === "tell")?.text;
    const drafted = says.find((say) => say.action === "reply")?.text;

    const done = [
      ...(told ? [prose(full(repo, told))] : []),
      ...(drafted
        ? [
            `A reply was drafted and not posted: \u201c${literal(full(repo, drafted))}\u201d`,
          ]
        : []),
      ...(told || drafted || newer ? [] : ["The agent left no note on it."]),
      ...(kind === "thread"
        ? [
            newer
              ? "The thread is still open, as this was said after the agent read it."
              : performed.resolved.includes(item.key)
                ? "The thread is resolved."
                : performed.failed.some(
                      (say) => say.key === item.key && say.action === "resolve",
                    )
                  ? "Couldn't resolve the thread."
                  : "The thread is still open.",
          ]
        : []),
    ].join(" ");

    const where =
      kind === "thread" && item.path !== undefined
        ? ` on ${code(item.path)}`
        : kind === "review"
          ? " in a review"
          : " in a comment";

    const asked = quote
      ? `: \u201c${literal(full(repo, clip(quote, 160)))}\u201d`
      : "";

    return [
      {
        key: item.key,
        url,
        open: open.has(item.key),
        markdown: `- ${by === undefined || by === null ? "Someone" : literal(displayName(by))}${where}${asked} (${link("on GitHub", url)})\n  - ${done}`,
      },
    ];
  });
};

/** Whether the pull request stays a draft until the user answers a person. */
const awaited = (ready: Outcome | null, entries: ReadonlyArray<Left>) =>
  ready?.state === "stays" &&
  ready.ours === true &&
  entries.some((each) => each.open);

const section = (
  pr: string,
  entries: ReadonlyArray<Left>,
  ready: Outcome | null,
) =>
  [
    `What people raised on ${pr}:`,
    entries.map((each) => each.markdown).join("\n"),
    ...(awaited(ready, entries)
      ? [
          "It stays a draft until you've answered, so mark it ready once you have.",
        ]
      : []),
    "Nothing was posted in answer to them. Any answer is yours to write.",
  ].join("\n\n");

/** Send a message unless its first key has been told, and remember them all, so a run again says it once. */
const once = Effect.fnUntraced(function* (
  store: ShepherdStore,
  repo: RepoSlug,
  number: number,
  keys: ReadonlyArray<string>,
  message: Send,
) {
  const tracked = yield* store.find(repo, number);

  if (tracked === undefined || tracked.seen.told?.includes(keys[0] ?? ""))
    return;

  const inbox = yield* Inbox;

  yield* inbox.send(message);

  yield* store.update(tracked, {
    seen: Object.assign({}, tracked.seen, {
      told: [...(tracked.seen.told ?? []), ...keys],
    }),
  });
});

const unsent = (cause: unknown) =>
  Effect.flatMap(RunLog, (runLog) =>
    runLog.warn(`Couldn't say so in the Inbox thread: ${String(cause)}`),
  );

/**
 * Put a line in the thread the held item was sent to, once: none when it was
 * never sent. An Inbox that can't be reached never fails the fix.
 */
export const tell = Effect.fnUntraced(function* (input: {
  readonly store: ShepherdStore;
  readonly repo: RepoSlug;
  readonly number: number;
  readonly item: Held;
  readonly what: "gone" | "refused";
  readonly line: string;
}) {
  const { store, repo, number, item } = input;

  if (item.sent === undefined) return;

  yield* once(store, repo, number, [`${item.id}:${input.what}`], {
    thread: item.sent.thread,
    body: input.line,
    coordinator: item.coordinator,
  });
}, Effect.catchCause(unsent));

interface Landed {
  readonly store: ShepherdStore;
  readonly repo: RepoSlug;
  readonly number: number;
  readonly coordinator: CoordinatorId;
  readonly run: RunId;
  /** The held item the user approved, when this fix is one. */
  readonly item?: Held;
  /** What happened, in a sentence or so. */
  readonly line: string;
  readonly entries: ReadonlyArray<Left>;
  readonly ready: Outcome | null;
}

/**
 * Say what a landed fix leaves for the user, once. A held fix sent to the Inbox
 * says it with its line in that thread, and says the line even when no one
 * raised anything; anything else goes to the pull request's own thread, and
 * only when someone did. An Inbox that can't be reached leaves the links in the
 * Log.
 */
export const landed = Effect.fnUntraced(
  function* (input: Landed) {
    const { store, repo, number, item, coordinator } = input;
    const told = (yield* store.find(repo, number))?.seen.told ?? [];

    const entries = input.entries.filter(
      (each) => !told.includes(`left:${each.key}`),
    );

    const sent = item?.sent;

    if (sent === undefined && entries.length === 0) return;

    const body = [
      input.line,
      ...(entries.length === 0
        ? []
        : [section(`${repo}#${number}`, entries, input.ready)]),
    ].join("\n\n");

    yield* once(
      store,
      repo,
      number,
      [
        ...(item === undefined || sent === undefined
          ? []
          : [`${item.id}:pushed`]),
        ...entries.map((each) => `left:${each.key}`),
      ],
      sent === undefined
        ? {
            subject: `Shepherd on ${repo}#${number}`,
            standing: true,
            body,
            coordinator,
          }
        : { thread: sent.thread, body, coordinator },
    );
  },
  (effect, { repo, number, entries, coordinator, run }) =>
    Effect.catchCause(effect, (cause) =>
      Effect.gen(function* () {
        yield* unsent(cause);

        if (entries.length === 0) return;

        const log = yield* Log;
        const pr = `${repo}#${number}`;

        yield* log.append({
          kind: "work",
          text: `Couldn't tell you in the Inbox what's yours to answer on ${pr}; nothing was posted in answer: ${entries.flatMap((each) => each.url ?? []).join(" ")}`,
          notable: true,
          level: "warn",
          coordinator,
          run,
          key: `${run}:shepherd:${pr}:left`,
        });
      }).pipe(Effect.ignore),
    ),
);
