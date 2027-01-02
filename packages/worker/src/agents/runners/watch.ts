/**
 * Pure: what the relay does about one session, given what it remembers and
 * what it sees now. The state follows the spec: archived is `ended` (and
 * stays so), a pending permission or question is `waiting`, active is
 * `running`, anything else `idle`. A change of state, of what it waits on,
 * or of title is observed once; a title OpenCode's titler changed is put
 * back once per rename; a permission that is pending is held on the first
 * look, once; and
 * one that is no longer pending, or whose session ended, is withdrawn once.
 * A session last seen running that isn't now, when OpenCode restarted since,
 * is to be nudged once. `turnOver` says whether an inactive session's
 * transcript backs up calling it idle, and `shellsOut` which background
 * commands a restart would have stopped.
 */
import type { SessionState } from "@upkeep/api/sessions/Schema";
import type { PermissionRequest } from "@upkeep/opencode-client/Schema";
import { Duration, Option, Schema } from "effect";

export interface Pending {
  readonly id: string;
  readonly title: string;
  /** A permission's whole prompt, to read what it asks when it's held. */
  readonly request?: PermissionRequest;
}

/** What one session looks like in one snapshot. */
export interface Seen {
  /** OpenCode's title now. */
  readonly title: string;
  /** The session's folder. */
  readonly directory?: string;
  /** The title Upkeep gave it, when it's known. */
  readonly wanted: string | undefined;
  readonly archived: boolean;
  readonly active: boolean;
  readonly permissions: ReadonlyArray<Pending>;
  readonly forms: ReadonlyArray<Pending>;
  /** The tool it's running, when it's running one. */
  readonly activity?: string;
  /** How much of its context window it has used now, 0 to 100, when that was read. */
  readonly contextPct?: number;
}

export interface Observation {
  readonly state: SessionState;
  readonly until: string | undefined;
  readonly title: string;
  readonly activity?: string;
  readonly contextPct?: number;
}

/** How far the context percentage has to move before the server is told again. */
export const contextStep = 5;

const isToolPart = Schema.is(
  Schema.Struct({
    type: Schema.Literal("tool"),
    name: Schema.String,
    state: Schema.Struct({ status: Schema.String }),
  }),
);

/**
 * The tool the session is running: the last tool part still streaming or
 * running in its newest assistant message. `messages` come newest first.
 */
export const activityOf = (
  messages: ReadonlyArray<{
    readonly type: string;
    readonly content?: ReadonlyArray<Schema.Json> | undefined;
  }>,
): string | undefined => {
  const newest = messages.find((message) => message.type === "assistant");

  return (newest?.content ?? [])
    .filter(isToolPart)
    .findLast(
      (part) =>
        part.state.status === "running" || part.state.status === "streaming",
    )?.name;
};

const isTokens = Schema.is(
  Schema.Struct({
    input: Schema.Finite,
    cache: Schema.Struct({ read: Schema.Finite, write: Schema.Finite }),
  }),
);

/** What a step sent its model, or 0 for one that stopped before it counted any. */
const promptOf = (tokens: Schema.Json | undefined) =>
  isTokens(tokens) ? tokens.input + tokens.cache.read + tokens.cache.write : 0;

/**
 * What the last finished step sent its model, newest message first, or
 * `compacted` once a compaction since has emptied the window. One still running,
 * or failed, changes nothing: OpenCode's history starts at the last completed one.
 */
export const measuredStep = (
  messages: ReadonlyArray<{
    readonly type: string;
    readonly time: { readonly completed?: number | undefined };
    readonly model?:
      { readonly providerID: string; readonly id: string } | undefined;
    readonly tokens?: Schema.Json | undefined;
    readonly status?: Schema.Json | undefined;
  }>,
) => {
  const last = messages.find(
    (message) =>
      (message.type === "compaction" && message.status === "completed") ||
      (message.type === "assistant" &&
        message.time.completed !== undefined &&
        promptOf(message.tokens) > 0),
  );

  if (last?.type === "compaction") return "compacted";

  return last?.model === undefined
    ? undefined
    : { model: last.model, prompt: promptOf(last.tokens) };
};

