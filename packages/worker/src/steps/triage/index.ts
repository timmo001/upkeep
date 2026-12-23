/**
 * The `triage` step: the script check in front of a triage fix, in two modes.
 *
 * Polling (a schedule, by hand, Try it): `check` asks the triage server for
 * its new, regressed and ongoing issues and picks those worth a fix (a hand
 * label or Triage's own worth score; see `select.ts`), leaving out those
 * already passed on unless they regressed after, and those whose fix is being
 * worked or held. Issues of one cause (same program, same message once its
 * ids, ports and numbers are normalised) are one pick, the newest, carrying
 * the others, and a cause with a fix open is skipped. Each is placed (the
 * repository its unit is named after, else the Upkeep machine its Triage host
 * is, else a topic of the host's name, then host issues) and routed through
 * `Coordinators.route`, and `act`
 * emits one `triage.found` event per issue, which fires the definition again
 * as a run of that issue's coordinator. Under `hold` (Try it) nothing is
 * emitted or kept: the run log says where each would go.
 *
 * Fired by `triage.found`: `check` reads the issue from the event, `act`
 * remembers this run as its fix and hands it to the definition's `agent`
 * step.
 *
 * Nothing on the triage server changes: resolving an issue stays his. Without
 * the server's address and token, there's nothing to ask.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { MachineId, RepoSlug } from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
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
import { Tracked } from "../../runtime/Tracked.ts";
import { sectionKey, TriageConfig } from "./config.ts";
import { placeOf, hostTopic } from "./owner.ts";
import { defaultLabels, groupOf, select, type Passed } from "./select.ts";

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
  fingerprint: Schema.String,
  title: Schema.String,
  kind: Schema.String,
  lastSeen: Schema.Finite,
  count: Schema.Int,
  state: Schema.String,
  worth: Schema.optionalKey(Schema.Finite),
  label: Schema.optionalKey(Schema.String),
  hosts: Schema.optionalKey(Schema.Array(Schema.String)),
});

const PassedOn = Schema.Struct({ lastSeen: Schema.Finite });

const Sweep = Schema.Struct({ at: Schema.Finite });

const Fix = Schema.Struct({
  run: Schema.NonEmptyString,
  /** The cause the fix is for, as `groupOf` keys it; fixes kept before groups lack it. */
  group: Schema.optionalKey(Schema.String),
});

/** An issue the fix of another stands for. */
const Also = Schema.Struct({
  id: Schema.NonEmptyString,
  lastSeen: Schema.Finite,
});

/** What a finding carries: the issue, and where it was sent. */
const IssueData = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  hosts: Schema.Array(Schema.String),
  count: Schema.Int,
  lastSeen: Schema.Finite,
  worth: Schema.optionalKey(Schema.Finite),
  url: Schema.String,
  coordinator: Schema.NonEmptyString,
  /** The cause it shares with the issues in `also`. */
  group: Schema.optionalKey(Schema.String),
  /** The other issues of its cause, which the same fix settles. */
  also: Schema.optionalKey(Schema.Array(Also)),
});

type IssueData = typeof IssueData.Type;

/** What Runs routes a run by when the event has no repository. */
const Route = Schema.Struct({
  machine: Schema.optionalKey(MachineId),
  topic: Schema.NonEmptyString,
});

/** What a finding of the polling check carries: the issue, and what its run is routed by. */
const Found = Schema.Struct({ ...IssueData.fields, route: Route });

/** What `triage.found` carries: the issue, and its route. */
const Sent = Schema.Struct({ issue: IssueData, route: Route });

const decodeSent = Schema.decodeUnknownOption(Sent);
const decodeFound = Schema.decodeUnknownOption(Found);
const decodeIssue = Schema.decodeUnknownOption(IssueData);

const passedPrefix = "passed/";
const fixPrefix = "fix/";
const sweepKey = "sweep";
const day = 24 * 60 * 60 * 1000;

const states = ["new", "regressed", "ongoing"];

