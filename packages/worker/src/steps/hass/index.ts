/**
 * The `hass-scan` step: the Home Assistant frontend's `hass` migration scan,
 * lifted from `pre-rebuild`'s report scanner. `check` finds the release it's
 * for (the tag that fired the run, else the default branch's tip), stops when
 * the cursor says that ref was already scanned, and otherwise scans a worktree
 * at it, one finding per section carrying what `act` writes up. `act` compares
 * with the previous scan and returns the report, proposes the wiki page
 * rewritten with the counts per release, logs one line and moves the cursor;
 * under `hold` it returns the report only and moves nothing.
 */
import { Api, GitHub, type GitHubError } from "@timmo001/effect-gh";
import { Service as Log } from "@upkeep/api/log/Service";
import { RepoSlug, WikiPath } from "@upkeep/api/ids";
import {
  defineStep,
  Output,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { HassConfig, sectionKey } from "./config.ts";
import {
  changesSince,
  Last,
  logLine,
  pageText,
  record,
  Release,
  renderReport,
  SectionFinding,
  snapshotOf,
} from "./history.ts";
import {
  describeSection,
  headlineOf,
  holdingOf,
  scanSections,
  sectionSnapshot,
} from "./scan.ts";

const defaultRepo = Schema.decodeSync(RepoSlug)("home-assistant/frontend");

const pagePath = Schema.decodeSync(WikiPath)(
  "repos/home-assistant/frontend/hass-migration",
);

const lastKey = "last";

const day = 24 * 60 * 60 * 1000;

const Data = Schema.Struct({
  ref: Schema.NonEmptyString,
  repo: RepoSlug,
  at: Schema.String,
  section: SectionFinding,
});

const decodeData = Schema.decodeUnknownOption(Data);

const Commit = Schema.Struct({ sha: Schema.String });

const failed = (message: string, transient = false) =>
  new StepFailed({ step: "hass-scan", message, transient });

const isGitHubError = (error: unknown): error is GitHubError =>
  Predicate.isTagged(error, "GitHubApiError") ||
  Predicate.isTagged(error, "GitHubTimeoutError") ||
  Predicate.isTagged(error, "GitHubNetworkError");

/** The release a firing is for: its version, as the tag. */
const releaseOf = (fired: CurrentRun["Service"]["fired"]) =>
  Predicate.isTagged(fired, "GitHub") || Predicate.isTagged(fired, "Upkeep")
    ? fired.version
    : undefined;

export const check = Effect.fn("hass-scan.check")(function* (
  input: StepInput<"hass-scan">,
  context: StepContext,
) {
  const worker = yield* WorkerConfig;
  const runLog = yield* RunLog;
  const checkouts = yield* Checkouts;
  const access = yield* GitHubAccess;
  const state = yield* StepState;
  const current = yield* CurrentRun;

  const config = yield* worker
    .section(sectionKey, HassConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));

  const sections =
    input.sections === undefined
      ? config.sections
      : config.sections.filter((section) =>
          input.sections?.includes(section.id),
        );

  if (sections.length === 0) {
    yield* runLog.info("There are no hass scan sections configured");

    return [];
  }

  const repo = input.repo ?? defaultRepo;
  const tag = releaseOf(current.fired);
  const last = yield* state.get(lastKey, Last);
  const client = yield* access.client({ repo, use: "read" });

  const sha =
    tag === undefined
      ? undefined
      : yield* Api.json(
          { endpoint: `repos/${repo}/commits/${tag}`, method: "GET" },
          Commit,
        ).pipe(
          Effect.provideService(GitHub, client),
          Effect.map((commit) => commit.sha),
          Effect.mapError((error) => githubFailure("hass-scan", error)),
        );

  if (tag !== undefined && Option.isSome(last) && last.value.ref === tag) {
    yield* runLog.info(`${tag} was already scanned`);

    return [];
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts
        .worktree({
          repo,
          name: "hass-scan",
          run: context.run,
          ...(sha !== undefined && { ref: sha }),
        })
        .pipe(
          Effect.mapError((error) =>
            failed(
              `Couldn't check out ${repo}: ${error.message}`,
              Predicate.isTagged(error, "GitFailed"),
            ),
          ),
        );

      const ref = tag ?? worktree.base;

      if (Option.isSome(last) && last.value.ref === ref) {
        yield* runLog.info(`${ref} was already scanned`);

        return [];
      }

      const now = yield* Clock.currentTimeMillis;
      const at = DateTime.formatIso(DateTime.makeUnsafe(now));

      const results = yield* scanSections(
        sections,
        {
          repository: repo,
          branch: worktree.ref,
          path: worktree.path,
          commit: worktree.base,
        },
        {
          since: Option.isSome(last)
            ? last.value.snapshot.at
            : DateTime.formatIso(DateTime.makeUnsafe(now - 30 * day)),
        },
      ).pipe(
        Effect.provideService(GitHub, client),
        Effect.mapError((error) =>
          isGitHubError(error)
            ? githubFailure("hass-scan", error)
            : failed(`The scan of ${repo} at ${ref} failed: ${error.message}`),
        ),
      );

      return results.map((result): Finding => {
        const described = describeSection(result);

        const section = {
          id: result.section.id,
          title: result.section.title,
          headline: headlineOf(result),
          body: described.body,
          missing: described.missing,
          holding: holdingOf(result),
          snapshot: sectionSnapshot(result),
        } satisfies SectionFinding;

        return {
          key: `hass-scan:${ref}:${section.id}`,
          kind: result.type,
          summary: `${section.title}: ${section.headline}`,
          repo,
          data: Schema.encodeSync(Data)({ ref, repo, at, section }),
        };
      });
    }),
  );
});

