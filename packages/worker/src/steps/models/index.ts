/**
 * The `model-check` step: a daily script, with an agent only on a flag, plus
 * a monthly pass. It reads the models the profiles name (and the inventory's
 * files, when a worker config lists any), and the models OpenCode serves on
 * this machine, and flags a model in use that isn't served or is retired, a
 * catalogue entry for one that's gone, a place that contradicts its role's
 * profile, two places doing one job on different models, and a new served
 * model in a role's family (a candidate, and ready two weeks after first
 * sight). A model in the profiles that's retired or no longer served, and a
 * contradiction with the profiles, are held at once as decisions; the rest go
 * to the definition's research agent, which never picks a model.
 *
 * It also keeps the recommendations record the dashboard shows under Settings
 * > Models: weekly it reads LiveBench 2.0, FrontierCode and Arena's agent and
 * web development leaderboards (by hand and on Try it, at once), daily it reads
 * context sizes and retirements from OpenCode's model list, and it files the
 * rankings under the wiki's Model choices page when the numbers change. The
 * record never changes a list: applying a recommendation is the user's. No
 * model picks another.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { WikiPath } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  Recommendations,
  type Source,
} from "@upkeep/api/infra/Recommendations";
import { Service as Infra } from "@upkeep/api/infra/Service";
import type {
  Profiles as ProfileMap,
  RoleModels,
} from "@upkeep/api/infra/Schema";
import type { Role } from "@upkeep/api/sessions/Schema";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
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
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { HttpClient } from "effect/http";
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
  modelOf,
  monthlyDue,
  monthOf,
  type Place,
  placeFlags,
  type Profiles,
} from "./flags.ts";
import { placesOf } from "./inventory.ts";
import { signature, wikiEntry } from "./page.ts";
import { recommend, type Served } from "./recommend.ts";
import { Rankings, type Board } from "./rankings.ts";
import {
  arenaUrl,
  frontierCodeUrl,
  livebenchUrl,
  readArena,
  readFrontierCode,
  readLivebench,
  type Read,
} from "./sources.ts";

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

const rankingsKey = "rankings";

const week = 7 * 24 * 60 * 60 * 1000;

const modelChoices = Schema.decodeSync(WikiPath)("sources/model-choices");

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

const encodeRecommendations = Schema.encodeSync(Recommendations);
const decodeRecommendations = Schema.decodeUnknownOption(Recommendations);

const recommendationsKind = "recommendations";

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
    case "retired":
      return finding(
        `retired:${flag.place}`,
        "retired",
        `${flag.place} uses ${flag.model}, which is retired`,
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

/** One place per model in a list: the first on the list's own name, the rest numbered. */
const listPlaces = (name: string, models: ReadonlyArray<string>) =>
  models.map((model, index): Place => ({
    place: index === 0 ? name : `${name}:${index + 1}`,
    model,
  }));

const overridePlaces = (prefix: string, set: RoleModels) =>
  Object.entries(set).flatMap(([role, models]) =>
    models === undefined ? [] : listPlaces(`profile:${prefix}.${role}`, models),
  );

