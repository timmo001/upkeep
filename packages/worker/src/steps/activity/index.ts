/**
 * The `activity` step: what happened in each coordinator's repositories, for
 * the Log, and a refresh of the Attention cache. `check` reads, per
 * repository in a coordinator's remit, the commits on the default branch since
 * its cursor (the last 48 hours the first time), his own events and the review
 * requests and assignments made to him, skipping commits Upkeep's own runs
 * pushed (`Upkeep-Run`), which they already logged. `act` appends one log row
 * per item, moves the cursors, which `check` hands it on the first finding,
 * and asks the server to refresh Attention for each coordinator with a new
 * review request or assignment.
 */
import { GitHub, Api, type GitHubError } from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as GitHubService } from "@upkeep/api/github/Service";
import { CoordinatorId, Json, RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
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
import { Tracked } from "../../runtime/Tracked.ts";
import { botLogin, routine, trailered, webUrl } from "./routine.ts";

const failure = (error: GitHubError) => githubFailure("activity", error);

const failed = (message: string) =>
  new StepFailed({ step: "activity", message, transient: false });

/** How far back the first look at a repository or his events goes. */
const lookback = 48 * 60 * 60 * 1000;

const commitsPerPage = 100;

/** GitHub sends no more than 50 notifications a page, whatever is asked for. */
const threadsPerPage = 50;

const User = Schema.Struct({ login: Schema.String });

const Commit = Schema.Struct({
  sha: Schema.String,
  html_url: Schema.String,
  commit: Schema.Struct({
    message: Schema.String,
    committer: Schema.NullOr(Schema.Struct({ date: Schema.String })),
  }),
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  parents: Schema.Array(Schema.Struct({ sha: Schema.String })),
});

const CommitFiles = Schema.Struct({
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        patch: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const Event = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  actor: Schema.Struct({ login: Schema.String }),
  repo: Schema.Struct({ name: Schema.String }),
  created_at: Schema.String,
  payload: Schema.optionalKey(
    Schema.Struct({
      action: Schema.optionalKey(Schema.String),
      number: Schema.optionalKey(Schema.Int),
      pull_request: Schema.optionalKey(
        Schema.Struct({
          title: Schema.optionalKey(Schema.String),
          html_url: Schema.optionalKey(Schema.String),
          merged: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      issue: Schema.optionalKey(
        Schema.Struct({
          title: Schema.optionalKey(Schema.String),
          html_url: Schema.optionalKey(Schema.String),
        }),
      ),
      release: Schema.optionalKey(
        Schema.Struct({
          name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          tag_name: Schema.optionalKey(Schema.String),
          html_url: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const Thread = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  updated_at: Schema.String,
  subject: Schema.Struct({
    title: Schema.String,
    url: Schema.NullOr(Schema.String),
    type: Schema.String,
  }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

const CommitCursor = Schema.Struct({
  date: Schema.String,
  shas: Schema.Array(Schema.String),
});

/** The wanted events in the list as last read. Their ids can't be compared: GitHub numbers pushes in a range of their own, above every other event's. */
const EventCursor = Schema.Struct({
  seen: Schema.optionalKey(Schema.Array(Schema.String)),
  etag: Schema.optionalKey(Schema.String),
});

const wantedEvents = new Set([
  "PullRequestEvent",
  "IssuesEvent",
  "IssueCommentEvent",
  "PullRequestReviewEvent",
  "ReleaseEvent",
]);

const SignalCursor = Schema.Struct({ at: Schema.String });

/** What GitHub said about a list as last read, so asking again costs nothing while it hasn't changed. */
const Cached = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

/** A cursor to move once its findings are logged. */
const Move = Schema.Struct({ key: Schema.String, value: Json });

const Data = Schema.Struct({
  kind: Schema.Literals(["commit", "event", "review-request", "assignment"]),
  title: Schema.String,
  url: Schema.String,
  author: Schema.String,
  routine: Schema.Boolean,
  notable: Schema.Boolean,
  coordinator: CoordinatorId,
  repo: Schema.String,
  at: Schema.String,
  /** The cursors to move after every finding is logged, on the first finding. */
  moves: Schema.optionalKey(Schema.Array(Move)),
});

type Data = typeof Data.Type;

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);
const encodeJson = Schema.encodeSync(Schema.Json);
const encodeCached = Schema.encodeSync(Cached);

const isRepo = Schema.is(RepoSlug);

const first = (message: string) => message.split("\n")[0] ?? message;

const newer = (
  commit: typeof Commit.Type,
  cursor: typeof CommitCursor.Type | undefined,
) => {
  const date = commit.commit.committer?.date ?? "";

  if (cursor === undefined) return true;

  return (
    date > cursor.date ||
    (date === cursor.date && !cursor.shas.includes(commit.sha))
  );
};

export const check = Effect.fn("activity.check")(function* (
  input: StepInput<"activity">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const tracked = yield* Tracked;
  const coordinators = yield* Coordinators;
  const now = yield* Clock.currentTimeMillis;
  const client = yield* access.asUser();

  const asUser = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const all = yield* coordinators.list();

  const wanted = all.filter(
    (coordinator) =>
      coordinator.state === "active" &&
      (input.coordinator === undefined || coordinator.id === input.coordinator),
  );

  const repos = new Map<RepoSlug, CoordinatorId>();

  for (const coordinator of wanted)
    for (const repo of yield* tracked.of(coordinator.id))
      if (!repos.has(repo)) repos.set(repo, coordinator.id);

  const me = yield* asUser(Api.json({ endpoint: "user", method: "GET" }, User));

  const findings: Array<Finding> = [];
  const moves: Array<typeof Move.Type> = [];
  const since48 = new Date(now - lookback).toISOString();

  const add = (item: Data, key: string, summary: string) =>
    findings.push({
      key,
      kind: item.kind,
      summary,
      ...(isRepo(item.repo) && { repo: item.repo }),
      data: encodeData(item),
    });

  for (const [repo, coordinator] of repos) {
    const cursor = Option.getOrUndefined(
      yield* state.get(`commits:${repo}`, CommitCursor),
    );

    const repoClient = yield* access.client({ repo, use: "read" });

    const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
      effect.pipe(
        Effect.provideService(GitHub, repoClient),
        Effect.mapError(failure),
      );

    const commitQuery = {
      since: cursor?.date ?? since48,
      per_page: commitsPerPage,
    };

    // Only a cursor makes the question the same one twice, so only then is there anything to ask about
    const cached =
      cursor === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* state.get(`commits-cached:${repo}`, Cached),
          );

    const firstPage = yield* read(
      Api.conditional(
        { endpoint: `repos/${repo}/commits`, query: commitQuery },
        Schema.Array(Commit),
        cached ?? {},
      ),
    );

    if (Predicate.isTagged(firstPage, "NotModified")) continue;

    moves.push({
      key: `commits-cached:${repo}`,
      value: encodeJson(encodeCached(firstPage.validators)),
    });

    const pages =
      firstPage.value.length < commitsPerPage
        ? [firstPage.value]
        : yield* read(
            Api.pages(
              {
                endpoint: `repos/${repo}/commits`,
                method: "GET",
                query: commitQuery,
              },
              Schema.Array(Commit),
            ),
          );

    const commits = pages
      .flat()
      .filter((commit) => commit.parents.length <= 1 && newer(commit, cursor));

    if (commits.length === 0) continue;

    const newest = commits.reduce((a, b) =>
      (a.commit.committer?.date ?? "") >= (b.commit.committer?.date ?? "")
        ? a
        : b,
    );

    const date = newest.commit.committer?.date ?? cursor?.date ?? since48;

    const shas = [
      ...new Set([
        ...(cursor?.date === date ? cursor.shas : []),
        ...commits
          .filter((commit) => commit.commit.committer?.date === date)
          .map((commit) => commit.sha),
      ]),
    ];

    moves.push({
      key: `commits:${repo}`,
      value: encodeJson({ date, shas }),
    });

    for (const commit of commits) {
      if (trailered(commit.commit.message)) continue;

      const login = commit.author?.login ?? "";
      const bot = botLogin(login);

      const detail = yield* read(
        Api.json(
          { endpoint: `repos/${repo}/commits/${commit.sha}`, method: "GET" },
          CommitFiles,
        ),
      ).pipe(
        Effect.catchTag("StepFailed", (error) =>
          error.transient ? Effect.fail(error) : Effect.succeed({ files: [] }),
        ),
      );

      const quiet = routine(detail.files ?? [], bot);
      const mine = login.toLowerCase() === me.login.toLowerCase();

      add(
        {
          kind: "commit",
          title: first(commit.commit.message),
          url: commit.html_url,
          author: login,
          routine: quiet,
          notable: mine && !quiet,
          coordinator,
          repo,
          at: commit.commit.committer?.date ?? since48,
        },
        `activity:${repo}:${commit.sha}`,
        `${repo}: ${first(commit.commit.message)}`,
      );
    }
  }

  // His own events, anywhere
  const eventCursor = Option.getOrUndefined(
    Option.filter(
      yield* state.get(`events:${me.login}`, EventCursor),
      (cursor) => cursor.seen !== undefined,
    ),
  );

  const events = yield* asUser(
    Api.conditional(
      {
        endpoint: `users/${me.login}/events`,
        query: { per_page: 100 },
      },
      Schema.Array(Event),
      eventCursor?.etag === undefined ? {} : { etag: eventCursor.etag },
    ),
  );

  if (Predicate.isTagged(events, "Modified")) {
    const listed = events.value.filter((event) => wantedEvents.has(event.type));
    const seen = new Set(eventCursor?.seen);
    // Another coordinator's events, which a run for one leaves to be seen
    const left = new Set<string>();

    const fresh = listed
      .filter(
        (event) =>
          !seen.has(event.id) && Date.parse(event.created_at) >= now - lookback,
      )
      .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

    for (const event of fresh) {
      if (!isRepo(event.repo.name)) continue;

      const routed = yield* coordinators.route({ repo: event.repo.name });

      if (
        !wanted.some((coordinator) => coordinator.id === routed.coordinator)
      ) {
        if (input.coordinator !== undefined) left.add(event.id);

        continue;
      }

      const payload = event.payload;

      const subject =
        payload?.pull_request ??
        payload?.issue ??
        payload?.release ??
        undefined;

      const title =
        subject !== undefined &&
        "title" in subject &&
        subject.title !== undefined
          ? subject.title
          : `${event.type.replace(/Event$/, "")} ${payload?.action ?? ""}`.trim();

      add(
        {
          kind: "event",
          title,
          url: subject?.html_url ?? `https://github.com/${event.repo.name}`,
          author: event.actor.login,
          routine: false,
          notable: false,
          coordinator: routed.coordinator,
          repo: event.repo.name,
          at: event.created_at,
        },
        `activity:${event.repo.name}:event:${event.id}`,
        `${event.repo.name}: ${event.type.replace(/Event$/, "")} ${title}`,
      );
    }

    // Added to, so an event an older page brings back isn't logged twice
    const handled = listed.flatMap((event) =>
      left.has(event.id) ? [] : [event.id],
    );

    moves.push({
      key: `events:${me.login}`,
      value: encodeJson({
        seen: [...new Set([...handled, ...seen])].slice(0, 500),
        // Without it the next run reads the page again, for what was left
        ...(left.size === 0 &&
          events.validators.etag !== undefined && {
            etag: events.validators.etag,
          }),
      }),
    });
  }

  // Review requests and assignments made to him
  const signalCursor = Option.getOrUndefined(
    yield* state.get(`signals:${me.login}`, SignalCursor),
  );

  const signalQuery = {
    all: true,
    per_page: threadsPerPage,
    since: signalCursor?.at ?? since48,
  };

  const signalCached =
    signalCursor === undefined
      ? undefined
      : Option.getOrUndefined(
          yield* state.get(`signals-cached:${me.login}`, Cached),
        );

  const firstThreads = yield* asUser(
    Api.conditional(
      { endpoint: "notifications", query: signalQuery },
      Schema.Array(Thread),
      signalCached ?? {},
    ),
  );

  const threads = Predicate.isTagged(firstThreads, "NotModified")
    ? []
    : firstThreads.value.length < threadsPerPage
      ? [firstThreads.value]
      : yield* asUser(
          Api.pages(
            { endpoint: "notifications", method: "GET", query: signalQuery },
            Schema.Array(Thread),
          ),
        );

  if (Predicate.isTagged(firstThreads, "Modified"))
    moves.push({
      key: `signals-cached:${me.login}`,
      value: encodeJson(encodeCached(firstThreads.validators)),
    });

  const signals = threads
    .flat()
    .filter(
      (thread) =>
        (thread.reason === "review_requested" || thread.reason === "assign") &&
        (signalCursor === undefined || thread.updated_at > signalCursor.at),
    );

  for (const thread of signals) {
    if (!isRepo(thread.repository.full_name)) continue;

    const routed = yield* coordinators.route({
      repo: thread.repository.full_name,
    });

    if (!wanted.some((coordinator) => coordinator.id === routed.coordinator))
      continue;

    const request = thread.reason === "review_requested";

    add(
      {
        kind: request ? "review-request" : "assignment",
        title: thread.subject.title,
        url: webUrl(
          thread.subject.url ??
            `https://github.com/${thread.repository.full_name}`,
        ),
        author: me.login,
        routine: false,
        notable: true,
        coordinator: routed.coordinator,
        repo: thread.repository.full_name,
        at: thread.updated_at,
      },
      `activity:${thread.repository.full_name}:${thread.reason}:${thread.id}:${thread.updated_at}`,
      `${thread.repository.full_name}: ${request ? "review requested" : "assigned"}, ${thread.subject.title}`,
    );
  }

  const newestSignal = threads
    .flat()
    .reduce(
      (max, thread) => (thread.updated_at > max ? thread.updated_at : max),
      signalCursor?.at ?? "",
    );

  if (newestSignal !== "")
    moves.push({
      key: `signals:${me.login}`,
      value: encodeJson({ at: newestSignal }),
    });

  const [head, ...rest] = findings;

  if (head === undefined) {
    if (!context.hold)
      for (const move of moves)
        yield* state.set(move.key, Schema.Json, move.value);

    yield* runLog.info(
      `${repos.size} repositories read for ${wanted.map((each) => each.id).join(", ")}, nothing new (${context.run})`,
    );

    return [];
  }

  const withMoves = decodeData(head.data);

  if (Option.isNone(withMoves))
    return yield* failed("Couldn't read a finding it just made");

  return [
    Object.assign({}, head, {
      data: encodeData({ ...withMoves.value, moves }),
    }),
    ...rest,
  ] satisfies ReadonlyArray<Finding>;
});

export const act = Effect.fn("activity.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"activity">,
  context: StepContext,
) {
  const state = yield* StepState;
  const runLog = yield* RunLog;
  const log = yield* Log;
  const github = yield* GitHubService;

  const items = findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return Option.isSome(data) ? [{ finding, data: data.value }] : [];
  });

  if (items.length !== findings.length)
    return yield* failed("The activity check left a finding it can't read");

  if (context.hold)
    return {
      outcome: "held",
      summary: `Would log ${items.length} activity items`,
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const touched = new Set<CoordinatorId>();

  for (const { finding, data } of items) {
    yield* log.append({
      key: `${context.run}:${finding.key}`,
      kind: "work",
      text: finding.summary,
      notable: data.notable,
      level: "info",
      coordinator: data.coordinator,
      run: context.run,
      automation: context.automation,
      data: {
        kind: data.kind,
        url: data.url,
        author: data.author,
        routine: data.routine,
      },
    });
    touched.add(data.coordinator);
  }

  // The cursors move once the items are logged, so a refresh that fails
  // can't make the next run log them again
  for (const move of items[0]?.data.moves ?? [])
    yield* state.set(move.key, Schema.Json, move.value);

  // A search costs against GitHub's limit, so only what asks him something
  // refreshes Attention now; the sweep picks the rest up within the hour
  const asked = new Set(
    items.flatMap(({ data }) =>
      data.kind === "review-request" || data.kind === "assignment"
        ? [data.coordinator]
        : [],
    ),
  );

  for (const coordinator of asked)
    yield* github.refreshAttention({ coordinator }).pipe(
      Effect.catchTag("GitHubUnavailable", (error) =>
        runLog.warn(
          `Couldn't refresh ${coordinator}'s attention: ${error.message}`,
        ),
      ),
      Effect.asVoid,
    );

  yield* runLog.info(`Logged ${items.length} activity items`);

  return {
    outcome: "done",
    summary: `Logged ${items.length} activity items for ${[...touched].join(", ")}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "activity",
  | Coordinators
  | CurrentRun
  | GitHubAccess
  | GitHubService
  | Log
  | RunLog
  | StepState
  | Tracked
>({ id: "activity", check, act });
