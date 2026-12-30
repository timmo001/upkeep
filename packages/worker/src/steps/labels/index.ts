/**
 * The `labels` step: bring one repository's GitHub labels in line with the
 * manifest groundwork's conventions print. `check` reads the manifest from a
 * checkout of groundwork and the repository's current labels, and finds a
 * change for each difference; `act` applies them, or under `hold` holds them
 * and changes nothing. Renames go through a label's aliases so issues and
 * pull requests keep their labels, and a label the manifest doesn't know is
 * deleted only when nothing uses it. One repository per call, so a park
 * holds back only that repository.
 */
import { GitHub, type GitHubError } from "@timmo001/effect-gh";
import { Service as Held } from "@upkeep/api/held/Service";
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
  Effect,
  type FileSystem,
  Option,
  type Path,
  Predicate,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import * as Api from "./Github.ts";
import { Host } from "./Host.ts";
import * as Manifest from "./Manifest.ts";
import { Change, plan } from "./plan.ts";

const failed = (message: string) =>
  new StepFailed({ step: "labels", message, transient: false });

const encodeChange = Schema.encodeSync(Change);
const decodeChange = Schema.decodeUnknownOption(Change);

const isNotFound = (error: GitHubError) =>
  Predicate.isTagged(error, "GitHubHttpError") && error.status === 404;

const describe = (change: Change) =>
  Change.match(change, {
    Create: ({ label }) => `Create ${label.name}`,
    Update: ({ from, label }) =>
      from === label.name
        ? `Update ${label.name}`
        : `Rename ${from} to ${label.name}`,
    Unknown: ({ name }) => `Delete unused ${name}`,
  });

const keyOf = (repo: string, change: Change) =>
  Change.match(change, {
    Create: ({ label }) => `labels:${repo}:create:${label.name}`,
    Update: ({ from }) => `labels:${repo}:update:${from}`,
    Unknown: ({ name }) => `labels:${repo}:delete:${name}`,
  });

const kindOf = (change: Change) =>
  Change.match(change, {
    Create: () => "create",
    Update: () => "update",
    Unknown: () => "delete",
  });

const order = (change: Change) =>
  Change.match(change, {
    Create: () => 0,
    Update: () => 1,
    Unknown: () => 2,
  });

export const check = Effect.fn("labels.check")(function* (
  input: StepInput<"labels">,
  _context: StepContext,
) {
  const host = yield* Host;
  const config = yield* host.config;

  const entries = yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* host.checkout({
        repo: config.manifestRepo,
        name: "labels-manifest",
      });

      return yield* Manifest.read(`${worktree.path}/${config.manifestPath}`);
    }),
  );

  const entry = entries.find(
    (candidate) => candidate.repo.toLowerCase() === input.repo.toLowerCase(),
  );

  if (entry === undefined) {
    yield* host.log.info(`${input.repo} isn't in the labels manifest`);

    return [];
  }

  const client = yield* host.github({ repo: input.repo, use: "read" });

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(host.failure),
    );

  const current = yield* read(Api.list(input.repo));

  const changes = yield* Effect.filter(
    plan(entry.labels, current, entry.keep),
    (change) =>
      Change.match(change, {
        Create: () => Effect.succeed(true),
        Update: () => Effect.succeed(true),
        Unknown: ({ name }) =>
          Effect.gen(function* () {
            const used = yield* read(Api.usage(input.repo, name));

            if (used > 0)
              yield* host.log.info(
                `left ${name}, on ${used} issues and pull requests`,
              );

            return used === 0;
          }),
      }),
  );

  return changes
    .toSorted((a, b) => order(a) - order(b))
    .map((change): Finding => ({
      key: keyOf(input.repo, change),
      kind: kindOf(change),
      summary: describe(change),
      repo: input.repo,
      data: encodeChange(change),
    }));
});

interface Counts {
  created: number;
  renamed: number;
  updated: number;
  deleted: number;
}