/** The places the profiles name, and any files the worker's config lists. */
const readPlaces = Effect.fn("model-check.places")(function* (
  profiles: ProfileMap,
) {
  const worker = yield* WorkerConfig;
  const log = yield* RunLog;

  const settings = yield* worker
    .section(sectionKey, ModelCheckConfig)
    .pipe(Effect.mapError((error) => failed(error.message, false)));

  const places: Array<Place> = [
    ...Object.entries(profiles.roles).flatMap(([role, models]) =>
      listPlaces(`profile:${role}`, models),
    ),
    ...Object.entries(profiles.coordinators).flatMap(([id, set]) =>
      overridePlaces(`coordinators.${id}`, set),
    ),
    ...Object.entries(profiles.repos).flatMap(([slug, set]) =>
      overridePlaces(`repos.${slug}`, set),
    ),
  ];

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

/** Every model in a role's lists, the global one and each override's, with no variant. */
const listsOf = (
  profiles: ProfileMap,
): Readonly<Record<Role, ReadonlyArray<string>>> => {
  const sets = [
    profiles.roles,
    ...Object.values(profiles.coordinators),
    ...Object.values(profiles.repos),
  ];

  const of = (role: Role) => [
    ...new Set(sets.flatMap((set) => (set[role] ?? []).map(modelOf))),
  ];

  return {
    coordinator: of("coordinator"),
    researcher: of("researcher"),
    investigator: of("investigator"),
    builder: of("builder"),
    reviewer: of("reviewer"),
    quick: of("quick"),
  };
};

const sources: ReadonlyArray<Pick<Source, "id" | "label" | "url">> = [
  { id: "frontiercode", label: "FrontierCode 2.0", url: frontierCodeUrl },
  { id: "livebench", label: "LiveBench 2.0", url: livebenchUrl },
  { id: "arena-agent", label: "Arena agent leaderboard", url: arenaUrl },
  {
    id: "arena-webdev",
    label: "Arena web development leaderboard",
    url: arenaUrl,
  },
];

/**
 * The rankings as last read, read again when it's been a week, when a source
 * failed last time or hasn't been read at all, or when asked by hand or by Try
 * it. A source that can't be read keeps its last boards and says why; the
 * others are unaffected.
 */
const rankingsOf = Effect.fn("model-check.rankings")(function* (
  now: number,
  context: StepContext,
) {
  const state = yield* StepState;
  const current = yield* CurrentRun;
  const stored = Option.getOrUndefined(yield* state.get(rankingsKey, Rankings));

  const asked =
    Predicate.isTagged(current.fired, "ByHand") ||
    Predicate.isTagged(current.fired, "TryIt");

  const due =
    stored === undefined ||
    asked ||
    now - stored.fetchedAt >= week ||
    stored.sources.some((source) => source.error !== undefined) ||
    sources.some((each) => !stored.sources.some((read) => read.id === each.id));

  if (!due) return stored;

  const reads = yield* Effect.all(
    {
      frontiercode: Effect.result(readFrontierCode()),
      livebench: Effect.result(readLivebench()),
      "arena-agent": Effect.result(readArena("agent")),
      "arena-webdev": Effect.result(readArena("webdev")),
    },
    { concurrency: 4 },
  );

  const checkedAt = DateTime.makeUnsafe(now);
  const log = yield* RunLog;
  const nextSources: Array<Source> = [];
  const nextBoards: Array<Board> = [];

  for (const each of sources) {
    const read = reads[each.id];
    const before = stored?.sources.find((source) => source.id === each.id);

    const kept =
      stored?.boards.filter((board) => board.source === each.id) ?? [];

    if (Result.isSuccess(read)) {
      const fresh: Read = read.success;

      nextSources.push({ ...each, date: fresh.date, checkedAt });
      nextBoards.push(...fresh.boards);
    } else {
      yield* log.warn(`${each.label} wasn't read: ${read.failure}`);

      nextSources.push({
        ...each,
        ...(before?.date !== undefined && { date: before.date }),
        checkedAt,
        error: read.failure,
      });

      nextBoards.push(...kept);
    }
  }

  const next: Rankings = {
    fetchedAt: now,
    sources: nextSources,
    boards: nextBoards,
  };

  if (!context.hold) yield* state.set(rankingsKey, Rankings, next);

  return next;
});

export const check = Effect.fn("model-check.check")(function* (
  _input: StepInput<"model-check">,
  context: StepContext,
) {
  const state = yield* StepState;
  const infra = yield* Infra;
  const opencode = yield* OpenCode;
  const now = yield* Clock.currentTimeMillis;

  const catalog = yield* opencode
    .catalog()
    .pipe(
      Effect.mapError((error) =>
        failed(
          `Couldn't read the models OpenCode serves: ${error.message}`,
          Predicate.isTagged(error, "OpenCodeUnavailable"),
        ),
      ),
    );

  // Right after OpenCode starts its list can be empty, which would flag every model as gone
  if (catalog.length === 0)
    return yield* failed("OpenCode isn't serving any models yet", true);

  const servedModels: ReadonlyArray<Served> = catalog.map((model) => ({
    model: `${model.providerID}/${model.modelID}`,
    status: model.status,
    context: model.limit?.context,
  }));

  const served = new Set(servedModels.map((model) => model.model));

  const retired = new Set(
    servedModels.flatMap((model) =>
      model.status === "deprecated" ? [model.model] : [],
    ),
  );

  const profiles = yield* infra.profiles();

  // What's checked against a config is each role's first model; every model in every list is checked for being served
  const roles: Profiles = {
    coordinator: profiles.roles.coordinator[0],
    researcher: profiles.roles.researcher[0],
    investigator: profiles.roles.investigator[0],
    builder: profiles.roles.builder[0],
    reviewer: profiles.roles.reviewer[0],
    quick: profiles.roles.quick[0],
  };

  const places = yield* readPlaces(profiles);

  const findings: Array<Finding> = placeFlags(
    places,
    served,
    roles,
    retired,
  ).map((flag) =>
    ofFlag(flag, flag.kind === "contradiction" ? flag.repo : undefined),
  );

  const known = yield* state.get(knownKey, KnownState);

  const found = candidates({
    served,
    profiles: listsOf(profiles),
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

  const rankings = yield* rankingsOf(now, context);

  findings.push({
    key: `model-check:${recommendationsKind}`,
    kind: recommendationsKind,
    summary: "The recommendations for Settings > Models",
    data: encodeRecommendations({
      checkedAt: DateTime.makeUnsafe(now),
      sources: rankings.sources,
      ...recommend({
        boards: rankings.boards,
        lists: listsOf(profiles),
        served: servedModels,
      }),
    }),
  });

  return findings;
});

/** What `act` holds at once: the profiles' own models that are retired or aren't served. */
const holdsProfile = (kind: string | undefined, place: string | undefined) =>
  (kind === "unserved" || kind === "retired") &&
  place !== undefined &&
  place.startsWith("profile:");

export const act = Effect.fn("model-check.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"model-check">,
  context: StepContext,
) {
  const held = yield* Held;
  const infra = yield* Infra;
  const wiki = yield* Wiki;
  const state = yield* StepState;
  const log = yield* RunLog;
  const now = yield* Clock.currentTimeMillis;

  const passed: Array<Finding> = [];
  const outputs: Array<Output> = [];
  const notes: Array<string> = [];

  let known: Known = Option.getOrElse(
    yield* state.get(knownKey, KnownState),
    (): Known => ({}),
  );

  let touched = false;
  let marked: string | undefined;
  let holding = 0;

  for (const each of findings) {
    if (each.kind === recommendationsKind) {
      const record = decodeRecommendations(each.data);

      if (Option.isNone(record))
        return yield* failed(`Couldn't read the finding ${each.key}`, false);

      const before = yield* infra.recommendations();
      const dated = record.value.sources.flatMap((source) => source.date ?? []);

      if (context.hold) {
        outputs.push(
          Output.cases.Report.make({
            id: "model-check:recommendations",
            title: "Model recommendations",
            markdown: wikiEntry(record.value),
          }),
        );
        notes.push("Held the recommendations");
        continue;
      }

      yield* infra.setRecommendations(record.value);

      // Only a change in the figures is worth the wiki's time
      const numbers = record.value.roles.some(
        (entry) =>
          entry.listed.some((ranked) => ranked.scores.length > 0) ||
          entry.others.length > 0,
      );

      if (numbers && signature(before) !== signature(record.value)) {
        yield* wiki
          .propose({
            key: `${context.run}:model-check:rankings`,
            path: modelChoices,
            kind: "fix",
            heading: "Model rankings",
            section: "What it says now",
            text: wikiEntry(record.value),
            why: `The rankings model-check reads changed${dated.length === 0 ? "" : ` (latest data ${dated.toSorted().at(-1)})`}`,
            by: { coordinator: context.coordinator },
          })
          .pipe(
            Effect.catchTags({
              ProposalInvalid: (error) =>
                log.warn(
                  `The wiki refused the ${modelChoices} entry: ${error.message}`,
                ),
              PageNotFound: () =>
                log.warn(
                  `${modelChoices} isn't in the wiki, so its rankings weren't filed`,
                ),
            }),
          );

        notes.push("Filed the rankings with the wiki");
      }

      notes.push("Updated the recommendations");
      continue;
    }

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
      holding++;
      continue;
    }

    if (holdsProfile(each.kind, place) && place !== undefined) {
      const title =
        each.kind === "retired"
          ? `${place} is on ${model ?? "a model"}, which is retired`
          : `${place} is on ${model ?? "a model"}, which isn't served`;

      const item = yield* held.hold({
        key: `${context.run}:model-check:${each.kind}:${place}`,
        kind: "decision",
        coordinator: context.coordinator,
        title,
        summary: each.summary,
        recommendation: "Change it in Settings > Models",
        choices: [
          { id: "change", label: "I'll change it in Settings" },
          { id: "keep", label: "Keep it for now" },
        ],
        about: {
          run: context.run,
          subject: `model-check:${each.kind}:${place}`,
        },
      });

      outputs.push(
        Output.cases.Held.make({
          held: item.id,
          title,
          summary: each.summary,
        }),
      );
      holding++;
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

  if (holding > 0)
    yield* log.info(`Held ${holding} models in the profiles that need a look`);

  if (outputs.length === 0 && passed.length === 0 && notes.length === 0)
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
      holding > 0 ? `Held ${holding} for you` : undefined,
      ...notes,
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
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | CurrentRun
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Held
  | Infra
  | OpenCode
  | Path.Path
  | RunLog
  | StepState
  | Wiki
  | WorkerConfig
>({ id: "model-check", check, act });
