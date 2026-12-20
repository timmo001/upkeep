/**
 * The `releases` step, in two modes. `released` finds the releases made since
 * its cursor, of the repositories it follows and of the tools named in their
 * `tooling.yml`, and `act` tells Runs of each (`release.found`, so `bump` binds
 * which release it was). `unreleased` compares a repository's watched branch
 * with its last stable release in the worker's bare mirror, without a
 * checkout, classifies each net change (`Policy.ts`) and finds a release
 * that's due when the evidence behind it changed since it was last told
 * (`release.due`, and a report of the changes). Neither calls a model.
 */
import { Api, GitHub, Graphql, type GitHubError } from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import {
  Clock,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
} from "effect";
import { Yaml } from "effect/encoding";
import type { ChildProcessSpawner } from "effect/process";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Tracked } from "../../runtime/Tracked.ts";
import { collect, git, ReleaseError } from "./Changes.ts";
import { comparisonHash, highestImpact } from "./evidence.ts";
import { classify, policyId, settingsOf } from "./Policy.ts";
import { Impact, ReleasesConfig, sectionKey } from "./Schema.ts";

const failure = (error: GitHubError) => githubFailure("releases", error);

const failed = (message: string, transient = false) =>
  new StepFailed({ step: "releases", message, transient });

const day = 24 * 60 * 60 * 1000;

/** With no cursor, only releases this recent are news; the rest only seed it. */
const freshFor = day;

const batchSize = 50;

const isRepo = Schema.is(RepoSlug);

/** One release of a repository, as the step reads it. */
interface Found {
  readonly repo: string;
  readonly tag: string;
  readonly prerelease: boolean;
  readonly publishedAt: string;
}

const Cursor = Schema.Struct({ at: Schema.Number });

const ToolCursor = Schema.Struct({ tag: Schema.String });

const DueCursor = Schema.Struct({ hash: Schema.String });

/** What GitHub said about a list as last read, so asking again costs nothing while it hasn't changed. */
const Cached = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

/** A followed tool's validators, with the release it was last reviewed at, since that changes what its list means. */
const ToolCached = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
  reviewed: Schema.String,
});

const Node = Schema.NullOr(
  Schema.Struct({
    isFork: Schema.Boolean,
    isArchived: Schema.Boolean,
    latestRelease: Schema.NullOr(
      Schema.Struct({
        tagName: Schema.String,
        isDraft: Schema.Boolean,
        isPrerelease: Schema.Boolean,
        publishedAt: Schema.NullOr(Schema.String),
      }),
    ),
    releases: Schema.Struct({
      nodes: Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            tagName: Schema.String,
            isDraft: Schema.Boolean,
            isPrerelease: Schema.Boolean,
            publishedAt: Schema.NullOr(Schema.String),
          }),
        ),
      ),
    }),
  }),
);

const Batch = Schema.Record(Schema.String, Node);

const RestRepo = Schema.Struct({
  fork: Schema.Boolean,
  archived: Schema.Boolean,
});

const RestReleases = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    published_at: Schema.NullOr(Schema.String),
  }),
);

const RestTags = Schema.Array(Schema.Struct({ name: Schema.String }));

const Tool = Schema.Struct({
  repo: Schema.String,
  reviewed: Schema.String,
  tags: Schema.optionalKey(Schema.String),
  prereleases: Schema.optionalKey(Schema.Boolean),
});

const Tooling = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Tool)),
});

const Manifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.Boolean),
});

/** What `check` found of a release, for `act` to emit. */
const Released = Schema.Struct({
  repo: Schema.String,
  tag: Schema.String,
  prerelease: Schema.Boolean,
  publishedAt: Schema.String,
  package: Schema.String,
  /** The tool it is a release of, for the repository that follows it. */
  tool: Schema.optionalKey(Schema.String),
  /** The cursor to move once it is emitted. */
  cursor: Schema.Struct({
    key: Schema.String,
    at: Schema.optionalKey(Schema.Number),
    tag: Schema.optionalKey(Schema.String),
  }),
});

const encodeReleased = Schema.encodeSync(Released);
const decodeReleased = Schema.decodeUnknownOption(Released);

const Due = Schema.Struct({
  repo: Schema.String,
  branch: Schema.String,
  impact: Impact,
  hash: Schema.String,
  release: Schema.NullOr(Schema.String),
  commits: Schema.Int,
  changes: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      impact: Impact,
      reason: Schema.String,
    }),
  ),
});