const summarise = (counts: Counts) =>
  [
    counts.created > 0 ? `created ${counts.created}` : undefined,
    counts.renamed > 0 ? `renamed ${counts.renamed}` : undefined,
    counts.updated > 0 ? `updated ${counts.updated}` : undefined,
    counts.deleted > 0 ? `deleted ${counts.deleted}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(", ")
    .replace(/^./, (first) => first.toUpperCase());

export const act = Effect.fn("labels.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"labels">,
  context: StepContext,
) {
  const host = yield* Host;
  const { repo } = input;

  const changes: Array<Change> = [];

  for (const finding of findings) {
    const change = decodeChange(finding.data);

    if (Option.isNone(change))
      return yield* failed(`Couldn't read the finding ${finding.key}`);

    changes.push(change.value);
  }

  if (context.hold) {
    const held = yield* Held;
    const title = `Label changes for ${repo}`;
    const summary = findings.map((finding) => finding.summary).join("\n");

    const item = yield* held.hold({
      key: `${context.run}:labels:${repo}`,
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary,
      choices: [],
      about: { run: context.run, repo, subject: `labels:${repo}` },
    });

    return {
      outcome: "held",
      summary: `Held ${findings.length} label changes for ${repo}`,
      findings,
      outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
      agent: false,
    } satisfies StepOutcome;
  }

  const client = yield* host.github({ repo, use: "labels" });

  const write = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(Effect.provideService(GitHub, client));

  const counts: Counts = { created: 0, renamed: 0, updated: 0, deleted: 0 };
  const touched: Array<string> = [];
  const problems: Array<string> = [];

  const apply = (change: Change) =>
    Change.match(change, {
      Create: ({ label }) =>
        write(Api.create(repo, label)).pipe(
          Effect.andThen(() => {
            counts.created += 1;
            touched.push(label.name);

            return host.log.info(`created ${label.name}`);
          }),
        ),
      Update: ({ from, label }) =>
        write(Api.update(repo, from, label)).pipe(
          Effect.andThen(() => {
            if (from === label.name) counts.updated += 1;
            else counts.renamed += 1;
            touched.push(label.name);

            return host.log.info(
              from === label.name
                ? `updated ${label.name}`
                : `renamed ${from} to ${label.name}`,
            );
          }),
        ),
      Unknown: ({ name }) =>
        Effect.gen(function* () {
          const used = yield* write(Api.usage(repo, name));

          if (used > 0)
            return yield* host.log.info(
              `left ${name}, on ${used} issues and pull requests`,
            );

          yield* write(Api.remove(repo, name));
          counts.deleted += 1;
          touched.push(name);
          yield* host.log.info(`deleted unused ${name}`);
        }),
    });

  for (const change of changes.toSorted((a, b) => order(a) - order(b))) {
    yield* apply(change).pipe(
      Effect.catch((error: GitHubError) => {
        if (isNotFound(error))
          return host.log.info(
            `skipped ${describe(change)}: someone changed it since the check`,
          );

        const failure = host.failure(error);

        if (failure.transient) return Effect.fail(failure);

        problems.push(`${describe(change)} (${failure.message})`);

        return host.log.error(`${describe(change)}: ${failure.message}`);
      }),
    );
  }

  const outputs =
    touched.length === 0
      ? []
      : [Output.cases.Labels.make({ repo, changed: touched })];

  if (problems.length > 0)
    return {
      outcome: "failed",
      summary: `Couldn't change ${problems.length} labels on ${repo}: ${problems.join("; ")}`,
      findings,
      outputs,
      agent: false,
    } satisfies StepOutcome;

  if (touched.length === 0)
    return {
      outcome: "nothing",
      summary: `Nothing left to change on ${repo}`,
      findings: [],
      outputs,
      agent: false,
    } satisfies StepOutcome;

  return {
    outcome: "done",
    summary: summarise(counts),
    findings,
    outputs,
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "labels",
  | Host
  | Held
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
>({ id: "labels", check, act });
