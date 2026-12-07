/**
 * The sources job: check the sources each repository's `tooling.yml` follows,
 * such as specs, design systems and docs, and queue a `source-review` for
 * each repository with a changed one, a few a day, oldest change first. It
 * only reads: what was seen is kept on the server, so checking commits
 * nothing.
 */
import { Api } from "@timmo001/effect-gh";
import { Catalogue, type Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { reason } from "../Failure";
import { listed, Reporter, summary, trackedRepos } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { seen } from "../Sources";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { decode, missing, toolingFile } from "./drift";

export class SourcesFailed extends Schema.TaggedError<SourcesFailed>()(
  "SourcesFailed",
  { message: Schema.String },
) {}

const RepositoryInfo = Schema.Struct({
  archived: Schema.Boolean,
  fork: Schema.Boolean,
});

/** A repository's tooling.yml on its default branch, without a checkout. */
const toolingOf = (repo: string) =>
  Api.text({
    endpoint: `repos/${repo}/contents/${toolingFile}`,
    method: "GET",
    headers: { Accept: "application/vnd.github.raw+json" },
  }).pipe(Effect.flatMap(decode));

/** Check every link of one repository's sources. */
const checkRepository = Effect.fnUntraced(function* (
  repo: string,
  options: { readonly cwd: string; readonly trusted: string },
) {
  const info = yield* Api.json(
    { endpoint: `repos/${repo}`, method: "GET" },
    RepositoryInfo,
  );

  if (info.archived || info.fork) return [];

  // Tracked without a tooling.yml follows nothing
  const { sources } = yield* toolingOf(repo).pipe(
    Effect.catchIf(missing, () => Effect.succeed({ sources: [] })),
  );

  const checks = yield* Effect.forEach(
    sources.flatMap((source) => source.links.map((link) => ({ source, link }))),
    ({ source, link }) =>
      seen(source, link, options).pipe(
        Effect.map((value): Domain.SourceCheck => ({
          source: source.name,
          link,
          seen: value,
          error: null,
        })),
        Effect.catchCause((cause) =>
          RunLog.warn(`${repo}: ${source.name}: ${reason(cause)}`).pipe(
            Effect.as<Domain.SourceCheck>({
              source: source.name,
              link,
              seen: null,
              error: reason(cause),
            }),
          ),
        ),
      ),
    { concurrency: 4 },
  );

  yield* (yield* Reporter).recordSourceChecks(repo, checks);

  return checks;
});

/**
 * The monthly review: mark every source of every repository following any
 * pending a full review, against all it says rather than what changed, and
 * queue as many reviews as today allows. The `sources` job queues the rest
 * over the following days, oldest first. With decisions on record in the
 * wiki, a full review doesn't propose again what was dropped or put off.
 */
export const sourcesReview = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();

  // The repositories the sources job has seen follow any, as only they have
  // anything to review
  const repos = [
    ...new Set(
      (yield* reporter.sourceStates(
        yield* trackedRepos(Catalogue.sources.id),
      )).map((state) => state.repo),
    ),
  ].toSorted();

  if (repos.length === 0) return skipped;

  yield* reporter.pendFullReviews(repos);

  const { queued, waiting } = yield* reporter.queueSourceReviews(
    repos,
    settings.sources?.dailyRuns ?? 8,
  );

  yield* summary(
    [
      `Marked ${listed(repos)} for a full review`,
      `queued ${listed([...queued])}`,
      ...(waiting.length === 0
        ? []
        : [`${listed([...waiting])} follow on later days`]),
    ].join(", "),
  );
});

/** Check every repository's sources, then queue reviews of those that changed. */
export const sources = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const worktrees = yield* Worktrees.forRun("sources");
  const options = { cwd: worktrees.trusted, trusted: worktrees.trusted };

  // Each one's tooling.yml is read rather than found through code search,
  // which takes a while to index one that's just gained `sources:`. Tracking
  // for the job is the opt-in, so there are only a few.
  const repos = yield* trackedRepos(Catalogue.sources.id);

  const checks: Array<Domain.SourceCheck> = [];
  const failed: Array<string> = [];

  yield* Effect.forEach(
    repos,
    (repo) =>
      checkRepository(repo, options).pipe(
        Effect.tap((done) => Effect.sync(() => checks.push(...done))),
        Effect.catchCause((cause) =>
          RunLog.warn(`${repo}: ${reason(cause)}`).pipe(
            Effect.andThen(Effect.sync(() => failed.push(repo))),
          ),
        ),
      ),
    { concurrency: 2, discard: true },
  );

  if (checks.length === 0 && failed.length === 0) {
    yield* RunLog.info("No repository follows any sources");

    return skipped;
  }

  // Oldest change first, so a busy day's leftovers go first the next
  const pending = (yield* reporter.sourceStates(repos))
    .filter((state) => state.pending)
    .toSorted((a, b) => (a.changedAt ?? 0) - (b.changedAt ?? 0));

  const due = [...new Set(pending.map((state) => state.repo))];

  const { queued, waiting } =
    due.length === 0
      ? { queued: [], waiting: [] }
      : yield* reporter.queueSourceReviews(
          due,
          settings.sources?.dailyRuns ?? 8,
        );

  const unread = checks.filter((check) => check.error !== null).length;

  yield* summary(
    [
      `Checked ${checks.length} links in ${repos.length - failed.length} repositories`,
      `${pending.length} ${pending.length === 1 ? "source" : "sources"} changed`,
      `queued reviews of ${listed([...queued])}`,
      ...(waiting.length === 0
        ? []
        : [`${listed([...waiting])} wait for tomorrow`]),
      ...(unread === 0 ? [] : [`${unread} links couldn't be read`]),
      ...(failed.length === 0 ? [] : [`${listed(failed)} failed`]),
    ].join(", "),
  );

  // Every link failing points at something wrong here, worth a heal
  if (checks.length > 0 && unread === checks.length)
    return yield* new SourcesFailed({
      message: "No source could be read, so check this worker's network",
    });

  if (failed.length > 0 && failed.length === repos.length)
    return yield* new SourcesFailed({
      message: `Every repository failed: ${listed(failed)}`,
    });
}, Effect.scoped);