const encodeDue = Schema.encodeSync(Due);
const decodeDue = Schema.decodeUnknownOption(Due);

const publishedMs = (found: { readonly publishedAt: string }) =>
  Date.parse(found.publishedAt);

/** The releases of a repository the step cares about: its latest stable, and its newest prerelease. */
export const pick = (
  repo: string,
  releases: ReadonlyArray<{
    readonly tag: string;
    readonly draft: boolean;
    readonly prerelease: boolean;
    readonly publishedAt: string | null;
  }>,
): ReadonlyArray<Found> => {
  const published = releases.flatMap((release) =>
    !release.draft && release.publishedAt !== null
      ? [
          {
            repo,
            tag: release.tag,
            prerelease: release.prerelease,
            publishedAt: release.publishedAt,
          },
        ]
      : [],
  );

  return [
    published.find((release) => !release.prerelease),
    published.find((release) => release.prerelease),
  ].flatMap((release) => (release === undefined ? [] : [release]));
};

/** Whether a release is news: newer than the cursor, or with none, recent. */
export const isNew = (
  publishedAt: number,
  cursor: number | undefined,
  now: number,
) =>
  cursor === undefined ? publishedAt > now - freshFor : publishedAt > cursor;

const notFound = <A, R>(effect: Effect.Effect<A, GitHubError, R>) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 404
        ? Effect.succeed(Option.none<A>())
        : Effect.fail(error),
    ),
  );

/** A file of a repository's default branch, or none when it isn't there or can't be read for good. */
const fileOf = (client: GitHub["Service"], repo: string, path: string) =>
  notFound(
    Api.text({
      endpoint: `repos/${repo}/contents/${path}`,
      method: "GET",
      headers: { accept: "application/vnd.github.raw+json" },
    }),
  ).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError(failure),
    Effect.catchTag("StepFailed", (error) =>
      error.transient
        ? Effect.fail(error)
        : Effect.succeed(Option.none<string>()),
    ),
  );

export const check = Effect.fn("releases.check")(function* (
  input: StepInput<"releases">,
  context: StepContext,
) {
  return input.mode === "released"
    ? yield* checkReleased(input, context)
    : yield* checkUnreleased(input);
});

const reposOf = Effect.fnUntraced(function* (repo: RepoSlug | undefined) {
  const current = yield* CurrentRun;
  const tracked = yield* Tracked;

  if (repo !== undefined) return [repo];

  const fired = current.bindings.repo;

  return fired !== undefined ? [fired] : yield* tracked.repos();
});

