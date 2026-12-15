/**
 * Workers that run headless: OpenCode sessions on this machine's OpenCode
 * service, driven through `opencode api` as the jobs' agents are. A prompt is
 * queued and returns at once, unlike `opencode run`, which waits for the turn
 * to end. Each session carries metadata marking it as an Upkeep worker, which
 * is how they're listed.
 */
import { homedir } from "node:os";
import { Channel } from "@upkeep/api";
import {
  Cause,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CommandFailed, run } from "../Command";
import { reason } from "../Failure";
import { createSession, lastWords, type Model } from "../jobs/agent";
import * as Settings from "../settings";
import { WorkerFailed, type WorkerState } from "./Panes";

/** What marks a session as a worker Upkeep started. */
const metadata = { upkeep: { worker: true } } as const;

const Marked = Schema.Struct({
  upkeep: Schema.Struct({ worker: Schema.Literal(true) }),
});

export const isMarked = Schema.is(Marked);

const decodePlacement = Schema.decodeUnknownOption(Channel.PlacementMetadata);

const Info = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  location: Schema.Struct({ directory: Schema.String }),
  time: Schema.Struct({ archived: Schema.optionalKey(Schema.Finite) }),
  metadata: Schema.optionalKey(Schema.Unknown),
});

type Info = typeof Info.Type;

const One = Schema.fromJsonString(Schema.Struct({ data: Info }));

const Many = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Info) }));

const Active = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Record(Schema.String, Schema.Unknown) }),
);

/** A list of open questions or pending permission requests; only the count matters. */
const Forms = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Array(Schema.Unknown) }),
);

/** How many of the newest sessions are looked through for workers. */
const listLimit = 200;

/** A headless worker as OpenCode has it. */
export interface HeadlessWorker {
  readonly session: string;
  readonly directory: string | null;
  readonly title: string | null;
  readonly state: WorkerState;
  /** Whether Upkeep started it, which marks the session's metadata. */
  readonly marked: boolean;
  /** Whether it's a coordinator's own session, which is never a worker. */
  readonly coordinator: boolean;
}

/**
 * A session's state: gone once archived, blocked while a question or
 * permission waits for an answer, working while its agent runs, else idle.
 */
export const stateOf = (session: {
  readonly archived: boolean;
  readonly active: boolean;
  readonly waiting: boolean;
}): WorkerState =>
  session.archived
    ? "gone"
    : session.waiting
      ? "blocked"
      : session.active
        ? "working"
        : "idle";

const gone = (session: string): HeadlessWorker => ({
  session,
  directory: null,
  title: null,
  state: "gone",
  marked: false,
  coordinator: false,
});

/** Fail with what it was doing and why, in words an agent can act on. */
const failing =
  (doing: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (error) =>
          new WorkerFailed({
            message: `Couldn't ${doing}: ${reason(Cause.fail(error))}`,
          }),
      ),
    );

/** Succeed with `fallback` when OpenCode has no such session. */
const unlessMissing =
  <B>(fallback: B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error) =>
          error instanceof CommandFailed &&
          error.output.includes("SessionNotFoundError"),
        () => Effect.succeed(fallback),
      ),
    );

export class Headless extends Context.Service<
  Headless,
  {
    /** Create a session in `directory` and queue its first prompt. */
    readonly start: (input: {
      readonly directory: string;
      readonly prompt: string;
      readonly title: string;
      readonly model: Model | null;
    }) => Effect.Effect<HeadlessWorker, WorkerFailed>;
    /** The workers Upkeep started that aren't archived. */
    readonly list: () => Effect.Effect<
      ReadonlyArray<HeadlessWorker>,
      WorkerFailed
    >;
    /** One worker; `gone` when OpenCode doesn't have it. */
    readonly get: (
      session: string,
    ) => Effect.Effect<HeadlessWorker, WorkerFailed>;
    /** The last `lines` lines of what it said last, empty before it's said anything. */
    readonly read: (
      session: string,
      lines: number,
    ) => Effect.Effect<string, WorkerFailed>;
    /** Queue a message, starting its agent when it's idle. */
    readonly send: (
      session: string,
      text: string,
    ) => Effect.Effect<void, WorkerFailed>;
    /** Interrupt its turn and archive it. */
    readonly stop: (session: string) => Effect.Effect<void, WorkerFailed>;
    /**
     * Where a session on this service runs and where its workers start, from
     * its metadata, or null when it has none, such as one made before orders.
     */
    readonly placement: (
      session: string,
    ) => Effect.Effect<Channel.Placement | null, WorkerFailed>;
    /** The ids of every session on the service whose agent is running a turn. */
    readonly running: () => Effect.Effect<ReadonlyArray<string>, WorkerFailed>;
    /**
     * Restart the OpenCode service a few seconds from now, from a transient
     * systemd unit so the restart outlives the caller, whose own session it
     * stops.
     */
    readonly restartSoon: () => Effect.Effect<void, WorkerFailed>;
  }
