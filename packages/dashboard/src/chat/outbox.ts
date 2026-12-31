/**
 * The composer's outbox, kept apart from the element so it can be
 * property-tested: messages he sent that haven't reached the transcript yet.
 * Each shows as a pending bubble from the moment he presses Send, goes out
 * one at a time per coordinator in the order he wrote them, and stays until
 * the transcript shows it, so a quick second Enter is never dropped and never
 * runs into the first. A send that fails stays too, with its error and a
 * Retry, but never holds the ones behind it: they go on without it. A send
 * the server hasn't answered by `sendTimeout`, or whose connection was
 * replaced, counts as failed. A message that steers goes ahead of the ones
 * waiting rather than behind them. Files that go with a message are held by
 * the page, in memory, for as long as the entry is, so a retry sends them
 * again, ahead of the message and under their own limit on standing still,
 * which `sendTimeout` doesn't count. A slash command and the skills attached
 * to a message stay with the entry. What is still here when the page closes
 * comes back as unsent, since the server has no way to say whether it went.
 */
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { Option, Schema } from "effect";
import type { Json } from "@upkeep/api/ids";
import { uuid } from "../shell/uuid.ts";

const Status = Schema.Literals(["queued", "sending", "sent", "failed"]);

export type Status = typeof Status.Type;

/** A file on a pending message: what the bubble says of it. */
export const PendingFile = Schema.Struct({
  name: Schema.String,
  bytes: Schema.Number,
  /** A temporary address to show an image from, for as long as the page is open. */
  preview: Schema.optional(Schema.String),
});

/** A skill attached to a message, by its id in the catalogue. */
export const PendingSkill = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
});

export interface PendingSkill extends Schema.Schema.Type<typeof PendingSkill> {}

/** The slash command a message runs: its name, without the slash, and its arguments. */
export const PendingCommand = Schema.Struct({
  name: Schema.NonEmptyString,
  text: Schema.String,
});

export interface PendingCommand extends Schema.Schema.Type<
  typeof PendingCommand
> {}

/** Something in Upkeep attached to a message, which names it in a line at its end. */
export const PendingItem = Schema.Struct({
  kind: Schema.Literals([
    "work",
    "pull",
    "issue",
    "decision",
    "wiki",
    "run",
    "commit",
    "view",
  ]),
  /** What an agent opens it by: an id, a wiki path, `owner/repo@sha` or an address. */
  id: Schema.NonEmptyString,
  title: Schema.String,
  /** Where it is, as its chip says. */
  where: Schema.String,
});

export interface PendingItem extends Schema.Schema.Type<typeof PendingItem> {}

/** The agent in whose chat a message was typed: its session and its name. */
export const PendingAgent = Schema.Struct({
  session: Schema.String,
  name: Schema.String,
});

export const Entry = Schema.Struct({
  /** The say key: sending the same entry again sends it once. */
  key: Schema.String,
  /** The id of the transcript message a command made, when it isn't the key. */
  message: Schema.optional(Schema.String),
  /** Who it is addressed to: a coordinator, or an agent's session. */
  scope: Schema.String,
  /**
   * The agent in whose chat it was typed. It goes to the agent when `scope` is
   * its session, and otherwise to the coordinator, saying which agent it was
   * typed to.
   */
  agent: Schema.optional(PendingAgent),
  text: Schema.String,
  at: Schema.Number,
  /** How many user messages with this text the transcript had, counting the entries ahead of it, when it was written. */
  seen: Schema.Number,
  status: Status,
  error: Schema.optional(Schema.String),
  /** The files that go with it, as the bubble shows them; their bytes are kept by the page, never stored. */
  files: Schema.optional(Schema.Array(PendingFile)),
  /** It interrupts the turn that's running and goes before the messages waiting. */
  steer: Schema.optional(Schema.Boolean),
  skills: Schema.optional(Schema.Array(PendingSkill)),
  /** Set when `text` runs a command rather than being said. */
  command: Schema.optional(PendingCommand),
  /** What `text`'s closing lines name, for Edit to bring back as chips. */
  items: Schema.optional(Schema.Array(PendingItem)),
});

