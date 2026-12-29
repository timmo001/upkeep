/**
 * What a Shepherd fix says on GitHub once it lands. It never answers a person:
 * the only reply it posts goes in a review thread that a bot began and that,
 * read again just before posting, holds only bots and the user. It has no
 * setting and no way round it. The agent ends with a line for each numbered
 * item: resolve a thread the fix did what it asked, reply to a bot that needs
 * to know something, or tell the user about a person's item, which is never
 * posted. Test results never go on GitHub: CI shows them, and the fix's own
 * Evidence line keeps them on the run.
 */
import { GitHub, Review } from "@timmo001/effect-gh";
import { Effect } from "effect";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import {
  keyOf,
  partsOf,
  readThread,
  voiceOf,
  type EventKind,
  type Full,
  type Person,
  type Voice,
} from "./PullRequests.ts";

/** What the agent is told to end with, one or two lines per item it took up. */
export const instructions = [
  "Then say what to do once the fix lands, for each numbered item marked as a person's, a bot's thread or no reply. Nothing you write ever reaches a person: only a bot's own thread takes a reply.",
  "",
  "For a person's item:",
  "Item <n>: tell <a sentence or two> (always: what changed and where, or why not, or what was asked; it's for the pull request's author to read and is never posted)",
  "Item <n>: resolve (as well, only when the fix does what it asked)",
  "",
  "For a bot's thread:",
  "Item <n>: resolve (the fix does what it asked, or you've turned it down; the thread is resolved)",
  "Item <n>: reply <a sentence or two> (only when the bot needs to know something or it would raise the same point again; plain words, posted as the person)",
  "",
  "For an item marked no reply:",
  "Item <n>: resolve (the fix does what it asked), or Item <n>: tell <why nothing changed>",
  "",
  "Never write test results or what you ran in these lines, even when the item asks for them: CI shows them, and your Evidence line keeps them for the person.",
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

/** What one line of the agent's talk asks for. A `tell` is for the user, and never posted. */
export interface Say {
  readonly key: string;
  readonly action: "resolve" | "reply" | "tell";
  readonly text: string | null;
}

/** Who's in each written item, by its key. */
export type Voices = ReadonlyMap<string, Voice>;

/** Kinds no person or Copilot wrote: a check or a conflict has nobody to answer. */
export const written = (kind: EventKind | undefined) =>
  kind !== undefined &&
  kind !== "check" &&
  kind !== "conflict" &&
  kind !== "feedback";

/** Who's in the items, as the pull request was read. With no read, each is taken for a person's. */
export const voicesOf = (
  full: Full | undefined,
  items: ReadonlyArray<Item>,
): Voices =>
  new Map(
    items.flatMap(({ key }) =>
      written(partsOf(key)?.kind)
        ? [
            [
              key,
              full === undefined
                ? ({ of: "person", person: null } satisfies Voice)
                : voiceOf(full, key),
            ] as const,
          ]
        : [],
    ),
  );

export const personal = (voices: Voices, key: string) =>
  voices.get(key)?.of === "person";

// Each part stays on its own line, so a bare "resolve" never takes the next
const lineOf =
  /^Item[ \t]+(\d+)[ \t]*:[ \t]*(resolve|reply|tell|leave)\b[ \t:-]*(.*)$/gim;

/**
 * The talk in what the agent said last, for the items it was given in order.
 * A line for an item no person or Copilot wrote, one with no such number, and
 * a reply or tell with nothing to say are left out, and so is every other line.
 * A reply to a person's item is a tell.
 */
export const parse = (
  said: string | null,
  items: ReadonlyArray<Item>,
  voices: Voices,
): ReadonlyArray<Say> =>
  [...(said ?? "").matchAll(lineOf)].flatMap((match): ReadonlyArray<Say> => {
    const item = items[Number(match[1]) - 1];
    const action = match[2]?.toLowerCase();
    const text = match[3]?.trim() ?? "";

    if (item === undefined || !written(partsOf(item.key)?.kind)) return [];

    if (action === "resolve")
      return [{ key: item.key, action: "resolve", text: null }];

    if ((action === "reply" || action === "tell") && text !== "")
      return [
        {
          key: item.key,
          action: personal(voices, item.key) ? "tell" : action,
          text,
        },
      ];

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

/** The keys of the items still to answer: those no line answers, and a person's that no resolve line closes. */
export const unsaid = (
  items: ReadonlyArray<Item>,
  talk: ReadonlyArray<Say>,
  voices: Voices,
): ReadonlyArray<string> =>
  items.flatMap(({ key }) =>
    written(partsOf(key)?.kind) &&
    !talk.some(
      (say) =>
        say.key === key && (say.action === "resolve" || !personal(voices, key)),
    )
      ? [key]
      : [],
  );

/** A review thread's node ID, from its event's key, `<repo>#<n>:thread:<id>:<comment id>`. */
export const threadOf = (key: string) => {
  const parts = partsOf(key);

  return parts?.kind === "thread" ? (parts.id.split(":")[0] ?? null) : null;
};

/** What was said on GitHub, and what wasn't. */
export interface Performed {
  /** The event keys of the replies posted: the fix's own, and nothing to fix. */
  readonly posted: ReadonlyArray<string>;
  /** The keys of the items whose threads were resolved. */
  readonly resolved: ReadonlyArray<string>;
  readonly replied: number;
  readonly failed: ReadonlyArray<Say>;
  /** The replies that may not be posted. Not a failure. */
  readonly withheld: ReadonlyArray<Say>;
  /** The people found in the threads as they were just before. */
  readonly joined: Voices;
  /** The keys of the items whose threads were left open, as a person spoke in them after the agent read them. */
  readonly kept: ReadonlyArray<string>;
  /** What each of those people said, by the item's key. */
  readonly since: ReadonlyMap<string, Person>;
}

export const silent: Performed = {
  posted: [],
  resolved: [],
  replied: 0,
  failed: [],
  withheld: [],
  joined: new Map(),
  kept: [],
  since: new Map(),
};

/** The items still to answer once it's performed: those unsaid, with anyone found in a thread since, and the threads left open on someone. */
export const stillOpen = (
  items: ReadonlyArray<Item>,
  talk: ReadonlyArray<Say>,
  voices: Voices,
  performed: Performed,
): ReadonlyArray<string> => [
  ...new Set([
    ...unsaid(items, talk, new Map([...voices, ...performed.joined])),
    ...performed.kept,
  ]),
];

/** An item's thread as it is now, or undefined when it has none or it can't be read, which takes no reply. */
const look = Effect.fnUntraced(function* (item: Item) {
  const parts = partsOf(item.key);

  if (parts?.kind !== "thread") return undefined;

  const [thread = "", seen = ""] = parts.id.split(":");
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const user = yield* access.asUser();

  return yield* readThread(thread, seen).pipe(
    Effect.provideService(GitHub, user),
    Effect.catchCause((cause) =>
      runLog
        .warn(`Couldn't read the thread on ${item.title}: ${String(cause)}`)
        .pipe(Effect.as(undefined)),
    ),
  );
});

/**
 * What approving a fix held now would post and resolve, as far as can be
 * known: the items whose reply would go through, those whose thread would be
 * resolved or left open on someone, and who's since been found in them.
 */
export const foreseen = Effect.fnUntraced(function* (
  items: ReadonlyArray<Item>,
  talk: ReadonlyArray<Say>,
  voices: Voices,
) {
  const replies = new Set<string>();
  const resolves = new Set<string>();
  const kept = new Set<string>();
  const found = new Map(voices);

  for (const say of talk) {
    const item = items.find((each) => each.key === say.key);

    if (say.action === "tell" || item === undefined) continue;

    const now = yield* look(item);

    if (now?.voice.of === "person") found.set(say.key, now.voice);

    if (say.action === "reply") {
      if (now?.open === true) replies.add(say.key);
    } else if (now?.since !== undefined) kept.add(say.key);
    // One that can't be read now is still tried on Approve
    else if (threadOf(say.key) !== null) resolves.add(say.key);
  }

  return { replies, resolves, kept, voices: found };
});

/**
 * Say on GitHub what a fix's talk says, each item on its own, so one failing
 * leaves the rest. A reply goes only in a review thread that's still a bot's
 * and the user's alone, and no thread is resolved once a person has spoken in
 * it since the agent read it.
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
  const resolved: Array<string> = [];
  const failed: Array<Say> = [];
  const withheld: Array<Say> = [];
  const kept: Array<string> = [];
  const joined = new Map<string, Voice>();
  const since = new Map<string, Person>();
  let replied = 0;

  for (const say of talk) {
    const item = byKey.get(say.key);

    if (item === undefined) continue;

    const thread = threadOf(item.key);

    // Read just before acting: someone may have joined, above all while the fix was held
    const now = yield* look(item);

    if (now?.voice.of === "person") joined.set(item.key, now.voice);

    if (now?.since !== undefined) since.set(item.key, now.since);

    if (say.action === "tell") continue;

    const text = say.text ?? "";

    if (say.action === "reply" && (thread === null || now?.open !== true)) {
      withheld.push(say);
      yield* runLog.info(
        `Didn't reply to ${item.title}: ${
          thread === null
            ? "only a review thread takes a reply"
            : now === undefined
              ? "its thread couldn't be read"
              : "its thread isn't only a bot's and yours, read whole"
        }`,
      );
      continue;
    }

    // Resolving would close it on someone the agent never heard
    if (say.action === "resolve" && thread !== null) {
      if (now?.since !== undefined) {
        kept.push(item.key);
        yield* runLog.info(
          `Didn't resolve the thread on ${item.title}: someone has spoken in it since the agent read it`,
        );
        continue;
      }

      if (now?.whole !== true) {
        failed.push(say);
        yield* runLog.warn(
          `Couldn't resolve on ${item.title}: its thread couldn't be read whole, so someone may have spoken in it`,
        );
        continue;
      }
    }

    const said = Effect.gen(function* () {
      if (thread === null) return;

      if (say.action === "resolve") {
        yield* Review.resolve({ threadId: thread });
        resolved.push(item.key);
        yield* runLog.info(`Resolved the thread on ${item.title}`);

        return;
      }

      const made = yield* Review.reply({ threadId: thread, body: text });

      posted.push(keyOf(repo, number, "thread", `${thread}:${made.id}`));
      replied += 1;
      yield* runLog.info(`Replied to ${item.title}`);
    });

    yield* said.pipe(
      Effect.provideService(GitHub, user),
      Effect.catchCause((cause) => {
        failed.push(say);

        return runLog.warn(
          `Couldn't ${say.action} on ${item.title}: ${String(cause)}`,
        );
      }),
    );
  }

  return {
    posted,
    resolved,
    replied,
    failed,
    withheld,
    joined,
    kept,
    since,
  } satisfies Performed;
});
