/**
 * What the Inbox thread a held fix was approved from hears about it: one line
 * on what happened, so an approval never goes quiet. The GitHub side is
 * reported as it really went.
 */
import type { Held } from "@upkeep/api/held/Schema";
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Effect } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import type { ShepherdStore } from "./Store.ts";
import type { Performed, Say } from "./Talk.ts";

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const said = (performed: Performed) => {
  const failures = (action: Say["action"]) =>
    performed.failed.filter((each) => each === action).length;

  const done = [
    ...(performed.resolved === 0
      ? []
      : [`resolved ${counted(performed.resolved, "thread", "threads")}`]),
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
    ...(done === "" && missed === ""
      ? ["Nothing to resolve or reply to."]
      : []),
  ].join(" ");
};

/** The line for a fix that was pushed; `ready` is what became of its draft. */
export const pushed = (
  pr: string,
  performed: Performed,
  ready: string | null,
) =>
  [
    `Pushed the approved fix to ${pr}.`,
    said(performed),
    ...(ready === null ? [] : [ready]),
  ].join(" ");

/** The line for an approved fix that pushed nothing. */
export const notPushed = (pr: string, what: string) =>
  `Nothing was pushed to ${pr}: ${what}. The comments are still open on GitHub.`;

/**
 * Put a line in the thread the held item was sent to, once: none when it was
 * never sent. An Inbox that can't be reached never fails the fix.
 */
export const tell = Effect.fnUntraced(
  function* (input: {
    readonly store: ShepherdStore;
    readonly repo: RepoSlug;
    readonly number: number;
    readonly item: Held;
    readonly what: "pushed" | "gone" | "refused";
    readonly line: string;
  }) {
    const { store, repo, number, item } = input;

    if (item.sent === undefined) return;

    const key = `${item.id}:${input.what}`;
    const tracked = yield* store.find(repo, number);

    if (tracked === undefined || tracked.seen.told?.includes(key) === true)
      return;

    const inbox = yield* Inbox;

    yield* inbox.send({
      thread: item.sent.thread,
      body: input.line,
      coordinator: item.coordinator,
    });

    yield* store.update(tracked, {
      seen: Object.assign({}, tracked.seen, {
        told: [...(tracked.seen.told ?? []), key],
      }),
    });
  },
  Effect.catchCause((cause) =>
    Effect.flatMap(RunLog, (runLog) =>
      runLog.warn(`Couldn't say so in the Inbox thread: ${String(cause)}`),
    ),
  ),
);
