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
  head: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  fork: Schema.NullOr(Schema.String),
  forkWorker: Schema.NullOr(Schema.String),
  attempts: Schema.Int,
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
  commitSha: Schema.NullOr(Schema.String),
  pushed: Schema.Int,
  evidence: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
});

const decodeFixes = Schema.decodeUnknownEffect(Schema.Array(FixRow));

const toFix = ({
  commitSha,
  pushed,
  ...row
}: typeof FixRow.Type): Domain.ShepherdFix => ({
  ...row,
  commit: commitSha,
  pushed: pushed !== 0,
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

  /** Each repository's setting, chosen or starting, by its lowercased name. */
  const settingOf = Effect.gen(function* () {
    const chosen = new Map(
      (yield* chosenRepos).map((row) => [row.repo.toLowerCase(), row.setting]),
    );

    const mine = yield* yours;

    return (repo: string): Domain.ShepherdRepo => {
      const picked = chosen.get(repo.toLowerCase());

      return picked === undefined
        ? { repo, setting: startingSetting(repo, mine), chosen: false }
        : { repo, setting: picked, chosen: true };
    };
  });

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
        ...row
      }: typeof PrRow.Type): Domain.ShepherdPr => ({
        ...row,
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

    const repos = new Map<string, Domain.ShepherdRepo>();

    for (const { repo } of [...chosen, ...prs])
      if (!repos.has(repo.toLowerCase()))
        repos.set(repo.toLowerCase(), repoSetting(repo));

    return {
      prs,
      repos: [...repos.values()].toSorted((a, b) =>
        a.repo.localeCompare(b.repo),
      ),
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
          yield* forget(current.id);
          ended += 1;

          continue;
        }

        const id =
          current.number === null && one.number !== undefined
            ? yield* join(current, one.number, one.title ?? null, now)
            : current.id;

        if (current.number === null && one.number !== undefined) joined += 1;

        yield* sql`
          UPDATE shepherd_prs SET
            head = coalesce(${one.head}, head),
            branch = coalesce(${one.branch ?? null}, branch),
            base = coalesce(${one.base ?? null}, base),
            title = coalesce(${one.title ?? null}, title),
            read_mark = coalesce(${one.readMark ?? null}, read_mark),
            read_at = ${one.readMark === undefined ? sql`read_at` : now},
            stale = ${one.readMark === undefined ? sql`stale` : 0}
          WHERE id = ${id}
        `;

        for (const event of one.events) {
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

        for (const row of closed) yield* forget(row.id);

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

    return yield* change(id, {
      state: current.number === null ? "pending" : "watching",
      stopped: null,
    });
  });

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

  /** Pull requests with trusted events waiting, that a fix can take. */
  const fixable = sql`
    state = 'watching' AND number IS NOT NULL AND EXISTS (
      SELECT 1 FROM shepherd_events
      WHERE pr = shepherd_prs.id AND trusted = 1 AND run IS NULL
    )
  `;

  const needsFix = Effect.fn("Shepherd.needsFix")(function* () {
    return (yield* select(fixable)).length > 0;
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

      const [next] = (yield* select(fixable)).toSorted(
        (a, b) => a.updatedAt - b.updatedAt,
      );

      if (next === undefined) return Option.none<Api.ShepherdClaim>();

      yield* sql`
        UPDATE shepherd_prs SET state = 'fixing', updated_at = ${now}
        WHERE id = ${next.id}
      `;
      yield* sql`
        UPDATE shepherd_events SET run = ${run}
        WHERE pr = ${next.id} AND trusted = 1 AND run IS NULL
      `;
      yield* sql`
        INSERT INTO shepherd_fixes ${sql.insert({
          run,
          pr: next.id,
          worker,
          state: "running",
          at: now,
        })}
      `;

      const taken = (yield* sql`
        SELECT * FROM shepherd_events WHERE run = ${run} ORDER BY at, id
      `.pipe(Effect.flatMap(decodeEvents))).map(toEvent);

      const [kept] = yield* sql<{ export: string }>`
        SELECT export FROM shepherd_sessions WHERE pr = ${next.id}
      `;

      return Option.some({
        pr: yield* written(next.id),
        events: taken,
        session:
          kept === undefined ? null : { repo: next.repo, export: kept.export },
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

      const [fix] = yield* sql`
        SELECT * FROM shepherd_fixes WHERE run = ${run}
      `.pipe(Effect.flatMap(decodeFixes));

      // Told twice, or about a fix it never took, it has nothing to do
      if (fix === undefined || fix.state !== "running") return;

      yield* sql`
        UPDATE shepherd_fixes SET ${sql.update({
          state: result.failed ? "failed" : "done",
          row: result.row,
          outcome: result.outcome,
          summary: result.summary,
          commitSha: result.commit,
          pushed: result.pushed ? 1 : 0,
          evidence: result.evidence,
          endedAt: now,
        })}
        WHERE run = ${run}
      `;

      const [current] = yield* select(sql`id = ${fix.pr}`);

      // Removed while it was fixing, there's nothing left to move on
      if (current === undefined) return;

      const attempts = result.failed ? current.attempts + 1 : 0;

      if (result.failed) yield* release(run);

      const stop =
        result.stop ??
        (attempts >= maxAttempts
          ? `${maxAttempts} fixes in a row failed`
          : null);

      yield* sql`
        UPDATE shepherd_prs SET ${sql.update({
          attempts,
          // Stopped by you while it was fixing, it stays stopped
          state:
            stop !== null || current.state === "stopped"
              ? "stopped"
              : "watching",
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

      if (!result.pushed || result.commit === null) return;

      // Each pull request stacked on this one is brought up to date with it
      const stacked = yield* select(
        sql`repo = ${current.repo} AND base = ${current.branch} AND number IS NOT NULL`,
      );

      for (const above of stacked)
        yield* sql`
          INSERT INTO shepherd_events ${sql.insert({
            id: yield* random.ulid,
            pr: above.id,
            key: `base:${result.commit}`,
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
    setRepo,
    session,
    events,
    report,
    onEvent,
    fixes,
    needsFix,
    claim,
    finish,
  } satisfies ShepherdStore;
});
