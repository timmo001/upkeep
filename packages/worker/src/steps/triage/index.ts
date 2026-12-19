/**
 * The `triage` step: the script check in front of a triage fix. `check` asks
 * the triage server for its new and regressed issues carrying one of the
 * wanted labels (`worth` by default) and leaves out those already passed on,
 * unless they regressed after; `act` hands the findings (at most five, newest
 * first) to the definition's `agent` step and records each as passed on.
 * Nothing on the triage server changes: resolving an issue stays his. Without
 * the server's address and token, there's nothing to ask.
 */
import {
  defineStep,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Option, Predicate, Schema } from "effect";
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
import { sectionKey, TriageConfig } from "./config.ts";
import { defaultLabels, select, type Passed } from "./select.ts";

const failure = (message: string, transient: boolean) =>
  new StepFailed({ step: "triage", message, transient });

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
    : failure(
        `The triage server's answer didn't read: ${error.message}`,
        false,
      );

const IssueSummary = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.String,
  kind: Schema.String,
  lastSeen: Schema.Finite,
  count: Schema.Int,
  state: Schema.String,
  label: Schema.optionalKey(Schema.String),
  hosts: Schema.optionalKey(Schema.Array(Schema.String)),
});

const PassedOn = Schema.Struct({ lastSeen: Schema.Finite });

const passedPrefix = "passed/";

const states = ["new", "regressed"];

const Data = Schema.Struct({
  id: Schema.NonEmptyString,
  lastSeen: Schema.Finite,
});

const decodeData = Schema.decodeUnknownOption(Data);

export const check = Effect.fn("triage.check")(function* (
  input: StepInput<"triage">,
  _context: StepContext,
) {
  const worker = yield* WorkerConfig;
  const runLog = yield* RunLog;
  const http = yield* HttpClient.HttpClient;
  const state = yield* StepState;

  const config = yield* worker
    .section(sectionKey, TriageConfig)
    .pipe(Effect.mapError((error) => failure(error.message, false)));

  if (config.url === undefined || config.token === undefined) {
    yield* runLog.info("There's no triage server configured");

    return [];
  }

  const labels = input.labels ?? defaultLabels;
  const base = config.url.replace(/\/+$/, "");

  const query = new URLSearchParams([
    ["sort", "lastSeen"],
    ["order", "desc"],
    ["limit", "200"],
  ]);

  for (const each of states) query.append("state", each);

  for (const each of labels) query.append("label", each);

  const issues = yield* http
    .execute(
      HttpClientRequest.get(`${base}/api/issues?${query}`).pipe(
        HttpClientRequest.bearerToken(config.token),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Array(IssueSummary)),
      ),
      Effect.mapError(requestFailure),
    );

  const passed = new Map<string, Passed>(
    (yield* state.list(passedPrefix, PassedOn)).map((entry) => [
      entry.key.slice(passedPrefix.length),
      entry.value,
    ]),
  );

  const chosen = select({ issues, labels, passed });

  if (chosen.length === 0) yield* runLog.info("No triage issue is new to us");

  return chosen.map((issue): Finding => ({
    key: `triage:${issue.id}:${issue.lastSeen}`,
    kind: issue.state,
    summary: `${issue.title} (${issue.state}, ${issue.count} events)`,
    data: {
      id: issue.id,
      title: issue.title,
      kind: issue.kind,
      hosts: [...(issue.hosts ?? [])],
      count: issue.count,
      lastSeen: issue.lastSeen,
      url: `${base}/issues/${issue.id}`,
    },
  }));
});

export const act = Effect.fn("triage.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"triage">,
  context: StepContext,
) {
  const state = yield* StepState;

  // Under hold (Try it) the findings come back but nothing is marked passed on
  if (!context.hold)
    for (const finding of findings) {
      const data = decodeData(finding.data);

      if (Option.isSome(data))
        yield* state.set(`${passedPrefix}${data.value.id}`, PassedOn, {
          lastSeen: data.value.lastSeen,
        });
    }

  return {
    outcome: "done",
    summary: `${findings.length} triage issues for the agent`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "triage",
  WorkerConfig | RunLog | HttpClient.HttpClient | StepState | CurrentRun
>({ id: "triage", check, act });