export interface Entry extends Schema.Schema.Type<typeof Entry> {}

const Entries = Schema.Array(Entry);

/** How long a sent message may wait to show in the transcript before its bubble goes. */
export const sentGrace = 120_000;

/** How long a send may go unanswered before it counts as failed, far past any real one, so a lost answer can't hold the messages behind it. */
export const sendTimeout = 120_000;

/**
 * A say key OpenCode also takes as the message's id, so the transcript names
 * the message: `msg_`, the time as OpenCode's own ids carry it, so they still
 * sort by age, then the end of `random`, a UUID.
 */
export const messageId = (at: number, random: string) =>
  `msg_${BigInt.asUintN(48, BigInt(at) * BigInt(4096))
    .toString(16)
    .padStart(12, "0")}${random.replaceAll("-", "").slice(-14)}`;

/** What the transcript holds of what he wrote: the user messages' texts, trimmed. */
const count = (users: ReadonlyArray<string>, text: string) =>
  users.filter((each) => each === text).length;

/** The chat a message was typed in, by the scope of that chat's draft. */
export const typedIn = (entry: Entry) => entry.agent?.session ?? entry.scope;

/** What is sent for it: one typed to an agent but sent to its coordinator says so in front. */
export const sentText = (entry: Pick<Entry, "scope" | "text" | "agent">) => {
  const { agent, scope, text } = entry;

  if (agent === undefined || agent.session === scope) return text;

  const to = `Typed to the agent "${agent.name}" (${agent.session})`;

  return text === "" ? to : `${to}:\n\n${text}`;
};

/**
 * A message just written, queued behind the ones already waiting for this
 * recipient, or, when it steers, ahead of them: it goes next, before any
 * message still waiting or failed, though not before one already on its way.
 */
export const enqueue = (
  entries: ReadonlyArray<Entry>,
  add: {
    readonly key: string;
    readonly scope: string;
    readonly agent?: typeof PendingAgent.Type | undefined;
    readonly text: string;
    readonly at: number;
    /** The transcript's user messages, trimmed. */
    readonly users: ReadonlyArray<string>;
    readonly files?: ReadonlyArray<typeof PendingFile.Type> | undefined;
    readonly steer?: boolean | undefined;
    readonly skills?: ReadonlyArray<PendingSkill> | undefined;
    readonly command?: PendingCommand | undefined;
    readonly items?: ReadonlyArray<PendingItem> | undefined;
  },
): ReadonlyArray<Entry> => {
  const text = add.text.trim();
  const sent = sentText({ scope: add.scope, text, agent: add.agent });

  const ahead = entries.filter(
    (each) => each.scope === add.scope && sentText(each) === sent,
  ).length;

  const entry: Entry = {
    key: add.key,
    scope: add.scope,
    ...(add.agent !== undefined && { agent: add.agent }),
    text,
    at: add.at,
    seen: count(add.users, sent) + ahead,
    status: "queued",
    ...(add.files !== undefined &&
      add.files.length > 0 && { files: add.files }),
    ...(add.steer === true && { steer: true }),
    ...(add.skills !== undefined &&
      add.skills.length > 0 && { skills: add.skills }),
    ...(add.command !== undefined && { command: add.command }),
    ...(add.items !== undefined &&
      add.items.length > 0 && { items: add.items }),
  };

  const before =
    add.steer === true
      ? entries.findIndex(
          (each) =>
            each.scope === add.scope &&
            (each.status === "queued" || each.status === "failed"),
        )
      : -1;

  return before === -1
    ? [...entries, entry]
    : [...entries.slice(0, before), entry, ...entries.slice(before)];
};

/** The next entry to send to a recipient: the oldest queued one, unless one is on its way. A failed one is passed over, keeping its Retry. */
export const next = (entries: ReadonlyArray<Entry>, scope: string) =>
  entries.some((each) => each.scope === scope && each.status === "sending")
    ? undefined
    : entries.find((each) => each.scope === scope && each.status === "queued");

