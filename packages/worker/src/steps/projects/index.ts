/**
 * The `projects-candidates` step: the script check in front of a site's
 * project list update. `check` reads the owner's public repositories
 * (conditionally, newest push first) and finds each one made or pushed since
 * its cursor (`candidates.ts`), plus the repository a `release.found` firing
 * is about when it's the owner's. The first run only seeds the cursor. `act`
 * moves the cursor to the newest push read. Whether the site lists a
 * repository already, and whether it meets the bar, is the agent's to judge.
 */
import { Api, GitHub, type GitHubError } from "@timmo001/effect-gh";
import { RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  type Finding,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, Effect, Option, Predicate, Schema } from "effect";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { candidate, listable, newest, type Repo } from "./candidates.ts";

const failure = (error: GitHubError) =>
  githubFailure("projects-candidates", error);

const failed = (message: string) =>
  new StepFailed({ step: "projects-candidates", message, transient: false });

const ApiRepo = Schema.Struct({
  full_name: Schema.String,
  description: Schema.NullOr(Schema.String),
  topics: Schema.optionalKey(Schema.Array(Schema.String)),
  homepage: Schema.NullOr(Schema.String),
  fork: Schema.Boolean,
  is_template: Schema.optionalKey(Schema.Boolean),
  created_at: Schema.String,
  pushed_at: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  private: Schema.Boolean,
});

const Cursor = Schema.Struct({
  at: Schema.Number,
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

type Cursor = typeof Cursor.Type;

const same = (a: Cursor, b: Cursor) =>
  a.at === b.at && a.etag === b.etag && a.lastModified === b.lastModified;

const Data = Schema.Struct({
  repo: Schema.String,
  description: Schema.NullOr(Schema.String),
  topics: Schema.Array(Schema.String),
  homepage: Schema.NullOr(Schema.String),
  fork: Schema.Boolean,
  isTemplate: Schema.Boolean,
  createdAt: Schema.String,
  pushedAt: Schema.NullOr(Schema.String),
  /** Where the next read starts, once the agent has the findings. */
  next: Cursor,
});

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);

const isRepo = Schema.is(RepoSlug);

const pageSize = 100;

const cursorKey = (owner: string) => `projects:${owner}`;

const repoOf = (each: typeof ApiRepo.Type): Repo => ({
  name: each.full_name,
  description: each.description,
  topics: each.topics ?? [],
  homepage: each.homepage,
  fork: each.fork,
  isTemplate: each.is_template ?? false,
  createdAt: each.created_at,
  pushedAt: each.pushed_at,
  archived: each.archived,
  private: each.private,
});

export const check = Effect.fn("projects-candidates.check")(function* (
  input: StepInput<"projects-candidates">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const current = yield* CurrentRun;
  const now = yield* Clock.currentTimeMillis;
  const { owner } = input;
  const client = yield* access.asUser();

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const cursor = Option.getOrUndefined(
    yield* state.get(cursorKey(owner), Cursor),
  );

  const query = { type: "owner", sort: "pushed", per_page: pageSize } as const;

  const first = yield* read(
    Api.conditional(
      { endpoint: `users/${owner}/repos`, query },
      Schema.Array(ApiRepo),
      cursor === undefined
        ? {}
        : {
            ...(cursor.etag !== undefined && { etag: cursor.etag }),
            ...(cursor.lastModified !== undefined && {
              lastModified: cursor.lastModified,
            }),
          },
    ),
  );

  const fired =
    Predicate.isTagged(current.fired, "Upkeep") &&
    current.fired.event === "release.found" &&
    current.fired.repo !== undefined &&
    current.fired.repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`)
      ? current.fired.repo
      : undefined;

  const mentioned =
    fired === undefined
      ? []
      : [
          repoOf(
            yield* read(
              Api.json({ endpoint: `repos/${fired}`, method: "GET" }, ApiRepo),
            ),
          ),
        ].filter(listable);

  const listed = Predicate.isTagged(first, "NotModified")
    ? []
    : first.value.length < pageSize
      ? first.value
      : (yield* read(
          Api.pages(
            { endpoint: `users/${owner}/repos`, method: "GET", query },
            Schema.Array(ApiRepo),
          ),
        )).flat();

  // A list that hasn't changed keeps the validators it was read with
  const next: Cursor = Predicate.isTagged(first, "Modified")
    ? Object.assign({ at: now }, first.validators)
    : Object.assign({}, cursor, { at: now });

  if (cursor === undefined) {
    if (!context.hold) yield* state.set(cursorKey(owner), Cursor, next);

    yield* runLog.info(
      `First look at ${owner}'s repositories, nothing to read yet`,
    );
  }

  const since = cursor?.at ?? now;

  const fresh = listed.map(repoOf).filter((each) => candidate(each, since));

  const all = new Map<string, Repo>();

  for (const each of [...fresh, ...mentioned])
    all.set(each.name.toLowerCase(), each);

  const found = [...all.values()];
  const moved: Cursor = Object.assign({}, next, { at: newest(found, since) });

  if (found.length === 0) {
    if (cursor !== undefined && !context.hold && !same(cursor, moved))
      yield* state.set(cursorKey(owner), Cursor, moved);

    return [];
  }

  return found.map((each): Finding => ({
    key: `projects:${each.name}:${each.pushedAt ?? each.createdAt}`,
    summary: `${each.name} was ${each.pushedAt === null ? "made" : "pushed"}`,
    ...(isRepo(each.name) && { repo: each.name }),
    data: encodeData({
      repo: each.name,
      description: each.description,
      topics: each.topics,
      homepage: each.homepage,
      fork: each.fork,
      isTemplate: each.isTemplate,
      createdAt: each.createdAt,
      pushedAt: each.pushedAt,
      next: moved,
    }),
  }));
});

export const act = Effect.fn("projects-candidates.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"projects-candidates">,
  context: StepContext,
) {
  const state = yield* StepState;

  const decoded = findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return Option.isSome(data) ? [data.value] : [];
  });

  const head = decoded[0];

  if (head === undefined || decoded.length !== findings.length)
    return yield* failed("The projects check left a finding it can't read");

  if (!context.hold)
    yield* state.set(cursorKey(input.owner), Cursor, head.next);

  return {
    outcome: context.hold ? "held" : "done",
    summary: `${decoded.length} ${decoded.length === 1 ? "repository" : "repositories"} of ${input.owner} to weigh`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "projects-candidates",
  CurrentRun | GitHubAccess | RunLog | StepState
>({ id: "projects-candidates", check, act });
