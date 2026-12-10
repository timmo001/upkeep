/**
 * Shepherd's part of the store: the pull requests it looks after, pushed
 * branches waiting for one, the latest export of the session each was pushed
 * from, and each repository's setting. Everything about a pull request is
 * deleted with it, once it's merged, closed or removed. Kept apart from the
 * rest of the store so its rules read in one place.
 */
import { Api, Domain } from "@upkeep/api";
import { Clock, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type Statement } from "effect/sql";

/** The tables, as the store's migration makes them. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE shepherd_prs (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL COLLATE NOCASE,
      number INTEGER,
      branch TEXT NOT NULL,
      title TEXT,
      override TEXT,
      state TEXT NOT NULL,
      stopped TEXT,
      theirs INTEGER NOT NULL,
      confirm INTEGER NOT NULL,
      session TEXT,
      thread TEXT,
      machine TEXT,
      added_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  // One entry per pull request, and one per branch still waiting for one
  yield* sql`
    CREATE UNIQUE INDEX shepherd_prs_number ON shepherd_prs (repo, number)
    WHERE number IS NOT NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX shepherd_prs_pending ON shepherd_prs (repo, branch)
    WHERE number IS NULL
  `;
  // An export can run to megabytes, so it's kept apart from the list
  yield* sql`
    CREATE TABLE shepherd_sessions (
      pr TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      export TEXT NOT NULL,
      at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE shepherd_repos (
      repo TEXT PRIMARY KEY COLLATE NOCASE,
      setting TEXT NOT NULL
    )
  `;
});

/**
 * What a pass last read of each pull request, and what it noticed: each
 * event once, by its key, with the fix run that took it up.
 */
export const eventsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN head TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN read_mark TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN read_at INTEGER`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stale INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    CREATE TABLE shepherd_events (
      id TEXT PRIMARY KEY,
      pr TEXT NOT NULL,
      key TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT,
      author TEXT,
      trusted INTEGER NOT NULL,
      at INTEGER NOT NULL,
      run TEXT,
      UNIQUE (pr, key)
    )
  `;
});

/**
 * The fixes made on each pull request, and what a fix needs of it: the
 * branch it merges into, the copy of its session fixes reuse, and how many
 * fixes in a row failed.
 */
export const fixesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN base TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN fork TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN fork_worker TEXT`;
  yield* sql`
    ALTER TABLE shepherd_prs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0
  `;
  yield* sql`
    CREATE TABLE shepherd_fixes (
      run TEXT PRIMARY KEY,
      pr TEXT NOT NULL,
      worker TEXT NOT NULL,
      state TEXT NOT NULL,
      row TEXT,
      outcome TEXT,
      summary TEXT,
      commit_sha TEXT,
      pushed INTEGER NOT NULL DEFAULT 0,
      evidence TEXT,
      at INTEGER NOT NULL,
      ended_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX shepherd_fixes_pr ON shepherd_fixes (pr)`;
});

/**
 * How each fix is reported in the Plannotator Inbox and, while it's held,
 * your answer and what came of it; and per pull request, a held fix you sent
 * back for the next fix to start from, and Shepherd's own thread for it.
 */
export const reportsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN from_sha TEXT`;
  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN reported TEXT`;
  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN answer TEXT`;
  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN note TEXT`;
  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN settled TEXT`;
  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN settled_note TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN carry TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN report_thread TEXT`;
});

/** What each fix says on GitHub once it lands, and whether it has. */
export const talkMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN talk TEXT`;
  yield* sql`
    ALTER TABLE shepherd_fixes ADD COLUMN talked INTEGER NOT NULL DEFAULT 0
  `;
});

/**
 * When pull requests may be read and fixed, per pull request and per
 * repository, over where their work sites put them; and pausing all of
 * Shepherd.
 */
export const controlsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN hours TEXT`;
  yield* sql`
    CREATE TABLE shepherd_repo_hours (
      repo TEXT PRIMARY KEY COLLATE NOCASE,
      hours TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE shepherd_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      paused INTEGER NOT NULL
    )
  `;
});

/** The model and variant each fix's agent ran on, for its Inbox message. */
export const agentMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_fixes ADD COLUMN agent TEXT`;
});

/** The pull requests let go of as they merged or closed, still to be told. */
export const endedMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE shepherd_ended (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT,
      merged INTEGER NOT NULL,
      thread TEXT,
      machine TEXT,
      report_thread TEXT,
      fork_worker TEXT,
      at INTEGER NOT NULL
    )
  `;
});

/**
 * One fix per run and pull request, so a stack's fix keeps a row for each
 * of its pull requests: `position` is its layer, bottom first, and `lead`
 * marks the one the fix was claimed for. SQLite can't change a primary key,
 * so the table is made again.
 */
export const stackMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE shepherd_fixes_next (
      run TEXT NOT NULL,
      pr TEXT NOT NULL,
      worker TEXT NOT NULL,
      state TEXT NOT NULL,
      row TEXT,
      outcome TEXT,
      summary TEXT,
      commit_sha TEXT,
      pushed INTEGER NOT NULL DEFAULT 0,
      evidence TEXT,
      at INTEGER NOT NULL,
      ended_at INTEGER,
      from_sha TEXT,
      reported TEXT,
      answer TEXT,
      note TEXT,
      settled TEXT,
      settled_note TEXT,
      talk TEXT,
      talked INTEGER NOT NULL DEFAULT 0,
      agent TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      lead INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (run, pr)
    )
  `;
  yield* sql`
    INSERT INTO shepherd_fixes_next (
      run, pr, worker, state, row, outcome, summary, commit_sha, pushed,
      evidence, at, ended_at, from_sha, reported, answer, note, settled,
      settled_note, talk, talked, agent
    )
    SELECT
      run, pr, worker, state, row, outcome, summary, commit_sha, pushed,
      evidence, at, ended_at, from_sha, reported, answer, note, settled,
      settled_note, talk, talked, agent
    FROM shepherd_fixes
  `;
  yield* sql`DROP TABLE shepherd_fixes`;
  yield* sql`ALTER TABLE shepherd_fixes_next RENAME TO shepherd_fixes`;
  yield* sql`CREATE INDEX shepherd_fixes_pr ON shepherd_fixes (pr)`;
});

/** Each pull request's place in its GitHub stack, as the last pass read it. */
export const stackPlaceMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stack_number INTEGER`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stack_size INTEGER`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stack_position INTEGER`;
});

/**
 * A stop Shepherd made on its own, to ask you about in the Inbox:
 * `stop_asked` is empty until it's asked, then where, and null once there's
 * nothing to ask; `stop_worker` is the worker whose fix stopped it, and
 * `stop_at` when.
 */
export const stopsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stop_asked TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stop_worker TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN stop_at INTEGER`;
});

/**
 * A stop an agent's session holds while it works on the stack: `held_by` is
 * the session, `held_at` when, so a push from that session lets go of its
 * holds and nothing else.
 */