export const checkReleased = Effect.fn("releases.checkReleased")(function* (
  input: StepInput<"releases">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const now = yield* Clock.currentTimeMillis;
  const repos = yield* reposOf(input.repo);
  const asUser = yield* access.asUser();

  const via =
    (client: typeof asUser) =>
    <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
      effect.pipe(
        Effect.provideService(GitHub, client),
        Effect.mapError(failure),
      );

  // 1. Each repository's releases, many to a GraphQL query, else one by one over REST
  const found = new Map<string, ReadonlyArray<Found>>();
  const rest: Array<RepoSlug> = [];

  for (let start = 0; start < repos.length; start += batchSize) {
    const chunk = repos.slice(start, start + batchSize);

    const fields = chunk.map((repo, index) => {
      const [owner = "", name = ""] = repo.split("/");

      return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        isFork isArchived
        latestRelease { tagName isDraft isPrerelease publishedAt }
        releases(first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes { tagName isDraft isPrerelease publishedAt }
        }
      }`;
    });

    const read = yield* Graphql.query(
      `query { ${fields.join("\n")} }`,
      {},
      Batch,
    ).pipe(Effect.provideService(GitHub, asUser), Effect.result);

    if (Result.isFailure(read)) {
      yield* runLog.warn(
        `Couldn't read ${chunk.length} repositories through GraphQL, so reading them through REST: ${read.failure._tag}`,
      );
      rest.push(...chunk);

      continue;
    }

    for (const [index, repo] of chunk.entries()) {
      const node = read.success[`r${index}`];

      if (node === undefined || node === null) {
        rest.push(repo);

        continue;
      }

      if (node.isFork || node.isArchived) {
        found.set(repo, []);

        continue;
      }

      const listed = [
        ...(node.latestRelease === null ? [] : [node.latestRelease]),
        ...node.releases.nodes.flatMap((release) =>
          release === null ? [] : [release],
        ),
      ];

      found.set(
        repo,
        pick(
          repo,
          listed.map((release) => ({
            tag: release.tagName,
            draft: release.isDraft,
            prerelease: release.isPrerelease,
            publishedAt: release.publishedAt,
          })),
        ),
      );
    }
  }

  // Validators of the REST reads, kept for the ones that found nothing to tell
  const validators = new Map<string, typeof Cached.Type>();

  for (const repo of rest) {
    const read = via(yield* access.client({ repo, use: "read" }));

    const cached = Option.getOrUndefined(
      yield* state.get(`rest-cached:${repo}`, Cached),
    );

    const listed = yield* read(
      Api.conditional(
        {
          endpoint: `repos/${repo}/releases`,
          query: { per_page: 10 },
        },
        RestReleases,
        cached ?? {},
      ),
    );

    if (Predicate.isTagged(listed, "NotModified")) {
      found.set(repo, []);

      continue;
    }

    const info = yield* read(
      Api.json({ endpoint: `repos/${repo}`, method: "GET" }, RestRepo),
    );

    if (info.fork || info.archived) {
      found.set(repo, []);

      continue;
    }

    validators.set(repo, listed.validators);

    found.set(
      repo,
      pick(
        repo,
        listed.value.map((release) => ({
          tag: release.tag_name,
          draft: release.draft,
          prerelease: release.prerelease,
          publishedAt: release.published_at,
        })),
      ),
    );
  }

  const findings: Array<Finding> = [];

  // A private manifest is never on npm, so its release is the repository's own
  const packageOf = Effect.fnUntraced(function* (repo: RepoSlug) {
    const manifest = yield* fileOf(
      yield* access.client({ repo, use: "read" }),
      repo,
      "package.json",
    );

    return Option.match(manifest, {
      onNone: () => String(repo),
      onSome: (text) =>
        Option.getOrElse(
          Option.flatMap(Option.liftThrowable(JSON.parse)(text), (value) =>
            Option.flatMap(
              Schema.decodeUnknownOption(Manifest)(value),
              (each) =>
                each.private === true
                  ? Option.none()
                  : Option.fromNullishOr(each.name),
            ),
          ),
          () => String(repo),
        ),
    });
  });

  for (const repo of repos) {
    const cursor = Option.getOrUndefined(
      yield* state.get(`released:${repo}`, Cursor),
    );

    const releases = found.get(repo) ?? [];

    const fresh = releases.filter((release) =>
      isNew(publishedMs(release), cursor?.at, now),
    );

    if (fresh.length === 0) {
      if (!context.hold) {
        if (cursor === undefined && releases.length > 0)
          yield* state.set(`released:${repo}`, Cursor, {
            at: Math.max(...releases.map(publishedMs)),
          });

        const read = validators.get(repo);

        if (read !== undefined)
          yield* state.set(`rest-cached:${repo}`, Cached, read);
      }

      continue;
    }

    const name = yield* packageOf(repo);
    const at = Math.max(...fresh.map(publishedMs));

    for (const release of fresh)
      findings.push({
        key: `release:${repo}@${release.tag}`,
        kind: release.prerelease ? "prerelease" : "release",
        summary: `${repo} ${release.tag} released`,
        ...(isRepo(repo) && { repo }),
        data: encodeReleased({
          repo,
          tag: release.tag,
          prerelease: release.prerelease,
          publishedAt: release.publishedAt,
          package: name,
          cursor: { key: `released:${repo}`, at },
        }),
      });
  }

  // 2. The tools each repository's tooling.yml follows
  for (const repo of repos) {
    const text = yield* fileOf(
      yield* access.client({ repo, use: "read" }),
      repo,
      "tooling.yml",
    );

    if (Option.isNone(text)) continue;

    const parsed = Yaml.parse(text.value);

    const file = Result.isSuccess(parsed)
      ? Schema.decodeUnknownOption(Tooling)(parsed.success)
      : Option.none();

    if (Option.isNone(file)) {
      yield* runLog.warn(
        `${repo}: tooling.yml isn't readable, so its tools are skipped`,
      );

      continue;
    }

    for (const tool of file.value.tools ?? []) {
      const cacheKey = `tool-cached:${repo}:${tool.repo}`;

      const cached = Option.getOrUndefined(
        yield* state.get(cacheKey, ToolCached),
      );

      const read = yield* toolTag(
        tool,
        via(asUser),
        cached?.reviewed === tool.reviewed ? cached : {},
      );

      if (Predicate.isTagged(read, "Unchanged")) continue;

      if (Predicate.isTagged(read, "Skipped")) {
        yield* runLog.warn(
          `${repo}: ${tool.repo} ${read.why}, so it's skipped`,
        );

        continue;
      }

      const tag = read.tag;

      const seen = Option.getOrUndefined(
        yield* state.get(`tool:${repo}:${tool.repo}`, ToolCursor),
      );

      if (
        tag === undefined ||
        tag.tag === tool.reviewed ||
        seen?.tag === tag.tag
      ) {
        if (!context.hold)
          yield* state.set(cacheKey, ToolCached, {
            ...read.validators,
            reviewed: tool.reviewed,
          });

        continue;
      }

      findings.push({
        key: `release:${tool.repo}@${tag.tag}:for:${repo}`,
        kind: "tool",
        summary: `${tool.repo} ${tag.tag} released, followed by ${repo}`,
        ...(isRepo(repo) && { repo }),
        data: encodeReleased({
          repo,
          tag: tag.tag,
          prerelease: tag.prerelease,
          publishedAt: tag.publishedAt,
          package: tool.repo,
          tool: tool.repo,
          cursor: { key: `tool:${repo}:${tool.repo}`, tag: tag.tag },
        }),
      });
    }
  }

  yield* runLog.info(
    `Read ${repos.length} repositories, ${findings.length} releases to tell`,
  );

  return findings;
});