export const act = Effect.fn("hass-scan.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"hass-scan">,
  context: StepContext,
) {
  const wiki = yield* Wiki;
  const log = yield* Log;
  const runLog = yield* RunLog;
  const state = yield* StepState;

  const decoded = findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return Option.isSome(data) ? [data.value] : [];
  });

  const [first] = decoded;

  if (first === undefined)
    return {
      outcome: "nothing",
      summary: "There was nothing to write up",
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const { ref, repo, at } = first;
  const sections = decoded.map((each) => each.section);
  const holding = sections.reduce((sum, section) => sum + section.holding, 0);
  const last = yield* state.get(lastKey, Last);
  const snapshot = snapshotOf(at, sections);

  const markdown = renderReport({
    title: `${repo} hass migration ${ref}`,
    sections,
    changes: changesSince(Option.getOrUndefined(last), snapshot),
  });

  const output = Output.cases.Report.make({
    id: `hass-scan:${ref}`,
    title: `${repo} hass migration ${ref}`,
    markdown,
  });

  if (context.hold)
    return {
      outcome: "held",
      summary: `Held the scan of ${ref}: ${holding} files still take hass`,
      findings,
      outputs: [output],
      agent: false,
    } satisfies StepOutcome;

  const previous = Option.flatMap(last, (each) =>
    Option.fromUndefinedOr(each.history.at(-1)),
  );

  const history = record(
    Option.match(last, { onNone: () => [], onSome: (each) => each.history }),
    { ref, at, holding } satisfies Release,
  );

  const line = logLine({
    ref,
    holding,
    previous: Option.getOrUndefined(previous),
  });

  yield* wiki
    .propose({
      key: `${context.run}:hass-scan`,
      path: pagePath,
      kind: "fix",
      text: pageText({ repo, history, markdown }),
      why: line,
      by: { coordinator: context.coordinator },
    })
    .pipe(
      Effect.catchTags({
        ProposalInvalid: (error) =>
          runLog.warn(
            `The wiki refused the ${pagePath} page: ${error.message}`,
          ),
        PageNotFound: () =>
          runLog.warn(
            `${pagePath} isn't in the wiki, so its scan wasn't filed`,
          ),
      }),
    );

  yield* runLog.info(line);
  yield* log.append({
    key: `${context.run}:hass-scan`,
    kind: "check",
    text: line,
    notable: false,
    level: "info",
    coordinator: context.coordinator,
  });

  yield* state.set(lastKey, Last, { ref, snapshot, history });

  return {
    outcome: "done",
    summary: line,
    findings,
    outputs: [output],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "hass-scan",
  | WorkerConfig
  | RunLog
  | Checkouts
  | GitHubAccess
  | StepState
  | CurrentRun
  | Wiki
  | Log
  | FileSystem.FileSystem
  | Path.Path
>({ id: "hass-scan", check, act });
