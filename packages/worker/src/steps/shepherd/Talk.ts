/**
 * What a Shepherd fix says on GitHub once it lands. The agent ends with a
 * line for each numbered item it took up that a person or Copilot wrote:
 * resolve a thread the fix did what it asked, or reply briefly to turn
 * something down, explain a different fix or answer a question. Both go as
 * him, with the machine's own GitHub access. A fix that does what was asked
 * gets no reply, and test results never go on GitHub: CI shows them, and the
 * fix's own Evidence line keeps them on the run.
 */
import { Api, GitHub, Review } from "@timmo001/effect-gh";
import { Effect, Schema } from "effect";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { keyOf, partsOf, type EventKind } from "./PullRequests.ts";

const PostedComment = Schema.Struct({
  node_id: Schema.optionalKey(Schema.String),
});

/** What the agent is told to end with, one line per item it took up. */
export const instructions = [
  "Then, for each numbered item a person or Copilot wrote (a review, thread or comment), one line saying what to do on GitHub once the fix lands:",
  "",
  "Item <n>: resolve (the fix does what it asked; nothing is said, and its thread is resolved)",
  "Item <n>: reply <a sentence or two> (only to turn it down, to explain a fix that differs from what was suggested, or to answer a question; plain words, posted as the person)",
  "",
  "Never reply with test results or what you ran, even when the item asks for them: CI shows them, and your Evidence line keeps them for the person.",
  "Fix a Copilot finding only when it's a real bug in this pull request's own code. Turn the rest down with a reply line and a resolve line for the same item, so its thread closes.",
].join("\n");

/** An item the agent was given, in the order it was numbered, and what a review's explanation says of it. */
export interface Item {
  readonly key: string;
  readonly title: string;
  readonly author: string | null;
  /** Who raised it, as the review names them. */
  readonly by?: string;
  /** A short quote of what was asked, which is GitHub's text. */
  readonly quote?: string;
  /** Where what was asked was written. */
  readonly url?: string;
  /** The file and line of a review thread, in the pull request's head. */
  readonly path?: string;
  readonly line?: number;
}

/** What one line of the agent's talk asks for. */
export interface Say {
  readonly key: string;
  readonly action: "resolve" | "reply";
  readonly text: string | null;
}

/** Kinds no person or Copilot wrote: a check or a conflict has nobody to answer. */
export const written = (kind: EventKind | undefined) =>
  kind !== undefined &&
  kind !== "check" &&
  kind !== "conflict" &&
  kind !== "feedback";

// Each part stays on its own line, so a bare "resolve" never takes the next
const lineOf =
  /^Item[ \t]+(\d+)[ \t]*:[ \t]*(resolve|reply|leave)\b[ \t:-]*(.*)$/gim;

/**
 * The talk in what the agent said last, for the items it was given in order.
 * A line for an item no person or Copilot wrote, one with no such number, and
 * a reply with nothing to say are left out, and so is every other line.
 */
export const parse = (
  said: string | null,
  items: ReadonlyArray<Item>,
): ReadonlyArray<Say> =>
  [...(said ?? "").matchAll(lineOf)].flatMap((match): ReadonlyArray<Say> => {
    const item = items[Number(match[1]) - 1];
    const action = match[2]?.toLowerCase();
    const text = match[3]?.trim() ?? "";

    if (item === undefined || !written(partsOf(item.key)?.kind)) return [];

    if (action === "resolve")
      return [{ key: item.key, action: "resolve", text: null }];

    if (action === "reply" && text !== "")
      return [{ key: item.key, action: "reply", text }];

    return [];
  });

/** The keys of the items the agent gave any line, a `leave` too: what it says now replaces what it said before. */
export const named = (
  said: string | null,
  items: ReadonlyArray<Item>,
): ReadonlySet<string> =>
  new Set(
    [...(said ?? "").matchAll(lineOf)].flatMap((match) => {
      const item = items[Number(match[1]) - 1];

      return item === undefined ? [] : [item.key];
    }),
  );

/** The keys of the items a person or Copilot wrote that no line answers. */
export const unsaid = (
  items: ReadonlyArray<Item>,
  talk: ReadonlyArray<Say>,
): ReadonlyArray<string> =>
  items.flatMap(({ key }) =>
    written(partsOf(key)?.kind) && !talk.some((say) => say.key === key)
      ? [key]
      : [],
  );

/** A reply as it's posted: in its thread, or as a comment addressed to who it answers. */
export const replyBody = (item: Item, text: string) =>
  threadOf(item.key) !== null || item.author === null
    ? text
    : `@${item.author} ${text}`;

/** A review thread's node ID, from its event's key, `<repo>#<n>:thread:<id>:<comment id>`. */
export const threadOf = (key: string) => {
  const parts = partsOf(key);

  return parts?.kind === "thread" ? (parts.id.split(":")[0] ?? null) : null;
};

/** What was said on GitHub, and what couldn't be. */
export interface Performed {
  /** The event keys of the comments and replies posted: the fix's own, and nothing to fix. */
  readonly posted: ReadonlyArray<string>;
  readonly resolved: number;
  readonly replied: number;
  readonly failed: ReadonlyArray<Say["action"]>;
}

export const silent: Performed = {
  posted: [],
  resolved: 0,
  replied: 0,
  failed: [],
};

/**
 * Say on GitHub what a fix's talk says, each item on its own, so one failing
 * leaves the rest.
 */
export const perform = Effect.fnUntraced(function* (
  repo: string,
  number: number,
  items: ReadonlyArray<Item>,
  talk: ReadonlyArray<Say>,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const user = yield* access.asUser();
  const byKey = new Map(items.map((item) => [item.key, item]));
  const posted: Array<string> = [];
  const failed: Array<Say["action"]> = [];
  let resolved = 0;
  let replied = 0;

  for (const say of talk) {
    const item = byKey.get(say.key);

    if (item === undefined) continue;

    const thread = threadOf(item.key);

    const said = Effect.gen(function* () {
      if (say.action === "resolve") {
        if (thread !== null) {
          yield* Review.resolve({ threadId: thread });
          resolved += 1;
          yield* runLog.info(`Resolved the thread on ${item.title}`);
        }

        return;
      }

      const text = say.text ?? "";

      if (thread !== null) {
        const made = yield* Review.reply({ threadId: thread, body: text });

        posted.push(keyOf(repo, number, "thread", `${thread}:${made.id}`));
      } else {
        const made = yield* Api.json(
          {
            endpoint: `repos/${repo}/issues/${number}/comments`,
            method: "POST",
            body: { body: replyBody(item, text) },
          },
          PostedComment,
        );

        if (made.node_id !== undefined)
          posted.push(keyOf(repo, number, "comment", made.node_id));
      }

      replied += 1;
      yield* runLog.info(`Replied to ${item.title}`);
    });

    yield* said.pipe(
      Effect.provideService(GitHub, user),
      Effect.catchCause((cause) => {
        failed.push(say.action);

        return runLog.warn(
          `Couldn't ${say.action} on ${item.title}: ${String(cause)}`,
        );
      }),
    );
  }

  return { posted, resolved, replied, failed } satisfies Performed;
});
