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
  addedAt: Schema.Finite,
  updatedAt: Schema.Finite,
});

const decodePrs = Schema.decodeUnknownEffect(Schema.Array(PrRow));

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
        EXISTS (SELECT 1 FROM shepherd_sessions WHERE pr = shepherd_prs.id) AS exported
      FROM shepherd_prs
      WHERE ${where}
      ORDER BY added_at, id
    `.pipe(Effect.flatMap(decodePrs));

  const toPr =
    (repoSetting: (repo: string) => Domain.ShepherdRepo) =>
    ({
      theirs,
      confirm,
      exported,
      ...row
    }: typeof PrRow.Type): Domain.ShepherdPr => ({
      ...row,
      setting: row.override ?? repoSetting(row.repo).setting,
      theirs: theirs !== 0,
      confirm: confirm !== 0,
      exported: exported !== 0,
    });

  const found = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* select(sql`id = ${id}`);

    if (row === undefined) return yield* new Api.ShepherdPrNotFound({ id });

    return toPr(yield* settingOf)(row);
  });

  /** One just written, which is there. */
  const written = (id: string) =>
    found(id).pipe(Effect.catchTag("ShepherdPrNotFound", Effect.die));

  const page = Effect.fn("Shepherd.page")(function* () {
    const repoSetting = yield* settingOf;
    const prs = (yield* select(sql`1 = 1`)).map(toPr(repoSetting));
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

  const add = Effect.fn("Shepherd.add")(
    function* (added: Api.ShepherdAdd) {
      const now = yield* Clock.currentTimeMillis;
      const number = added.number ?? null;

      // The pull request itself, or else its branch still waiting for it
      const [existing] = yield* select(
        number === null
          ? sql`repo = ${added.repo} AND branch = ${added.branch} AND number IS NULL`
          : sql`repo = ${added.repo} AND (number = ${number} OR (number IS NULL AND branch = ${added.branch}))`,
      );

      if (existing === undefined) {
        const id = yield* random.ulid;
        const theirs = added.theirs === true;

        yield* sql`
          INSERT INTO shepherd_prs ${sql.insert({
            id,
            repo: added.repo,
            number,
            branch: added.branch,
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

      const joining = existing.number === null && number !== null;

      // Someone else's pull request found out late still asks you, once
      const theirs = added.theirs === true && existing.theirs === 0;

      // What a push carries replaces what's kept, and nothing else does
      yield* sql`
        UPDATE shepherd_prs SET ${sql.update({
          title: kept(added.title, existing.title),
          session: kept(added.session, existing.session),
          thread: kept(added.thread, existing.thread),
          machine: kept(added.machine, existing.machine),
          number: number ?? existing.number,
          branch: added.branch,
          state: joining ? "watching" : existing.state,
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

  const remove = Effect.fn("Shepherd.remove")(
    function* (id: string) {
      yield* found(id);
      yield* sql`DELETE FROM shepherd_sessions WHERE pr = ${id}`;
      yield* sql`DELETE FROM shepherd_prs WHERE id = ${id}`;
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
  } satisfies ShepherdStore;
});
