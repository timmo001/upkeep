/**
 * The machines' shapes: each connected worker, what it can run, and where a
 * run or session is placed. A worker says hello with its protocol and
 * capabilities when its WebSocket opens; the server refuses one on another
 * protocol. While connected, it reports its load every 15 seconds; the server
 * keeps the latest in memory and says whether the machine is calm, full or
 * stressed.
 */
import { Schema } from "effect";
import { Instant, MachineId } from "../ids.ts";
import { Runner } from "../sessions/Schema.ts";

export const Capabilities = Schema.Struct({
  os: Schema.Literals(["linux", "darwin"]),
  arch: Schema.Literals(["x64", "arm64"]),
  runners: Schema.Array(Runner),
  /** Command-line tools it has, such as `gh`, `hc` or `plannotator`. */
  tools: Schema.Array(Schema.NonEmptyString),
  /** Steps it can run; empty means every step. */
  steps: Schema.Array(Schema.NonEmptyString),
  /**
   * Its worker lands only the copy a move asked for, stops its sessions when
   * cut off and asks whose one is before carrying it on, so sessions can be
   * handed over to and from it. Left out, it's from before that.
   */
  handover: Schema.optionalKey(Schema.Boolean),
  /** Its worker reads and opens the pull requests an agent hands in. Left out, it's from before that. */
  pulls: Schema.optionalKey(Schema.Boolean),
});

export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}

const AgentLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** How much a machine takes on, set from the dashboard. */
export const Placement = Schema.Struct({
  lanes: Schema.Int,
  takesRuns: Schema.Boolean,
  takesSessions: Schema.Boolean,
  /** The one machine for Herdr sessions, unless a spec names another. */
  herdrHome: Schema.Boolean,
  /** The most agents at work here at once, past which a worker's start waits. Left out, no limit. */
  agents: Schema.optionalKey(AgentLimit),
});

export interface Placement extends Schema.Schema.Type<typeof Placement> {}

/** Why a worker is stopping, as it can tell: restarting onto what's installed, stopped by hand, or the machine shutting down or rebooting. Left out, it's a restart. */
export const Stopping = Schema.Literals([
  "restarting",
  "stopped",
  "shutting-down",
  "rebooting",
]);

export type Stopping = Schema.Schema.Type<typeof Stopping>;

/** A worker that's been asked to restart onto a newer install, and is finishing what it has in hand first. */
export const Restart = Schema.Struct({
  /** The version installed now, read from the binary the service starts; left out when it couldn't be read. */
  installed: Schema.optionalKey(Schema.NonEmptyString),
  /** Why it's stopping; left out when the worker couldn't tell, which reads as a restart. */
  reason: Schema.optionalKey(Stopping),
  /** What a planned stop is for, as written by what stopped the worker; only beside `stopped`. */
  pausedFor: Schema.optionalKey(Schema.NonEmptyString),
  /** When it started draining. */
  since: Instant,
});

export interface Restart extends Schema.Schema.Type<typeof Restart> {}

/** How much of something there is and how much of it is taken, in bytes. */
export const Usage = Schema.Struct({ used: Schema.Int, total: Schema.Int });

export interface Usage extends Schema.Schema.Type<typeof Usage> {}

