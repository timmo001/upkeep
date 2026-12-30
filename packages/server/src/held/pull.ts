/**
 * A pull request handed in to `held.hold`: only a live agent session that no
 * run started may hand one in, the worker on its machine reads it, and the
 * item is written from what it read, never from the caller's words.
 */
import {
  type Held,
  type HeldRef,
  type NewHeld,
  type PullAsk,
  type PullCard,
  PullRefused,
  type ReviewCommit,
} from "@upkeep/api/held/Schema";
import { blankProblem } from "@upkeep/api/held/pull";
import { remoteThread } from "@upkeep/api/held/links";
import { Service as HeldService } from "@upkeep/api/held/Service";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { Service as Machines } from "@upkeep/api/machines/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Works } from "@upkeep/api/work/Service";
import { Effect, Option, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { threadAddresses } from "../inbox/address.ts";
import { Channel } from "../machines/Channel.ts";
import { speaker } from "../sessions/speaker.ts";
import { ServerConfig } from "../store/Config.ts";
import { threadsOf } from "./place.ts";
import { pullFace } from "./pull-face.ts";

/** How long the worker has to fetch the base and read the diff. */
const gatherBudget = "90 seconds";

/**
 * The one message in the work's thread that says a card is waiting and links
 * to it: nothing there can answer it. What was done is said after it.
 */
export const announce = Effect.gen(function* () {
  const inbox = yield* Inbox;
  const { publicUrl } = yield* ServerConfig;

  return (item: Held) =>
    item.about.thread === undefined
      ? Effect.void
      : inbox
          .send({
            subject: item.about.thread,
            standing: true,
            coordinator: item.coordinator,
            body: `Waiting for your approval on Upkeep's page: [${item.title}](${publicUrl.replace(/\/$/, "")}/?sheet=review&held=${item.id})`,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Couldn't say a card is waiting in the thread",
                cause,
              ),
            ),
            Effect.asVoid,
          );
});

/** Where a thread by its name can be opened, when the Inbox has a full address. */
export const threadUrl = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return (subject: string) =>
    Effect.gen(function* () {
      const [thread] = yield* sql<{
        readonly id: string;
      }>`SELECT id FROM inbox_threads
        WHERE subject = ${subject} ORDER BY id DESC LIMIT 1`;

      if (thread === undefined) return undefined;

      // A thread Upkeep sent in has its own door, so none needs the primary's
      const address = (yield* threadAddresses([thread.id], undefined)).get(
        thread.id,
      );

      return address === undefined
        ? undefined
        : remoteThread(address, thread.id);
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
});

/**
 * The thread that says a card is waiting: the one the agent named, else its
 * work's, else one of the pull request's own, so the user always hears.
 */
export const threadFor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const works = yield* Works;

  return Effect.fnUntraced(function* (
    about: NewHeld["about"],
    session: Pick<Session, "owner">,
    card: Pick<PullCard, "repo" | "title">,
  ) {
    if (about.thread !== undefined) return about.thread;

    const id = about.work ?? session.owner.work;

    const work =
      id === undefined
        ? undefined
        : yield* works
            .get({ work: id })
            .pipe(Effect.orElseSucceed(() => undefined));

    const [own] = work === undefined ? [] : threadsOf(work);

    // A thread known only from a reply has its id for a subject
    const [known] =
      own === undefined
        ? []
        : yield* sql<{
            readonly subject: string;
          }>`SELECT subject FROM inbox_threads WHERE id = ${own} AND subject <> id`.pipe(
            Effect.orDie,
          );

    return known?.subject ?? `${card.repo}: ${card.title}`;
  });
});