const withStatus = (
  each: Entry,
  status: Status,
  error?: string,
  message = each.message,
): Entry => ({
  key: each.key,
  scope: each.scope,
  ...(each.agent !== undefined && { agent: each.agent }),
  text: each.text,
  at: each.at,
  seen: each.seen,
  status,
  error,
  ...(each.files !== undefined && { files: each.files }),
  ...(each.steer === true && { steer: true }),
  ...(each.skills !== undefined && { skills: each.skills }),
  ...(each.command !== undefined && { command: each.command }),
  ...(each.items !== undefined && { items: each.items }),
  ...(message !== undefined && { message }),
});

/** Retrying a failed message queues it and the failed ones behind it, so they go out in their order. */
export const retried = (entries: ReadonlyArray<Entry>, key: string) => {
  const at = entries.findIndex((each) => each.key === key);
  const scope = entries[at]?.scope;

  return at === -1
    ? entries
    : entries.map((each, index) =>
        index >= at && each.scope === scope && each.status === "failed"
          ? withStatus(each, "queued")
          : each,
      );
};

export const mark = (
  entries: ReadonlyArray<Entry>,
  key: string,
  status: Status,
  error?: string,
): ReadonlyArray<Entry> =>
  entries.map((each) =>
    each.key === key ? withStatus(each, status, error) : each,
  );

export const remove = (entries: ReadonlyArray<Entry>, key: string) =>
  entries.filter((each) => each.key !== key);

/**
 * A command that ran: its message, whose text isn't what was typed, is the one
 * to wait for. One that made no message has nothing to wait for.
 */
export const commanded = (
  entries: ReadonlyArray<Entry>,
  key: string,
  message: string | undefined,
) =>
  message === undefined
    ? remove(entries, key)
    : entries.map((each) =>
        each.key === key ? withStatus(each, "sent", undefined, message) : each,
      );

/** Settles the entries a closed connection left on their way: none of them will be confirmed. */
export const abandoned = (
  entries: ReadonlyArray<Entry>,
  error: string,
): ReadonlyArray<Entry> =>
  entries.map((each) =>
    each.status === "sending" ? withStatus(each, "failed", error) : each,
  );

/**
 * Sent messages the transcript now shows, or has not shown for too long, are
 * done with. One is shown when the transcript has its message's id: the key
 * it was sent with, or what a command made of it. A worker or a session start
 * that gives the message another id still shows its words. Only the
 * recipient whose transcript is open can show them, so the others' wait out
 * the time.
 */
export const settle = (
  entries: ReadonlyArray<Entry>,
  scope: string,
  users: ReadonlyArray<string>,
  now: number,
  ids: ReadonlyArray<string> = [],
) =>
  entries.filter(
    (each) =>
      each.status !== "sent" ||
      (now - each.at < sentGrace &&
        (each.scope !== scope ||
          (!ids.includes(each.message ?? each.key) &&
            count(users, sentText(each)) <= each.seen))),
  );

export const pending = (entries: ReadonlyArray<Entry>, scope: string) =>
  entries.filter((each) => each.scope === scope);

/**
 * What the entries are kept as: only what hasn't been seen is worth keeping,
 * and none of it is known to have gone. A message that was only files has
 * nothing left to keep, since the files' bytes are never stored; its skills
 * would be.
 */
export const encode = (entries: ReadonlyArray<Entry>) =>
  entries.flatMap((each) =>
    each.status === "sent" || (each.text === "" && each.skills === undefined)
      ? []
      : [
          {
            key: each.key,
            scope: each.scope,
            ...(each.agent !== undefined && { agent: each.agent }),
            text: each.text,
            at: each.at,
            seen: each.seen,
            status: "failed" as const,
            ...(each.skills !== undefined && { skills: each.skills }),
            ...(each.command !== undefined && { command: each.command }),
            ...(each.items !== undefined && { items: each.items }),
          },
        ],
  );

/** An entry read back: whether it went is unknown, so it counts as failed. */
const unconfirmed = (each: Entry): Entry => ({
  key: each.key,
  scope: each.scope,
  ...(each.agent !== undefined && { agent: each.agent }),
  text: each.text,
  at: each.at,
  seen: each.seen,
  status: "failed",
  error: "Not confirmed sent before the page closed.",
  ...(each.skills !== undefined && { skills: each.skills }),
  ...(each.command !== undefined && { command: each.command }),
  ...(each.items !== undefined && { items: each.items }),
});

