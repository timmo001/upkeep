/**
 * The `model-check` step: a daily script, with an agent only on a flag, plus
 * a monthly pass. It reads the models named by the profiles, the
 * automations' roles and the inventory's files, and the models OpenCode
 * serves on this machine, and flags a model in use that isn't served, a
 * catalogue entry for one that's gone, a place that contradicts its role's
 * profile, two places doing one job on different models, and a new served
 * model in a role's family (a candidate, and ready two weeks after first
 * sight). A contradiction with his profiles is held at once as a decision;
 * the rest go to the definition's research agent, which never picks a model.
 * No model picks another.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  defineStep,
  Output,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, Effect, Option, Predicate, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { Checkouts } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { fileAtHead, mirrorOf } from "../drift/repos.ts";
import { ModelCheckConfig, sectionKey } from "./config.ts";
import {
  candidates,
  type Flag,
  type Known,
  monthlyDue,
  monthOf,
  type Place,
  placeFlags,
  type Profiles,
} from "./flags.ts";
import { placesOf } from "./inventory.ts";

const failed = (message: string, transient: boolean) =>
  new StepFailed({ step: "model-check", message, transient });

const KnownState = Schema.Record(
  Schema.String,
  Schema.Struct({
    firstSeen: Schema.Number,
    ready: Schema.optionalKey(Schema.Boolean),
  }),
);

const knownKey = "candidates";

const monthlyKey = "monthly";

/** What a flag's finding carries: enough for `act` to hold it or move a cursor. */
const FlagData = Schema.Struct({
  place: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  profile: Schema.optionalKey(Schema.String),
  places: Schema.optionalKey(Schema.Array(Schema.String)),
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  firstSeen: Schema.optionalKey(Schema.Number),
  month: Schema.optionalKey(Schema.String),
});

type FlagData = typeof FlagData.Type;

const encodeData = Schema.encodeSync(FlagData);
const decodeData = Schema.decodeUnknownOption(FlagData);

const finding = (
  key: string,
  kind: string,
  summary: string,
  data: FlagData,
  repo?: RepoSlug,
): Finding => ({
  key: `model-check:${key}`,
  kind,
  summary,
  data: encodeData(data),
  ...(repo !== undefined && { repo }),
});

const ofFlag = (flag: Flag, repo: Place["repo"]): Finding => {
  switch (flag.kind) {
    case "unserved":
      return finding(
        `unserved:${flag.place}`,
        "unserved",
        `${flag.place} uses ${flag.model}, which isn't served`,
        { place: flag.place, model: flag.model },
      );
    case "gone":
      return finding(
        `gone:${flag.place}`,
        "gone",
        `${flag.place} lists ${flag.model}, which is gone`,
        { place: flag.place, model: flag.model },
      );
    case "contradiction":
      return finding(
        `contradiction:${flag.place}`,
        "contradiction",
        `${flag.place} is on ${flag.model}, but the ${flag.role} profile is ${flag.profile}`,
        {
          place: flag.place,
          model: flag.model,
          role: flag.role,
          profile: flag.profile,
        },
        repo,
      );
    case "split":
      return finding(
        `split:${flag.role}`,
        "split",
        `${flag.role} work is on ${flag.models.join(" and ")} in ${flag.places.length} places`,
        { role: flag.role, places: flag.places, models: flag.models },
      );
  }
};

const readPlaces = Effect.fn("model-check.places")(function* (
  profiles: Profiles,
  coordinators: Readonly<Record<string, string>>,
) {
  const worker = yield* WorkerConfig;
  const log = yield* RunLog;
  const automations = yield* Automations;

  const settings = yield* worker
    .section(sectionKey, ModelCheckConfig)
    .pipe(Effect.mapError((error) => failed(error.message, false)));

  const places: Array<Place> = [
    ...Object.entries(profiles).map(([role, model]): Place => ({
      place: `profile:${role}`,
      model,
    })),
    ...Object.entries(coordinators).map(([coordinator, model]): Place => ({
      place: `profile:coordinator:${coordinator}`,
      model,
    })),
  ];

  for (const automation of yield* automations.list({}))
    for (const step of automation.definition.steps)
      if (Predicate.isTagged(step, "agent"))
        places.push({
          place: `automation:${automation.definition.id}:${step.role}`,
          model: profiles[step.role],
          role: step.role,
        });

  for (const entry of settings.inventory) {
    const read = yield* Effect.gen(function* () {
      const mirror = yield* mirrorOf(entry.repo);

      return yield* fileAtHead(mirror, entry.path);
    }).pipe(
      Effect.catchTag("RepoProblem", (problem) =>
        log
          .warn(`${entry.repo}:${entry.path}: ${problem.message}`)
          .pipe(Effect.as(Option.none<string>())),
      ),
      // Drift's helpers name drift as the failing step; this one is model-check
      Effect.mapError((error) => failed(error.message, error.transient)),
    );

    if (Option.isNone(read)) {
      yield* log.warn(`${entry.repo} has no ${entry.path} to read models from`);
      continue;
    }

    const parsed = placesOf(entry.kind, read.value, {
      repo: entry.repo,
      path: entry.path,
      role: entry.role,
    });

    if (Result.isFailure(parsed))
      yield* log.warn(`${entry.repo}:${entry.path} ${parsed.failure}`);
    else places.push(...parsed.success);
  }

  return places;
});

