/**
 * Pure: what the relay does about one session, given what it remembers and
 * what it sees now. The state follows the spec: archived is `ended` (and
 * stays so), a pending permission or question is `waiting`, active is
 * `running`, anything else `idle`. A change of state, of what it waits on,
 * or of title is observed once; a title OpenCode's titler changed is put
 * back once per rename; a permission pending for a minute, counted from when
 * OpenCode raised it, is held once (so a restart of the relay doesn't start
 * the minute again); and
 * one that is no longer pending, or whose session ended, is withdrawn once.
 * A session last seen running that isn't now, when OpenCode restarted since,
 * is to be nudged once.
 */
import type { SessionState } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";

/** How long a permission waits before it's held for him. */
export const holdAfter = 60_000;

export interface Pending {
  readonly id: string;
  readonly title: string;
  /** When OpenCode raised it, in ms, when that's known: a held minute counts from here, not from when the relay first looked. */
  readonly createdAt?: number;
}

const idBits = 2n ** 48n;

const thirtyDays = 30 * 24 * 3_600_000;

/**
 * When OpenCode raised a request, read off its id. OpenCode gives a request no
 * time of its own, but its ids (`per_<12 hex>...`) are time-ordered: those 12
 * hex digits are the low 48 bits of `ms * 4096 + counter`. The high bits come
 * from `now`; nothing in the future, or more than 30 days old, or an id of
 * another shape, is believed.
 */
export const raisedAt = (id: string, now: number): number | undefined => {
  const hex = /^per_([0-9a-f]{12})/.exec(id)?.[1];

  if (hex === undefined) return undefined;

  const high = BigInt(now) * 4096n + 4095n;

  let stamp = high - (high % idBits) + BigInt(`0x${hex}`);

  if (stamp > high) stamp -= idBits;

  const at = Number(stamp / 4096n);

  return at > now || now - at > thirtyDays ? undefined : at;
};

/** What one session looks like in one snapshot. */
export interface Seen {
  /** OpenCode's title now. */
  readonly title: string;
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

/** A change under `contextStep` keeps what the server was last told, and an unread value changes nothing. */
const contextOf = (
  told: number | undefined,
  now: number | undefined,
): number | undefined => {
  if (now === undefined) return told;

  return told !== undefined && Math.abs(now - told) < contextStep ? told : now;
};

export interface Memory {
  /** The last observation the server took. */
  readonly observed: Observation | undefined;
  /** The title last put back, so one rename is put back once. */
  readonly reverted: string | undefined;
  /** When each pending permission was first seen, in ms. */
  readonly pending: ReadonlyMap<string, number>;
  /** The permissions held for him and not yet withdrawn. */
  readonly held: ReadonlySet<string>;
}

export const empty: Memory = {
  observed: undefined,
  reverted: undefined,
  pending: new Map(),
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
  now: number,
  restarted = false,
): Decision => {
  const next = stateOf(memory, seen);
  const ended = next.state === "ended";
  const pending = new Map<string, number>();

  if (!ended)
    for (const permission of seen.permissions)
      pending.set(
        permission.id,
        Math.min(
          now,
          permission.createdAt ?? memory.pending.get(permission.id) ?? now,
        ),
      );

  const hold = ended
    ? []
    : seen.permissions.filter(
        (permission) =>
          !memory.held.has(permission.id) &&
          now - (pending.get(permission.id) ?? now) >= holdAfter,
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
      pending,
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
