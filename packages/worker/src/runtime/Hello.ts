/**
 * What the worker says when a link comes up, and what the server answers. On
 * every new link it calls `machines.hello` with its machine, protocol,
 * version, instance (one id per process, so a dropped link that comes back
 * isn't taken for a restart) and capabilities, retrying a link that isn't carrying calls yet,
 * and the answer sets its state: connected with a placement, or refused (a
 * protocol the server doesn't speak, or a token that names another machine),
 * in which case it claims nothing but keeps the link open, so the server can
 * still ask it to describe itself or update.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { StepId } from "@upkeep/api/steps";
import { Capabilities } from "@upkeep/api/machines/Schema";
import type { Placement, Stopping } from "@upkeep/api/machines/Schema";
import { protocol } from "@upkeep/api/protocol";
import {
  Clock,
  Config,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Random,
  Ref,
  Schedule,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { Guard } from "../cutoff/Guard.ts";
import { Link } from "./Link.ts";
import { WorkerConfig } from "./Config.ts";
import { SessionRunner } from "./Ports.ts";
import { ServerClient } from "./Server.ts";
import { StepRegistry } from "./Steps.ts";

/** Who this worker is: the machine its token names, and the version it runs. */
export class Identity extends Context.Service<
  Identity,
  { readonly machine: MachineId; readonly version: string }
>()("@upkeep/worker/runtime/Hello/Identity") {}

/** Refused: the server wouldn't take this worker; it claims nothing until the next link. */
export type State = Data.TaggedEnum<{
  Down: {};
  Connected: { readonly placement: Placement };
  Refused: { readonly reason: string };
}>;

export const State = Data.taggedEnum<State>();

export class UnsupportedPlatform extends Schema.TaggedError<UnsupportedPlatform>()(
  "UnsupportedPlatform",
  { os: Schema.String, arch: Schema.String },
) {}

export class Hello extends Context.Service<
  Hello,
  {
    readonly state: SubscriptionRef.SubscriptionRef<State>;
    /** The steps it offers: the registry's, narrowed by the config's `steps`. */
    readonly steps: ReadonlyArray<StepId>;
    /** The placement the server last gave, refreshed on a nudge. */
    readonly setPlacement: (placement: Placement) => Effect.Effect<void>;
    /** Says the worker is draining to restart or stopping, what's installed to restart onto, why it's stopping when it could tell (left out, a restart) and what a stop by hand is for when that was written, now and in each hello after: the server shows it. True when the server took it now. */
    readonly restarting: (
      installed: string | undefined,
      reason?: Stopping,
      pausedFor?: string,
    ) => Effect.Effect<boolean>;
  }
>()("@upkeep/worker/runtime/Hello/Hello") {}

/** The tools the hello names when the config doesn't. */
export const probed = [
  "gh",
  "git",
  "hc",
  "plannotator",
  "dot",
  "mise",
  "opencode",
  "notify-send",
  // What takes a desktop notification back
  "gdbus",
  "herdr-app",
] as const;

const osOf = Schema.decodeUnknownOption(Capabilities.fields.os);

const archOf = Schema.decodeUnknownOption(Capabilities.fields.arch);

const variable = (name: string) =>
  Config.String(name).pipe(Config.withDefault(""));

/**
 * Whether there's a display a desktop notification could show on: without
 * one, as on a server, `notify-send` waits a minute or more and fails.
 */
const hasDisplay = Effect.gen(function* () {
  if (process.platform !== "linux") return true;

  if (
    (yield* variable("WAYLAND_DISPLAY")) !== "" ||
    (yield* variable("DISPLAY")) !== ""
  )
    return true;

  // A service started before the session has neither, so look for its socket
  const fs = yield* FileSystem.FileSystem;
  const runtime = yield* variable("XDG_RUNTIME_DIR");

  if (runtime === "") return false;

  const files = yield* fs
    .readDirectory(runtime)
    .pipe(Effect.orElseSucceed((): Array<string> => []));

  return files.some((name) => /^wayland-\d+$/.test(name));
});

