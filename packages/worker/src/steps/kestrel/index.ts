/**
 * The `kestrel-health` step: the script check behind Kestrel's health report,
 * for when Kestrel's own alerts don't reach him. `check` reads Kestrel's
 * sources, each connected source's details and today's recordings per camera,
 * and finds the problems the thresholds define (a source not connected, a
 * clock off, storage short of free space, a recording gap). A problem already
 * reported and still open isn't a finding again; one that cleared is logged
 * once and dropped from the step's state. `act` hands the findings on and
 * records them as open. Without Kestrel's address and token there's nothing
 * to read.
 */
import { Service as Log } from "@upkeep/api/log/Service";
import {
  defineStep,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, Effect, Option, Predicate, Schema } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  type HttpClientError,
} from "effect/http";
import { WorkerConfig } from "../../runtime/Config.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { KestrelConfig, sectionKey } from "./config.ts";
import { classify, problemsOf, type Source } from "./problems.ts";

const failure = (message: string, transient: boolean) =>
  new StepFailed({ step: "kestrel-health", message, transient });

/** Transport trouble and server errors pass; a refused token or a bad request doesn't. */
const requestFailure = (
  error: HttpClientError.HttpClientError | Schema.SchemaError,
) =>
  Predicate.isTagged(error, "HttpClientError")
    ? failure(
        error.message,
        Predicate.isTagged(error.reason, "TransportError") ||
          (Predicate.isTagged(error.reason, "StatusCodeError") &&
            error.reason.response.status >= 500),
      )
    : failure(`Kestrel's answer didn't read: ${error.message}`, false);

const SourceInfo = Schema.Struct({
  id: Schema.NonEmptyString,
  connection: Schema.Struct({
    connected: Schema.Boolean,
    since: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  details: Schema.Boolean,
});

const Details = Schema.Struct({
  clock: Schema.NullOr(Schema.String),
  storage: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.String,
      ok: Schema.Boolean,
    }),
  ),
  cameras: Schema.Array(Schema.Struct({ camera: Schema.NonEmptyString })),
});

const Recordings = Schema.Array(
  Schema.Struct({ begin: Schema.String, end: Schema.String }),
);

const Open = Schema.Struct({
  source: Schema.NonEmptyString,
  camera: Schema.optionalKey(Schema.NonEmptyString),
  kind: Schema.Literals(["connection", "clock", "storage", "gap"]),
  since: Schema.String,
  detail: Schema.String,
});

const decodeOpen = Schema.decodeUnknownOption(Open);

const openPrefix = "open/";

/** The reader's wall clock as `2026-11-11T22:24:31`. */
const wallClock = (millis: number) =>
  new Date(millis - new Date(millis).getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19);

export const check = Effect.fn("kestrel-health.check")(function* (
  _input: StepInput<"kestrel-health">,
  context: StepContext,
) {
  const worker = yield* WorkerConfig;
  const runLog = yield* RunLog;
  const http = yield* HttpClient.HttpClient;
  const state = yield* StepState;
  const log = yield* Log;

  const config = yield* worker
    .section(sectionKey, KestrelConfig)
    .pipe(Effect.mapError((error) => failure(error.message, false)));

  if (config.url === undefined || config.token === undefined) {
    yield* runLog.info("There's no Kestrel server configured");

    return [];
  }

  const { token } = config;
  const base = config.url.replace(/\/+$/, "");

  const get = <S extends Schema.Constraint>(path: string, schema: S) =>
    http
      .execute(
        HttpClientRequest.get(`${base}${path}`).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.mapError(requestFailure),
      );

  const now = wallClock(yield* Clock.currentTimeMillis);
  const listed = yield* get("/api/sources", Schema.Array(SourceInfo));
  const unread = new Set<string>();

  const sources = yield* Effect.forEach(
    listed,
    (info) =>
      Effect.gen(function* () {
        const source: Source = {
          id: info.id,
          connected: info.connection.connected,
          since: info.connection.since,
          error: info.connection.error,
        };

        if (!info.connection.connected || !info.details) return source;

        const read = Effect.gen(function* () {
          const details = yield* get(
            `/api/sources/${info.id}/details`,
            Details,
          );

          const date = (details.clock ?? now).slice(0, 10);

          const cameras = yield* Effect.forEach(
            details.cameras,
            (each) =>
              get(
                `/api/cameras/${each.camera}/recordings?date=${date}`,
                Recordings,
              ).pipe(
                Effect.map((recordings) => ({
                  camera: each.camera,
                  recordings,
                })),
              ),
            { concurrency: 4 },
          );

          return {
            ...source,
            details: {
              clock: details.clock,
              storage: details.storage,
              cameras,
            },
          } satisfies Source;
        });

        return yield* read.pipe(
          Effect.catch((error) => {
            unread.add(info.id);

            return runLog
              .warn(`Couldn't read ${info.id}: ${error.message}`)
              .pipe(Effect.as(source));
          }),
        );
      }),
    { concurrency: 2 },
  );

  const current = problemsOf({ now, sources }, config);

  const open = new Map<string, typeof Open.Type>(
    (yield* state.list(openPrefix, Open)).map((entry) => [
      entry.key.slice(openPrefix.length),
      entry.value,
    ]),
  );

  const readable = new Set(
    open
      .entries()
      .flatMap(([key, problem]) => (unread.has(problem.source) ? [] : [key])),
  );

  // A source that couldn't be read keeps its problems until it can be
  const { fresh, cleared } = classify({
    current: current.filter((problem) => !unread.has(problem.source)),
    open: readable,
  });

  for (const key of cleared) {
    const gone = open.get(key);

    if (gone === undefined) continue;

    yield* runLog.info(`${gone.source}: ${gone.kind} cleared`);

    // Under hold (Try it) the check reads and says, but the log and state stay as they were
    if (context.hold) continue;

    yield* log.append({
      key: `${context.run}:kestrel-health:cleared:${key}`,
      kind: "check",
      text: `Kestrel ${gone.source}: ${gone.kind} cleared`,
      notable: false,
      level: "info",
      coordinator: context.coordinator,
    });
    yield* state.remove(`${openPrefix}${key}`);
  }

  if (fresh.length === 0) yield* runLog.info("Nothing new in Kestrel's health");

  return fresh.map((problem): Finding => ({
    key: problem.key,
    kind: problem.kind,
    summary: `${problem.source}: ${problem.detail}`,
    data: {
      source: problem.source,
      ...(problem.camera !== undefined && { camera: problem.camera }),
      kind: problem.kind,
      since: problem.since,
      detail: problem.detail,
    },
  }));
});

export const act = Effect.fn("kestrel-health.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"kestrel-health">,
  context: StepContext,
) {
  const state = yield* StepState;

  // Under hold (Try it) the findings come back but nothing is recorded as open
  if (!context.hold)
    for (const finding of findings) {
      const problem = decodeOpen(finding.data);

      if (Option.isSome(problem))
        yield* state.set(`${openPrefix}${finding.key}`, Open, problem.value);
    }

  return {
    outcome: "done",
    summary: `${findings.length} new problems in Kestrel`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "kestrel-health",
  WorkerConfig | RunLog | HttpClient.HttpClient | StepState | Log | CurrentRun
>({ id: "kestrel-health", check, act });