/** The share of the model's window a prompt takes, 0 to 100, or none while the window isn't known. */
export const shareOf = (
  prompt: number,
  limit:
    | { readonly context: number; readonly input?: number | undefined }
    | undefined,
): number | undefined => {
  // As OpenCode's `inputWindow`: the input cap where there is one, never over the context window
  const window =
    limit?.input && limit.context
      ? Math.min(limit.input, limit.context)
      : limit?.input || limit?.context;

  if (window === undefined || window <= 0) return undefined;

  return Math.min(100, Math.max(0, Math.round((prompt / window) * 100)));
};

/** How long after it starts a background command is still looked for. */
export const backgroundFor = Duration.hours(2);

/** A `shell` call that carries on in the background, as its message keeps it. */
const decodeBackground = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool"),
    name: Schema.Literal("shell"),
    time: Schema.optionalKey(
      Schema.Struct({ created: Schema.optionalKey(Schema.Finite) }),
    ),
    state: Schema.Struct({
      metadata: Schema.Struct({
        status: Schema.Literal("running"),
        shellID: Schema.String,
      }),
      input: Schema.optionalKey(
        Schema.Struct({
          command: Schema.optionalKey(Schema.String),
          persistent: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  }),
);

const resultFor = /^<background-result kind="shell" id="([^"]+)"/;

export interface BackgroundShell {
  readonly id: string;
  readonly command: string;
}

/**
 * The background commands a transcript has no result for. A `persistent` one
 * is left to run, so nothing waits on it.
 */
export const shellsOut = (
  messages: ReadonlyArray<{
    readonly type: string;
    readonly time: { readonly created: number };
    readonly text?: string | undefined;
    readonly content?: ReadonlyArray<Schema.Json> | undefined;
  }>,
  now: number,
): ReadonlyArray<BackgroundShell> => {
  // A person's words that look like a result aren't one
  const ended = new Set(
    messages.flatMap((message) =>
      message.type === "system" || message.type === "synthetic"
        ? (resultFor.exec(message.text ?? "")?.slice(1) ?? [])
        : [],
    ),
  );

  return messages.flatMap((message) =>
    (message.content ?? []).flatMap((part) => {
      const found = Option.getOrUndefined(decodeBackground(part));

      if (found === undefined || found.state.input?.persistent === true)
        return [];

      const id = found.state.metadata.shellID;
      const at = found.time?.created ?? message.time.created;

      return ended.has(id) || now - at >= Duration.toMillis(backgroundFor)
        ? []
        : [{ id, command: found.state.input?.command ?? "" }];
    }),
  );
};

/**
 * What a session is told of one that a restart stopped: OpenCode's own shape
 * for a result, so everything that reads the transcript sees it's over.
 */
export const stoppedText = ({ id, command }: BackgroundShell) =>
  [
    `<background-result kind="shell" id="${id}" state="error" command="${command.replace(/\s+/g, " ").replaceAll('"', "'").slice(0, 200)}">`,
    "OpenCode restarted, which stopped this background command. No result is coming from it: check how far it got, and run it again if you still need it.",
    "</background-result>",
  ].join("\n");

/**
 * Whether the transcript shows the turn of an inactive session is over, newest
 * message first. OpenCode marks the end of a turn with an `idle` message. With
 * none yet, a tool still streaming or running means it isn't, and a session
 * never seen running has to show a finished answer: one just prompted isn't
 * active for a moment either.
 */