export const check = Effect.fn("model-check.check")(function* (
  _input: StepInput<"model-check">,
  context: StepContext,
) {
  const state = yield* StepState;
  const infra = yield* Infra;
  const opencode = yield* OpenCode;
  const now = yield* Clock.currentTimeMillis;

  const served = new Set(
    yield* opencode
      .models()
      .pipe(
        Effect.mapError((error) =>
          failed(
            `Couldn't read the models OpenCode serves: ${error.message}`,
            Predicate.isTagged(error, "OpenCodeUnavailable"),
          ),
        ),
      ),
  );

  const profiles = yield* infra.profiles();

  // Stage A keeps what it checks as it was: each role's first model, and the first of a coordinator's own override
  const roles: Profiles = {
    coordinator: profiles.roles.coordinator[0],
    researcher: profiles.roles.researcher[0],
    investigator: profiles.roles.investigator[0],
    builder: profiles.roles.builder[0],
    reviewer: profiles.roles.reviewer[0],
    quick: profiles.roles.quick[0],
  };

  const overrides = Object.fromEntries(
    Object.entries(profiles.coordinators).flatMap(([id, set]) => {
      const first = set.coordinator?.[0];

      return first === undefined ? [] : [[id, first] as const];
    }),
  );

  const places = yield* readPlaces(roles, overrides);

  const findings: Array<Finding> = placeFlags(places, served, roles).map(
    (flag) =>
      ofFlag(flag, flag.kind === "contradiction" ? flag.repo : undefined),
  );

  const known = yield* state.get(knownKey, KnownState);

  const found = candidates({
    served,
    profiles: roles,
    known: Option.getOrUndefined(known),
    now,
  });

  if (Option.isNone(known) && !context.hold)
    yield* state.set(knownKey, KnownState, found.next);

  for (const model of found.fresh)
    findings.push(
      finding(
        `candidate:${model}`,
        "candidate",
        `${model} is newly served in a role's family`,
        { model, firstSeen: now },
      ),
    );

  for (const model of found.ready)
    findings.push(
      finding(
        `candidate-ready:${model}`,
        "candidate-ready",
        `${model} has been served for two weeks and is ready for a look`,
        { model },
      ),
    );

  const last = yield* state.get(monthlyKey, Schema.String);

  if (monthlyDue(Option.getOrUndefined(last), now))
    findings.push(
      finding(
        `monthly:${monthOf(now)}`,
        "monthly",
        `The monthly models review for ${monthOf(now)}`,
        { month: monthOf(now) },
      ),
    );

  return findings;
});

export const act = Effect.fn("model-check.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"model-check">,
  context: StepContext,
) {
  const held = yield* Held;
  const state = yield* StepState;
  const log = yield* RunLog;
  const now = yield* Clock.currentTimeMillis;

  const passed: Array<Finding> = [];
  const outputs: Array<Output> = [];

  let known: Known = Option.getOrElse(
    yield* state.get(knownKey, KnownState),
    (): Known => ({}),
  );

  let touched = false;
  let marked: string | undefined;

  for (const each of findings) {
    const data = decodeData(each.data);

    if (Option.isNone(data))
      return yield* failed(`Couldn't read the finding ${each.key}`, false);

    const { place, model, profile } = data.value;

    if (
      each.kind === "contradiction" &&
      place !== undefined &&
      profile !== undefined
    ) {
      const title = `${place} is on ${model ?? "another model"}, not ${profile}`;
      const summary = each.summary;

      const item = yield* held.hold({
        key: `${context.run}:model-check:${place}`,
        kind: "decision",
        coordinator: context.coordinator,
        title,
        summary,
        recommendation: `Put ${place} back on ${profile}`,
        choices: [
          { id: "revert", label: `Put it back on ${profile}` },
          { id: "keep", label: `Keep ${model ?? "it as it is"}` },
        ],
        about: {
          run: context.run,
          subject: `model-check:${place}`,
          ...(each.repo !== undefined && { repo: each.repo }),
        },
      });

      outputs.push(Output.cases.Held.make({ held: item.id, title, summary }));
      continue;
    }

    passed.push(each);

    if (each.kind === "candidate" && model !== undefined) {
      known = { ...known, [model]: { firstSeen: data.value.firstSeen ?? now } };
      touched = true;
    } else if (each.kind === "candidate-ready" && model !== undefined) {
      known = {
        ...known,
        [model]: { firstSeen: known[model]?.firstSeen ?? now, ready: true },
      };
      touched = true;
    } else if (each.kind === "monthly") marked = data.value.month;
  }

  if (!context.hold) {
    if (touched) yield* state.set(knownKey, KnownState, known);

    if (marked !== undefined)
      yield* state.set(monthlyKey, Schema.String, marked);
  }

  if (outputs.length > 0)
    yield* log.info(`Held ${outputs.length} contradictions with the profiles`);

  if (outputs.length === 0 && passed.length === 0)
    return {
      outcome: "nothing",
      summary: "Nothing to check",
      findings: [],
      outputs,
      agent: false,
    } satisfies StepOutcome;

  return {
    outcome: outputs.length > 0 ? "held" : "done",
    summary: [
      outputs.length > 0 ? `Held ${outputs.length} for you` : undefined,
      passed.length > 0
        ? `${passed.length} flags for the research agent`
        : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(", "),
    findings: passed,
    outputs,
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "model-check",
  | Automations
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | CurrentRun
  | Held
  | Infra
  | OpenCode
  | RunLog
  | StepState
  | WorkerConfig
>({ id: "model-check", check, act });