interface Tag {
  readonly tag: string;
  readonly prerelease: boolean;
  readonly publishedAt: string;
}

/** What reading a followed tool came to: nothing changed since it was last read, it can't be followed, or its newest release. */
type ToolRead = Data.TaggedEnum<{
  Unchanged: { readonly validators: typeof Cached.Type };
  Skipped: { readonly why: string };
  Read: {
    readonly tag: Tag | undefined;
    readonly validators: typeof Cached.Type;
  };
}>;

const ToolRead = Data.taggedEnum<ToolRead>();

/** The newest release of a followed tool, by its own rules: a tag pattern, prereleases, or the latest release. */
const toolTag = Effect.fnUntraced(function* (
  tool: typeof Tool.Type,
  read: <A>(
    effect: Effect.Effect<A, GitHubError, GitHub>,
  ) => Effect.Effect<A, StepFailed>,
  validators: typeof Cached.Type,
) {
  if (tool.tags !== undefined) {
    const pattern = Option.liftThrowable(() => new RegExp(tool.tags ?? ""))();

    if (Option.isNone(pattern))
      return ToolRead.Skipped({ why: `has a tag pattern that isn't valid` });

    const tags = yield* read(
      notFound(
        Api.conditional(
          {
            endpoint: `repos/${tool.repo}/tags`,
            query: { per_page: 100 },
          },
          RestTags,
          validators,
        ),
      ),
    );

    if (Option.isNone(tags)) return ToolRead.Skipped({ why: "isn't there" });

    if (Predicate.isTagged(tags.value, "NotModified"))
      return ToolRead.Unchanged({ validators });

    const match = tags.value.value.find((tag) => pattern.value.test(tag.name));

    return ToolRead.Read({
      tag:
        match === undefined
          ? undefined
          : { tag: match.name, prerelease: false, publishedAt: "" },
      validators: tags.value.validators,
    });
  }

  const releases = yield* read(
    notFound(
      Api.conditional(
        {
          endpoint: `repos/${tool.repo}/releases`,
          query: { per_page: 10 },
        },
        RestReleases,
        validators,
      ),
    ),
  );

  if (Option.isNone(releases)) return ToolRead.Skipped({ why: "isn't there" });

  if (Predicate.isTagged(releases.value, "NotModified"))
    return ToolRead.Unchanged({ validators });

  const release = releases.value.value.find(
    (each) =>
      !each.draft &&
      each.published_at !== null &&
      (tool.prereleases === true || !each.prerelease),
  );

  return ToolRead.Read({
    tag:
      release === undefined
        ? undefined
        : {
            tag: release.tag_name,
            prerelease: release.prerelease,
            publishedAt: release.published_at ?? "",
          },
    validators: releases.value.validators,
  });
});