/** What a worker reads from `/proc` and `/sys`. What a machine can't say is left out. */
export const MachineLoad = Schema.Struct({
  /** When it was taken, by the machine's clock. */
  at: Instant,
  /** `used` is the total less what's available. */
  memory: Usage,
  /** Both zero on a machine with no swap. */
  swap: Usage,
  /** Processor used since the last reading, 0 to 100. A first reading has none. */
  processor: Schema.optionalKey(Schema.Finite),
  /** The 5 minute load average. */
  loadAverage: Schema.Finite,
  threads: Schema.Int,
  /** Linux's memory pressure, `some avg60`, 0 to 100. */
  memoryPressure: Schema.optionalKey(Schema.Finite),
  /** Linux's processor pressure, `some avg60`, 0 to 100: how much of the time something waited for the processor. */
  processorWaiting: Schema.optionalKey(Schema.Finite),
  /**
   * The median time the worker's calls for OpenCode's active sessions took over
   * the last minute, a failed one at its full length. Left out when OpenCode
   * isn't running or none were made.
   */
  opencodeAnswerMs: Schema.optionalKey(Schema.Finite),
  /** The disk the worktrees are on. */
  disk: Schema.optionalKey(
    Schema.Struct({ free: Schema.Int, total: Schema.Int }),
  ),
  /** Left out when it has no battery. */
  pluggedIn: Schema.optionalKey(Schema.Boolean),
  /** Someone is at its graphical session now. Left out, unknown: no System Bridge, or no graphical session. */
  inUse: Schema.optionalKey(Schema.Boolean),
  /** A game or full-screen app is showing on a real display. Left out with `inUse`. */
  fullscreen: Schema.optionalKey(Schema.Boolean),
  /** What the OpenCode service here is registered as, which a restart changes. */
  opencode: Schema.optionalKey(Schema.String),
});

export interface MachineLoad extends Schema.Schema.Type<typeof MachineLoad> {}

/** `full` takes no new work and shows as busy; `stressed` is short of memory. */
export const LoadState = Schema.Literals(["calm", "full", "stressed"]);

export type LoadState = Schema.Schema.Type<typeof LoadState>;

export const LoadCause = Schema.Literals([
  "memory",
  "swap",
  "processor",
  "opencode",
]);

export type LoadCause = Schema.Schema.Type<typeof LoadCause>;

/** With less of the processor used than this, in percent, waiting for it says nothing about a machine. */
export const waitingCountsFrom = 50;

/** A machine's latest reading and what the server makes of it. */
export const Load = Schema.Struct({
  reading: MachineLoad,
  state: LoadState,
  /** When it entered this state. */
  since: Instant,
  /** The reading that caused it; left out while calm. */
  cause: Schema.optionalKey(LoadCause),
  /** What it's held to as the reading finds it: over these it's full. Left out by an older server. */
  limits: Schema.optionalKey(
    Schema.Struct({
      memory: Schema.Finite,
      swap: Schema.Finite,
      processorWaiting: Schema.Finite,
    }),
  ),
});

export interface Load extends Schema.Schema.Type<typeof Load> {}

/**
 * Why a connected machine takes no new work whatever its load: it's on its
 * battery, a game or full-screen app is up, its disk is nearly full, or it
 * stopped reporting its load (`stale`).
 */
export const MachineHold = Schema.Literals([
  "battery",
  "fullscreen",
  "disk",
  "stale",
]);

export type MachineHold = Schema.Schema.Type<typeof MachineHold>;