export const holdsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN held_by TEXT`;
  yield* sql`ALTER TABLE shepherd_prs ADD COLUMN held_at INTEGER`;
});

/** How long a notice of a pull request let go of waits to be told. */
const endedKeptFor = 7 * 24 * 60 * 60 * 1000;

const decodeTalk = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Domain.ShepherdTalk)),
);

/** A fix's talk as it's kept, which is never in the way of reading the fix. */
const talkOf = (kept: string | null): ReadonlyArray<Domain.ShepherdTalk> => {
  if (kept === null) return [];

  try {
    return decodeTalk(kept);
  } catch {
    return [];
  }
};

/** After this many fixes in a row fail, the pull request stops. */
export const maxAttempts = 3;

/**
 * Where a repository's setting starts until you pick one: Standard for Home
 * Assistant's, Light for your own (owned by the login the timeline job reads
 * as, or tracked on the server), and Strict for everything else. Hands-off
 * is only ever picked.
 */
export const startingSetting = (
  repo: string,
  yours: { readonly login: string; readonly tracked: ReadonlySet<string> },
): Domain.ShepherdSetting => {
  const lower = repo.toLowerCase();
  const owner = lower.split("/")[0] ?? "";

  if (owner === "home-assistant") return "standard";

  if (
    (yours.login !== "" && owner === yours.login.toLowerCase()) ||
    yours.tracked.has(lower)
  )
    return "light";

  return "strict";
};

const PrRow = Schema.Struct({
  id: Schema.String,
  repo: Domain.RepoName,
  number: Schema.NullOr(Schema.Int),
  branch: Schema.String,
  title: Schema.NullOr(Schema.String),
  override: Schema.NullOr(Domain.ShepherdSetting),
  state: Domain.ShepherdState,
  stopped: Schema.NullOr(Schema.String),
  theirs: Schema.Int,
  confirm: Schema.Int,
  session: Schema.NullOr(Schema.String),
  exported: Schema.Int,
  thread: Schema.NullOr(Schema.String),
  machine: Schema.NullOr(Schema.String),
  reportThread: Schema.NullOr(Schema.String),
  carry: Schema.NullOr(Schema.String),
  hours: Schema.NullOr(Domain.ShepherdHours),
  head: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  stackNumber: Schema.NullOr(Schema.Int),
  stackSize: Schema.NullOr(Schema.Int),
  stackPosition: Schema.NullOr(Schema.Int),
  fork: Schema.NullOr(Schema.String),
  forkWorker: Schema.NullOr(Schema.String),
  attempts: Schema.Int,
  stopAsked: Schema.NullOr(Schema.String),
  stopWorker: Schema.NullOr(Schema.String),
  stopAt: Schema.NullOr(Schema.Finite),
  heldBy: Schema.NullOr(Schema.String),
  heldAt: Schema.NullOr(Schema.Finite),
  readMark: Schema.NullOr(Schema.String),
  readAt: Schema.NullOr(Schema.Finite),
  stale: Schema.Int,
  waiting: Schema.Int,
  addedAt: Schema.Finite,
  updatedAt: Schema.Finite,
});

const decodePrs = Schema.decodeUnknownEffect(Schema.Array(PrRow));

const EventRow = Schema.Struct({
  id: Schema.String,
  pr: Schema.String,
  key: Schema.String,
  kind: Domain.ShepherdEventKind,
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
  author: Schema.NullOr(Schema.String),
  trusted: Schema.Int,
  at: Schema.Finite,
  run: Schema.NullOr(Schema.String),
});

const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow));

const toEvent = ({
  trusted,
  ...row
}: typeof EventRow.Type): Domain.ShepherdEvent => ({
  ...row,
  trusted: trusted !== 0,
});

const FixRow = Schema.Struct({
  run: Schema.String,
  pr: Schema.String,
  worker: Schema.String,
  state: Domain.ShepherdFixState,
  row: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Domain.ShepherdOutcome),
  summary: Schema.NullOr(Schema.String),
  fromSha: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  pushed: Schema.Int,
  evidence: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  reported: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Domain.ShepherdDecision),
  note: Schema.NullOr(Schema.String),
  settled: Schema.NullOr(Domain.ShepherdSettled),
  settledNote: Schema.NullOr(Schema.String),
  talk: Schema.NullOr(Schema.String),
  talked: Schema.Int,
  position: Schema.Int,
  lead: Schema.Int,
});

const decodeFixes = Schema.decodeUnknownEffect(Schema.Array(FixRow));

const toFix = ({
  fromSha,
  commitSha,
  pushed,
  talk,
  talked,
  position: _position,
  lead: _lead,
  ...row
}: typeof FixRow.Type): Domain.ShepherdFix => ({
  ...row,
  from: fromSha,
  commit: commitSha,
  pushed: pushed !== 0,
  talk: talkOf(talk),
  talked: talked !== 0,
});

const decodeRepos = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ repo: Domain.RepoName, setting: Domain.ShepherdSetting }),
  ),
);

/** A value given, or the one kept when it wasn't. */
const kept = <A>(given: A | undefined, before: A) =>
  given === undefined ? before : given;

/** The columns a pull request's setting, stop or resume changes. */
interface Changed {
  readonly override?: Domain.ShepherdSetting | null;
  readonly confirm?: number;
  readonly state?: Domain.ShepherdState;
  readonly stopped?: string | null;
  readonly stopAsked?: string | null;
  readonly heldBy?: string | null;
  readonly heldAt?: number | null;
  readonly hours?: Domain.ShepherdHours | null;
}

export class ShepherdError extends Schema.TaggedError<ShepherdError>()(
  "ShepherdError",
  { cause: Schema.Defect() },
) {}

/** What the store keeps for Shepherd. */
export interface ShepherdStore {
  /** Every pull request and branch, oldest first, with the repositories' settings. */
  readonly page: () => Effect.Effect<Domain.Shepherd, ShepherdError>;
  readonly pr: (
    id: string,
  ) => Effect.Effect<Domain.ShepherdPr, Api.ShepherdPrNotFound | ShepherdError>;
  /**
   * Take a pull request or a pushed branch, or update the one already kept:
   * a branch waiting for its pull request joins it once it's given. Someone
   * else's starts at Strict, waiting for you to confirm it.
   */
  readonly add: (
    added: Api.ShepherdAdd,
  ) => Effect.Effect<Domain.ShepherdPr, ShepherdError>;
  /** Forget a pull request and everything kept of it. */
  readonly remove: (
    id: string,
  ) => Effect.Effect<void, Api.ShepherdPrNotFound | ShepherdError>;
  /** Set a pull request's own setting, or null for its repository's, which confirms it. */
  readonly level: (
    id: string,
    setting: Domain.ShepherdSetting | null,
  ) => Effect.Effect<Domain.ShepherdPr, Api.ShepherdPrNotFound | ShepherdError>;
  readonly stop: (
    id: string,
    reason: string,
  ) => Effect.Effect<Domain.ShepherdPr, Api.ShepherdPrNotFound | ShepherdError>;
  /** Back to watching, or to waiting for its pull request when it has none. */
  readonly resume: (
    id: string,
  ) => Effect.Effect<Domain.ShepherdPr, Api.ShepherdPrNotFound | ShepherdError>;
  /**
   * Stop every layer of the pull request's stack, or just it outside one,
   * for a session that's about to work on it, with the fixes still running
   * on them, which finish and stay stopped.
   */
  readonly hold: (
    id: string,
    session: string,
  ) => Effect.Effect<Api.ShepherdHeld, Api.ShepherdPrNotFound | ShepherdError>;
  /** Resume what a session holds, and nothing else; the pull requests let go of. */
  readonly release: (
    session: string,
  ) => Effect.Effect<ReadonlyArray<Domain.ShepherdPr>, ShepherdError>;
  /** Set a repository's setting, or null for the one it starts on. */
  readonly setRepo: (
    repo: string,
    setting: Domain.ShepherdSetting | null,
  ) => Effect.Effect<Domain.ShepherdRepo, ShepherdError>;
  /** The latest export of the session a pull request was pushed from. */
  readonly session: (
    id: string,
  ) => Effect.Effect<
    Option.Option<Api.SessionExport>,
    Api.ShepherdPrNotFound | ShepherdError
  >;
  /** What was noticed on a pull request, newest first. */
  readonly events: (
    id: string,
  ) => Effect.Effect<
    ReadonlyArray<Domain.ShepherdEvent>,
    Api.ShepherdPrNotFound | ShepherdError
  >;
  /**
   * Take what a pass saw: forget merged and closed pull requests, join
   * branches to their pull requests, keep what it read and each event not
   * seen before.
   */
  readonly report: (
    seen: ReadonlyArray<Api.ShepherdSeen>,
  ) => Effect.Effect<Api.ShepherdReported, ShepherdError>;
  /**
   * Take an App event about pull requests: a closed one is forgotten, an
   * opened one joins its waiting branch, and anything else on a kept one
   * has the next pass read it in full. Returns how many it marked, joined
   * and forgot.
   */
  readonly onEvent: (event: Domain.GitHubEvent) => Effect.Effect<
    {
      readonly stale: number;
      readonly joined: number;
      readonly ended: number;
    },
    ShepherdError
  >;
  /** The fixes made on a pull request, newest first. */
  readonly fixes: (
    id: string,
  ) => Effect.Effect<
    ReadonlyArray<Domain.ShepherdFix>,
    Api.ShepherdPrNotFound | ShepherdError
  >;
  /** Whether a pull request has trusted events waiting and no fix under way. */
  readonly needsFix: () => Effect.Effect<boolean, ShepherdError>;
  /**
   * Take the next fix for the run `run` on `worker`: the pull request
   * waiting longest with trusted events no fix has taken up, which is fixing
   * until the fix ends. A fix whose run ended without saying so first frees
   * its pull request. None when nothing waits.
   */
  readonly claim: (
    run: string,
    worker: string,
  ) => Effect.Effect<Option.Option<Api.ShepherdClaim>, ShepherdError>;
  /**
   * End the fix the run `run` took. One that failed gives its events back
   * for the next fix, and the third in a row stops the pull request; one
   * that pushed brings the pull requests stacked on it up to date.
   */
  readonly finish: (
    run: string,
    result: Api.ShepherdFixResult,
  ) => Effect.Effect<void, ShepherdError>;
  /**
   * The worker's fixes still to report in the Inbox, and its held ones
   * waiting on your answer or for it to act on one, oldest first.
   */
  readonly reports: (
    worker: string,
  ) => Effect.Effect<ReadonlyArray<Api.ShepherdReport>, ShepherdError>;
  /**
   * Keep where a fix was reported, and the thread Shepherd opened for its
   * pull request when it had none.
   */
  readonly reported: (
    run: string,
    at: string,
    thread: string | null,
  ) => Effect.Effect<void, ShepherdError>;
  /**
   * The pull requests the worker's fixes stopped, still to ask you about or
   * waiting on your answer, and those resumed elsewhere since it asked.
   */
  readonly stops: (
    worker: string,
  ) => Effect.Effect<ReadonlyArray<Api.ShepherdStop>, ShepherdError>;
  /** Keep where a stop was asked about, and Shepherd's own thread when it opened one. */
  readonly stopAsked: (
    id: string,
    at: string,
    thread: string | null,
  ) => Effect.Effect<void, ShepherdError>;
  /**
   * Take your answer to a stop: resume it, leaving your note for the next
   * fix, or leave it stopped. Either way there's nothing more to ask. Whether
   * it was still stopped, so the answer was taken.
   */
  readonly stopAnswer: (
    id: string,
    given: Api.ShepherdStopAnswer,
  ) => Effect.Effect<boolean, ShepherdError>;
  /**
   * Take your answer to a held fix. The first one stands. Sending it back
   * leaves your note for the next fix, which starts from the held commit.
   */
  readonly answer: (
    run: string,
    given: Api.ShepherdFixAnswer,
  ) => Effect.Effect<
    Domain.ShepherdFix,
    Api.ShepherdFixNotFound | ShepherdError
  >;
  /** Record what came of a held fix once its worker acted on your answer. */
  readonly settle: (
    run: string,
    how: Api.ShepherdSettle,
  ) => Effect.Effect<void, ShepherdError>;
  /**
   * When a pull request may be read and fixed, over its repository's, or
   * null to take its repository's.
   */
  readonly hours: (
    id: string,
    hours: Domain.ShepherdHours | null,
  ) => Effect.Effect<Domain.ShepherdPr, Api.ShepherdPrNotFound | ShepherdError>;
  /**
   * When a repository's pull requests may be read and fixed, or null for
   * where its work sites put it.
   */
  readonly setRepoHours: (
    repo: string,
    hours: Domain.ShepherdHours | null,
  ) => Effect.Effect<Domain.ShepherdRepo, ShepherdError>;
  /**
   * The pull requests let go of as they merged or closed, still to be told
   * in the Inbox, oldest first; those a week old are dropped.
   */
  readonly ended: () => Effect.Effect<
    ReadonlyArray<Api.ShepherdEnded>,
    ShepherdError
  >;
  /** Take one to tell, so only one worker does: whether it was still there. */
  readonly takeEnded: (id: string) => Effect.Effect<boolean, ShepherdError>;
  /** Pause all of Shepherd, or carry on: while paused, nothing is read or fixed. */
  readonly pause: (paused: boolean) => Effect.Effect<boolean, ShepherdError>;
  /**
   * The pull request and event a fix's evidence is about, only for an event
   * that fix took up.
   */
  readonly evidenceFor: (
    run: string,
    event: string,
  ) => Effect.Effect<
    {
      readonly repo: string;
      readonly number: number;
      readonly event: Domain.ShepherdEvent;
    },
    Api.ShepherdFixNotFound | ShepherdError
  >;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const failed = (cause: unknown) => new ShepherdError({ cause });

  /** Your login and tracked repositories, which decide where settings start. */
  const yours = Effect.gen(function* () {
    const [state] = yield* sql<{ login: string }>`
      SELECT login FROM timeline_state WHERE id = 1
    `;

    const tracked = yield* sql<{ repo: string }>`SELECT repo FROM repos`;

    return {
      login: state?.login ?? "",
      tracked: new Set(tracked.map(({ repo }) => repo.toLowerCase())),
    };
  });

  const chosenRepos = sql`SELECT repo, setting FROM shepherd_repos`.pipe(
    Effect.flatMap(decodeRepos),
  );

  const repoHours = sql<{ repo: string; hours: string }>`
    SELECT repo, hours FROM shepherd_repo_hours
  `.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({ repo: Schema.String, hours: Domain.ShepherdHours }),
        ),
      ),
    ),
  );

  /** Each repository's setting, chosen or starting, and its hours, by its lowercased name. */
  const settingOf = Effect.gen(function* () {
    const chosen = new Map(
      (yield* chosenRepos).map((row) => [row.repo.toLowerCase(), row.setting]),
    );

    const hours = new Map(
      (yield* repoHours).map((row) => [row.repo.toLowerCase(), row.hours]),
    );

    const mine = yield* yours;

    return (repo: string): Domain.ShepherdRepo => {
      const picked = chosen.get(repo.toLowerCase());
      const when = hours.get(repo.toLowerCase()) ?? null;

      return picked === undefined
        ? {
            repo,
            setting: startingSetting(repo, mine),
            chosen: false,
            hours: when,
          }
        : { repo, setting: picked, chosen: true, hours: when };
    };
  });

  /** Whether all of Shepherd is paused. */
  const isPaused = sql<{ paused: number }>`
    SELECT paused FROM shepherd_control WHERE id = 1
  `.pipe(Effect.map(([row]) => (row?.paused ?? 0) !== 0));

  const select = (where: Statement.Fragment) =>
    sql`
      SELECT shepherd_prs.*,
        EXISTS (SELECT 1 FROM shepherd_sessions WHERE pr = shepherd_prs.id) AS exported,
        (
          SELECT count(*) FROM shepherd_events
          WHERE pr = shepherd_prs.id AND trusted = 1 AND run IS NULL
        ) AS waiting
      FROM shepherd_prs
      WHERE ${where}
      ORDER BY added_at, id
    `.pipe(Effect.flatMap(decodePrs));

  /** A fix held for your answer that nothing has come of yet. */
  const heldFix = sql`
    state = 'done' AND outcome IN ('ask', 'follow-up') AND pushed = 0
    AND settled IS NULL AND pr IN (SELECT id FROM shepherd_prs)
  `;

  /** The newest event of each pull request, by its ID. */
  const lastEvents = sql`
    SELECT * FROM shepherd_events AS event
    WHERE event.id = (
      SELECT id FROM shepherd_events
      WHERE pr = event.pr ORDER BY at DESC, id DESC LIMIT 1
    )
  `.pipe(
    Effect.flatMap(decodeEvents),
    Effect.map((rows) => new Map(rows.map((row) => [row.pr, toEvent(row)]))),
  );

  /** Pull request rows as the API has them, with what decides their settings. */
  const withSettings = Effect.gen(function* () {
    const repoSetting = yield* settingOf;
    const last = yield* lastEvents;

    return {
      repoSetting,
      toPr: ({
        theirs,
        confirm,
        exported,
        stale,
        carry: _carry,
        stopAsked: _stopAsked,
        stopWorker: _stopWorker,
        stopAt: _stopAt,
        stackNumber,
        stackSize,
        stackPosition,
        ...row
      }: typeof PrRow.Type): Domain.ShepherdPr => ({
        ...row,
        stack:
          stackNumber === null || stackSize === null || stackPosition === null
            ? null
            : { number: stackNumber, size: stackSize, position: stackPosition },
        setting: row.override ?? repoSetting(row.repo).setting,
        theirs: theirs !== 0,
        confirm: confirm !== 0,
        exported: exported !== 0,
        stale: stale !== 0,
        lastEvent: last.get(row.id) ?? null,
      }),
    };
  });

  const found = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* select(sql`id = ${id}`);

    if (row === undefined) return yield* new Api.ShepherdPrNotFound({ id });

    return (yield* withSettings).toPr(row);
  });

  /** One just written, which is there. */
  const written = (id: string) =>
    found(id).pipe(Effect.catchTag("ShepherdPrNotFound", Effect.die));

  const page = Effect.fn("Shepherd.page")(function* () {
    const { repoSetting, toPr } = yield* withSettings;
    const prs = (yield* select(sql`1 = 1`)).map(toPr);
    const chosen = yield* chosenRepos;
    const hours = yield* repoHours;

    const repos = new Map<string, Domain.ShepherdRepo>();

    for (const { repo } of [...chosen, ...hours, ...prs])
      if (!repos.has(repo.toLowerCase()))
        repos.set(repo.toLowerCase(), repoSetting(repo));

    const held = (yield* sql`
      SELECT * FROM shepherd_fixes WHERE ${heldFix} ORDER BY at, run, position
    `.pipe(Effect.flatMap(decodeFixes))).map(toFix);

    return {
      paused: yield* isPaused,
      prs,
      repos: [...repos.values()].toSorted((a, b) =>
        a.repo.localeCompare(b.repo),
      ),
      held,
    };
  }, Effect.mapError(failed));

  const pr = (id: string) =>
    found(id).pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(failed(cause)),
        SchemaError: (cause) => Effect.fail(failed(cause)),
      }),
    );

  const keepSession = Effect.fnUntraced(function* (
    id: string,
    added: Api.ShepherdAdd,
    now: number,
  ) {
    if (
      added.export === undefined ||
      added.export === null ||
      added.session === undefined ||
      added.session === null
    )
      return;

    yield* sql`
      INSERT OR REPLACE INTO shepherd_sessions ${sql.insert({
        pr: id,
        session: added.session,
        export: added.export,
        at: now,
      })}
    `;
  });

  /**
   * Note a pull request that merged or closed, to tell in the Inbox, before
   * it's forgotten. A branch that never had one has nothing to tell.
   */
  const noteEnded = (
    row: {
      readonly id: string;
      readonly repo: string;
      readonly number: number | null;
      readonly title: string | null;
      readonly thread: string | null;
      readonly machine: string | null;
      readonly reportThread: string | null;
      readonly forkWorker: string | null;
    },
    merged: boolean,
    now: number,
  ) =>
    row.number === null
      ? Effect.void
      : sql`
          INSERT INTO shepherd_ended ${sql.insert({
            id: row.id,
            repo: row.repo,
            number: row.number,
            title: row.title,
            merged: merged ? 1 : 0,
            thread: row.thread,
            machine: row.machine,
            reportThread: row.reportThread,
            forkWorker: row.forkWorker,
            at: now,
          })}
          ON CONFLICT (id) DO NOTHING
        `.pipe(Effect.asVoid);

  /** Delete a pull request and everything kept of it. */
  const forget = (id: string) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM shepherd_sessions WHERE pr = ${id}`;
      yield* sql`DELETE FROM shepherd_events WHERE pr = ${id}`;
      yield* sql`DELETE FROM shepherd_fixes WHERE pr = ${id}`;
      yield* sql`DELETE FROM shepherd_prs WHERE id = ${id}`;
    });

  /**
   * A branch that was waiting takes its pull request: it moves on to
   * watching, unless it's stopped. When that pull request is already kept
   * apart, the waiting branch goes and the pull request stays. Returns the
   * one kept.
   */
  const join = Effect.fnUntraced(function* (
    waiting: { readonly id: string; readonly repo: string },
    number: number,
    title: string | null,
    now: number,
  ) {
    const [other] = yield* select(
      sql`repo = ${waiting.repo} AND number = ${number} AND id != ${waiting.id}`,
    );

    if (other !== undefined) {
      yield* forget(waiting.id);

      return other.id;
    }

    yield* sql`
      UPDATE shepherd_prs SET
        number = ${number},
        title = coalesce(${title}, title),
        state = CASE WHEN state = 'pending' THEN 'watching' ELSE state END,
        updated_at = ${now}
      WHERE id = ${waiting.id}
    `;

    return waiting.id;
  });

  const add = Effect.fn("Shepherd.add")(
    function* (added: Api.ShepherdAdd) {
      const now = yield* Clock.currentTimeMillis;
      const number = added.number ?? null;

      // A pull request added by its number alone has its branch filled in
      // by its first read
      const branch = added.branch ?? null;

      // The pull request itself, or else its branch still waiting for it
      const rows = yield* select(
        number === null
          ? sql`repo = ${added.repo} AND branch = ${branch} AND number IS NULL`
          : sql`repo = ${added.repo} AND (number = ${number} OR (number IS NULL AND branch = ${branch}))`,
      );

      const match =
        rows.find((row) => number !== null && row.number === number) ?? rows[0];

      if (match === undefined) {
        const id = yield* random.ulid;
        const theirs = added.theirs === true;

        yield* sql`
          INSERT INTO shepherd_prs ${sql.insert({
            id,
            repo: added.repo,
            number,
            branch: branch ?? "",
            title: added.title ?? null,
            override: theirs ? "strict" : null,
            state: number === null ? "pending" : "watching",
            stopped: null,
            theirs: theirs ? 1 : 0,
            confirm: theirs ? 1 : 0,
            session: added.session ?? null,
            thread: added.thread ?? null,
            machine: added.machine ?? null,
            addedAt: now,
            updatedAt: now,
          })}
        `;
        yield* keepSession(id, added, now);

        return yield* written(id);
      }

      // A waiting branch takes its pull request, or gives way to it
      const id =
        match.number === null && number !== null
          ? yield* join(match, number, added.title ?? null, now)
          : match.id;

      const [existing = match] = yield* select(sql`id = ${id}`);

      // Someone else's pull request found out late still asks you, once
      const theirs = added.theirs === true && existing.theirs === 0;

      // What a push carries replaces what's kept, and nothing else does
      yield* sql`
        UPDATE shepherd_prs SET ${sql.update({
          title: kept(added.title, existing.title),
          session: kept(added.session, existing.session),
          thread: kept(added.thread, existing.thread),
          machine: kept(added.machine, existing.machine),
          branch: branch ?? existing.branch,
          theirs: theirs ? 1 : existing.theirs,
          confirm: theirs ? 1 : existing.confirm,
          override: theirs
            ? (existing.override ?? "strict")
            : existing.override,
          updatedAt: now,
        })}
        WHERE id = ${existing.id}
      `;
      yield* keepSession(existing.id, added, now);

      return yield* written(existing.id);
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const events = Effect.fn("Shepherd.events")(function* (id: string) {
    yield* pr(id);

    return (yield* sql`
      SELECT * FROM shepherd_events WHERE pr = ${id} ORDER BY at DESC, id DESC
    `.pipe(Effect.flatMap(decodeEvents), Effect.mapError(failed))).map(toEvent);
  });

  const report = Effect.fn("Shepherd.report")(
    function* (seen: ReadonlyArray<Api.ShepherdSeen>) {
      const now = yield* Clock.currentTimeMillis;
      let added = 0;
      let joined = 0;
      let ended = 0;

      for (const one of seen) {
        const [current] = yield* select(sql`id = ${one.id}`);

        if (current === undefined) continue;

        if (one.state === "merged" || one.state === "closed") {
          yield* noteEnded(current, one.state === "merged", now);
          yield* forget(current.id);
          ended += 1;

          continue;
        }

        const id =
          current.number === null && one.number !== undefined
            ? yield* join(current, one.number, one.title ?? null, now)
            : current.id;

        if (current.number === null && one.number !== undefined) joined += 1;

        // Work outside working time waits, and watches again once it's back
        const offHours = one.offHours === true ? 1 : 0;

        yield* sql`
          UPDATE shepherd_prs SET
            state = CASE
              WHEN ${offHours} = 1 AND state = 'watching' THEN 'off-hours'
              WHEN ${offHours} = 0 AND state = 'off-hours' THEN 'watching'
              ELSE state
            END,
            head = coalesce(${one.head}, head),
            branch = coalesce(${one.branch ?? null}, branch),
            base = coalesce(${one.base ?? null}, base),
            stack_number = ${one.stack === undefined ? sql`stack_number` : (one.stack?.number ?? null)},
            stack_size = ${one.stack === undefined ? sql`stack_size` : (one.stack?.size ?? null)},
            stack_position = ${one.stack === undefined ? sql`stack_position` : (one.stack?.position ?? null)},
            title = coalesce(${one.title ?? null}, title),
            read_mark = coalesce(${one.readMark ?? null}, read_mark),
            read_at = ${one.readMark === undefined ? sql`read_at` : now},
            stale = ${one.readMark === undefined ? sql`stale` : 0}
          WHERE id = ${id}
        `;

        // A fix held for you may settle a conflict already, such as one that
        // merged the base, so the conflict waits for your answer; still
        // there after it, the next read brings it again
        const holding = yield* sql`
          SELECT run FROM shepherd_fixes
          WHERE pr = ${id} AND answer IS NULL AND ${heldFix}
        `;

        for (const event of one.events) {
          if (event.kind === "conflict" && holding.length > 0) continue;

          const rows = yield* sql`
            INSERT INTO shepherd_events ${sql.insert({
              id: yield* random.ulid,
              pr: id,
              key: event.key,
              kind: event.kind,
              title: event.title,
              url: event.url,
              author: event.author,
              trusted: event.trusted ? 1 : 0,
              at: event.at,
              run: null,
            })}
            ON CONFLICT (pr, key) DO NOTHING
            RETURNING id
          `;

          added += rows.length;
        }
      }

      return { added, joined, ended };
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const onEvent = Effect.fn("Shepherd.onEvent")(
    function* (event: Domain.GitHubEvent) {
      const about = event.pullRequest;

      if (about === undefined || about === null)
        return { stale: 0, joined: 0, ended: 0 };

      const now = yield* Clock.currentTimeMillis;

      const matched = yield* select(
        sql`repo = ${event.repo} AND (${
          about.numbers.length === 0 ? sql`0` : sql.in("number", about.numbers)
        } OR (number IS NULL AND branch = ${about.branch ?? ""}))`,
      );

      if (event.event === "pull_request" && event.action === "closed") {
        const closed = matched.filter((row) => row.number !== null);

        for (const row of closed) {
          yield* noteEnded(row, about.merged, now);
          yield* forget(row.id);
        }

        return { stale: 0, joined: 0, ended: closed.length };
      }

      const [number] = about.numbers;
      let joined = 0;

      if (event.event === "pull_request" && number !== undefined)
        for (const row of matched)
          if (row.number === null) {
            yield* join(row, number, about.title, now);
            joined += 1;
          }

      // Anything else on a kept pull request has the next pass read it in full
      const ids = matched.map((row) => row.id);

      if (ids.length > 0)
        yield* sql`UPDATE shepherd_prs SET stale = 1 WHERE ${sql.in("id", ids)}`;

      return { stale: ids.length, joined, ended: 0 };
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const endedList = Effect.fn("Shepherd.ended")(
    function* () {
      const now = yield* Clock.currentTimeMillis;

      // One no worker could tell in a week isn't news any more
      yield* sql`DELETE FROM shepherd_ended WHERE at < ${now - endedKeptFor}`;

      const rows = yield* sql<{
        readonly id: string;
        readonly repo: string;
        readonly number: number;
        readonly title: string | null;
        readonly merged: number;
        readonly thread: string | null;
        readonly machine: string | null;
        readonly reportThread: string | null;
        readonly forkWorker: string | null;
        readonly at: number;
      }>`SELECT * FROM shepherd_ended ORDER BY at`;

      return rows.map((row): Api.ShepherdEnded => ({
        ...row,
        merged: row.merged !== 0,
      }));
    },
    Effect.catchTag("SqlError", (cause) => Effect.fail(failed(cause))),
  );

  const takeEnded = Effect.fn("Shepherd.takeEnded")(
    function* (id: string) {
      const taken = yield* sql<{ readonly id: string }>`
        DELETE FROM shepherd_ended WHERE id = ${id} RETURNING id
      `;

      return taken.length > 0;
    },
    Effect.catchTag("SqlError", (cause) => Effect.fail(failed(cause))),
  );

  const remove = Effect.fn("Shepherd.remove")(
    function* (id: string) {
      yield* found(id);
      yield* forget(id);
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  /** Change one pull request's columns and return it. */
  const change = (id: string, columns: Changed) =>
    Effect.gen(function* () {
      yield* found(id);
      yield* sql`
        UPDATE shepherd_prs SET ${sql.update({
          ...columns,
          updatedAt: yield* Clock.currentTimeMillis,
        })}
        WHERE id = ${id}
      `;

      return yield* found(id);
    }).pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(failed(cause)),
        SchemaError: (cause) => Effect.fail(failed(cause)),
      }),
    );

  const level = Effect.fn("Shepherd.level")(function* (
    id: string,
    setting: Domain.ShepherdSetting | null,
  ) {
    return yield* change(id, { override: setting, confirm: 0 });
  });

  const stop = Effect.fn("Shepherd.stop")(function* (
    id: string,
    reason: string,
  ) {
    return yield* change(id, { state: "stopped", stopped: reason });
  });

  const resume = Effect.fn("Shepherd.resume")(function* (id: string) {
    const current = yield* pr(id);

    // A stop not asked about yet needn't be; one asked about is told it's
    // resumed, in its thread, by the worker that asked
    yield* sql`
      UPDATE shepherd_prs SET stop_asked = NULL
      WHERE id = ${id} AND stop_asked = ''
    `.pipe(Effect.mapError(failed));

    return yield* change(id, {
      state: current.number === null ? "pending" : "watching",
      stopped: null,
      heldBy: null,
      heldAt: null,
    });
  });

  const hold = Effect.fn("Shepherd.hold")(
    function* (id: string, session: string) {
      const one = yield* pr(id);
      const now = yield* Clock.currentTimeMillis;

      // A stack is held whole: a fix on one layer carries up the others
      const ids =
        one.stack === null
          ? [one.id]
          : (yield* select(
              sql`repo = ${one.repo} AND stack_number = ${one.stack.number}`,
            )).map((row) => row.id);

      // A fix already under way finishes, pushing what it would have; its end
      // leaves the pull request stopped, so the hold outlasts it
      const running = yield* sql<{ readonly run: string }>`
      SELECT DISTINCT run FROM shepherd_fixes
      WHERE state = 'running' AND ${sql.in("pr", ids)}
    `;

      const held: Array<Domain.ShepherdPr> = [];

      for (const layer of ids)
        held.push(
          yield* change(layer, {
            state: "stopped",
            stopped: `Held while session ${session} works on the stack`,
            heldBy: session,
            heldAt: now,
          }),
        );

      return { layers: held, running: running.map(({ run }) => run), at: now };
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const letGo = Effect.fn("Shepherd.release")(
    function* (session: string) {
      const held = yield* select(sql`held_by = ${session}`);
      const released: Array<Domain.ShepherdPr> = [];

      for (const row of held)
        released.push(
          yield* change(row.id, {
            state: row.number === null ? "pending" : "watching",
            stopped: null,
            heldBy: null,
            heldAt: null,
          }).pipe(Effect.catchTag("ShepherdPrNotFound", Effect.die)),
        );

      return released;
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const hours = Effect.fn("Shepherd.hours")(function* (
    id: string,
    when: Domain.ShepherdHours | null,
  ) {
    return yield* change(id, { hours: when });
  });

  const setRepoHours = Effect.fn("Shepherd.setRepoHours")(
    function* (repo: string, when: Domain.ShepherdHours | null) {
      yield* when === null
        ? sql`DELETE FROM shepherd_repo_hours WHERE repo = ${repo}`
        : sql`
            INSERT INTO shepherd_repo_hours (repo, hours) VALUES (${repo}, ${when})
            ON CONFLICT (repo) DO UPDATE SET hours = excluded.hours
          `;

      return (yield* settingOf)(repo);
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const pause = Effect.fn("Shepherd.pause")(function* (paused: boolean) {
    yield* sql`
      INSERT INTO shepherd_control (id, paused) VALUES (1, ${paused ? 1 : 0})
      ON CONFLICT (id) DO UPDATE SET paused = excluded.paused
    `;

    return paused;
  }, Effect.mapError(failed));

  const setRepo = Effect.fn("Shepherd.setRepo")(
    function* (repo: string, setting: Domain.ShepherdSetting | null) {
      yield* setting === null
        ? sql`DELETE FROM shepherd_repos WHERE repo = ${repo}`
        : sql`
            INSERT INTO shepherd_repos (repo, setting) VALUES (${repo}, ${setting})
            ON CONFLICT (repo) DO UPDATE SET setting = excluded.setting
          `;

      return (yield* settingOf)(repo);
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const session = Effect.fn("Shepherd.session")(function* (id: string) {
    const current = yield* pr(id);

    const [row] = yield* sql<{ export: string }>`
      SELECT export FROM shepherd_sessions WHERE pr = ${id}
    `.pipe(Effect.mapError(failed));

    return row === undefined
      ? Option.none<Api.SessionExport>()
      : Option.some({ repo: current.repo, export: row.export });
  });

  const fixes = Effect.fn("Shepherd.fixes")(function* (id: string) {
    yield* pr(id);

    return (yield* sql`
      SELECT * FROM shepherd_fixes WHERE pr = ${id} ORDER BY at DESC, run DESC
    `.pipe(Effect.flatMap(decodeFixes), Effect.mapError(failed))).map(toFix);
  });

  /** Each pull request's row of a run's fix, bottom first. */
  const rowsOf = (run: string) =>
    sql`
      SELECT * FROM shepherd_fixes WHERE run = ${run} ORDER BY position, pr
    `.pipe(Effect.flatMap(decodeFixes));

  /** A run's fix as the pull request it was claimed for has it. */
  const fixOf = (run: string) =>
    rowsOf(run).pipe(
      Effect.map((rows) => {
        const row = rows.find((each) => each.lead !== 0) ?? rows[0];

        return row === undefined ? undefined : toFix(row);
      }),
    );

  const reports = Effect.fn("Shepherd.reports")(function* (worker: string) {
    const rows = (yield* sql`
      SELECT * FROM shepherd_fixes
      WHERE worker = ${worker} AND state = 'done'
        AND pr IN (SELECT id FROM shepherd_prs)
        AND (
          (reported IS NULL AND outcome IS NOT NULL
            AND (commit_sha IS NOT NULL OR outcome IN ('ask', 'follow-up')))
          OR (${heldFix})
        )
      ORDER BY at, run
    `.pipe(Effect.flatMap(decodeFixes))).map(toFix);

    const { toPr } = yield* withSettings;

    const prs = new Map(
      (yield* select(sql`1 = 1`)).map((row) => [row.id, toPr(row)]),
    );

    const reports: Array<Api.ShepherdReport> = [];

    // A stack's fix is one report, however many of its rows are waiting
    for (const run of new Set(rows.map((fix) => fix.run))) {
      const events = (yield* sql`
        SELECT * FROM shepherd_events WHERE run = ${run} ORDER BY at, id
      `.pipe(Effect.flatMap(decodeEvents))).map(toEvent);

      const layers = (yield* rowsOf(run)).flatMap((row) => {
        const pr = prs.get(row.pr);

        return pr === undefined
          ? []
          : [
              {
                fix: toFix(row),
                pr,
                events: events.filter((event) => event.pr === row.pr),
                lead: row.lead !== 0,
              },
            ];
      });

      const lead = layers.find((layer) => layer.lead) ?? layers[0];

      if (lead === undefined) continue;

      reports.push({
        fix: lead.fix,
        pr: lead.pr,
        events: lead.events,
        layers: layers.map(({ lead: _lead, ...layer }) => layer),
      });
    }

    return reports;
  }, Effect.mapError(failed));

  const evidenceFor = Effect.fn("Shepherd.evidenceFor")(
    function* (run: string, event: string) {
      // In a stack's fix, the event says which pull request it's on
      const [row] = yield* sql`
        SELECT * FROM shepherd_events WHERE id = ${event} AND run = ${run}
      `.pipe(Effect.flatMap(decodeEvents));

      const [current] =
        row === undefined ? [] : yield* select(sql`id = ${row.pr}`);

      if (row === undefined || current === undefined || current.number === null)
        return yield* new Api.ShepherdFixNotFound({ run });

      return {
        repo: current.repo,
        number: current.number,
        event: toEvent(row),
      };
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const reported = Effect.fn("Shepherd.reported")(
    function* (run: string, at: string, thread: string | null) {
      const fix = yield* fixOf(run);

      if (fix === undefined) return;

      yield* sql`UPDATE shepherd_fixes SET reported = ${at} WHERE run = ${run}`;

      // The first report with no thread to go in opened Shepherd's own
      if (thread !== null)
        yield* sql`
          UPDATE shepherd_prs SET report_thread = ${thread}
          WHERE id = ${fix.pr} AND report_thread IS NULL
        `;
    },
    sql.withTransaction,
    Effect.mapError(failed),
  );

  const stops = Effect.fn("Shepherd.stops")(function* (worker: string) {
    const rows = yield* select(
      sql`stop_asked IS NOT NULL AND stop_worker = ${worker}`,
    );

    const { toPr } = yield* withSettings;

    return rows.map((row): Api.ShepherdStop => ({
      pr: toPr(row),
      at: row.stopAt ?? row.updatedAt,
      asked: row.stopAsked === "" ? null : row.stopAsked,
    }));
  }, Effect.mapError(failed));

  const stopAsked = Effect.fn("Shepherd.stopAsked")(
    function* (id: string, at: string, thread: string | null) {
      yield* sql`
        UPDATE shepherd_prs SET stop_asked = ${at}
        WHERE id = ${id} AND stop_asked IS NOT NULL
      `;

      // The first message with no thread to go in opened Shepherd's own
      if (thread !== null)
        yield* sql`
          UPDATE shepherd_prs SET report_thread = ${thread}
          WHERE id = ${id} AND report_thread IS NULL
        `;
    },
    sql.withTransaction,
    Effect.mapError(failed),
  );

  const stopAnswer = Effect.fn("Shepherd.stopAnswer")(
    function* (id: string, given: Api.ShepherdStopAnswer) {
      const now = yield* Clock.currentTimeMillis;
      const [current] = yield* select(sql`id = ${id}`);

      if (current === undefined || current.stopAsked === null) return false;

      // Resumed elsewhere first, or left stopped: nothing more to ask
      if (current.state !== "stopped" || !given.resume) {
        yield* sql`UPDATE shepherd_prs SET stop_asked = NULL WHERE id = ${id}`;

        return current.state === "stopped";
      }

      const note = given.note?.trim() || null;

      // Your note waits for the next fix, as a sent-back fix's does
      if (note !== null)
        yield* sql`
          INSERT INTO shepherd_events ${sql.insert({
            id: yield* random.ulid,
            pr: id,
            key: `resume:${now}`,
            kind: "feedback",
            title: `On resuming: ${note}`,
            url: null,
            author: null,
            trusted: 1,
            at: now,
            run: null,
          })}
          ON CONFLICT (pr, key) DO NOTHING
        `;

      yield* sql`
        UPDATE shepherd_prs SET ${sql.update({
          state: current.number === null ? "pending" : "watching",
          stopped: null,
          stopAsked: null,
          attempts: 0,
          updatedAt: now,
        })}
        WHERE id = ${id}
      `;

      return true;
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const answer = Effect.fn("Shepherd.answer")(
    function* (run: string, given: Api.ShepherdFixAnswer) {
      const now = yield* Clock.currentTimeMillis;

      // A stack's fix is answered once, for every pull request in it
      const rows = yield* sql`
        SELECT * FROM shepherd_fixes WHERE run = ${run} AND ${heldFix}
        ORDER BY lead DESC, position
      `.pipe(Effect.flatMap(decodeFixes));

      const [held] = rows;

      // Approving needs something to push, or an Ask that changed nothing to
      // agree with
      if (
        held === undefined ||
        (given.answer === "approve" &&
          rows.every((row) => row.commitSha === null) &&
          held.outcome !== "ask")
      )
        return yield* new Api.ShepherdFixNotFound({ run });

      // The first answer stands; a second, from the other place, changes nothing
      if (held.answer !== null) return toFix(held);

      const note = given.note?.trim() || null;

      yield* sql`
        UPDATE shepherd_fixes SET answer = ${given.answer}, note = ${note}
        WHERE run = ${run}
      `;

      // Sent back: your note waits for the next fix, which starts each pull
      // request from its held commit
      if (given.answer === "revise") {
        for (const row of rows) {
          if (row.lead === 0 && row.commitSha === null) continue;

          yield* sql`
            INSERT INTO shepherd_events ${sql.insert({
              id: yield* random.ulid,
              pr: row.pr,
              key: `feedback:${run}`,
              kind: "feedback",
              title: note ?? "Sent back without a note: try it another way",
              url: null,
              author: null,
              trusted: 1,
              at: now,
              run: null,
            })}
            ON CONFLICT (pr, key) DO NOTHING
          `;
          yield* sql`
            UPDATE shepherd_prs SET carry = ${row.commitSha}, updated_at = ${now}
            WHERE id = ${row.pr}
          `;
        }

        // What it took up isn't settled yet, so the next fix takes it again
        yield* release(run);
      }

      const fix = yield* fixOf(run);

      return fix ?? toFix(held);
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  /**
   * The Shepherd pull requests in the stack `current` is in, bottom first, it
   * too: those in the same GitHub stack, in GitHub's order, or without one,
   * down through the one whose branch it merges into and up through the one
   * that merges into its branch. A branch with more than one on it ends the
   * walk that way, as the stack isn't a line there.
   */
  const stackOf = Effect.fnUntraced(function* (current: typeof PrRow.Type) {
    const rows = yield* select(
      sql`repo = ${current.repo} AND number IS NOT NULL`,
    );

    // GitHub's own stack, in its order, when the last read found one
    if (current.stackNumber !== null)
      return rows
        .filter((row) => row.stackNumber === current.stackNumber)
        .toSorted((a, b) => (a.stackPosition ?? 0) - (b.stackPosition ?? 0));

    const walk = (
      next: (at: typeof PrRow.Type) => ReadonlyArray<typeof PrRow.Type>,
    ) => {
      const found: Array<typeof PrRow.Type> = [];
      let at = current;

      while (found.length < rows.length) {
        const [only, ...more] = next(at);

        if (
          only === undefined ||
          more.length > 0 ||
          only.id === current.id ||
          found.some((row) => row.id === only.id)
        )
          break;

        found.push(only);
        at = only;
      }

      return found;
    };

    const below = walk((at) => rows.filter((row) => row.branch === at.base));
    const above = walk((at) => rows.filter((row) => row.base === at.branch));

    return [...below.toReversed(), current, ...above];
  });

  /** Pull requests stacked on one that was pushed to are brought up to date with it. */
  const moved = Effect.fnUntraced(function* (
    current: typeof PrRow.Type,
    commit: string,
    now: number,
    /** Pull requests the same fix already brought up to date, such as its stack. */
    skip: ReadonlySet<string> = new Set(),
  ) {
    const stacked = (yield* select(
      sql`repo = ${current.repo} AND base = ${current.branch} AND number IS NOT NULL`,
    )).filter((above) => !skip.has(above.id));

    for (const above of stacked)
      yield* sql`
        INSERT INTO shepherd_events ${sql.insert({
          id: yield* random.ulid,
          pr: above.id,
          key: `base:${commit}`,
          kind: "base",
          title: `${current.branch} moved, so it's brought up to date`,
          url: null,
          author: null,
          trusted: 1,
          at: now,
          run: null,
        })}
        ON CONFLICT (pr, key) DO NOTHING
      `;
  });

  const settle = Effect.fn("Shepherd.settle")(
    function* (run: string, how: Api.ShepherdSettle) {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* rowsOf(run);

      if (rows.length === 0 || rows.some((row) => row.settled !== null)) return;

      const pushed = how.settled === "pushed";
      const inStack = new Set(rows.map((row) => row.pr));

      for (const fix of rows) {
        const layer = how.layers?.find((each) => each.pr === fix.pr);

        const commit =
          layer?.commit ??
          (fix.lead !== 0 ? (how.commit ?? fix.commitSha) : fix.commitSha);

        yield* sql`
          UPDATE shepherd_fixes SET ${sql.update({
            settled: how.settled,
            settledNote: how.note ?? null,
            pushed: pushed && commit !== null ? 1 : 0,
            talked: how.talked === true || fix.talked !== 0 ? 1 : 0,
            commitSha: commit,
          })}
          WHERE run = ${run} AND pr = ${fix.pr}
        `;

        const [current] = yield* select(sql`id = ${fix.pr}`);

        if (pushed && commit !== null && current !== undefined)
          yield* moved(current, commit, now, inStack);
      }
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  /** Pull requests with trusted events waiting, that a fix can take. */
  const fixable = sql`
    state = 'watching' AND number IS NOT NULL AND EXISTS (
      SELECT 1 FROM shepherd_events
      WHERE pr = shepherd_prs.id AND trusted = 1 AND run IS NULL
    )
  `;

  const needsFix = Effect.fn("Shepherd.needsFix")(function* () {
    return !(yield* isPaused) && (yield* select(fixable)).length > 0;
  }, Effect.mapError(failed));

  /** Give a fix's events back for the next one. */
  const release = (run: string) =>
    sql`UPDATE shepherd_events SET run = NULL WHERE run = ${run}`;

  const claim = Effect.fn("Shepherd.claim")(
    function* (run: string, worker: string) {
      const now = yield* Clock.currentTimeMillis;

      // A fix whose run ended without saying how, such as one lost with its
      // worker, frees its pull request and its events
      const lost = yield* sql<{ run: string; pr: string }>`
        SELECT run, pr FROM shepherd_fixes
        WHERE state = 'running' AND run NOT IN (
          SELECT id FROM runs WHERE state IN ('queued', 'running')
        )
      `;

      for (const fix of lost) {
        yield* sql`
          UPDATE shepherd_fixes SET state = 'failed', ended_at = ${now},
            summary = 'Its run ended before the fix did'
          WHERE run = ${fix.run}
        `;
        yield* release(fix.run);
        yield* sql`
          UPDATE shepherd_prs SET state = 'watching'
          WHERE id = ${fix.pr} AND state = 'fixing'
        `;
      }

      // Paused, nothing is fixed until it carries on
      const waiting = (yield* isPaused)
        ? []
        : (yield* select(fixable)).toSorted(
            (a, b) => a.updatedAt - b.updatedAt,
          );

      // A stack is fixed in one run, so one with a fix running waits for it
      let next: typeof PrRow.Type | undefined;
      let stack: ReadonlyArray<typeof PrRow.Type> = [];

      for (const candidate of waiting) {
        const layers = yield* stackOf(candidate);

        if (layers.some((layer) => layer.state === "fixing")) continue;

        next = candidate;
        stack = layers;
        break;
      }

      if (next === undefined) return Option.none<Api.ShepherdClaim>();

      // A stopped or resting layer is only kept in step, so it takes nothing
      const taking = stack.filter(
        (layer) => layer.id === next.id || layer.state === "watching",
      );

      for (const [position, layer] of stack.entries()) {
        const takes = taking.includes(layer);

        // A held fix sent back goes to this fix, once
        if (takes) {
          yield* sql`
            UPDATE shepherd_prs SET state = 'fixing', carry = NULL,
              updated_at = ${now}
            WHERE id = ${layer.id}
          `;
          yield* sql`
            UPDATE shepherd_events SET run = ${run}
            WHERE pr = ${layer.id} AND trusted = 1 AND run IS NULL
          `;
        }

        yield* sql`
          INSERT INTO shepherd_fixes ${sql.insert({
            run,
            pr: layer.id,
            worker,
            state: "running",
            at: now,
            position,
            lead: layer.id === next.id ? 1 : 0,
          })}
        `;
      }

      const taken = (yield* sql`
        SELECT * FROM shepherd_events WHERE run = ${run} ORDER BY at, id
      `.pipe(Effect.flatMap(decodeEvents))).map(toEvent);

      const [kept] = yield* sql<{ export: string }>`
        SELECT export FROM shepherd_sessions WHERE pr = ${next.id}
      `;

      const layers = yield* Effect.forEach(stack, (layer) =>
        written(layer.id).pipe(
          Effect.map((pr): Api.ShepherdLayer => ({
            pr,
            events: taken.filter((event) => event.pr === layer.id),
            carry: taking.includes(layer) ? layer.carry : null,
          })),
        ),
      );

      return Option.some({
        pr: yield* written(next.id),
        events: taken.filter((event) => event.pr === next.id),
        session:
          kept === undefined ? null : { repo: next.repo, export: kept.export },
        carry: next.carry,
        stack: layers,
      });
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  const finish = Effect.fn("Shepherd.finish")(
    function* (run: string, result: Api.ShepherdFixResult) {
      const now = yield* Clock.currentTimeMillis;

      const rows = yield* rowsOf(run);

      // Told twice, or about a fix it never took, it has nothing to do
      if (rows.length === 0 || rows.some((row) => row.state !== "running"))
        return;

      if (result.failed) yield* release(run);

      // What each pull request said on GitHub goes with its own row
      const eventPr = new Map(
        (yield* sql`SELECT * FROM shepherd_events WHERE run = ${run}`.pipe(
          Effect.flatMap(decodeEvents),
        )).map((event) => [event.id, event.pr]),
      );

      const inStack = new Set(rows.map((row) => row.pr));
      const pushedTo: Array<{ pr: typeof PrRow.Type; commit: string }> = [];

      for (const fix of rows) {
        const lead = fix.lead !== 0;
        const layer = result.layers?.find((each) => each.pr === fix.pr);

        const ended = {
          from: layer?.from ?? (lead ? (result.from ?? null) : null),
          commit: layer?.commit ?? (lead ? result.commit : null),
          pushed: layer?.pushed ?? (lead && result.pushed),
          stop: layer?.stop ?? (lead ? (result.stop ?? null) : null),
        };

        const talk = (result.talk ?? []).filter(
          (said) => eventPr.get(said.event) === fix.pr,
        );

        yield* sql`
          UPDATE shepherd_fixes SET ${sql.update({
            state: result.failed ? "failed" : "done",
            row: result.row,
            outcome: result.outcome,
            summary: result.summary,
            fromSha: ended.from,
            talk: talk.length === 0 ? null : JSON.stringify(talk),
            talked: result.talked === true ? 1 : 0,
            commitSha: ended.commit,
            pushed: ended.pushed ? 1 : 0,
            evidence: result.evidence,
            agent: result.agent ?? null,
            endedAt: now,
          })}
          WHERE run = ${run} AND pr = ${fix.pr}
        `;

        const [current] = yield* select(sql`id = ${fix.pr}`);

        // Removed while it was fixing, there's nothing left to move on
        if (current === undefined) continue;

        // Only a pull request the fix took counts a failure, or stops on one
        const took = current.state === "fixing";

        const attempts = !took
          ? current.attempts
          : result.failed
            ? current.attempts + 1
            : 0;

        const stop =
          ended.stop ??
          (took && attempts >= maxAttempts
            ? `${maxAttempts} fixes in a row failed`
            : null);

        yield* sql`
          UPDATE shepherd_prs SET ${sql.update({
            attempts,
            // Stopped by you while it was fixing, or resting, it stays so
            state:
              stop !== null || current.state === "stopped"
                ? "stopped"
                : took
                  ? "watching"
                  : current.state,
            stopped: stop ?? current.stopped,
            fork: result.fork ?? current.fork,
            forkWorker:
              result.fork === undefined || result.fork === null
                ? current.forkWorker
                : fix.worker,
            updatedAt: now,
          })}
          WHERE id = ${current.id}
        `;

        // A stop of its own is asked about in the Inbox, by this worker
        if (stop !== null && current.state !== "stopped")
          yield* sql`
            UPDATE shepherd_prs
            SET stop_asked = '', stop_worker = ${fix.worker}, stop_at = ${now}
            WHERE id = ${current.id}
          `;

        if (ended.pushed && ended.commit !== null)
          pushedTo.push({ pr: current, commit: ended.commit });
      }

      // The stack itself is up to date already, so only those past it move
      for (const { pr: current, commit } of pushedTo)
        yield* moved(current, commit, now, inStack);
    },
    sql.withTransaction,
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(failed(cause)),
      SchemaError: (cause) => Effect.fail(failed(cause)),
    }),
  );

  return {
    page,
    pr,
    add,
    remove,
    level,
    stop,
    resume,
    hold,
    release: letGo,
    setRepo,
    session,
    events,
    report,
    onEvent,
    fixes,
    needsFix,
    claim,
    finish,
    reports,
    reported,
    stops,
    stopAsked,
    stopAnswer,
    answer,
    settle,
    ended: endedList,
    takeEnded,
    evidenceFor,
    hours,
    setRepoHours,
    pause,
  } satisfies ShepherdStore;
});