>()("@upkeep/worker/workers/Headless") {
  static readonly layer = Layer.effect(
    Headless,
    Effect.gen(function* () {
      const context = yield* Effect.context<
        FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
      >();

      const home = { cwd: homedir(), trusted: "" };

      const opencode = Settings.load().pipe(
        Effect.map((settings) => settings.heal?.opencode ?? "opencode2"),
        failing("read Upkeep's settings"),
      );

      const api = Effect.fnUntraced(function* (
        method: "get" | "post" | "patch",
        path: string,
        data?: { readonly text: string } | { readonly archived: boolean },
      ) {
        return yield* run(
          yield* opencode,
          [
            "api",
            method,
            path,
            ...(data === undefined ? [] : ["--data", JSON.stringify(data)]),
          ],
          home,
        );
      });

      const decode =
        <A>(schema: Schema.Decoder<A>) =>
        (text: string) =>
          Schema.decodeUnknownEffect(schema)(text);

      const activeSessions = api("get", "/api/session/active").pipe(
        Effect.flatMap(decode(Active)),
        Effect.map(({ data }) => new Set(Object.keys(data))),
      );

      // An open question or a pending permission prompt both wait on the
      // person. A read that fails, such as for a session whose directory was
      // removed, counts as nothing waiting, so one session never fails a list
      const pending = (path: string) =>
        api("get", path).pipe(
          Effect.flatMap(decode(Forms)),
          Effect.map(({ data }) => data.length),
          Effect.orElseSucceed(() => 0),
        );

      const waiting = (session: string) =>
        Effect.all(
          [
            pending(`/api/session/${session}/form`),
            pending(`/api/session/${session}/permission`),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([questions, permissions]) => questions + permissions > 0),
        );

      const workerOf = Effect.fnUntraced(function* (
        info: Info,
        active: ReadonlySet<string>,
      ) {
        const archived = info.time.archived !== undefined;

        return {
          session: info.id,
          directory: info.location.directory,
          title: info.title ?? null,
          marked: isMarked(info.metadata),
          coordinator:
            info.agent === "coordinator" &&
            (info.parentID === undefined || info.parentID === null),
          state: stateOf({
            archived,
            active: active.has(info.id),
            waiting: archived ? false : yield* waiting(info.id),
          }),
        } satisfies HeadlessWorker;
      });

      const get = (session: string) =>
        api("get", `/api/session/${session}`).pipe(
          Effect.flatMap(decode(One)),
          Effect.flatMap(({ data }) =>
            Effect.flatMap(activeSessions, (active) => workerOf(data, active)),
          ),
          unlessMissing(gone(session)),
          failing(`read session ${session}`),
          Effect.provideContext(context),
        );

      const send = (session: string, text: string) =>
        api("post", `/api/session/${session}/prompt`, { text }).pipe(
          Effect.asVoid,
          failing(`send session ${session} its prompt`),
          Effect.provideContext(context),
        );

      return Headless.of({
        start: Effect.fn("Headless.start")(function* (input) {
          const options = { cwd: input.directory, trusted: "" };

          const session = yield* createSession(
            yield* opencode,
            input.model,
            options,
            { title: input.title, metadata },
          ).pipe(
            failing("create an OpenCode session"),
            Effect.provideContext(context),
          );

          yield* send(session, input.prompt);

          return {
            session,
            directory: input.directory,
            title: input.title,
            state: "working",
            marked: true,
            coordinator: false,
          } satisfies HeadlessWorker;
        }, Effect.provideContext(context)),
        list: () =>
          Effect.gen(function* () {
            const { data } = yield* api(
              "get",
              `/api/session?limit=${listLimit}&archived=false`,
            ).pipe(Effect.flatMap(decode(Many)));

            const active = yield* activeSessions;

            return yield* Effect.forEach(
              data.filter((info) => isMarked(info.metadata)),
              (info) => workerOf(info, active),
              { concurrency: 4 },
            );
          }).pipe(
            failing("list OpenCode's sessions"),
            Effect.provideContext(context),
          ),
        get,
        read: (session, lines) =>
          Effect.gen(function* () {
            const said = yield* lastWords(yield* opencode, session, home, null);

            return said === null
              ? ""
              : said.split("\n").slice(-lines).join("\n");
          }).pipe(
            failing(`read session ${session}`),
            Effect.provideContext(context),
          ),
        send,
        placement: (session) =>
          api("get", `/api/session/${session}`).pipe(
            Effect.flatMap(decode(One)),
            Effect.map(({ data }) =>
              Option.getOrNull(
                Option.map(decodePlacement(data.metadata), Channel.placementOf),
              ),
            ),
            unlessMissing(null),
            failing(`read session ${session}`),
            Effect.provideContext(context),
          ),
        running: () =>
          Effect.map(activeSessions, (active) => [...active]).pipe(
            failing("list OpenCode's running sessions"),
            Effect.provideContext(context),
          ),
        restartSoon: () =>
          Effect.gen(function* () {
            yield* run(
              "systemd-run",
              [
                "--user",
                "--collect",
                "--quiet",
                "--on-active=3s",
                `--setenv=PATH=${process.env.PATH ?? ""}`,
                yield* opencode,
                "service",
                "restart",
              ],
              home,
            );
          }).pipe(
            failing("schedule the OpenCode service's restart"),
            Effect.provideContext(context),
          ),
        stop: (session) =>
          Effect.gen(function* () {
            yield* api("post", `/api/session/${session}/interrupt`);
            yield* api("patch", `/api/session/${session}`, { archived: true });
          }).pipe(
            Effect.asVoid,
            unlessMissing(undefined),
            failing(`stop session ${session}`),
            Effect.provideContext(context),
          ),
      });
    }),
  );
}