const decodeMachine = Schema.decodeUnknownOption(MachineId);

const findingOf = (
  data: IssueData & { readonly route?: typeof Route.Type },
  repo: RepoSlug | undefined,
): Finding => ({
  key: `triage:${data.id}:${data.lastSeen}`,
  kind: data.state,
  summary: `${data.title} (${data.state}, ${data.count} events)${
    data.also === undefined || data.also.length === 0
      ? ""
      : `; the same cause as ${data.also.map((each) => each.id).join(", ")}, which this fix settles too`
  }`,
  ...(repo !== undefined && { repo }),
  data,
});

/** The issues whose fix is being worked (a run of ours still open) or is held (an open item about that run), and the causes they are for. */
const openFixes = Effect.fn("triage.openFixes")(function* (
  automation: StepContext["automation"],
  issues: ReadonlyArray<{
    readonly id: string;
    readonly fingerprint: string;
  }>,
) {
  const state = yield* StepState;
  const fixes = yield* state.list(fixPrefix, Fix);
  const open = { ids: new Set<string>(), groups: new Set<string>() };

  if (fixes.length === 0) return open;

  const running = new Set(
    (yield* (yield* Runs).list({ automation })).map((run) => String(run.id)),
  );

  const waiting = new Set(
    (yield* (yield* Held).list({ states: ["open"], area: "all" })).flatMap(
      (item) => (item.about.run === undefined ? [] : [String(item.about.run)]),
    ),
  );

  for (const fix of fixes) {
    const id = fix.key.slice(fixPrefix.length);

    if (running.has(fix.value.run) || waiting.has(fix.value.run)) {
      open.ids.add(id);

      const fingerprint = issues.find((each) => each.id === id)?.fingerprint;

      const group =
        fix.value.group ??
        (fingerprint === undefined ? undefined : groupOf(fingerprint));

      if (group !== undefined) open.groups.add(group);
    } else yield* state.remove(fix.key);
  }

  return open;
});

export const check = Effect.fn("triage.check")(function* (
  input: StepInput<"triage">,
  context: StepContext,
) {
  const sent = decodeSent(context.bindings.payload);

  if (Option.isSome(sent))
    return [findingOf(sent.value.issue, context.bindings.repo)];

  const worker = yield* WorkerConfig;
  const runLog = yield* RunLog;
  const http = yield* HttpClient.HttpClient;
  const state = yield* StepState;
  const tracked = yield* Tracked;
  const coordinators = yield* Coordinators;
  const machines = yield* Machines;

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

  const now = yield* Clock.currentTimeMillis;
  const lastSweep = yield* state.get(sweepKey, Sweep);
  const sweep = Option.isNone(lastSweep) || now - lastSweep.value.at >= day;

  const open = yield* openFixes(context.automation, issues);

  const chosen = select({
    issues,
    labels,
    passed,
    open: open.ids,
    openGroups: open.groups,
    sweep,
  });

  if (!context.hold && sweep) yield* state.set(sweepKey, Sweep, { at: now });

  if (chosen.length === 0) yield* runLog.info("No triage issue is new to us");

  const followed = [
    ...new Set([
      ...(yield* tracked.known()),
      ...(yield* coordinators.list()).flatMap((each) =>
        each.state === "active" ? each.remit.repos : [],
      ),
    ]),
  ];

  const machineIds = (yield* machines.list()).map((each) => String(each.id));

  const found: Array<Finding> = [];

  for (const issue of chosen) {
    const placed = placeOf({
      fingerprint: issue.fingerprint,
      hosts: issue.hosts ?? [],
      tracked: followed,
      machines: machineIds,
      ...(config.hosts !== undefined && { aliases: config.hosts }),
    });

    const machine =
      placed.machine === undefined
        ? Option.none()
        : decodeMachine(placed.machine);

    const routedBy = (topic: string) =>
      coordinators.route({
        ...(placed.repo !== undefined && { repo: placed.repo }),
        ...(Option.isSome(machine) && { machine: machine.value }),
        topic,
      });

    // A topic of the host's own first, then host issues, while nothing holds it
    let topic = placed.topics[0] ?? hostTopic;
    let routed = yield* routedBy(topic);

    for (const next of placed.topics.slice(1)) {
      if (routed.by !== "general") break;

      topic = next;
      routed = yield* routedBy(next);
    }

    const route = {
      ...(Option.isSome(machine) && { machine: machine.value }),
      topic,
    };

    found.push(
      findingOf(
        {
          id: issue.id,
          title: issue.title,
          kind: issue.kind,
          state: issue.state,
          hosts: [...(issue.hosts ?? [])],
          count: issue.count,
          lastSeen: issue.lastSeen,
          ...(issue.worth !== undefined && { worth: issue.worth }),
          url: `${base}/issues/${issue.id}`,
          coordinator: routed.coordinator,
          group: issue.group,
          also: issue.also.map((each) => ({
            id: each.id,
            lastSeen: each.lastSeen,
          })),
          route,
        },
        placed.repo,
      ),
    );
  }

  return found;
});