/** A card taken back: each open pull request with a blank naming it hears it stays empty. */
export const sayDropped = Effect.gen(function* () {
  const held = yield* HeldService;
  const inbox = yield* Inbox;

  return (ref: HeldRef) =>
    held.pullFills(ref).pipe(
      Effect.flatMap(({ fills }) =>
        Effect.forEach(fills, (fill) =>
          fill.thread === undefined || fill.dropped.length === 0
            ? Effect.void
            : inbox.send({
                subject: fill.thread,
                standing: true,
                coordinator: fill.coordinator,
                body: `The blank ${fill.dropped.join(", ")} in ${fill.repo}#${fill.number} stays empty: its pull request was taken back.`,
              }),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't say a blank stays empty", cause),
      ),
      Effect.asVoid,
    );
});

export const handIn = Effect.gen(function* () {
  const sessions = yield* Sessions;
  const machines = yield* Machines;
  const channel = yield* Channel;
  const threadOf = yield* threadFor;

  return Effect.fn("Held.handInPull")(function* (input: NewHeld, ask: PullAsk) {
    const refuse = (message: string) => new PullRefused({ message });

    if (input.kind !== "review")
      return yield* refuse("A pull request is held as kind 'review'");

    if (input.session === undefined)
      return yield* new Unauthorized({
        message: "Name the session that hands the pull request in",
      });

    yield* speaker(sessions, input.session);

    const session = yield* sessions
      .get({ session: input.session })
      .pipe(Effect.orDie);

    if (session.owner.run !== undefined)
      return yield* new Unauthorized({
        message: "A run can't hand in a pull request",
      });

    const machine = (yield* machines.list()).find(
      (each) => each.id === session.machine,
    );

    const client = yield* channel.worker(session.machine);

    if (Option.isNone(client))
      return yield* refuse("This machine's worker isn't connected");

    if (machine?.capabilities.pulls !== true)
      return yield* refuse(
        "This machine's worker is too old to open pull requests: use gh.pr_create, which asks",
      );

    const gathered = yield* client.value["worker.gatherPull"](ask).pipe(
      Effect.timeoutOption(gatherBudget),
      Effect.catchTag("RpcClientError", () =>
        refuse("Lost the worker while it read the pull request: try again"),
      ),
    );

    if (Option.isNone(gathered))
      return yield* refuse(`The worker took longer than ${gatherBudget}`);

    const { card: read, commits, diff } = gathered.value;
    const asked = ask.blanks ?? [];

    if (asked.length > 0 && ask.number !== undefined)
      return yield* refuse(
        "Blanks only go in a pull request that's being opened",
      );

    const wrong = blankProblem(
      read.title,
      read.body,
      asked.map((blank) => blank.name),
    );

    if (wrong !== undefined) return yield* refuse(wrong);

    const blanks = asked.map((blank) => ({
      ...blank,
      headRepo: blank.headRepo ?? blank.repo,
    }));

    if (
      blanks.some(
        (blank) =>
          blank.repo === read.repo &&
          blank.headRepo === read.headRepo &&
          blank.branch === read.branch,
      )
    )
      return yield* refuse("A blank can't name its own pull request");

    const card = { ...read, ...(blanks.length > 0 && { blanks }) };

    const thread = yield* threadOf(input.about, session, card);

    return cardItem({ input, ask, session, card, commits, diff, thread });
  });
});

/** The item a hand-in makes, from the session's and what its worker read. */
export const cardItem = ({
  input,
  ask,
  session,
  card,
  commits,
  diff,
  thread = input.about.thread,
}: {
  readonly input: NewHeld;
  readonly ask: PullAsk;
  readonly session: Pick<Session, "id" | "machine" | "owner">;
  readonly card: PullCard;
  readonly commits: ReadonlyArray<ReviewCommit>;
  readonly diff: string;
  readonly thread?: string | undefined;
}) =>
  ({
    ...(input.key !== undefined && { key: input.key }),
    kind: "review",
    coordinator: session.owner.coordinator,
    ...pullFace(card),
    about: {
      ...input.about,
      ...(thread !== undefined && { thread }),
      session: session.id,
      repo: card.repo,
      ...(card.number !== undefined && { number: card.number }),
      // A newer hand-in of the same one replaces the card still open
      subject: `pull:${card.repo}:${card.number ?? `${card.headRepo}:${card.branch}`}`,
    },
    detail: {
      repo: card.repo,
      branch: card.branch,
      base: card.mergeBase ?? card.base,
      commits,
      patch: diff,
      diff,
      handler: "pull",
      pull: Struct.assign(
        card,
        ask.folder === undefined ? {} : { folder: ask.folder },
      ),
      // Never `worktree` or `session`: those are a builder's, which a settle
      // or a sweep may remove and end, and this folder and agent aren't
      machine: session.machine,
      ...(ask.explained !== undefined && { explained: ask.explained }),
    },
  }) satisfies NewHeld;