export const Machine = Schema.Struct({
  id: MachineId,
  /** What people call it, set from the dashboard or CLI: the id stays the key everywhere. Left out, the id shows. */
  name: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.String,
  protocol: Schema.Int,
  capabilities: Capabilities,
  placement: Placement,
  connected: Schema.Boolean,
  lastSeen: Instant,
  /** When the worker's current process first said hello: a link that dropped and came back leaves it alone, a restart moves it. */
  startedAt: Instant,
  /** Set while the worker is draining to restart: `version` is still what it runs, `installed` what it will run when it's back. */
  restart: Schema.optionalKey(Restart),
  /** Set while the machine's worker is away: when its link dropped. Its `restart`, when there is one, says why; otherwise the link was lost. Cleared when it connects again. */
  awaySince: Schema.optionalKey(Instant),
  /** Its load, while it's connected and has reported in the last 60 seconds; left out, unknown. */
  load: Schema.optionalKey(Load),
  /** Set while it's connected and held back. */
  hold: Schema.optionalKey(MachineHold),
  /** Upkeep's live agent sessions on it. */
  agents: Schema.optionalKey(Schema.Int),
  /** Upkeep's runs it has in hand. */
  runs: Schema.optionalKey(Schema.Int),
  /** The address of its System Bridge, from the worker's config. */
  systemBridge: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Machine extends Schema.Schema.Type<typeof Machine> {}

/**
 * The worker's first call on a new connection. Its identity comes from the
 * login on the upgrade; `machine` is checked against it, so a worker set up
 * with another machine's token is refused rather than taking its runs.
 */
export const Hello = Schema.Struct({
  machine: MachineId,
  protocol: Schema.Int,
  version: Schema.String,
  capabilities: Capabilities,
  /** Names this process of the worker, so the server can tell a dropped link that came back from a worker that restarted. */
  instance: Schema.NonEmptyString,
  /** The address of this machine's System Bridge, when its config names one. */
  systemBridge: Schema.optionalKey(Schema.NonEmptyString),
  /** Said again while the worker drains to restart, so the server can show a restart is pending; left out otherwise, and a new process says none. */
  restart: Schema.optionalKey(
    Schema.Struct({
      installed: Schema.optionalKey(Schema.NonEmptyString),
      reason: Schema.optionalKey(Stopping),
      pausedFor: Schema.optionalKey(Schema.NonEmptyString),
    }),
  ),
});

export interface Hello extends Schema.Schema.Type<typeof Hello> {}

export const Welcome = Schema.Struct({
  machine: MachineId,
  serverVersion: Schema.String,
  placement: Placement,
});

export interface Welcome extends Schema.Schema.Type<typeof Welcome> {}

export const MachineRef = Schema.Struct({ machine: MachineId });

export interface MachineRef extends Schema.Schema.Type<typeof MachineRef> {}

/** `agents` keeps what's stored when left out, so a client that doesn't know it can't clear it. `null` clears it. */
export const SetPlacement = Schema.Struct({
  machine: MachineId,
  placement: Schema.Struct({
    ...Placement.fields,
    agents: Schema.optionalKey(Schema.NullOr(AgentLimit)),
  }),
});

export interface SetPlacement extends Schema.Schema.Type<typeof SetPlacement> {}

/** Names a machine; the name is trimmed, and left out (or blank) it clears the name. */
export const SetName = Schema.Struct({
  machine: MachineId,
  name: Schema.optionalKey(Schema.String),
});

export interface SetName extends Schema.Schema.Type<typeof SetName> {}

/** What has to be placed: a step of a run, or a session. */
export const PlaceRequest = Schema.Struct({
  /** Only a machine that sessions can be handed over to. */
  takesHandovers: Schema.optionalKey(Schema.Boolean),
  /** Machines to pass over. */
  without: Schema.optionalKey(Schema.Array(MachineId)),
  kind: Schema.Literals(["run", "session"]),
  step: Schema.optionalKey(Schema.NonEmptyString),
  runner: Schema.optionalKey(Runner),
  tools: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  machine: Schema.optionalKey(MachineId),
  /** Taken first while it has room, and considered even off the `prefer` list. */
  wish: Schema.optionalKey(MachineId),
  /** Only these machines, tried in this order. Left out or empty, any machine. */
  prefer: Schema.optionalKey(Schema.Array(MachineId)),
});

export interface PlaceRequest extends Schema.Schema.Type<typeof PlaceRequest> {}

export class MachineNotFound extends Schema.TaggedError<MachineNotFound>()(
  "MachineNotFound",
  { machine: MachineId },
) {}

/** A worker on another protocol. It updates itself and connects again. */
export class ProtocolMismatch extends Schema.TaggedError<ProtocolMismatch>()(
  "ProtocolMismatch",
  { server: Schema.Int, worker: Schema.Int },
) {}

/** A hello naming another machine than the token it logged in with. */
export class WrongMachine extends Schema.TaggedError<WrongMachine>()(
  "WrongMachine",
  { login: MachineId, hello: MachineId },
) {}

export class NoMachine extends Schema.TaggedError<NoMachine>()("NoMachine", {
  request: PlaceRequest,
  /** Some machine can take this, but every one that can is full, held back or has just been given work. */
  busy: Schema.optionalKey(Schema.Boolean),
}) {}
