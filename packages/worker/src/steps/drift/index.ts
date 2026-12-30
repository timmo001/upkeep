/**
 * The `drift` step: keeping a repository in step with what it follows, in
 * three parts. `pins` finds a tool in `tooling.yml` released past the tag
 * last reviewed, and `act` moves the pin (an update command touching only the
 * tool's `pins` globs, the checks, one push) or keeps the finding for a
 * review. `sources` spots a change in an outside spec, page or feed and
 * passes it on for the definition's agent step. `branches` finds a branch
 * that follows another and has fallen behind, for the agent step to rebase.
 * A problem that belongs to one repository parks that repository for this
 * automation and the rest carry on; no part calls a model.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  Output,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, Effect, FileSystem, Option, Path, Predicate } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { CheckRunner } from "../../agents/run/Checks.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import type { GitHubAccess } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import type { Tracked } from "../../runtime/Tracked.ts";
import * as Branches from "./branches.ts";
import { DriftConfig, sectionKey } from "./config.ts";
import { parked } from "./park.ts";
import { withData } from "./finding.ts";
import {
  changedFiles,
  dataOf,
  decodePin,
  needsReview,
  outsidePins,
  pinsOf,
  type PinData,
} from "./pins.ts";
import { failure, ofCheckouts, RepoProblem } from "./Problem.ts";
import { latest } from "./releases.ts";
import { mirrorOf, readTooling, targets } from "./repos.ts";
import * as Sources from "./sources.ts";
import * as Undo from "./undo.ts";
import {
  type Source,
  type Tool,
  recordReviewed,
  toolingFile,
} from "./tooling.ts";
import { isNewer } from "./versions.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const sourcesKey = (repo: RepoSlug) => `source/${repo}`;

const branchesKey = Branches.branchesKey;

const config = Effect.gen(function* () {
  const worker = yield* WorkerConfig;

  return yield* worker
    .section(sectionKey, DriftConfig)
    .pipe(Effect.mapError((error) => failure(error.message, false)));
});

interface Candidate extends Sources.Change {
  readonly finding: Finding;
}

interface Scan {
  readonly examined: boolean;
  readonly findings: ReadonlyArray<Finding>;
  readonly candidates: ReadonlyArray<Candidate>;
}

const checkPins = Effect.fn("drift.checkPins")(function* (
  repo: RepoSlug,
  tools: ReadonlyArray<Tool>,
) {
  const found = yield* Effect.forEach(
    tools,
    (tool) =>
      latest(tool).pipe(
        Effect.map((tag): Array<Finding> =>
          isNewer(tag, tool.reviewed)
            ? [
                {
                  key: `drift:${repo}:pins:${tool.repo}`,
                  kind: "pins",
                  summary: `${tool.repo} moved from ${tool.reviewed} to ${tag}`,
                  repo,
                  data: dataOf({
                    tool: tool.repo,
                    from: tool.reviewed,
                    to: tag,
                    ...(tool.update !== undefined && { update: tool.update }),
                    pins: pinsOf(tool),
                    ...(tool.review !== undefined && { review: tool.review }),
                  }),
                },
              ]
            : [],
        ),
      ),
    { concurrency: 4 },
  );

  return found.flat();
});

const checkSources = Effect.fn("drift.checkSources")(function* (
  repo: RepoSlug,
  sources: ReadonlyArray<Source>,
  hold: boolean,
) {
  const state = yield* StepState;
  const log = yield* RunLog;
  const now = yield* Clock.currentTimeMillis;

  const stored = Option.getOrElse(
    yield* state.get(sourcesKey(repo), Sources.SourcesState),
    (): Sources.SourcesState => ({}),
  );

  const next: Record<string, Sources.SourceState> = {};
  const candidates: Array<Candidate> = [];

  const read = yield* Effect.forEach(
    sources,
    (source) =>
      Effect.forEach(
        source.links,
        (link) =>
          Sources.seen(source, link).pipe(
            Effect.map((value) => [link, value] as const),
          ),
        { concurrency: 4 },
      ).pipe(
        Effect.map((entries) => ({
          source,
          values: Object.fromEntries(entries),
        })),
      ),
    { concurrency: 2 },
  );

  for (const { source, values } of read) {
    const before = stored[source.name];
    const seen = Sources.compare(now, before, values);

    next[source.name] = Sources.cursorAfter(before, values, seen);

    if (seen.kind === "seed")
      yield* log.info(`${repo}: now following ${source.name}`);
    else if (seen.kind === "changed")
      candidates.push({
        repo,
        name: source.name,
        changedAt: seen.changedAt,
        finding: {
          key: `drift:${repo}:source:${source.name}`,
          kind: "source",
          summary: `${source.name} changed`,
          repo,
          data: Sources.encodeSourceData({
            source: source.name,
            look: source.look,
            links: source.links,
            from: before === undefined ? "" : Sources.show(before.values),
            to: Sources.show(values),
            values,
          }),
        },
      });
  }

  if (!hold && JSON.stringify(next) !== JSON.stringify(stored))
    yield* state.set(sourcesKey(repo), Sources.SourcesState, next);

  return candidates;
});

const checkBranches = Effect.fn("drift.checkBranches")(function* (
  repo: RepoSlug,
  mirror: string,
  found: Branches.Found,
) {
  const state = yield* StepState;
  const held = yield* Held;
  const log = yield* RunLog;
  const now = yield* Clock.currentTimeMillis;

  const { order, problems } = Branches.inOrder(found.files, found.branches);

  for (const [branch, why] of problems)
    yield* log.warn(`${repo} ${branch}: ${why}`);

  const stored = Option.getOrElse(
    yield* state.get(branchesKey(repo), Branches.BranchesState),
    (): Branches.BranchesState => ({}),
  );

  const open = yield* held.list({
    kinds: ["review", "decision"],
    states: ["open"],
  });

  const behind = new Map<string, number>();
  const parentTips = new Map<string, string>();

  for (const entry of order) {
    behind.set(entry.branch, yield* Branches.behindOf(mirror, entry));

    if (stored[entry.branch]?.undone !== undefined)
      parentTips.set(entry.branch, yield* Branches.tipOf(mirror, entry.parent));
  }

  const standings = Branches.standings(order, {
    behind: (entry) => behind.get(entry.branch) ?? 0,
    foundAt: (branch) => stored[branch]?.foundAt,
    held: (entry) =>
      open.some((item) => Branches.heldFor(item, repo, entry.branch)),
    undone: (entry) => {
      const parked = stored[entry.branch]?.undone;

      return (
        parked !== undefined &&
        parked.parentTip === parentTips.get(entry.branch)
      );
    },
    now,
  });

  const findings: Array<Finding> = [];

  for (const [entry, standing] of standings) {
    if (standing.kind === "waiting")
      yield* log.info(`${repo} ${entry.branch} waits on ${standing.on}`);
    else if (standing.kind === "quiet")
      yield* log.info(`${repo} ${entry.branch} is still stuck, found before`);
    else if (standing.kind === "undone")
      yield* log.info(
        `${repo} ${entry.branch} was undone: left alone until ${entry.parent} moves again`,
      );
    else if (standing.kind === "behind")
      findings.push({
        key: `drift:${repo}:branch:${entry.branch}`,
        kind: "branch",
        summary: `${entry.branch} is ${standing.behind} commits behind ${entry.parent}`,
        repo,
        data: Branches.encodeBranchData({
          branch: entry.branch,
          parent: entry.parent,
          ref: entry.branch,
          rewrite: true,
          behind: standing.behind,
        }),
      });
  }

  return findings;
});

const scan = Effect.fn("drift.scan")(function* (
  repo: RepoSlug,
  parts: StepInput<"drift">["parts"],
  hold: boolean,
) {
  const mirror = yield* mirrorOf(repo);
  const log = yield* RunLog;
  const wantsTooling = parts.includes("pins") || parts.includes("sources");
  const findings: Array<Finding> = [];
  const candidates: Array<Candidate> = [];
  let examined = false;

  if (wantsTooling) {
    const tooling = yield* readTooling(repo, mirror);

    if (Option.isSome(tooling)) {
      examined = true;

      if (parts.includes("pins"))
        findings.push(...(yield* checkPins(repo, tooling.value.tools)));

      if (parts.includes("sources"))
        candidates.push(
          ...(yield* checkSources(repo, tooling.value.sources, hold)),
        );
    }
  }

  if (parts.includes("branches")) {
    const read = yield* Branches.read(repo, mirror);

    if (read.files.size > 0) {
      examined = true;
      findings.push(...(yield* checkBranches(repo, mirror, read)));
    }
  }

  if (!examined) yield* log.info(`${repo} has nothing for drift to follow`);

  return { examined, findings, candidates } satisfies Scan;
});

export const check = Effect.fn("drift.check")(function* (
  input: StepInput<"drift">,
  context: StepContext,
) {
  const settings = yield* config;
  const log = yield* RunLog;

  // The Log's Undo and Unpark buttons fire this step with a request in the payload: it does that and nothing else
  const asked = Undo.decodeRequest(context.bindings.payload);

  if (Option.isSome(asked)) {
    yield* Undo.run(asked.value, context);

    return [];
  }

  const repos = yield* targets(input);
  const findings: Array<Finding> = [];
  const candidates: Array<Candidate> = [];
  let examined = 0;
  let problems = 0;

  for (const repo of repos) {
    const result = yield* parked(
      repo,
      context.hold,
      scan(repo, input.parts, context.hold),
    );

    if (Option.isNone(result)) {
      examined += 1;
      problems += 1;
    } else {
      if (result.value.examined) examined += 1;

      findings.push(...result.value.findings);
      candidates.push(...result.value.candidates);
    }
  }

  if (examined > 0 && problems === examined)
    return yield* failure(
      `Every repository drift looked at failed (${problems})`,
      false,
    );

  const taken = Sources.oldest(candidates, settings.sourcesPerRun);

  if (taken.length < candidates.length)
    yield* log.info(
      `${candidates.length - taken.length} changed sources wait for the next run`,
    );

  return [...findings, ...taken.map((candidate) => candidate.finding)];
});

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-10)
    .join("\n");

interface Pin {
  readonly finding: Finding;
  readonly data: PinData;
}

interface Pinned {
  readonly kept: ReadonlyArray<Finding>;
  readonly outputs: ReadonlyArray<Output>;
}

const keep = (
  pin: Pin,
  branch: string,
  reason: "review" | "checks",
  why: string,
): Finding =>
  withData(
    pin.finding,
    dataOf({
      tool: pin.data.tool,
      from: pin.data.from,
      to: pin.data.to,
      pins: pin.data.pins,
      ...(pin.data.update !== undefined && { update: pin.data.update }),
      ...(pin.data.review !== undefined && { review: pin.data.review }),
      reason,
      why,
      ref: branch,
    }),
  );

const actPins = Effect.fn("drift.actPins")(function* (
  repo: RepoSlug,
  pins: ReadonlyArray<Pin>,
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const checks = yield* CheckRunner;
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git.make;
  const held = yield* Held;
  const log = yield* RunLog;
  const settings = yield* config;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts
        .worktree({
          repo,
          name: "drift-pins",
          run: context.run,
          outside: "a nightly update",
        })
        .pipe(Effect.mapError(ofCheckouts));

      const branch = worktree.branch ?? worktree.ref;
      const cwd = { cwd: worktree.path };
      const toolingPath = `${worktree.path}/${toolingFile}`;

      const gitRun = (args: ReadonlyArray<string>) =>
        git
          .run(args, cwd)
          .pipe(Effect.mapError((error) => failure(error.message, true)));

      if (pins.some((pin) => pin.data.update !== undefined))
        yield* checkouts.install(worktree).pipe(Effect.mapError(ofCheckouts));

      const kept: Array<Finding> = [];
      const committed: Array<Pin> = [];
      let tip = worktree.base;

      for (const pin of pins.toSorted((a, b) =>
        a.finding.key.localeCompare(b.finding.key),
      )) {
        const { data } = pin;

        if (data.update === undefined) {
          kept.push(keep(pin, branch, "review", needsReview(data, [])));
          continue;
        }

        const ran = yield* git
          .code("sh", ["-c", `${data.update} ${quote(data.to)}`], {
            cwd: worktree.path,
            env: {
              MISE_TRUSTED_CONFIG_PATHS: worktree.path,
              MISE_YES: "1",
              CI: "1",
            },
          })
          .pipe(Effect.mapError((error) => failure(error.message, true)));

        if (ran.exitCode !== 0)
          return yield* new RepoProblem({
            message: `${repo} ${data.tool}: \`${data.update}\` exited ${ran.exitCode}: ${lastLines(`${ran.stdout}\n${ran.stderr}`)}`,
          });

        const status = yield* gitRun([
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=dirty",
        ]);

        const outside = outsidePins(changedFiles(status), data.pins);

        if (outside.length > 0) {
          yield* gitRun(["reset", "--hard", "--quiet"]);
          yield* gitRun(["clean", "-fdq"]);
          // A submodule the update moved would go into the next pin's commit
          yield* checkouts.checkoutSubmodules(worktree);
          kept.push(keep(pin, branch, "review", needsReview(data, outside)));
          yield* log.info(
            `${data.tool} ${data.to}: its update changed ${outside.join(", ")}, kept for a review`,
          );
          continue;
        }

        const text = yield* fs
          .readFileString(toolingPath)
          .pipe(Effect.mapError((error) => failure(error.message, false)));

        yield* fs
          .writeFileString(
            toolingPath,
            recordReviewed(text, data.tool, data.to),
          )
          .pipe(Effect.mapError((error) => failure(error.message, false)));

        const made = yield* checkouts
          .commit(worktree, {
            message: `Update ${data.tool} to ${data.to}`,
            run: context.run,
          })
          .pipe(Effect.mapError(ofCheckouts));

        if (Option.isSome(made)) {
          committed.push(pin);
          tip = made.value;
        }
      }

      if (committed.length === 0) return { kept, outputs: [] } satisfies Pinned;

      const mise =
        (yield* fs.exists(`${worktree.path}/mise.toml`).pipe(Effect.orDie)) ||
        (yield* fs.exists(`${worktree.path}/.mise.toml`).pipe(Effect.orDie));

      if (mise) {
        const result = yield* checks.run({
          worktree,
          repo,
          commit: tip,
          command: settings.checkCommand,
          kind: "suite",
          speed: "full",
        });

        if (!result.passed) {
          yield* gitRun(["reset", "--hard", "--quiet", worktree.base]);

          for (const pin of committed)
            kept.push(
              keep(
                pin,
                branch,
                "checks",
                `${settings.checkCommand} failed after moving ${pin.data.tool} to ${pin.data.to}: ${lastLines(result.summary)}`,
              ),
            );

          return { kept, outputs: [] } satisfies Pinned;
        }
      }

      const pushed = yield* checkouts
        .push(worktree, {
          whose: Whose.Automatic({ since: [worktree.base] }),
          branch,
          run: context.run,
          hold: context.hold,
        })
        .pipe(Effect.mapError(ofCheckouts));

      if (!Predicate.isTagged(pushed, "WouldPush"))
        return { kept, outputs: [pushed] } satisfies Pinned;

      const item = yield* held.hold({
        key: `${context.run}:drift:${repo}`,
        kind: "output",
        coordinator: context.coordinator,
        title: pushed.title,
        summary: pushed.summary,
        choices: [],
        about: { run: context.run, repo, subject: `drift:pins:${repo}` },
      });

      return {
        kept,
        outputs: [
          Output.cases.Held.make({
            held: item.id,
            title: pushed.title,
            summary: pushed.summary,
          }),
        ],
      } satisfies Pinned;
    }),
  );
});

/** The repository a `drift:<repo>:...` finding is about. */
const repoOf = (finding: Finding) => finding.repo;