export const turnOver = (
  messages: ReadonlyArray<{
    readonly type: string;
    readonly time: { readonly completed?: number | undefined };
    readonly content?: ReadonlyArray<Schema.Json> | undefined;
  }>,
  sawRunning: boolean,
): boolean => {
  const newest = messages.find(
    (message) =>
      message.type === "idle" ||
      message.type === "assistant" ||
      message.type === "user",
  );

  if (newest?.type === "idle") return true;

  if (activityOf(messages) !== undefined) return false;

  return (
    sawRunning ||
    (newest?.type === "assistant" && newest.time.completed !== undefined)
  );
};

/** A change under `contextStep` keeps what the server was last told, unless the window emptied, and an unread value changes nothing. */
const contextOf = (
  told: number | undefined,
  now: number | undefined,
): number | undefined => {
  if (now === undefined) return told;

  return told !== undefined && now > 0 && Math.abs(now - told) < contextStep
    ? told
    : now;
};

export interface Memory {
  /** The last observation the server took. */
  readonly observed: Observation | undefined;
  /** The title last put back, so one rename is put back once. */
  readonly reverted: string | undefined;
  /** The permissions held for him and not yet withdrawn. */
  readonly held: ReadonlySet<string>;
}

export const empty: Memory = {
  observed: undefined,
  reverted: undefined,
  held: new Set(),
};

export interface Decision {
  readonly memory: Memory;
  readonly observe: Observation | undefined;
  readonly retitle: string | undefined;
  readonly hold: ReadonlyArray<Pending>;
  readonly withdraw: ReadonlyArray<string>;
  /** The turn that was running when OpenCode restarted is nudged to carry on, once. */
  readonly nudge: boolean;
}

export const stateOf = (memory: Memory, seen: Seen): Observation => {
  const title = seen.wanted ?? seen.title;

  if (memory.observed?.state === "ended" || seen.archived)
    return { state: "ended", until: undefined, title };

  const contextPct = contextOf(memory.observed?.contextPct, seen.contextPct);

  const context = contextPct === undefined ? {} : { contextPct };

  const [permission] = seen.permissions;

  if (permission !== undefined)
    return {
      state: "waiting",
      until: `permission: ${permission.title}`,
      title,
      ...context,
    };

  const [form] = seen.forms;

  if (form !== undefined)
    return {
      state: "waiting",
      until: `question: ${form.title}`,
      title,
      ...context,
    };

  return {
    state: seen.active ? "running" : "idle",
    until: undefined,
    title,
    ...(seen.active &&
      seen.activity !== undefined && { activity: seen.activity }),
    ...context,
  };
};

const same = (one: Observation | undefined, other: Observation) =>
  one?.state === other.state &&
  one.until === other.until &&
  one.title === other.title &&
  one.activity === other.activity &&
  one.contextPct === other.contextPct;

/**
 * `restarted` says OpenCode restarted, or the relay lost it and found it
 * again, since the last look. A session last seen running that's now neither
 * running nor ended was cut off mid-turn, and is nudged.
 */
export const decide = (
  memory: Memory,
  seen: Seen,
  restarted = false,
): Decision => {
  const next = stateOf(memory, seen);
  const ended = next.state === "ended";

  const pending = new Set(
    ended ? [] : seen.permissions.map((permission) => permission.id),
  );

  const hold = seen.permissions.filter(
    (permission) =>
      pending.has(permission.id) && !memory.held.has(permission.id),
  );

  const withdraw = [...memory.held].filter((id) => !pending.has(id));

  const held = new Set(memory.held);

  for (const id of withdraw) held.delete(id);

  for (const permission of hold) held.add(permission.id);

  const renamed =
    !ended && seen.wanted !== undefined && seen.title !== seen.wanted;

  const retitle =
    renamed && seen.title !== memory.reverted ? seen.wanted : undefined;

  const reverted = renamed ? seen.title : undefined;

  return {
    memory: {
      observed: next,
      reverted,
      held,
    },
    observe: same(memory.observed, next) ? undefined : next,
    retitle,
    hold,
    withdraw,
    nudge:
      restarted &&
      memory.observed?.state === "running" &&
      !ended &&
      !seen.active,
  };
};