/** Polling mode: one `triage.found` event per finding, each marked passed on once something took it. */
const send = Effect.fn("triage.send")(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const runs = yield* Runs;
  const runLog = yield* RunLog;
  const state = yield* StepState;

  const sent: Array<string> = [];

  for (const finding of findings) {
    const found = decodeFound(finding.data);

    if (Option.isNone(found)) continue;

    const { route, ...issue } = found.value;
    const { id, title, coordinator, lastSeen } = issue;

    if (context.hold) {
      yield* runLog.info(`Would send ${title} (${id}) to ${coordinator}`);
      sent.push(`${title} to ${coordinator}`);
      continue;
    }

    const queued = yield* runs.emit({
      event: "triage.found",
      ...(finding.repo !== undefined && { repo: finding.repo }),
      payload: { issue, route },
    });

    if (queued.every((each) => Predicate.isTagged(each.decision, "Refused"))) {
      yield* runLog.warn(
        `Nothing took ${title} (${id}): no automation fires on triage.found, or its gate refused`,
      );
      continue;
    }

    yield* state.set(`${passedPrefix}${id}`, PassedOn, { lastSeen });

    // The issues of its cause the one fix settles aren't sent on again
    for (const other of issue.also ?? [])
      yield* state.set(`${passedPrefix}${other.id}`, PassedOn, {
        lastSeen: other.lastSeen,
      });

    yield* runLog.info(
      `Sent ${title} (${id}) to ${coordinator}${
        issue.also === undefined || issue.also.length === 0
          ? ""
          : `, with ${issue.also.length} more of its cause`
      }`,
    );
    sent.push(`${title} to ${coordinator}`);
  }

  return sent;
});

export const act = Effect.fn("triage.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"triage">,
  context: StepContext,
) {
  if (Option.isSome(decodeSent(context.bindings.payload))) {
    const state = yield* StepState;

    if (!context.hold)
      for (const finding of findings) {
        const data = decodeIssue(finding.data);

        if (Option.isSome(data))
          yield* state.set(`${fixPrefix}${data.value.id}`, Fix, {
            run: context.run,
            ...(data.value.group !== undefined && { group: data.value.group }),
          });
      }

    return {
      outcome: "done",
      summary: `${findings.length} triage issue for the agent`,
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;
  }

  const sent = yield* send(findings, context);

  return {
    outcome: "done",
    summary:
      sent.length === 0
        ? "No triage issue was sent on"
        : `${context.hold ? "Would send" : "Sent"} ${sent.join("; ")}`,
    findings: [],
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "triage",
  | WorkerConfig
  | RunLog
  | HttpClient.HttpClient
  | StepState
  | CurrentRun
  | Tracked
  | Coordinators
  | Machines
  | Runs
  | Held
>({ id: "triage", check, act });