const checkUnreleased = Effect.fn("releases.checkUnreleased")(function* (
  input: StepInput<"releases">,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const checkouts = yield* Checkouts;

  const config = yield* (yield* WorkerConfig)
    .section(sectionKey, ReleasesConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));

  const explicit = input.repo ?? (yield* CurrentRun).bindings.repo;

  const names =
    explicit !== undefined
      ? [explicit]
      : Object.keys(config.repos).flatMap((name) =>
          isRepo(name) ? [name] : [],
        );

  const findings: Array<Finding> = [];

  for (const repo of names) {
    const repoConfig = Object.entries(config.repos).find(
      ([name]) => name.toLowerCase() === repo.toLowerCase(),
    )?.[1];

    const settings = settingsOf(repoConfig);
    const client = yield* access.client({ repo, use: "read" });

    const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
      effect.pipe(
        Effect.provideService(GitHub, client),
        Effect.mapError(failure),
      );

    const compared = yield* Effect.gen(function* () {
      const branch =
        repoConfig?.branch ??
        (yield* read(
          Api.json(
            { endpoint: `repos/${repo}`, method: "GET" },
            Schema.Struct({ default_branch: Schema.String }),
          ),
        ).pipe(Effect.map((info) => info.default_branch)));

      const latest = yield* read(
        notFound(
          Api.json(
            { endpoint: `repos/${repo}/releases/latest`, method: "GET" },
            Schema.Struct({
              tag_name: Schema.String,
              draft: Schema.Boolean,
              prerelease: Schema.Boolean,
            }),
          ),
        ),
      );

      if (
        Option.isSome(latest) &&
        (latest.value.draft || latest.value.prerelease)
      )
        return yield* new ReleaseError({
          message: "No published stable release is available",
        });

      const tag = Option.map(latest, (release) => release.tag_name);

      const clone = yield* checkouts
        .mirror(repo)
        .pipe(
          Effect.mapError(
            (error) => new ReleaseError({ message: error.message }),
          ),
        );

      const revision = (name: string) =>
        git(clone, ["rev-parse", "--verify", `${name}^{commit}`]).pipe(
          Effect.map((out) => out.trim()),
        );

      const head = yield* revision(`refs/remotes/origin/${branch}`);

      const releaseCommit = Option.isSome(tag)
        ? yield* revision(`refs/tags/${tag.value}`)
        : null;

      if (releaseCommit !== null) {
        const ancestor = yield* git(clone, [
          "merge-base",
          "--is-ancestor",
          releaseCommit,
          head,
        ]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

        if (!ancestor)
          return yield* new ReleaseError({
            message: `Release ${Option.getOrElse(tag, () => "")} isn't in ${branch}'s history`,
          });
      }

      const changes = yield* collect(
        clone,
        releaseCommit,
        head,
        settings,
        `${clone}/upkeep-upstreams`,
      );

      const classified = classify(changes.facts, settings, changes.updatesOnly);

      return {
        branch,
        tag: Option.getOrNull(tag),
        releaseCommit,
        commits: changes.commits.length,
        classified,
        errors: changes.errors,
      };
    }).pipe(
      Effect.catchTag("ReleaseError", (error) =>
        runLog.warn(`${repo}: ${error.message}`).pipe(Effect.as(undefined)),
      ),
    );

    if (compared === undefined) continue;

    const impact = highestImpact(
      compared.classified.map((finding) => finding.automaticImpact),
    );

    const hash = comparisonHash({
      repo,
      branch: compared.branch,
      releaseCommit: compared.releaseCommit,
      policyId: policyId(settings),
      findings: compared.classified,
    });

    const cursor = Option.getOrUndefined(
      yield* state.get(`due:${repo}`, DueCursor),
    );

    yield* runLog.info(
      `${repo}: ${compared.tag ?? "unreleased"} -> ${compared.branch}, ${compared.commits} commits, the policy suggests ${impact}${compared.errors.length > 0 ? `, ${compared.errors.length} unread` : ""}`,
    );

    if (impact === "none" || cursor?.hash === hash) continue;

    findings.push({
      key: `release-due:${repo}:${hash}`,
      kind: impact,
      summary: `${repo}: ${impact} release due`,
      repo,
      data: encodeDue({
        repo,
        branch: compared.branch,
        impact,
        hash,
        release: compared.tag,
        commits: compared.commits,
        changes: compared.classified
          .filter((finding) => finding.automaticImpact !== "none")
          .slice(0, 50)
          .map((finding) => ({
            path: finding.path,
            impact: finding.automaticImpact,
            reason: finding.reason,
          })),
      }),
    });
  }

  return findings;
});