export const decode = (stored: Json | undefined): ReadonlyArray<Entry> =>
  Option.getOrElse(Schema.decodeUnknownOption(Entries)(stored), () => []).map(
    unconfirmed,
  );

/** A stored entry, with the tab that has it. One no tab has was let go as its page went. */
const Kept = Schema.toCodecJson(
  Schema.Array(
    Schema.Struct({ ...Entry.fields, tab: Schema.optional(Schema.String) }),
  ),
);

/** This page, on the entries it keeps. */
const tab = uuid();

/** How long the other open tabs have to say they're here, in milliseconds. */
const answerWithin = 500;

/**
 * This tab's part of a stored list that every tab writes, so none shows or
 * sends another's. What a tab that has closed left behind comes to the next one
 * loaded, as failed. A page on plain http has no Web Locks to say which tabs
 * are open, so they're asked.
 */
export const shareOutbox = (
  key: string,
  on: {
    /** Entries of a tab that went without letting them go, now this one's. */
    readonly left: (entries: ReadonlyArray<Entry>) => void;
    /** Entries no longer this tab's: signed out, or taken by another. */
    readonly lost: (keys: ReadonlySet<string>) => void;
  },
) => {
  const storage = getStorage();
  const channel = new BroadcastChannel(key);
  const open = new Set<string>();
  /** The keys of this tab's entries that are in the stored list. */
  let mine = new Set<string>();

  const kept = () =>
    Option.getOrElse(
      Schema.decodeUnknownOption(Kept)(storage.get(key)),
      () => [],
    );

  const keep = (entries: ReturnType<typeof kept>) =>
    storage.set(
      key,
      entries.length === 0 ? undefined : Schema.encodeSync(Kept)(entries),
    );

  const write = (entries: ReadonlyArray<Entry>) => {
    const own = encode(entries).map((each) => ({ ...each, tab }));

    mine = new Set(own.map((each) => each.key));

    keep([
      ...kept().filter((each) => each.tab !== tab && !mine.has(each.key)),
      ...own,
    ]);
  };

  /** Says whose this tab's entries are: its own, or nobody's as the page goes. */
  const name = (owner: string | undefined) => {
    if (mine.size === 0) return;

    keep(
      kept().map((each) => {
        if (!mine.has(each.key)) return each;

        const { tab: _, ...entry } = each;

        return owner === undefined ? entry : { ...entry, tab: owner };
      }),
    );
  };

  storage.subscribe(key, () => {
    const now = kept();

    // Only signing out empties a list this tab has something in
    const lost = new Set(
      [...mine].filter(
        (own) =>
          now.length === 0 ||
          now.some(
            (each) =>
              each.key === own && each.tab !== undefined && each.tab !== tab,
          ),
      ),
    );

    if (lost.size === 0) return;

    for (const each of lost) mine.delete(each);

    on.lost(lost);
  });

  window.addEventListener("pagehide", () => name(undefined));
  // Back from the back/forward cache
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) name(tab);
  });

  // "" asks who is open; anything else is a tab saying it is
  channel.addEventListener("message", ({ data }) => {
    if (data === "") channel.postMessage(tab);
    else open.add(String(data));
  });

  const stored = kept();

  const free = stored.filter(
    (each) => each.tab === undefined || each.tab === tab,
  );

  const entries = free.map(unconfirmed);

  if (free.length > 0) write(entries);

  if (free.length < stored.length) {
    const held = new Set(
      stored.filter((each) => !free.includes(each)).map((each) => each.key),
    );

    channel.postMessage("");

    setTimeout(() => {
      const left = kept().filter(
        (each) =>
          held.has(each.key) && (each.tab === undefined || !open.has(each.tab)),
      );

      if (left.length > 0) on.left(left.map(unconfirmed));
    }, answerWithin);
  }

  return { entries, write };
};