/** Which of the tools are on `PATH`; `notify-send` only with a display. */
const findTools = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = yield* variable("PATH");
  const dirs = paths.split(":").filter((dir) => dir !== "");
  const display = yield* hasDisplay;

  return yield* Effect.filter(
    probed.filter((name) => display || name !== "notify-send"),
    (name) =>
      Effect.findFirst(dirs, (dir) =>
        fs.exists(path.join(dir, name)).pipe(Effect.orElseSucceed(() => false)),
      ).pipe(Effect.map(Option.isSome)),
    { concurrency: 4 },
  );
});

/** The tools this machine has: the config's `tools`, else those on `PATH`. */
export const toolsOf = (
  config: WorkerConfig["Service"],
): Effect.Effect<
  ReadonlyArray<string>,
  Config.ConfigError,
  FileSystem.FileSystem | Path.Path
> =>
  Option.isSome(config.tools) ? Effect.succeed(config.tools.value) : findTools;

export const layer = Layer.effect(
  Hello,
  Effect.gen(function* () {
    const identity = yield* Identity;
    const link = yield* Link;
    const client = yield* ServerClient;
    const runner = yield* SessionRunner;
    const config = yield* WorkerConfig;
    const registry = yield* StepRegistry;
    const guard = yield* Guard;

    const os = yield* Option.match(osOf(process.platform), {
      onNone: () =>
        Effect.fail(
          new UnsupportedPlatform({ os: process.platform, arch: process.arch }),
        ),
      onSome: Effect.succeed,
    });

    const arch = yield* Option.match(archOf(process.arch), {
      onNone: () =>
        Effect.fail(
          new UnsupportedPlatform({ os: process.platform, arch: process.arch }),
        ),
      onSome: Effect.succeed,
    });

    const tools = yield* Ref.make(yield* toolsOf(config));

    // An empty list tells the server every step, so a worker with none to
    // offer still says none but never claims (`Lanes`).
    const steps =
      config.steps.length === 0
        ? registry.ids
        : registry.ids.filter((id) => config.steps.includes(id));

    const missing = config.steps.filter(
      (id) => !registry.ids.some((each) => each === id),
    );

    if (missing.length > 0)
      yield* Effect.logWarning(
        `The config names steps this worker doesn't have, so it won't offer them: ${missing.join(", ")}`,
      );

    const state = yield* SubscriptionRef.make<State>(State.Down());

    // Some once the worker drains to restart or stops: what's installed to restart onto, when it could be read, why it's stopping, when it could tell, and what for
    const restart = yield* Ref.make<
      Option.Option<{
        readonly installed: string | undefined;
        readonly reason: Stopping | undefined;
        readonly pausedFor: string | undefined;
      }>
    >(Option.none());

    // Names this process: a link that drops and comes back says the same one, a restarted worker a new one
    const instance = [
      yield* Clock.currentTimeMillis,
      yield* Random.nextIntBetween(0, 0xfffffffe),
      yield* Random.nextIntBetween(0, 0xfffffffe),
    ]
      .map((part) => part.toString(36))
      .join("-");

    // Whether the last answered hello said sessions can be handed over
    let told = false;

    const capabilities = Effect.fnUntraced(function* (handover: boolean) {
      return {
        os,
        arch,
        runners: yield* runner.runners(),
        tools: yield* Ref.get(tools),
        steps,
        pulls: true,
        ...(handover && { handover }),
      } satisfies Capabilities;
    });

    /** The hello on one link, through to the server's answer. */
    const say = Effect.fnUntraced(function* () {
      const pending = yield* Ref.get(restart);
      const handover = yield* guard.capable;

      yield* guard.telling(handover);

      const welcome = yield* client["machines.hello"]({
        machine: identity.machine,
        protocol,
        version: identity.version,
        capabilities: yield* capabilities(handover),
        instance,
        ...(config.systemBridge !== undefined && {
          systemBridge: config.systemBridge,
        }),
        ...(Option.isSome(pending) && {
          restart: {
            ...(pending.value.installed !== undefined && {
              installed: pending.value.installed,
            }),
            ...(pending.value.reason !== undefined && {
              reason: pending.value.reason,
            }),
            ...(pending.value.pausedFor !== undefined && {
              pausedFor: pending.value.pausedFor,
            }),
          },
        }),
      }).pipe(
        Effect.retry({
          while: Predicate.isTagged("RpcClientError"),
          schedule: Schedule.spaced("1 second"),
          times: 10,
        }),
      );

      told = handover;
      yield* guard.told(handover);

      yield* SubscriptionRef.set(
        state,
        State.Connected({ placement: welcome.placement }),
      );
    });

    const refuse = (reason: string) =>
      Effect.logError(reason).pipe(
        Effect.andThen(SubscriptionRef.set(state, State.Refused({ reason }))),
      );

    const hello = say().pipe(
      Effect.catchTags({
        ProtocolMismatch: (error) =>
          refuse(
            `The server speaks protocol ${error.server} and this worker ${error.worker}, so it claims nothing until it updates`,
          ),
        WrongMachine: (error) =>
          refuse(
            `This worker's token is for ${error.login}, but it's set up as ${error.hello}, so it claims nothing`,
          ),
        Unauthorized: (error) =>
          refuse(`The server refused this worker's token: ${error.message}`),
        RpcClientError: () =>
          Effect.logError(
            "The server isn't answering the hello; redialling",
          ).pipe(Effect.andThen(link.drop)),
      }),
    );

    yield* link.ups.pipe(
      Stream.runForEach((up) =>
        hello.pipe(
          Effect.andThen(up.closed),
          Effect.raceFirst(up.closed),
          Effect.ensuring(SubscriptionRef.set(state, State.Down())),
        ),
      ),
      Effect.forkScoped,
    );

    // On the link that's up, so a failed or refused hello changes nothing
    // there; the next link says it again. True once the server has taken it.
    const sayAgain = (what: string) =>
      SubscriptionRef.get(state).pipe(
        Effect.flatMap((now) =>
          State.$is("Connected")(now)
            ? say().pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning(
                    `Couldn't tell the server ${what}: ${error._tag}`,
                  ).pipe(Effect.as(false)),
                ),
              )
            : Effect.succeed(false),
        ),
      );

    // A desktop's worker can start before its session does: it says hello
    // again once there's a display, or it'd offer no notifications until a
    // restart
    if (Option.isNone(config.tools) && !(yield* hasDisplay))
      yield* hasDisplay.pipe(
        Effect.repeat({
          until: (display) => display,
          schedule: Schedule.spaced("30 seconds"),
        }),
        Effect.andThen(findTools),
        Effect.flatMap((found) => Ref.set(tools, found)),
        Effect.andThen(sayAgain("there's a display now")),
        Effect.forkScoped,
      );

    // The plugin's guard loads with OpenCode's first use of it, and goes with
    // OpenCode's restart
    yield* guard.capable.pipe(
      Effect.flatMap((now) =>
        now === told ? Effect.void : sayAgain("what it can hand over"),
      ),
      Effect.repeat(Schedule.spaced("10 seconds")),
      Effect.forkScoped,
    );

    return Hello.of({
      state,
      steps,
      setPlacement: (placement) =>
        SubscriptionRef.update(state, (now): State =>
          State.$is("Connected")(now) ? State.Connected({ placement }) : now,
        ),
      restarting: (installed, reason, pausedFor) =>
        Ref.set(restart, Option.some({ installed, reason, pausedFor })).pipe(
          Effect.andThen(sayAgain("a restart is pending")),
        ),
    });
  }),
);