const heldOf = Effect.fnUntraced(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
  title: string,
) {
  const held = yield* Held;
  const summary = findings.map((finding) => finding.summary).join("\n");

  const repos = [
    ...new Set(findings.flatMap((finding) => finding.repo ?? [])),
  ].toSorted();

  const [only] = repos;

  const item = yield* held.hold({
    key: `${context.run}:releases:${title}`,
    kind: "output",
    coordinator: context.coordinator,
    title,
    summary,
    choices: [],
    about: {
      run: context.run,
      ...(repos.length === 1 && only !== undefined && { repo: only }),
      subject: `releases:${title}:${repos.join(",")}`,
    },
  });

  return {
    outcome: "held",
    summary: `Held ${findings.length} ${title.toLowerCase()}`,
    findings,
    outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
    agent: false,
  } satisfies StepOutcome;
});

export const act = Effect.fn("releases.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"releases">,
  context: StepContext,
) {
  if (context.hold)
    return yield* heldOf(
      findings,
      context,
      input.mode === "released" ? "Releases" : "Releases due",
    );

  return input.mode === "released"
    ? yield* actReleased(findings, context)
    : yield* actUnreleased(findings, context);
});

export const actReleased = Effect.fn("releases.actReleased")(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const runs = yield* Runs;
  const log = yield* Log;
  const state = yield* StepState;
  const coordinators = yield* Coordinators;

  const items = findings.flatMap((finding) => {
    const data = decodeReleased(finding.data);

    return Option.isSome(data) ? [{ finding, data: data.value }] : [];
  });

  if (items.length !== findings.length)
    return yield* failed("The releases check left a finding it can't read");

  for (const { finding, data } of items) {
    yield* runs.emit({
      event: "release.found",
      ...(isRepo(data.repo) && { repo: data.repo }),
      package: data.package,
      version: data.tag,
      payload: {
        prerelease: data.prerelease,
        publishedAt: data.publishedAt,
        ...(data.tool !== undefined && { tool: data.tool }),
      },
    });

    if (data.tool === undefined) {
      const routed = isRepo(data.repo)
        ? yield* coordinators.route({ repo: data.repo })
        : yield* coordinators.route({});

      yield* log.append({
        key: `${context.run}:${finding.key}`,
        kind: "run",
        text: `${data.repo} ${data.tag} released`,
        notable: false,
        level: "info",
        coordinator: routed.coordinator,
        run: context.run,
        automation: context.automation,
      });
    }
  }

  // The cursor moves once everything is emitted, so a run that failed part way tells them all again
  for (const { data } of items) {
    if (data.cursor.tag !== undefined)
      yield* state.set(data.cursor.key, ToolCursor, { tag: data.cursor.tag });
    else if (data.cursor.at !== undefined)
      yield* state.set(data.cursor.key, Cursor, { at: data.cursor.at });
  }

  return {
    outcome: "done",
    summary: `New releases: ${items.map(({ data }) => `${data.repo.split("/").at(-1)} ${data.tag}`).join(", ")}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

const actUnreleased = Effect.fn("releases.actUnreleased")(function* (
  findings: ReadonlyArray<Finding>,
  _context: StepContext,
) {
  const runs = yield* Runs;
  const state = yield* StepState;

  const items = findings.flatMap((finding) => {
    const data = decodeDue(finding.data);

    return Option.isSome(data) ? [data.value] : [];
  });

  if (items.length !== findings.length)
    return yield* failed("The releases check left a finding it can't read");

  const outputs: Array<Output> = [];

  for (const due of items) {
    if (isRepo(due.repo))
      yield* runs.emit({
        event: "release.due",
        repo: due.repo,
        payload: { impact: due.impact },
      });

    outputs.push(
      Output.cases.Report.make({
        id: `release-due:${due.repo}:${due.hash}`,
        title: `${due.repo}: ${due.impact} release due`,
        markdown: [
          `${due.repo} has changes on ${due.branch} since ${due.release ?? "its start"} that call for a ${due.impact} release.`,
          "",
          ...due.changes.map(
            (change) =>
              `- \`${change.path}\` (${change.impact}): ${change.reason}`,
          ),
        ].join("\n"),
      }),
    );

    yield* state.set(`due:${due.repo}`, DueCursor, { hash: due.hash });
  }

  return {
    outcome: "done",
    summary: `Releases due: ${items.map((due) => `${due.repo} ${due.impact}`).join(", ")}`,
    findings,
    outputs,
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "releases",
  | ChildProcessSpawner.ChildProcessSpawner
  | Checkouts
  | Coordinators
  | CurrentRun
  | FileSystem.FileSystem
  | GitHubAccess
  | Held
  | Log
  | Path.Path
  | RunLog
  | Runs
  | StepState
  | Tracked
  | WorkerConfig
>({ id: "releases", check, act });