export const act = Effect.fn("drift.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"drift">,
  context: StepContext,
) {
  const state = yield* StepState;
  const log = yield* RunLog;
  const now = yield* Clock.currentTimeMillis;

  const passed: Array<Finding> = [];
  const outputs: Array<Output> = [];
  const repos = new Set<RepoSlug>();
  let failed = 0;

  const pinsBy = new Map<RepoSlug, Array<Pin>>();
  const sourcesBy = new Map<RepoSlug, Array<Finding>>();
  const branchesBy = new Map<RepoSlug, Array<Finding>>();

  const into = <A>(map: Map<RepoSlug, Array<A>>, repo: RepoSlug, value: A) => {
    const list = map.get(repo) ?? [];

    list.push(value);
    map.set(repo, list);
  };

  for (const finding of findings) {
    const repo = repoOf(finding);

    if (repo === undefined)
      return yield* failure(
        `The finding ${finding.key} names no repository`,
        false,
      );

    repos.add(repo);

    if (finding.kind === "pins") {
      const data = decodePin(finding.data);

      if (Option.isNone(data))
        return yield* failure(
          `Couldn't read the finding ${finding.key}`,
          false,
        );

      into(pinsBy, repo, { finding, data: data.value });
    } else if (finding.kind === "source") into(sourcesBy, repo, finding);
    else if (finding.kind === "branch") into(branchesBy, repo, finding);
    else
      return yield* failure(
        `Drift has no part for the finding ${finding.key}`,
        false,
      );
  }

  for (const [repo, pins] of pinsBy) {
    const result = yield* parked(
      repo,
      context.hold,
      actPins(repo, pins, context),
    );

    if (Option.isNone(result)) {
      failed += 1;
      continue;
    }

    passed.push(...result.value.kept);
    outputs.push(...result.value.outputs);
  }

  for (const [repo, list] of sourcesBy) {
    passed.push(...list);

    if (context.hold) continue;

    const stored = Option.getOrElse(
      yield* state.get(sourcesKey(repo), Sources.SourcesState),
      (): Sources.SourcesState => ({}),
    );

    let next: Sources.SourcesState = stored;

    for (const finding of list) {
      const data = Sources.decodeSourceData(finding.data);

      if (Option.isNone(data))
        return yield* failure(
          `Couldn't read the finding ${finding.key}`,
          false,
        );

      next = { ...next, [data.value.source]: { values: data.value.values } };
    }

    yield* state.set(sourcesKey(repo), Sources.SourcesState, next);
  }

  for (const [repo, list] of branchesBy) {
    passed.push(...list);

    if (context.hold) continue;

    const stored = Option.getOrElse(
      yield* state.get(branchesKey(repo), Branches.BranchesState),
      (): Branches.BranchesState => ({}),
    );

    let next: Branches.BranchesState = stored;

    for (const finding of list) {
      const data = Branches.decodeBranchData(finding.data);

      if (Option.isNone(data))
        return yield* failure(
          `Couldn't read the finding ${finding.key}`,
          false,
        );

      next = { ...next, [data.value.branch]: { foundAt: now } };
    }

    yield* state.set(branchesKey(repo), Branches.BranchesState, next);
  }

  const pushed = outputs.filter((output) => Predicate.isTagged(output, "Push"));

  const heldOutputs = outputs.filter((output) =>
    Predicate.isTagged(output, "Held"),
  );

  // Only when nothing else came of the run: a repository's sources and branches
  // advance their cursors above, and their findings must go on
  if (
    failed > 0 &&
    failed === repos.size &&
    passed.length === 0 &&
    outputs.length === 0
  ) {
    yield* log.error(`Drift failed on every repository (${failed})`);

    return {
      outcome: "failed",
      summary: `Drift failed on ${failed} repositories${context.hold ? "" : ", now parked"}`,
      findings: [],
      outputs,
      agent: false,
    } satisfies StepOutcome;
  }

  const summary = [
    pushed.length > 0 ? `Pushed ${pushed.length} pin moves` : undefined,
    heldOutputs.length > 0 ? `held ${heldOutputs.length}` : undefined,
    passed.length > 0 ? `${passed.length} findings for review` : undefined,
    failed > 0
      ? `${context.hold ? "failed on" : "parked"} ${failed} repositories`
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(", ")
    .replace(/^./, (first) => first.toUpperCase());

  if (outputs.length === 0 && passed.length === 0)
    return {
      outcome: "nothing",
      summary: summary === "" ? "Nothing left to move" : summary,
      findings: [],
      outputs,
      agent: false,
    } satisfies StepOutcome;

  return {
    outcome: heldOutputs.length > 0 ? "held" : "done",
    summary,
    findings: passed,
    outputs,
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "drift",
  | CheckRunner
  | Checkouts
  | CurrentRun
  | FileSystem.FileSystem
  | GitHubAccess
  | Held
  | HttpClient.HttpClient
  | Log
  | Path.Path
  | Runs
  | RunLog
  | StepState
  | Tracked
  | WorkerConfig
  | ChildProcessSpawner.ChildProcessSpawner
>({ id: "drift", check, act });
