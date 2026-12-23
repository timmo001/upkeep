/**
 * The right column's service over SQL and GitHub. A repository's commits are
 * read as the user (the newest `commitsPerRepo` on its default branch) and
 * kept for `keptFor`, or until a push webhook for it has landed, so a request
 * never fetches when nothing has changed. In Upkeep's repository each commit
 * is then marked against the build the server runs and each machine's: one
 * comparison per build, kept for as long as the branch's tip is the same,
 * lists the commits that build lacks.
 *
 * The catch-up is read from the Log (which work moved), the work store (which
 * of it is done), the held store (decisions answered since) and the commits
 * above; the point it counts from is the only thing stored, in
 * `catch_up_seen`.
 */
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorRef } from "@upkeep/api/coordinators/Schema";
import {
  type Source,
  sourceKey,
  watchedSources,
} from "@upkeep/api/coordinators/repos";
import * as Github from "@upkeep/api/github/Service";
import type { GitHubUnavailable } from "@upkeep/api/github/Schema";
import type { CoordinatorId, LogEntryId, WorkId } from "@upkeep/api/ids";
import { RepoSlug } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import {
  type CatchUp,
  type Commit,
  type CommitDetail,
  commitsListed,
  commitsMost,
  commitsPerRepo,
  upkeepRepo,
} from "@upkeep/api/sidebar";
import { buildOf } from "@upkeep/api/swap";
import * as Work from "@upkeep/api/work/Service";
import {
  Cache,
  Clock,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";
import { UserGitHub } from "../github/UserGitHub.ts";
import { RunningVersion } from "../host/guard.ts";
import { catchUpOf, firstLookBackMs } from "./catch-up.ts";
import { type Content, readCommit, readCompare } from "./commit-detail.ts";
import {
  type Builds,
  CommitReply,
  CompareReply,
  mark,
  type Missing,
  newestFirst,
  pageOf,
  type Read,
  readOf,
  reachesPage,
  reachesSince,
} from "./commits.ts";
import { type CommitsQuery, Sidebar } from "./Sidebar.ts";

/** How long a repository's commits are kept when no push has landed. */
const keptFor = 5 * 60 * 1000;

/** The most repositories a coordinator's commits are read from, as the brief's scan takes. */
const mostRepos = 30;

/** The most commits of one source that are read, in pages of `commitsPerRepo`. */
const mostPages = 30;

/** The most sources every coordinator's commits are read from together. */
const mostSources = 60;

/** The most comparisons kept: each holds up to 2 MiB of diff and the texts of its semantic diffs. */
const keptComparisons = 50;

/** A full sha names one commit for good; a branch or tag moves. */
const fullSha = /^[0-9a-f]{40}$/;

/** The most compared builds kept. */
const mostComparisons = 40;

/** The most commits whose pages are kept, and the most build-to-commit answers. */
const keptCommits = 200;
const keptContains = 400;

/** The pages of the log the catch-up reads, 200 rows each, newest first. */
const logPages = 5;

const openStates = ["backlog", "todo", "in-progress", "review"] as const;

interface Kept {
  readonly at: number;
  readonly reads: ReadonlyArray<Read>;
  /** How many pages of `commitsPerRepo` have been read. */
  readonly pages: number;
  /** Whether the last page read was the last there is. */
  readonly complete: boolean;
}

export const layerSql = Layer.effect(
  Sidebar,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const coordinators = yield* Coordinators.Service;
    const works = yield* Work.Service;
    const log = yield* Log.Service;
    const held = yield* Held.Service;
    const machines = yield* Machines.Service;
    const github = yield* Github.Service;
    const user = yield* UserGitHub;

    const kept = yield* Ref.make<ReadonlyMap<string, Kept>>(new Map());
    const compared = yield* Ref.make<ReadonlyMap<string, Missing>>(new Map());
    const lock = yield* Semaphore.make(1);

    // A commit never changes, so its page is read once; a failure is not kept
    const commitPages = yield* Cache.makeWith(
      (key: string) => {
        const [repo = "", sha = ""] = key.split("@");

        return readCommit(user, RepoSlug.make(repo), sha);
      },
      {
        capacity: keptCommits,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
      },
    );

    // Keys are newline-separated: a branch name can hold `@`, and no part a newline
    const comparisons = yield* Cache.makeWith(
      (key: string) => {
        const [repo = "", base = "", head = ""] = key.split("\n");

        return readCompare(user, RepoSlug.make(repo), base, head);
      },
      {
        capacity: keptComparisons,
        timeToLive: (exit) => {
          if (!Exit.isSuccess(exit)) return Duration.zero;

          return fullSha.test(exit.value.base) && fullSha.test(exit.value.head)
            ? Duration.infinity
            : Duration.minutes(1);
        },
      },
    );

    // What the default branch was at a point in the past, by `repo` and time,
    // for when the commits read can't say; a force-push changes the answer
    const tipsAt = yield* Cache.makeWith(
      (key: string) => {
        const [repo = "", since = ""] = key.split("\n");

        return user
          .use((client) =>
            client.rest(
              {
                method: "GET",
                endpoint: `repos/${repo}/commits`,
                query: {
                  until: new Date(Number(since)).toISOString(),
                  per_page: 1,
                },
              },
              Schema.Array(CommitReply),
            ),
          )
          .pipe(Effect.map((replies) => replies[0]?.sha));
      },
      {
        capacity: keptContains,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero,
      },
    );

    // Whether a build contains a commit, by `build...sha`: both are fixed, so
    // an answer holds. A build GitHub doesn't know is asked about again later
    const contains = yield* Cache.makeWith(
      (key: string) =>
        user
          .use((client) =>
            client.rest(
              {
                method: "GET",
                endpoint: `repos/${upkeepRepo}/compare/${key}`,
                query: { per_page: 1 },
              },
              Schema.Struct({ ahead_by: Schema.Int }),
            ),
          )
          .pipe(Effect.map((answer) => answer.ahead_by === 0)),
      {
        capacity: keptContains,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.infinity : Duration.minutes(5),
      },
    );

    /** Whether a push to the repository's default branch has landed since `at`. */
    const pushedSince = Effect.fnUntraced(function* (
      repo: RepoSlug,
      at: number,
    ) {
      const events = yield* github.events({
        repo,
        since: DateTime.makeUnsafe(at),
        limit: 20,
      });

      return events.some(
        (event) => event.event === "push" && event.defaultBranch !== false,
      );
    });

    const readSource = ({ repo, path }: Source, page: number) =>
      user
        .use((client) =>
          client.rest(
            {
              method: "GET",
              endpoint: `repos/${repo}/commits`,
              query: {
                per_page: commitsPerRepo,
                ...(page > 1 && { page }),
                ...(path !== undefined && { path }),
              },
            },
            Schema.Array(CommitReply),
          ),
        )
        .pipe(
          Effect.map((replies) => replies.map((reply) => readOf(repo, reply))),
        );

    /**
     * A source's commits: from the cache while it holds, else read again,
     * keeping what it held when GitHub fails. Older pages are read, and kept,
     * until `enough` says the reads reach as far as is asked for.
     */
    const commitsOf = Effect.fnUntraced(function* (
      source: Source,
      enough: (reads: ReadonlyArray<Read>) => boolean,
    ) {
      const key = sourceKey(source);
      const now = yield* Clock.currentTimeMillis;
      const cached = (yield* Ref.get(kept)).get(key);

      const usable =
        cached !== undefined &&
        now - cached.at < keptFor &&
        !(yield* pushedSince(source.repo, cached.at))
          ? cached
          : undefined;

      let current: Kept;

      if (usable === undefined) {
        const read = yield* readSource(source, 1).pipe(Effect.result);

        if (Result.isFailure(read))
          return cached === undefined
            ? yield* Effect.fail(read.failure)
            : cached.reads;

        const first: Kept = {
          at: now,
          reads: read.success,
          pages: 1,
          complete: read.success.length < commitsPerRepo,
        };

        yield* Ref.update(kept, (all) => new Map(all).set(key, first));
        current = first;
      } else current = usable;

      while (
        !current.complete &&
        current.pages < mostPages &&
        !enough(current.reads)
      ) {
        const more = yield* readSource(source, current.pages + 1).pipe(
          Effect.result,
        );

        if (Result.isFailure(more)) break;

        const known = new Set(current.reads.map((read) => read.sha));

        const next: Kept = {
          at: current.at,
          reads: [
            ...current.reads,
            ...more.success.filter((read) => !known.has(read.sha)),
          ],
          pages: current.pages + 1,
          complete: more.success.length < commitsPerRepo,
        };

        yield* Ref.update(kept, (all) => new Map(all).set(key, next));
        current = next;
      }

      return current.reads;
    });

    /** The commits of `main` a build lacks, from one comparison kept while the branch's tip stays; `undefined` when the build has no commit in it or GitHub can't say. */
    const missingFrom = Effect.fnUntraced(function* (
      version: string,
      tip: string,
    ) {
      const build = buildOf(version)?.commit;

      if (build === undefined) return undefined;

      const key = `${build}...${tip}`;
      const known = (yield* Ref.get(compared)).get(key);

      if (known !== undefined) return known;

      const answer = yield* user
        .use((client) =>
          client.rest(
            {
              method: "GET",
              endpoint: `repos/${upkeepRepo}/compare/${key}`,
            },
            CompareReply,
          ),
        )
        .pipe(Effect.result);

      if (Result.isFailure(answer)) return undefined;

      const missing: Missing = new Set(
        answer.success.commits.map((commit) => commit.sha),
      );

      yield* Ref.update(compared, (all) =>
        (all.size >= mostComparisons ? new Map() : new Map(all)).set(
          key,
          missing,
        ),
      );

      return missing;
    });

    /** The builds that run, each with what it lacks of the commits asked about. */
    const buildsFor = Effect.fnUntraced(function* <E, R>(
      missingFrom: (version: string) => Effect.Effect<Missing, E, R>,
    ) {
      const server = yield* RunningVersion;
      const running = yield* machines.list();

      return {
        server,
        serverMissing: yield* missingFrom(server),
        machines: yield* Effect.forEach(
          running.filter((machine) => machine.connected),
          (machine) =>
            Effect.map(missingFrom(machine.version), (missing) => ({
              name: machine.name ?? machine.id,
              missing,
            })),
        ),
      } satisfies Builds;
    });

    /** What a coordinator's commits are read from, or every active coordinator's when none is named. */
    const sourcesOf = Effect.fnUntraced(function* (
      coordinator: CoordinatorId | undefined,
    ) {
      if (coordinator !== undefined) {
        const self = yield* coordinators.get({ coordinator });

        const open = yield* works.list({
          coordinator: self.id,
          states: openStates,
        });

        return watchedSources(self, open).slice(0, mostRepos);
      }

      const open = yield* works.list({ states: openStates });
      const found = new Map<string, Source>();

      for (const self of yield* coordinators.list()) {
        if (self.state !== "active") continue;

        const mine = open.filter((item) => item.coordinator === self.id);

        for (const source of watchedSources(self, mine).slice(0, mostRepos))
          found.set(sourceKey(source), source);
      }

      return [...found.values()].slice(0, mostSources);
    });

    /** Every commit read from the sources, marked, newest first, and the repositories that couldn't be read. */
    const marked = Effect.fnUntraced(function* (
      sources: ReadonlyArray<Source>,
      enough: (reads: ReadonlyArray<Read>) => boolean = () => true,
    ) {
      const results = yield* lock.withPermit(
        Effect.forEach(
          sources,
          (source) =>
            commitsOf(source, enough).pipe(
              Effect.result,
              Effect.map((result) => ({ source, result })),
            ),
          { concurrency: 4 },
        ),
      );

      const reads: Array<Read> = [];

      const failed: Array<{
        readonly repo: RepoSlug;
        readonly reason: string;
      }> = [];

      let unavailable: GitHubUnavailable | undefined;

      for (const { source, result } of results) {
        if (Result.isSuccess(result)) reads.push(...result.success);
        else {
          unavailable ??= result.failure;
          failed.push({ repo: source.repo, reason: result.failure.message });
        }
      }

      if (
        sources.length > 0 &&
        failed.length === sources.length &&
        unavailable !== undefined
      )
        return yield* Effect.fail(unavailable);

      const tip = reads.find((read) => read.repo === upkeepRepo)?.sha;

      const builds =
        tip === undefined
          ? undefined
          : yield* buildsFor((version) => missingFrom(version, tip));

      return {
        commits: newestFirst(
          mark(
            [
              ...new Map(
                reads.map((read) => [`${read.repo}@${read.sha}`, read]),
              ).values(),
            ],
            builds,
          ),
        ),
        failed,
      };
    });

    /**
     * One comparison per repository of the listed commits (newest first), from
     * what its default branch was at `since` to the newest of them. A
     * repository with no commit that old, or that GitHub can't say for, has none.
     */
    const rangesSince = (
      sources: ReadonlyArray<Source>,
      read: ReadonlyArray<Commit>,
      listed: ReadonlyArray<Commit>,
      since: number,
    ) =>
      Effect.forEach(
        new Set(listed.map((commit) => commit.repo)),
        Effect.fnUntraced(function* (repo) {
          const made = listed.filter((commit) => commit.repo === repo);
          const head = made[0]?.sha;

          // A folder's commits can't say where the rest of the branch was
          const whole = sources.some(
            (source) => source.repo === repo && source.path === undefined,
          );

          const old = whole
            ? read.find((commit) => commit.repo === repo && commit.at <= since)
            : undefined;

          const base =
            old?.sha ??
            (yield* Cache.get(tipsAt, `${repo}\n${since}`).pipe(
              Effect.orElseSucceed(() => undefined),
            ));

          return head === undefined || base === undefined
            ? []
            : [{ repo, base, head, commits: made.length }];
        }),
        { concurrency: 4 },
      ).pipe(Effect.map((ranges) => ranges.flat()));

    const commits = Effect.fn("Sidebar.commits")(function* (
      input: CommitsQuery,
    ) {
      const scope = yield* sourcesOf(input.coordinator);

      const sources =
        input.repo === undefined
          ? scope
          : scope.filter((source) => source.repo === input.repo);

      const limit = Math.max(
        1,
        Math.min(input.limit ?? commitsListed, commitsMost),
      );

      const { since } = input;

      const found = yield* marked(sources, (reads) =>
        since === undefined
          ? reachesPage(reads, input.before, limit)
          : reachesSince(reads, since),
      );

      const listed =
        since === undefined
          ? found.commits
          : found.commits.filter((commit) => commit.at > since);

      const page = pageOf(listed, input.before, limit);

      return {
        commits: page.commits,
        ...(page.next !== undefined && { next: page.next }),
        ...(since !== undefined && {
          ranges: yield* rangesSince(sources, found.commits, listed, since),
        }),
        repos: [...new Set(scope.map((source) => source.repo))],
        notLive: listed.filter((commit) => commit.standing === "not-live")
          .length,
        failed: found.failed,
        at: yield* Clock.currentTimeMillis,
      };
    });

    const compare = Effect.fn("Sidebar.compare")(function* (input: {
      readonly repo: RepoSlug;
      readonly base: string;
      readonly head: string;
    }) {
      return yield* Cache.get(
        comparisons,
        `${input.repo}\n${input.base}\n${input.head}`,
      );
    });

    /** Whether the build `version` names lacks the commit: `undefined` when it names no commit or GitHub can't say. */
    const lacks = Effect.fnUntraced(function* (version: string, sha: string) {
      const build = buildOf(version)?.commit;

      if (build === undefined) return undefined;

      return yield* Cache.get(contains, `${build}...${sha}`).pipe(
        Effect.map((held): Missing => new Set(held ? [] : [sha])),
        Effect.orElseSucceed(() => undefined),
      );
    });

    const markedOne = Effect.fnUntraced(function* (content: Content) {
      const read: Read = {
        repo: content.repo,
        sha: content.sha,
        subject: "",
        author: content.author,
        at: content.at,
        url: content.url,
      };

      const builds =
        content.repo === upkeepRepo
          ? yield* buildsFor((version) => lacks(version, content.sha))
          : undefined;

      const [marked] = mark([read], builds);

      return {
        ...content,
        standing: marked?.standing ?? "pushed",
        ...(marked?.build !== undefined && { build: marked.build }),
        ...(marked?.behind !== undefined && { behind: marked.behind }),
      } satisfies CommitDetail;
    });

    const commit = Effect.fn("Sidebar.commit")(function* (input: {
      readonly repo: RepoSlug;
      readonly sha: string;
    }) {
      const content = yield* Cache.get(
        commitPages,
        `${input.repo}@${input.sha}`,
      );

      // Asked by a short sha: kept under the full one too, which parents name
      if (content.sha !== input.sha)
        yield* Cache.set(commitPages, `${input.repo}@${content.sha}`, content);

      return yield* markedOne(content);
    });

    const seenAt = Effect.fnUntraced(function* (coordinator: string) {
      const rows = yield* sql<{
        readonly seen_at: number;
      }>`SELECT seen_at FROM catch_up_seen WHERE coordinator = ${coordinator}`.pipe(
        Effect.orDie,
      );

      return rows[0]?.seen_at;
    });

    /** The ids of the work the log wrote a row for since `since`, once per row. */
    const touchedSince = Effect.fnUntraced(function* (
      coordinator: CoordinatorRef["coordinator"],
      since: number,
    ) {
      const touched: Array<WorkId> = [];
      let before: LogEntryId | undefined;

      for (let page = 0; page < logPages; page++) {
        const read = yield* log.read({
          coordinator,
          kinds: ["work"],
          limit: 200,
          ...(before !== undefined && { before }),
        });

        for (const entry of read.entries)
          if (
            DateTime.toEpochMillis(entry.at) > since &&
            entry.work !== undefined
          )
            touched.push(entry.work);

        const oldest = read.entries.at(-1);

        if (
          read.next === undefined ||
          oldest === undefined ||
          DateTime.toEpochMillis(oldest.at) < since
        )
          break;

        before = read.next;
      }

      return touched;
    });

    const catchUpSince = Effect.fnUntraced(function* (
      input: CoordinatorRef,
      point: number | undefined,
    ) {
      yield* coordinators.get(input);

      const now = yield* Clock.currentTimeMillis;
      const since = point ?? now - firstLookBackMs;

      const none: ReadonlyArray<Commit> = [];

      const read = yield* marked(yield* sourcesOf(input.coordinator)).pipe(
        Effect.catchTag("GitHubUnavailable", () =>
          Effect.succeed({ commits: none }),
        ),
      );

      const touched = yield* touchedSince(input.coordinator, since);

      const done = new Set<WorkId>();
      const created = new Set<WorkId>();

      yield* Effect.forEach(
        new Set(touched),
        (id) =>
          works.get({ work: id }).pipe(
            Effect.tap((work) =>
              Effect.sync(() => {
                if (work.state === "done") done.add(id);

                if (DateTime.toEpochMillis(work.createdAt) > since)
                  created.add(id);
              }),
            ),
            Effect.ignore,
          ),
        { concurrency: 8, discard: true },
      );

      const answered = (yield* held.list({
        coordinator: input.coordinator,
        states: ["answered"],
        area: "all",
      })).filter(
        (item) =>
          item.answer !== undefined &&
          DateTime.toEpochMillis(item.answer.at) > since,
      ).length;

      return catchUpOf({
        coordinator: input.coordinator,
        since,
        seen: point !== undefined,
        commits: read.commits,
        touched,
        done,
        created,
        answered,
      }) satisfies CatchUp;
    });

    const catchUp = Effect.fn("Sidebar.catchUp")(function* (
      input: CoordinatorRef,
    ) {
      return yield* catchUpSince(input, yield* seenAt(input.coordinator));
    });

    const markSeen = Effect.fn("Sidebar.markSeen")(function* (
      input: CoordinatorRef,
    ) {
      yield* coordinators.get(input);

      const now = yield* Clock.currentTimeMillis;

      yield* sql`INSERT INTO catch_up_seen (coordinator, seen_at)
        VALUES (${input.coordinator}, ${now})
        ON CONFLICT (coordinator) DO UPDATE SET seen_at = excluded.seen_at`.pipe(
        Effect.orDie,
      );

      return yield* catchUpSince(input, now);
    });

    return Sidebar.of({ commits, commit, compare, catchUp, markSeen });
  }),
);
