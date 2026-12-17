/**
 * The server's state in SQLite: runs and their logs, the latest release seen
 * of each repository, the repositories it tracks, the inbox of what changed,
 * each repository's release comparison and your choices on it, and the
 * hashes of the tokens it's issued.
 */
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun";
import { Api, Catalogue, Domain } from "@upkeep/api";
import * as Releases from "@upkeep/api/releases";
import {
  Array as Arr,
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Result,
  Schema,
  type Scope,
  Stream,
  String,
  Struct,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type Statement } from "effect/sql";
import * as Attention from "./Attention";
import * as ReportsStore from "./Reports";
import * as CatchUp from "./CatchUp";
import * as Entries from "./Entries";
import * as RunStates from "./RunStates";
import * as Shepherd from "./Shepherd";

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  cause: Schema.Defect(),
}) {}

/** Move one inbox entry's items and history into another, then drop it. */
const mergeEntry = (from: string, into: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE entry_items SET entry_id = ${into} WHERE entry_id = ${from}`;
    yield* sql`
      UPDATE entries SET
        count = entries.count + other.count,
        first_at = min(entries.first_at, other.first_at),
        last_at = max(entries.last_at, other.last_at),
        routine = entries.routine AND other.routine,
        you = entries.you OR other.you,
        run = coalesce(other.run, entries.run),
        read_at = CASE
          WHEN entries.read_at IS NULL OR other.read_at IS NULL THEN NULL
          ELSE max(entries.read_at, other.read_at)
        END,
        dismissed_at = CASE
          WHEN entries.dismissed_at IS NULL OR other.dismissed_at IS NULL THEN NULL
          ELSE max(entries.dismissed_at, other.dismissed_at)
        END
      FROM (SELECT * FROM entries WHERE id = ${from}) AS other
      WHERE entries.id = ${into}
    `;
    yield* sql`DELETE FROM entries WHERE id = ${from}`;
  });

/**
 * Join entries just made version bumps to their update's entry: the one with
 * the update's key when there is one, else the oldest of them, which takes
 * the key.
 */
const joinUpdates = (
  rows: ReadonlyArray<{ readonly id: string; readonly title: string }>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const groups = Map.groupBy(
      rows.toSorted((a, b) => a.id.localeCompare(b.id)),
      (row) => Entries.updateKey(row.title),
    );

    for (const [key, group] of groups) {
      const [existing] = yield* sql<{ id: string }>`
        SELECT id FROM entries WHERE key = ${key}
      `;

      const target = existing ?? group[0];

      if (target === undefined) continue;

      for (const row of group) {
        if (row.id !== target.id) yield* mergeEntry(row.id, target.id);
      }

      if (existing === undefined) {
        yield* sql`
          UPDATE entries SET key = ${key}, title = ${Entries.updateName(group[0]?.title ?? key)}
          WHERE id = ${target.id}
        `;
      }
    }
  });

const migrationSteps = {
  "0001_runs_releases_tokens": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        job TEXT NOT NULL,
        trigger TEXT NOT NULL,
        release_repo TEXT,
        release_tag TEXT,
        release_url TEXT,
        state TEXT NOT NULL,
        worker TEXT,
        queued_at INTEGER NOT NULL,
        started_at INTEGER,
        heartbeat_at INTEGER,
        finished_at INTEGER,
        error TEXT
      )
    `;

    yield* sql`CREATE INDEX runs_job ON runs (job, queued_at)`;
    yield* sql`CREATE INDEX runs_state ON runs (state, queued_at)`;

    yield* sql`
      CREATE TABLE log_lines (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      )
    `;

    yield* sql`
      CREATE TABLE releases (
        repo TEXT PRIMARY KEY,
        tag TEXT NOT NULL,
        url TEXT NOT NULL,
        seen_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE tokens (
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (scope, name)
      )
    `;
  }),
  "0002_heals_parked": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const column of [
      "heal_of",
      "heal_job",
      "heal_target",
      "heal_decision",
      "heal_reason",
      "heal_model",
      "heal_variant",
      "heal_actions",
      "heal_commit",
      "heal_session",
    ]) {
      yield* sql`ALTER TABLE runs ADD COLUMN ${sql(column)} TEXT`;
    }

    yield* sql`CREATE INDEX runs_heal_job ON runs (heal_job, queued_at)`;

    yield* sql`
      CREATE TABLE parked (
        job TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        parked_at INTEGER NOT NULL
      )
    `;
  }),
  "0003_triage_issues": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN heal_issue TEXT`;
    yield* sql`ALTER TABLE parked ADD COLUMN issue TEXT`;
  }),
  "0004_tracked_repos": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE repos (
        repo TEXT PRIMARY KEY COLLATE NOCASE,
        jobs TEXT NOT NULL,
        added_at INTEGER NOT NULL
      )
    `;
  }),
  "0005_requeued_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0`;
  }),
  "0006_run_reports": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN summary TEXT`;
    yield* sql`ALTER TABLE runs ADD COLUMN changes TEXT NOT NULL DEFAULT '[]'`;
    yield* sql`ALTER TABLE runs ADD COLUMN attention INTEGER NOT NULL DEFAULT 0`;
  }),
  "0007_paused": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE paused (
        job TEXT PRIMARY KEY,
        paused_at INTEGER NOT NULL,
        paused_by TEXT NOT NULL
      )
    `;
  }),
  "0008_inbox": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        url TEXT,
        job TEXT,
        run TEXT,
        routine INTEGER NOT NULL,
        you INTEGER NOT NULL,
        count INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        read_at INTEGER,
        dismissed_at INTEGER
      )
    `;

    yield* sql`CREATE INDEX entries_last_at ON entries (last_at)`;

    yield* sql`
      CREATE TABLE entry_items (
        entry_id TEXT NOT NULL REFERENCES entries (id) ON DELETE CASCADE,
        repo TEXT NOT NULL COLLATE NOCASE,
        sha TEXT,
        text TEXT NOT NULL,
        url TEXT,
        at INTEGER NOT NULL
      )
    `;

    yield* sql`CREATE INDEX entry_items_entry ON entry_items (entry_id, at)`;
    yield* sql`
      CREATE UNIQUE INDEX entry_items_commit ON entry_items (repo, sha)
      WHERE sha IS NOT NULL
    `;
  }),
  // The first watch runs marked bots' and lockfile-only commits worth reading,
  // and the watch job skips commits the inbox has, so start it again.
  "0009_inbox_refill": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`DELETE FROM entry_items`;
    yield* sql`DELETE FROM entries`;
  }),
  "0010_repo_titles": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE repos ADD COLUMN title TEXT`;
  }),
  // The name a repository shows by, set by hand or by a worker's `names`
  // command, and who set it
  "0011_repo_names": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE repos ADD COLUMN name TEXT`;
    yield* sql`ALTER TABLE repos ADD COLUMN named_by TEXT`;
  }),
  // A consumer's heal held back by the heal limit, one per job and consumer
  "0012_waiting_heals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE waiting_heals (
        job TEXT NOT NULL,
        repo TEXT NOT NULL COLLATE NOCASE,
        run_id TEXT NOT NULL,
        issue TEXT,
        waiting_at INTEGER NOT NULL,
        PRIMARY KEY (job, repo)
      )
    `;
  }),
  // The stretch of the inbox a summary run covers, as JSON
  "0013_run_periods": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN period TEXT`;
  }),
  // Every version of the same update shares one entry now, so merge the
  // entries kept one per version, into the one with the key or the oldest
  "0014_grouped_updates": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      id: string;
      key: string;
      title: string;
    }>`
      SELECT id, key, title FROM entries
      WHERE kind = 'update'
      ORDER BY first_at, id
    `;

    const groups = Map.groupBy(rows, (row) => Entries.updateKey(row.title));

    for (const [key, group] of groups) {
      // An entry that already has the key keeps it, so it can't clash
      const target = group.find((row) => row.key === key) ?? group[0];

      if (target === undefined) continue;

      for (const row of group) {
        if (row.id !== target.id) yield* mergeEntry(row.id, target.id);
      }

      yield* sql`
        UPDATE entries SET key = ${key}, title = ${Entries.updateName(target.title)}
        WHERE id = ${target.id}
      `;
    }
  }),
  // A release a parked or paused job skipped, the latest per repository, to
  // queue once the job is let go
  "0015_held_releases": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE held_releases (
        job TEXT NOT NULL,
        repo TEXT NOT NULL COLLATE NOCASE,
        tag TEXT NOT NULL,
        url TEXT NOT NULL,
        held_at INTEGER NOT NULL,
        PRIMARY KEY (job, repo)
      )
    `;
  }),
  // The decision model a heal was chosen by, kept apart from its reason, the
  // model a summary was written by, and each worker's agents
  "0016_agents": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN heal_decided_by TEXT`;
    yield* sql`ALTER TABLE runs ADD COLUMN agent TEXT`;

    yield* sql`
      CREATE TABLE worker_agents (
        worker TEXT PRIMARY KEY,
        decisions TEXT,
        agents TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;

    // Until now the reason ended by naming it, "(…, by provider/model)"
    const heals = yield* sql<{ id: string; healReason: string }>`
      SELECT id, heal_reason FROM runs WHERE heal_reason LIKE '%by %)'
    `;

    for (const heal of heals) {
      const by = /\bby ([\w.-]+\/[^)]+)\)$/.exec(heal.healReason)?.[1];

      if (by !== undefined) {
        yield* sql`UPDATE runs SET heal_decided_by = ${by} WHERE id = ${heal.id}`;
      }
    }
  }),
  // The Attention page: each item the attention job found, what moved on
  // them, and when the page was last looked at
  "0017_attention": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE attention_items (
        url TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        repo TEXT NOT NULL COLLATE NOCASE,
        number INTEGER,
        title TEXT NOT NULL,
        author TEXT,
        yours INTEGER NOT NULL,
        work INTEGER NOT NULL,
        you_acted_last INTEGER NOT NULL,
        involved INTEGER NOT NULL,
        activity_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        signals TEXT NOT NULL,
        notification TEXT,
        fingerprint TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        changed_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE attention_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        repo TEXT NOT NULL,
        title TEXT NOT NULL,
        at INTEGER NOT NULL,
        what TEXT NOT NULL,
        gone INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX attention_changes_at ON attention_changes (at)`;

    yield* sql`
      CREATE TABLE attention_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
  }),
  // What a command run is asked to do, as JSON
  "0018_run_commands": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN command TEXT`;
  }),
  // The fingerprint an attention item was hidden at, so it comes back once
  // anything about it changes
  "0019_attention_hidden": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE attention_items ADD COLUMN hidden TEXT`;
  }),
  // Groups of work on the Attention page: the items in each and what each
  // waits on outside GitHub, what you told the agent, and its standing rules.
  // Links are keyed by the item's URL, not tied to its row, so they outlive
  // an item dropping off and coming back
  "0020_attention_groups": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE attention_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        focus TEXT NOT NULL,
        notes TEXT,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE attention_links (
        url TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        source TEXT NOT NULL,
        suggested INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX attention_links_group ON attention_links (group_id)`;

    yield* sql`
      CREATE TABLE attention_waits (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        text TEXT NOT NULL,
        url TEXT,
        recheck_at INTEGER,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE attention_comments (
        id TEXT PRIMARY KEY,
        url TEXT,
        group_id TEXT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        outcome TEXT,
        done_at INTEGER
      )
    `;

    yield* sql`
      CREATE TABLE attention_rules (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        comment_id TEXT,
        created_at INTEGER NOT NULL
      )
    `;
  }),
  // An attention item's labels, as JSON, for its status and type
  "0021_attention_labels": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      ALTER TABLE attention_items ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'
    `;
  }),
  // The context agent's notes, keyed by URL like links so they outlive an
  // item dropping off; the group a gone item was in, for its follow-up; and
  // the follow-up itself
  "0022_attention_context": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE attention_notes (
        url TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        recheck_at INTEGER,
        fingerprint TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`ALTER TABLE attention_changes ADD COLUMN group_id TEXT`;
    yield* sql`ALTER TABLE attention_groups ADD COLUMN follow_up TEXT`;
    yield* sql`ALTER TABLE attention_groups ADD COLUMN follow_up_at INTEGER`;
  }),
  // Whether a worker can open an agent for you from the Attention page
  "0023_worker_launch": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      ALTER TABLE worker_agents ADD COLUMN launch INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // Skill changes an agent made, held for approval so any worker can land them
  "0024_skill_changes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE skill_changes (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL COLLATE NOCASE,
        title TEXT NOT NULL,
        skills TEXT NOT NULL,
        work TEXT NOT NULL,
        reason TEXT NOT NULL,
        base TEXT,
        patch TEXT,
        subject TEXT,
        summary TEXT,
        session TEXT,
        worker TEXT NOT NULL,
        directory TEXT NOT NULL,
        state TEXT NOT NULL,
        commit_sha TEXT,
        note TEXT,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX skill_changes_title ON skill_changes (repo, title)`;
  }),
  // Each repository's skills as a worker last read them, for the Skills page
  "0025_skills_state": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE skills_state (
        repo TEXT PRIMARY KEY COLLATE NOCASE,
        snapshot TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
  }),
  // Where a heal's agent worked on the worker, to open its session there
  "0026_heal_directory": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN heal_directory TEXT`;
  }),
  // Heal sessions their workers shared, so any worker can open them, and
  // which workers can open sessions at all
  "0027_heal_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE heal_sessions (
        run_id TEXT PRIMARY KEY,
        session TEXT NOT NULL,
        repo TEXT NOT NULL,
        export TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX heal_sessions_session ON heal_sessions (session)`;
    yield* sql`
      ALTER TABLE runs ADD COLUMN heal_shared INTEGER NOT NULL DEFAULT 0
    `;
    yield* sql`
      ALTER TABLE worker_agents ADD COLUMN resume INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // The one repository a run works on, when it was narrowed to one
  "0028_run_scope": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN scope_repo TEXT`;
  }),
  // GitHub's webhook deliveries pulled from the events queue, by delivery
  // ID, so a delivery the queue sends again is dropped
  "0029_github_events": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE github_events (
        delivery TEXT PRIMARY KEY,
        event TEXT NOT NULL,
        action TEXT,
        repo TEXT NOT NULL,
        body TEXT NOT NULL,
        at INTEGER NOT NULL,
        received_at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX github_events_received ON github_events (received_at)`;
  }),
  // The Omarchy theme a desktop worker last sent, one row at most
  "0030_desktop_theme": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE desktop_theme (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        colors TEXT NOT NULL,
        worker TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
  }),
  // Where you moved an inbox entry, kept by its key so later versions of the
  // same update follow, and rules for every entry from a repository
  "0031_inbox_moves": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE entry_moves (
        key TEXT PRIMARY KEY,
        routine INTEGER NOT NULL,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE inbox_rules (
        repo TEXT PRIMARY KEY,
        routine INTEGER NOT NULL,
        at INTEGER NOT NULL
      )
    `;
  }),
  // The decision model's answers on regression checks, kept for a day's
  // count of them and pruned with the runs
  "0032_regression_decisions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE regression_decisions (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        package TEXT NOT NULL,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        model TEXT NOT NULL,
        probability REAL NOT NULL,
        verdict TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX regression_decisions_model ON regression_decisions (model, at)`;
    yield* sql`CREATE INDEX regression_decisions_at ON regression_decisions (at)`;
  }),
  // Each repository's last release comparison from the unreleased job, and
  // your impact choices on it, kept apart so a failed scan loses neither
  "0033_release_reviews": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE release_reviews (
        repo TEXT PRIMARY KEY COLLATE NOCASE,
        scan TEXT,
        decisions TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
  }),
  // Releases are published by an agent now, so the release-publish job and
  // its command are gone: its runs keep their history without the command,
  // which no longer decodes, and any still waiting are cancelled
  "0034_drop_release_publish": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;

    yield* sql`
      UPDATE runs SET state = 'cancelled', finished_at = ${now}
      WHERE job = 'release-publish' AND state IN ('queued', 'running')
    `;
    yield* sql`UPDATE runs SET command = NULL WHERE job = 'release-publish'`;
  }),
  // Releases are of repositories you own, so they're yours like your commits
  "0035_your_releases": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE entries SET you = 1 WHERE kind = 'release'`;
  }),
  // What happened on GitHub, for the Activity page: one row per thing, by an
  // ID every source shares, grouped by its issue or pull request (or by
  // itself), and the login the timeline job reads as, which tells yours apart
  "0036_timeline": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE timeline_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        action TEXT NOT NULL,
        repo TEXT NOT NULL COLLATE NOCASE,
        actor TEXT,
        at INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        group_key TEXT NOT NULL,
        subject TEXT
      )
    `;
    yield* sql`CREATE INDEX timeline_items_group ON timeline_items (group_key, at)`;
    yield* sql`CREATE INDEX timeline_items_at ON timeline_items (at)`;

    yield* sql`
      CREATE TABLE timeline_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        login TEXT NOT NULL
      )
    `;
  }),
  // The agent session an entry is about, as JSON, so a permission prompt's
  // entry can open the session waiting on it
  "0037_entry_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE entries ADD COLUMN session TEXT`;
  }),
  // Dependency and skill updates were placed one entry per commit, worth
  // reading, so they join their update's entry as version bumps now, and a
  // skill change you approved is yours
  "0038_routine_updates": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE entries SET you = 1, read_at = coalesce(read_at, last_at)
      WHERE kind = 'commit' AND run IN (
        SELECT id FROM runs
        WHERE job = 'skill-change'
          AND json_extract(command, '$.kind') = 'skill-approve'
      )
    `;

    const rows = yield* sql<{ id: string; title: string }>`
      UPDATE entries SET kind = 'update', routine = 1
      WHERE kind = 'commit' AND you = 0 AND run IN (
        SELECT id FROM runs
        WHERE job IN ('deps', 'skill-updates', 'skill-change')
      )
      RETURNING id, title
    `;

    yield* joinUpdates(rows);
  }),
  // groundwork's copies to the apps join their update's entry as version
  // bumps too, and the edits a sync carried back are yours
  "0039_routine_syncs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE entries SET you = 1, read_at = coalesce(read_at, last_at)
      WHERE kind = 'commit' AND title LIKE 'Carry %'
        AND run IN (SELECT id FROM runs WHERE job = 'sync')
    `;

    const rows = yield* sql<{ id: string; title: string }>`
      UPDATE entries SET kind = 'update', routine = 1
      WHERE kind = 'commit' AND you = 0
        AND run IN (SELECT id FROM runs WHERE job = 'sync')
      RETURNING id, title
    `;

    yield* joinUpdates(rows);
  }),
  // A failed run's state says where its heals have got to, and links to them,
  // its retry and the run that settled it; a heal run ends as what it did
  "0040_run_states": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN heals TEXT NOT NULL DEFAULT '[]'`;
    yield* sql`ALTER TABLE runs ADD COLUMN retry TEXT`;
    yield* sql`ALTER TABLE runs ADD COLUMN retry_of TEXT`;
    yield* sql`ALTER TABLE runs ADD COLUMN settled_by TEXT`;

    const rows = yield* sql`
      SELECT id, job, state, scope_repo, release_repo, command, queued_at,
        attention, changes != '[]' AS changed, heal_of, heal_decision,
        coalesce(heal_actions, '[]') AS heal_actions, heal_commit, heal_session
      FROM runs
    `.pipe(Effect.flatMap(decodeBackfill));

    const waiting = yield* sql<{ readonly runId: string }>`
      SELECT run_id FROM waiting_heals
    `;

    const filled = RunStates.backfill(
      rows.map((row) => ({
        ...row,
        attention: row.attention !== 0,
        changed: row.changed !== 0,
      })),
      new Set(waiting.map(({ runId }) => runId)),
    );

    for (const { id, heals, ...fill } of filled) {
      yield* sql`
        UPDATE runs SET ${sql.update({ ...fill, heals: JSON.stringify(heals) })}
        WHERE id = ${id}
      `;
    }
  }),
  // A run that finds nothing to do now settles earlier failures too, and a
  // retry keeps its run's command, so give retries from before that theirs
  // back, send back a retrying run whose retry didn't pass, and settle what
  // later runs already settle
  "0041_settle_passed": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE runs
      SET command = (SELECT failed.command FROM runs AS failed
        WHERE failed.id = runs.retry_of)
      WHERE command IS NULL AND retry_of IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM runs AS failed
          WHERE failed.id = runs.retry_of AND failed.command IS NOT NULL
            AND coalesce(json_extract(failed.command, '$.worker'), runs.worker)
              IS runs.worker
        )
    `;

    yield* sql`
      UPDATE runs SET state = 'failed'
      WHERE state = 'retrying'
        AND EXISTS (
          SELECT 1 FROM runs AS retry
          WHERE retry.id = runs.retry
            AND retry.state NOT IN ('queued', 'running', 'succeeded', 'skipped')
        )
    `;

    const rows = yield* sql`
      SELECT id, job, state, scope_repo, release_repo, command, queued_at
      FROM runs
      WHERE heal_of IS NULL
        AND ${sql.in("state", [...Domain.openStates, ...RunStates.passing])}
    `.pipe(Effect.flatMap(decodeSettling));

    for (const { id, settledBy } of RunStates.settledLater(rows)) {
      yield* sql`
        UPDATE runs
        SET state = CASE WHEN heals != '[]' THEN 'healed' ELSE 'recovered' END,
          settled_by = ${settledBy}
        WHERE id = ${id}
      `;
    }
  }),
  // A skill change now settles on a later one about the same skills, started
  // or landed, rather than on the same command, which carries why it started
  "0042_settle_skill_changes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql`
      SELECT id, job, state, scope_repo, release_repo, command, queued_at
      FROM runs
      WHERE job = ${Catalogue.skillChange.id} AND heal_of IS NULL
        AND ${sql.in("state", [...Domain.openStates, ...RunStates.passing])}
    `.pipe(Effect.flatMap(decodeSettling));

    const landed = yield* landedSkills(sql, sql`1 = 1`);

    for (const { id, settledBy } of RunStates.settledLater(rows, landed)) {
      yield* sql`
        UPDATE runs
        SET state = CASE WHEN heals != '[]' THEN 'healed' ELSE 'recovered' END,
          settled_by = ${settledBy}
        WHERE id = ${id}
      `;
    }
  }),
  // A heal run carries what settled the failure it healed
  "0043_settle_heals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* settleHealRuns(sql);
  }),
  // A heal's entry went when you dealt with the latest of the heals sharing
  // it, and a parked heal kept waiting on you after its job was unparked
  "0044_waiting_needs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE runs SET attention = 0
      WHERE heal_decision = 'park' AND attention = 1
        AND heal_job NOT IN (SELECT job FROM parked)
    `;

    const latest = (column: string) => sql`
      SELECT ${sql(column)} FROM runs
      WHERE runs.attention = 1 AND 'needs:heal:' || runs.heal_job || ':' || coalesce(runs.heal_decision, 'ask') = entries.key
      ORDER BY runs.queued_at DESC LIMIT 1
    `;

    yield* sql`
      UPDATE entries
      SET dismissed_at = NULL, run = (${latest("id")}),
        detail = coalesce((${latest("summary")}), detail)
      WHERE kind = 'needs' AND key LIKE 'needs:heal:%'
        AND dismissed_at IS NOT NULL AND EXISTS (${latest("id")})
    `;
  }),
  // The schedules on agents' sessions, as each worker last reported them
  "0045_schedules": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        worker TEXT NOT NULL,
        session TEXT NOT NULL,
        body TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX schedules_session ON schedules (session)`;
  }),
  // A repository's drift heal waiting on you settles once a later one for it
  // finds nothing to fix or pushes a fix
  "0046_settle_drift_heals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const later = sql`
      SELECT later.id FROM runs AS later
      WHERE later.heal_job = runs.heal_job
        AND lower(later.heal_target) = lower(runs.heal_target)
        AND later.state IN ('nothing-to-fix', 'fix-pushed')
        AND later.queued_at > runs.queued_at
      ORDER BY later.queued_at LIMIT 1
    `;

    yield* sql`
      UPDATE runs
      SET attention = 0, settled_by = coalesce(settled_by, (${later}))
      WHERE heal_job = ${Catalogue.driftReview.id} AND attention = 1
        AND instr(heal_target, ',') = 0 AND heal_target != 'upkeep'
        AND coalesce(heal_decision, 'ask') != 'park'
        AND EXISTS (${later})
    `;

    yield* sql`
      UPDATE entries SET dismissed_at = ${yield* Clock.currentTimeMillis}
      WHERE kind = 'needs' AND dismissed_at IS NULL
        AND key LIKE ${`needs:heal:${Catalogue.driftReview.id}:%`}
        AND NOT EXISTS (
          SELECT 1 FROM runs
          WHERE runs.attention = 1
            AND 'needs:heal:' || runs.heal_job || ':' || coalesce(runs.heal_decision, 'ask') = entries.key
        )
    `;
  }),
  // Standing notes for agents, each for a repository, Upkeep or the
  // attention agent, whose rules move in as notes of their own
  "0047_notes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        text TEXT NOT NULL,
        run TEXT,
        comment_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        stale_reason TEXT,
        stale_run TEXT,
        stale_at INTEGER
      )
    `;
    yield* sql`CREATE INDEX notes_scope ON notes (scope)`;

    yield* sql`
      INSERT INTO notes (id, scope, text, comment_id, created_at, updated_at)
      SELECT id, 'attention', text, comment_id, created_at, created_at
      FROM attention_rules
    `;

    yield* sql`DROP TABLE attention_rules`;
  }),
  // A run for every repository of a job that fans out is queued as a batch,
  // one run for each repository
  "0048_run_batches": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE runs ADD COLUMN batch TEXT`;
    yield* sql`CREATE INDEX runs_batch ON runs (batch) WHERE batch IS NOT NULL`;
  }),
  // What handoffs left behind is settled now, and a retry ending sends back
  // every failure it was retrying. A release job run without a release, as
  // could happen before that was refused, never could have run, so it's
  // cancelled, and its heals are settled with it
  "0049_settle_handoffs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE runs SET state = 'failed'
      WHERE state = 'retrying'
        AND EXISTS (
          SELECT 1 FROM runs AS retry
          WHERE retry.id = runs.retry
            AND retry.state NOT IN ('queued', 'running', 'succeeded', 'skipped')
        )
    `;

    const releaseJobs = Catalogue.jobs
      .filter((job) => job.onRelease)
      .map((job) => job.id);

    const noRelease = yield* sql<{ id: string }>`
      UPDATE runs SET state = 'cancelled', attention = 0
      WHERE heal_of IS NULL AND release_repo IS NULL
        AND ${sql.in("job", releaseJobs)}
        AND ${sql.in("state", Domain.openStates)}
      RETURNING id
    `;

    if (noRelease.length > 0) {
      const ids = noRelease.map(({ id }) => id);

      yield* sql`
        UPDATE runs SET settled_by = heal_of, attention = 0
        WHERE settled_by IS NULL AND ${sql.in("heal_of", ids)}
      `;
      yield* sql`
        UPDATE entries SET dismissed_at = ${yield* Clock.currentTimeMillis}
        WHERE dismissed_at IS NULL
          AND ${sql.in(
            "key",
            ids.map((id) => runNeedsKey(id)),
          )}
      `;
    }

    yield* settleHandoffs(sql);
  }),
  // The `dot up` stages each worker runs, and on what cron, as it last said
  "0050_worker_machine": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE worker_agents ADD COLUMN machine TEXT`;
  }),
  // A failure a later run settled kept needing you, as did a run that held a
  // skill change for you after the change landed or was dropped
  "0051_settled_attention": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* clearAttention(sql, sql`settled_by IS NOT NULL`);
    yield* clearAttention(sql, skillChangesOver(sql));
  }),
  // Machine jobs are named by their stage now, `dotfiles` rather than
  // `up-dotfiles`, wherever a job ID is kept. Run IDs stay, so links to runs
  // keep working.
  "0052_machine_job_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const renamed = new Map(
      ["dotfiles", "skills", "repos", "tools", "plugins", "first-party"].map(
        (stage) => [`up-${stage}`, stage],
      ),
    );

    for (const [old, stage] of renamed) {
      yield* sql`UPDATE runs SET job = ${stage} WHERE job = ${old}`;
      yield* sql`UPDATE runs SET heal_job = ${stage} WHERE heal_job = ${old}`;

      for (const table of [
        "parked",
        "paused",
        "waiting_heals",
        "held_releases",
        "entries",
      ]) {
        yield* sql`UPDATE ${sql(table)} SET job = ${stage} WHERE job = ${old}`;
      }

      // Only the keys that carry a job ID, matched from their start, so a
      // commit's key naming a repository like it is left alone
      for (const [from, to] of [
        [`needs:heal:${old}:`, `needs:heal:${stage}:`],
        [`needs:parked:${old}`, `needs:parked:${stage}`],
        [`fix:${old}:`, `fix:${stage}:`],
      ] as const) {
        yield* sql`
          UPDATE entries SET key = ${to} || substr(key, ${from.length + 1})
          WHERE substr(key, 1, ${from.length}) = ${from}
        `;
      }
    }

    const repos = yield* sql<{ repo: string; jobs: string }>`
      SELECT repo, jobs FROM repos
    `;

    for (const { repo, jobs } of repos) {
      const listed = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.String)),
      )(jobs).pipe(Effect.orDie);

      if (!listed.some((job) => renamed.has(job))) continue;

      const moved = JSON.stringify(
        listed.map((job) => renamed.get(job) ?? job),
      );

      yield* sql`UPDATE repos SET jobs = ${moved} WHERE repo = ${repo}`;
    }
  }),
  // The inbox's agent summary is gone, so its job is too: its runs keep their
  // history, and any still waiting are cancelled
  "0053_drop_summary": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;

    yield* sql`
      UPDATE runs SET state = 'cancelled', finished_at = ${now}
      WHERE job = 'summary' AND state IN ('queued', 'running')
    `;
  }),
  // The Catch up page: when each context was last caught up, the rules and
  // placements the catch-up job sends, its write-ups, which repositories use
  // which, as the bump job finds them, and which catch-up runs each worker
  // takes
  "0054_catch_up": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE catch_up_marks (
        context TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE catch_up_rules (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        rules TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE catch_up_placements (
        key TEXT NOT NULL,
        area TEXT NOT NULL,
        keep INTEGER NOT NULL,
        why TEXT NOT NULL,
        subject TEXT,
        at INTEGER NOT NULL,
        PRIMARY KEY (key, area)
      )
    `;
    yield* sql`
      CREATE TABLE catch_up_writes (
        run TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        write TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE repo_consumers (
        repo TEXT NOT NULL COLLATE NOCASE,
        consumer TEXT NOT NULL COLLATE NOCASE,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (repo, consumer)
      )
    `;
    yield* sql`ALTER TABLE worker_agents ADD COLUMN catch_up TEXT`;
  }),
  // Comments an assist run's agent drafted, held until you answer in the Inbox
  "0055_assist_drafts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE assist_drafts (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL COLLATE NOCASE,
        ask TEXT NOT NULL,
        body TEXT NOT NULL,
        media TEXT NOT NULL,
        model TEXT NOT NULL,
        checked TEXT NOT NULL,
        run TEXT NOT NULL,
        worker TEXT NOT NULL,
        thread TEXT,
        state TEXT NOT NULL,
        comment TEXT,
        note TEXT,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX assist_drafts_url ON assist_drafts (url)`;
    // The bytes are kept apart, and only until the draft ends
    yield* sql`
      CREATE TABLE assist_media (
        draft TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (draft, name)
      )
    `;
  }),
  // The pull request commit a draft checked, so a newer one asks you again
  "0056_assist_draft_head": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE assist_drafts ADD COLUMN head TEXT`;
  }),
  // Shepherd's pull requests, their sessions and the repositories' settings
  "0057_shepherd": Shepherd.migration,
  // The Plannotator Inbox thread each Needs you item's agent keeps with you
  "0058_needs_threads": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE entries ADD COLUMN inbox_thread TEXT`;
    yield* sql`ALTER TABLE entries ADD COLUMN inbox_session TEXT`;
    yield* sql`ALTER TABLE entries ADD COLUMN inbox_directory TEXT`;
    yield* sql`ALTER TABLE entries ADD COLUMN inbox_worker TEXT`;
    yield* sql`
      ALTER TABLE entries ADD COLUMN inbox_archived INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // What Shepherd's passes read and noticed on its pull requests
  "0059_shepherd_events": Shepherd.eventsMigration,
  // Shepherd's fixes, and what each needs of its pull request
  "0060_shepherd_fixes": Shepherd.fixesMigration,
  // How Shepherd's fixes are reported in the Inbox, and your answers to held ones
  "0061_shepherd_reports": Shepherd.reportsMigration,
  // What each Shepherd fix says on GitHub once it lands
  "0062_shepherd_talk": Shepherd.talkMigration,
  // Working hours per pull request and repository, and pausing all of Shepherd
  "0063_shepherd_controls": Shepherd.controlsMigration,
  // Where an attention item comes in the review queue by its labels, and
  // whether it's personal work that touches work
  "0064_attention_priority": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE attention_items ADD COLUMN priority INTEGER`;
    yield* sql`
      ALTER TABLE attention_items ADD COLUMN crossover INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // A review write-up's longer read, whether it needs a decision first, and
  // the head commit it read
  "0065_attention_review": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE attention_notes ADD COLUMN detail TEXT`;
    yield* sql`
      ALTER TABLE attention_notes ADD COLUMN decision INTEGER NOT NULL DEFAULT 0
    `;
    yield* sql`ALTER TABLE attention_notes ADD COLUMN head TEXT`;
  }),
  // What GitHub's lists show of an attention item, as JSON
  "0066_attention_github": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE attention_items ADD COLUMN github TEXT`;
  }),
  // An attention item's repository by the worker's name for it
  "0067_attention_workspace": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE attention_items ADD COLUMN workspace TEXT`;
  }),
  // Each Attention item's page as a worker last read it, as JSON
  "0068_attention_details": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE attention_details (
        url TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        at INTEGER NOT NULL,
        detail TEXT NOT NULL
      )
    `;
  }),
  // Whether a worker can open a pull request's review in Plannotator
  "0069_worker_review": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      ALTER TABLE worker_agents ADD COLUMN review INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // The Attention page no longer groups work, so groups, their links and
  // waits go, with what you told the agent about a group. What's kept of
  // GitHub's links is whether a pull request is in a stack
  "0070_attention_ungrouped": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`DELETE FROM attention_comments WHERE url IS NULL`;
    yield* sql`ALTER TABLE attention_comments DROP COLUMN group_id`;
    yield* sql`ALTER TABLE attention_changes DROP COLUMN group_id`;
    yield* sql`DROP TABLE attention_links`;
    yield* sql`DROP TABLE attention_waits`;
    yield* sql`DROP TABLE attention_groups`;
    yield* sql`
      ALTER TABLE attention_items ADD COLUMN stack INTEGER NOT NULL DEFAULT 0
    `;
  }),
  // An agent started on a group had no item, which a command can't be now,
  // so those runs keep their summary but lose the command that won't decode
  "0071_group_agent_commands": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      UPDATE runs SET command = NULL
      WHERE json_extract(command, '$.kind') = 'start-agent'
        AND json_extract(command, '$.url') IS NULL
    `;
  }),
  // The model and variant each Shepherd fix's agent ran on
  "0072_shepherd_fix_agent": Shepherd.agentMigration,
  // Where each worker's Plannotator Inbox is published, for links to threads
  "0073_worker_inbox": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE worker_agents ADD COLUMN inbox TEXT`;
  }),
  // Shepherd's pull requests that merged or closed, still to be told in the Inbox
  "0074_shepherd_ended": Shepherd.endedMigration,
  // Catch up no longer has an agent write it up
  "0075_drop_catch_up_writes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`DROP TABLE IF EXISTS catch_up_writes`;
  }),
  // What agents and you send for the wiki, until a wiki run files it
  "0076_wiki_entries": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE wiki_entries (
        id TEXT PRIMARY KEY,
        about TEXT NOT NULL,
        text TEXT NOT NULL,
        links TEXT NOT NULL,
        repos TEXT NOT NULL,
        run TEXT,
        session TEXT,
        state TEXT NOT NULL,
        filing_run TEXT,
        commit_sha TEXT,
        note TEXT,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX wiki_entries_state ON wiki_entries (state, at)`;
  }),
  // What the sources job last saw of each link a repository follows
  "0077_source_state": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE source_state (
        repo TEXT NOT NULL COLLATE NOCASE,
        source TEXT NOT NULL,
        link TEXT NOT NULL,
        seen TEXT,
        previous TEXT,
        checked_at INTEGER,
        changed_at INTEGER,
        reviewed_at INTEGER,
        pending INTEGER NOT NULL DEFAULT 0,
        full INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        PRIMARY KEY (repo, source, link)
      )
    `;
  }),
  // What source reviews propose each repository should change
  "0078_proposals": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE proposals (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL COLLATE NOCASE,
        source TEXT,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        how TEXT NOT NULL,
        trade_offs TEXT,
        patch TEXT,
        base TEXT,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        until INTEGER,
        note TEXT,
        commit_sha TEXT,
        session TEXT,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`CREATE INDEX proposals_repo_title ON proposals (repo, title)`;
    yield* sql`CREATE INDEX proposals_state ON proposals (state, at)`;
  }),
  // The wiki's pages as the wiki job last read them, with a full-text index
  "0079_wiki_pages": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE wiki_pages (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT,
        repos TEXT NOT NULL,
        checked TEXT,
        body TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE VIRTUAL TABLE wiki_search USING fts5(
        path UNINDEXED, title, body, tokenize = 'unicode61'
      )
    `;
  }),
  // A wiki page's source links and tags, for its page on the dashboard
  "0080_wiki_page_links": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE wiki_pages ADD COLUMN links TEXT NOT NULL DEFAULT '[]'`;
    yield* sql`ALTER TABLE wiki_pages ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`;
  }),
  // A head start for the agent filing a wiki entry
  "0081_wiki_entry_instructions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE wiki_entries ADD COLUMN instructions TEXT`;
  }),
  // Why a job was paused, which the jobs paused before had no way to say
  "0082_pause_reasons": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE paused ADD COLUMN reason TEXT NOT NULL DEFAULT 'User request'`;
  }),
  // Wiki entries sent together, which one run files together
  "0083_wiki_entry_groups": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE wiki_entries ADD COLUMN entry_group TEXT`;
  }),
  // One Shepherd fix per run and pull request, so a stack is fixed in one run
  "0084_shepherd_stack_fixes": Shepherd.stackMigration,
  // Each Shepherd pull request's place in its GitHub stack
  "0085_shepherd_stack_place": Shepherd.stackPlaceMigration,
  // Stops Shepherd made on its own, to ask about in the Inbox
  "0086_shepherd_stops": Shepherd.stopsMigration,
  // Stops an agent's session holds while it works on a stack
  "0087_shepherd_holds": Shepherd.holdsMigration,
  // Work handed to the coordinator agent, with what belongs to each
  "0088_tasks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        summary TEXT,
        links TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER
      )
    `;
    yield* sql`CREATE INDEX tasks_state ON tasks (state, updated_at)`;
  }),
  // Plannotator Inboxes Upkeep is connected to as a linked machine
  "0089_inbox_pairings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE inbox_pairings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        door TEXT,
        local INTEGER NOT NULL,
        device TEXT NOT NULL,
        token TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;
  }),
  // How the chat shows the agent's work, one row at most
  "0090_chat_settings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE chat_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      )
    `;
  }),
  // Attention items hidden for good, by URL, kept apart from the items so
  // they stay hidden through changes and after an item leaves and comes back
  "0091_attention_hidden_forever": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE attention_hidden_forever (
        url TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      )
    `;
  }),
  // The latest check-in on each long turn, as each worker last reported them
  "0092_check_ins": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE check_ins (
        session TEXT PRIMARY KEY,
        worker TEXT NOT NULL,
        body TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX check_ins_worker ON check_ins (worker)`;
  }),
  // Sessions moving to another machine, kept through restarts so one waiting
  // for its machine lands when it's back; what each holds is `Moves`' own
  "0093_session_moves": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE session_moves (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `;
  }),
  "0094_reports": ReportsStore.migration,
  // Web Push VAPID key pair and registered client subscriptions
  "0095_push": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE push_vapid (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE push_subscriptions (
        client_id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        client_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        token_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `;
  }),
  // Which worker asks about each proposal in the Inbox, and where
  "0096_proposal_questions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE proposals ADD COLUMN asker TEXT`;
    yield* sql`ALTER TABLE proposals ADD COLUMN asked TEXT`;
    yield* sql`ALTER TABLE proposals ADD COLUMN thread TEXT`;
  }),
  // What the push notifier has on the phone, so a restart can still take
  // back a notification whose item went while the server was down
  "0097_push_seen": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE push_seen (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      )
    `;
  }),
  // Each device's notification settings, by its push client id
  "0098_push_settings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE push_settings (
        client_id TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
  }),
};

const migrations = SqliteMigrator.fromRecord(migrationSteps);

/** The newest migration this server knows, which a backup can't be past. */
export const latestMigration = Math.max(
  ...Object.keys(migrationSteps).map((key) => Number.parseInt(key, 10)),
);

export interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface StoredPushSubscription {
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly client: {
    readonly id: string;
    readonly name: string;
    readonly platform: "web" | "android";
  };
  readonly tokenName: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const decodeVapidRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      publicKey: Schema.String,
      privateKey: Schema.String,
    }),
  ),
);

const decodePushSubscriptionRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      clientId: Schema.String,
      endpoint: Schema.String,
      p256dh: Schema.String,
      auth: Schema.String,
      clientName: Schema.String,
      platform: Schema.Literals(["web", "android"]),
      tokenName: Schema.NullOr(Schema.String),
      createdAt: Schema.Finite,
      updatedAt: Schema.Finite,
    }),
  ),
);

/** A run's columns for settling the failures before it. */
const decodeSettling = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      job: Schema.String,
      state: Domain.RunState,
      scopeRepo: Schema.NullOr(Schema.String),
      releaseRepo: Schema.NullOr(Schema.String),
      command: Schema.NullOr(Schema.String),
      queuedAt: Schema.Finite,
    }),
  ),
);

const decodeLanded = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      repo: Schema.String,
      skills: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
);

/**
 * Give the heal runs of failures that have been settled what settled them,
 * so a heal whose work is done can leave the lists of what needs you.
 */
const settleHealRuns = (sql: SqlClient.SqlClient) =>
  sql`
    UPDATE runs
    SET settled_by = (
      SELECT failed.settled_by FROM runs AS failed WHERE failed.id = runs.heal_of
    )
    WHERE heal_of IS NOT NULL
      AND settled_by IS NULL
      AND EXISTS (
        SELECT 1 FROM runs AS failed
        WHERE failed.id = runs.heal_of AND failed.settled_by IS NOT NULL
      )
  `;

/**
 * Clear what the runs `condition` picks, besides heals, left for a person:
 * their attention, and the entries they raised.
 */
const clearAttention = (
  sql: SqlClient.SqlClient,
  condition: Statement.Fragment,
) =>
  Effect.gen(function* () {
    const cleared = yield* sql<{ id: string }>`
      UPDATE runs SET attention = 0
      WHERE attention = 1 AND heal_of IS NULL AND ${condition}
      RETURNING id
    `;

    if (cleared.length === 0) return;

    yield* sql`
      UPDATE entries SET dismissed_at = ${yield* Clock.currentTimeMillis}
      WHERE dismissed_at IS NULL AND ${sql.in(
        "key",
        cleared.map((row) => runNeedsKey(row.id)),
      )}
    `;
  });

/**
 * The skill-change runs whose change is over: landed or dropped, by its ID
 * or, for one that started it, by its title once no change of that title is
 * still open.
 */
const skillChangesOver = (sql: SqlClient.SqlClient) => {
  const started = (state: Statement.Fragment) => sql`
    SELECT 1 FROM skill_changes
    WHERE skill_changes.repo = json_extract(runs.command, '$.repo')
      AND skill_changes.title = json_extract(runs.command, '$.title')
      AND ${state}
  `;

  return sql`
    runs.job = ${Catalogue.skillChange.id} AND (
      EXISTS (
        SELECT 1 FROM skill_changes
        WHERE skill_changes.id = json_extract(runs.command, '$.change')
          AND skill_changes.state IN ('landed', 'dropped')
      )
      OR (
        json_extract(runs.command, '$.kind') = 'skill-start'
        AND EXISTS (${started(sql`1 = 1`)})
        AND NOT EXISTS (
          ${started(sql`skill_changes.state NOT IN ('landed', 'dropped')`)}
        )
      )
    )
  `;
};

/** The runs that handed work off to heals, one for each repository. */
const handedOff = (sql: SqlClient.SqlClient) =>
  sql`SELECT id FROM runs WHERE state = 'handed-off'`;

/**
 * Settle what handed-off runs left behind, which no later run passing ever
 * settles, since a handoff isn't a failure:
 *
 * - A heal of a handoff is done once it pushed a fix or found nothing to fix,
 *   or once you dismissed what it asked you.
 * - One that broke or still asks you is out of date once a later heal of the
 *   same repository finishes, of the same job or a drift review, which looks
 *   at all of a repository's drift.
 * - A failure retried by a run that handed off is over once every heal of
 *   that handoff is done.
 */
const settleHandoffs = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      UPDATE runs SET settled_by = id
      WHERE heal_of IN (${handedOff(sql)})
        AND settled_by IS NULL
        AND (
          state IN ('fix-pushed', 'nothing-to-fix')
          OR (state = 'needs-you' AND attention = 0)
        )
    `;

    const later = sql`
      SELECT later.id FROM runs AS later
      WHERE later.heal_of IN (${handedOff(sql)})
        AND (
          later.heal_job = runs.heal_job
          OR later.heal_job = ${Catalogue.driftReview.id}
            AND runs.heal_job = ${Catalogue.drift.id}
        )
        AND lower(later.heal_target) = lower(runs.heal_target)
        AND later.state IN ('nothing-to-fix', 'fix-pushed')
        AND (later.queued_at, later.id) > (runs.queued_at, runs.id)
      ORDER BY later.queued_at, later.id LIMIT 1
    `;

    const superseded = yield* sql<{ healJob: string }>`
      UPDATE runs SET attention = 0, settled_by = (${later})
      WHERE heal_of IN (${handedOff(sql)})
        AND settled_by IS NULL
        AND state IN ('failed', 'needs-you')
        AND coalesce(heal_decision, 'ask') != 'park'
        AND EXISTS (${later})
      RETURNING heal_job
    `;

    const retried = yield* sql<{ id: string; retry: string }>`
      SELECT failed.id, failed.retry FROM runs AS failed
      JOIN runs AS retry ON retry.id = failed.retry
      WHERE failed.heal_of IS NULL
        AND ${sql.in("failed.state", Domain.openStates)}
        AND retry.state = 'handed-off'
        AND EXISTS (SELECT 1 FROM runs AS heal WHERE heal.heal_of = retry.id)
        AND NOT EXISTS (
          SELECT 1 FROM runs AS heal
          WHERE heal.heal_of = retry.id
            AND heal.settled_by IS NULL AND heal.state != 'nothing-to-fix'
        )
    `;

    for (const { id, retry } of retried) {
      yield* sql`
        UPDATE runs
        SET state = CASE WHEN heals != '[]' THEN 'healed' ELSE 'recovered' END,
          settled_by = ${retry}, attention = 0
        WHERE id = ${id}
      `;
    }

    if (retried.length > 0) yield* settleHealRuns(sql);

    const now = yield* Clock.currentTimeMillis;

    // What they asked of you goes with them: a run's own entry, and a heal
    // entry once none of the heals sharing it still asks
    if (retried.length > 0)
      yield* sql`
        UPDATE entries SET dismissed_at = ${now}
        WHERE dismissed_at IS NULL AND ${sql.in(
          "key",
          retried.map(({ id }) => runNeedsKey(id)),
        )}
      `;

    const jobs = [...new Set(superseded.map(({ healJob }) => healJob))];

    if (jobs.length > 0)
      yield* sql`
        UPDATE entries SET dismissed_at = ${now}
        WHERE kind = 'needs' AND dismissed_at IS NULL
          AND ${sql.or(jobs.map((job) => sql`key LIKE ${`needs:heal:${job}:%`}`))}
          AND NOT EXISTS (
            SELECT 1 FROM runs
            WHERE runs.attention = 1
              AND 'needs:heal:' || runs.heal_job || ':' || coalesce(runs.heal_decision, 'ask') = entries.key
          )
      `;
  });

/**
 * What each run that landed a skill change was about, by its ID, of the runs
 * `condition` picks. Its command only names the change.
 */
const landedSkills = (
  sql: SqlClient.SqlClient,
  condition: Statement.Fragment,
) =>
  sql`
    SELECT runs.id, skill_changes.repo, skill_changes.skills
    FROM runs JOIN skill_changes
      ON skill_changes.id = json_extract(runs.command, '$.change')
    WHERE runs.job = ${Catalogue.skillChange.id}
      AND json_extract(runs.command, '$.kind') = 'skill-approve'
      AND skill_changes.state = 'landed'
      AND ${condition}
  `.pipe(
    Effect.flatMap(decodeLanded),
    Effect.map(
      (rows): ReadonlyMap<string, RunStates.SkillScope> =>
        new Map(rows.map(({ id, repo, skills }) => [id, { repo, skills }])),
    ),
  );

/** A run's columns as they were when run states came in, for their backfill. */
const decodeBackfill = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      job: Schema.String,
      state: Domain.RunState,
      scopeRepo: Schema.NullOr(Schema.String),
      releaseRepo: Schema.NullOr(Schema.String),
      command: Schema.NullOr(Schema.String),
      queuedAt: Schema.Finite,
      attention: Schema.Number,
      changed: Schema.Number,
      healOf: Schema.NullOr(Schema.String),
      healDecision: Schema.NullOr(Domain.HealDecision),
      healActions: Schema.fromJsonString(Schema.Array(Schema.String)),
      healCommit: Schema.NullOr(Schema.String),
      healSession: Schema.NullOr(Schema.String),
    }),
  ),
);

const RunRow = Schema.Struct({
  id: Schema.String,
  job: Schema.String,
  trigger: Domain.Trigger,
  releaseRepo: Schema.NullOr(Schema.String),
  releaseTag: Schema.NullOr(Schema.String),
  releaseUrl: Schema.NullOr(Schema.String),
  scopeRepo: Schema.NullOr(Schema.String),
  batch: Schema.NullOr(Schema.String),
  state: Domain.RunState,
  worker: Schema.NullOr(Schema.String),
  queuedAt: Schema.Finite,
  startedAt: Schema.NullOr(Schema.Finite),
  finishedAt: Schema.NullOr(Schema.Finite),
  error: Schema.NullOr(Schema.String),
  healOf: Schema.NullOr(Schema.String),
  healJob: Schema.NullOr(Schema.String),
  healTarget: Schema.NullOr(Schema.String),
  healDecision: Schema.NullOr(Domain.HealDecision),
  healReason: Schema.NullOr(Schema.String),
  healDecidedBy: Schema.NullOr(Schema.String),
  healModel: Schema.NullOr(Schema.String),
  healVariant: Schema.NullOr(Schema.String),
  healActions: Schema.NullOr(
    Schema.fromJsonString(Schema.Array(Schema.String)),
  ),
  healCommit: Schema.NullOr(Schema.String),
  healSession: Schema.NullOr(Schema.String),
  healDirectory: Schema.NullOr(Schema.String),
  healShared: Schema.Number,
  healIssue: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  changes: Schema.fromJsonString(Schema.Array(Domain.Change)),
  attention: Schema.Number,
  period: Schema.NullOr(Schema.fromJsonString(Domain.Period)),
  agent: Schema.NullOr(Schema.fromJsonString(Domain.AgentModel)),
  command: Schema.NullOr(Schema.fromJsonString(Domain.Command)),
  heals: Schema.fromJsonString(Schema.Array(Schema.String)),
  retry: Schema.NullOr(Schema.String),
  retryOf: Schema.NullOr(Schema.String),
  settledBy: Schema.NullOr(Schema.String),
});

const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(RunRow));

const decodeBatches = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ job: Schema.String, ...Domain.BatchProgress.fields }),
  ),
);

/**
 * A heal's target as it's kept: `upkeep`, the consumer's `owner/name`, or
 * several consumers' names joined by commas, which a name never has.
 */
const targetColumn = (target: Domain.Target) =>
  target.kind === "upkeep" ? "upkeep" : Domain.targetRepos(target).join(",");

/** A summary's period or agent as it's kept: JSON, or NULL for other runs. */
const jsonColumn = (value: Domain.Period | Domain.AgentModel | null) =>
  value === null ? null : JSON.stringify(value);

const targetOf = (column: string): Domain.Target => {
  if (column === "upkeep") return { kind: "upkeep" };

  const [repo = "", ...more] = column.split(",");

  return more.length === 0
    ? { kind: "consumer", repo }
    : { kind: "consumers", repos: [repo, ...more] };
};

const toRun = ({
  releaseRepo,
  releaseTag,
  releaseUrl,
  scopeRepo,
  healOf,
  healJob,
  healTarget,
  healDecision,
  healReason,
  healDecidedBy,
  healModel,
  healVariant,
  healActions,
  healCommit,
  healSession,
  healDirectory,
  healShared,
  healIssue,
  attention,
  ...row
}: typeof RunRow.Type): Domain.Run => ({
  ...row,
  repo: scopeRepo,
  attention: attention !== 0,
  session:
    healSession === null || healDirectory === null
      ? null
      : { session: healSession, directory: healDirectory },
  release:
    releaseRepo === null || releaseTag === null
      ? null
      : { repo: releaseRepo, tag: releaseTag, url: releaseUrl ?? "" },
  heal:
    healOf === null || healJob === null || healTarget === null
      ? null
      : {
          of: healOf,
          job: healJob,
          target: targetOf(healTarget),
          decision: healDecision,
          reason: healReason,
          decidedBy: healDecidedBy,
          model: healModel,
          variant: healVariant,
          actions: healActions ?? [],
          commit: healCommit,
          session: healSession,
          directory: healDirectory,
          shared: healShared !== 0,
          issue: healIssue,
        },
});

const decodeLog = Schema.decodeUnknownEffect(Schema.Array(Domain.LogLine));

const decodeEvents = Schema.decodeUnknownEffect(
  Schema.Array(Schema.fromJsonString(Domain.GitHubEvent)),
);

const TimelineRow = Schema.Struct({
  id: Schema.String,
  kind: Domain.TimelineKind,
  action: Schema.String,
  repo: Schema.String,
  actor: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  title: Schema.String,
  url: Schema.String,
  groupKey: Schema.String,
  subject: Schema.NullOr(Schema.fromJsonString(Domain.TimelineSubject)),
});

const decodeTimelineRows = Schema.decodeUnknownEffect(
  Schema.Array(TimelineRow),
);

const TimelineGroupRow = Schema.Struct({
  groupKey: Schema.String,
  lastAt: Schema.Finite,
  count: Schema.Finite,
});

const decodeTimelineGroups = Schema.decodeUnknownEffect(
  Schema.Array(TimelineGroupRow),
);

/** How many of a group's latest items the Activity page is sent. */
const itemsPerGroup = 10;

/**
 * The Activity page's paging cursor: the last group's latest activity and its
 * key, so groups whose latest activity came in the same second aren't skipped
 * or repeated between pages.
 */
export const timelineCursor = {
  make: (lastAt: number, key: string) => `${lastAt}|${key}`,
  read: (cursor: string) => {
    const split = cursor.indexOf("|");
    const lastAt = Number(cursor.slice(0, split));

    return split < 0 || !Number.isFinite(lastAt)
      ? undefined
      : { lastAt, key: cursor.slice(split + 1) };
  },
};

const decodeTokens = Schema.decodeUnknownEffect(Schema.Array(Api.Token));

const decodeReleases = Schema.decodeUnknownEffect(Schema.Array(Domain.Release));

const decodeAgents = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.WorkerAgents.fields,
      agents: Schema.fromJsonString(Schema.Array(Domain.Agent)),
      launch: Schema.Number,
      resume: Schema.Number,
      review: Schema.Number,
      machine: Schema.NullOr(Schema.fromJsonString(Domain.WorkerMachine)),
    }),
  ),
);

/** The most timeline items the Catch up page reads, newest first. */
const maxCatchUpItems = 5000;

const decodeMarks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ context: Domain.CatchUpContext, at: Schema.Finite }),
  ),
);

const decodeRules = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ rules: Schema.fromJsonString(Domain.CatchUpRules) }),
  ),
);

const decodePlacements = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.CatchUpPlacement.fields,
      keep: Schema.Number,
      subject: Schema.NullOr(Schema.fromJsonString(Domain.TimelineSubject)),
    }),
  ),
);

const decodeFailed = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      job: Schema.String,
      repo: Schema.NullOr(Schema.String),
      releaseRepo: Schema.NullOr(Schema.String),
      releaseTag: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      at: Schema.Finite,
      targets: Schema.NullOr(Schema.String),
    }),
  ),
);

const decodeChanged = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      changes: Schema.fromJsonString(Schema.Array(Domain.Change)),
    }),
  ),
);

const decodeSkillChanges = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.SkillChange.fields,
      skills: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
);

/**
 * The jobs whose runs go side by side by design, each finding its own work
 * once it starts, such as a Shepherd fix taking a pull request, so two alike
 * aren't the same work twice.
 */
const parallelJobs = Catalogue.jobs
  .filter((job) => ["heal", "agent", "command"].includes(job.lane))
  .map((job) => job.id);

/**
 * The most entries one wiki run files. Each needs its pages and code read, so
 * a bigger batch outgrows the agent's context, which compacts and loses the
 * entries it read first.
 */
const wikiClaimCount = 10;

/**
 * The most entries of one group a wiki run files. A group's entries come from
 * one piece of work and share their pages and code, so the run takes the
 * whole group, as one call sends it, rather than {@link wikiClaimCount}.
 */
const wikiGroupClaimCount = Api.maxWikiEntries;

/**
 * How many characters of entries one wiki run files, well under the 128 KiB
 * Linux allows one argument and the agent's context.
 */
const wikiClaimBudget = 30_000;

const decodeWikiEntries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.WikiEntry.fields,
      links: Schema.fromJsonString(Schema.Array(Schema.String)),
      repos: Schema.fromJsonString(Schema.Array(Domain.RepoName)),
    }),
  ),
);

const decodeSourceStates = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.SourceState.fields,
      pending: Schema.Finite,
      full: Schema.Finite,
    }),
  ),
);

const decodeWikiPages = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.WikiPage.fields,
      repos: Schema.fromJsonString(Schema.Array(Schema.String)),
      links: Schema.fromJsonString(Schema.Array(Schema.String)),
      tags: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
);

const decodeWikiHits = Schema.decodeUnknownEffect(Schema.Array(Domain.WikiHit));

/**
 * A search as an FTS5 query matching every word, each quoted so nothing typed
 * is read as FTS5's own syntax, and each a prefix, so `target` finds
 * `targets` and a word part-typed still matches.
 */
export const ftsQuery = (text: string) =>
  text
    .split(/\s+/)
    .map((word) => word.replace(/"/g, ""))
    .filter((word) => word !== "")
    .map((word) => `"${word}"*`)
    .join(" ");

const decodeProposals = Schema.decodeUnknownEffect(
  Schema.Array(Domain.Proposal),
);

const decodeAssistDrafts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.AssistDraft.fields,
      media: Schema.fromJsonString(Schema.Array(Domain.AssistMediaInfo)),
    }),
  ),
);

const decodeAssistMedia = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      data: Schema.String,
    }),
  ),
);

const decodeSnapshots = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ snapshot: Schema.fromJsonString(Domain.SkillsSnapshot) }),
  ),
);

const decodeReleaseReviews = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      scan: Schema.NullOr(Schema.fromJsonString(Domain.ReleaseScan)),
      decisions: Schema.fromJsonString(Domain.ReleaseDecisions),
    }),
  ),
);

const decodeThemes = Schema.decodeUnknownEffect(
  Schema.Array(Domain.OmarchyTheme),
);

const decodeParked = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ job: Schema.String, ...Domain.Parked.fields })),
);

const decodePaused = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ job: Schema.String, ...Domain.Paused.fields })),
);

/** A waiting heal as it's kept, with its job and triage issue. */
const WaitingRow = Schema.Struct({
  job: Domain.JobId,
  ...Domain.WaitingHeal.fields,
  issue: Schema.NullOr(Schema.String),
});

export interface Waiting extends Schema.Schema.Type<typeof WaitingRow> {}

const decodeWaiting = Schema.decodeUnknownEffect(Schema.Array(WaitingRow));

const EntryRow = Schema.Struct({
  ...Domain.Entry.fields,
  key: Schema.String,
  routine: Schema.Number,
  placedBy: Schema.optionalKey(Schema.Unknown),
  you: Schema.Number,
  items: Schema.optionalKey(Schema.Unknown),
  session: Schema.NullOr(Schema.fromJsonString(Domain.EntrySession)),
});

const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(EntryRow));

/** A move or a repository rule as it's kept, with `routine` as a number. */
const PlaceRow = Schema.Struct({
  place: Schema.String,
  routine: Schema.Number,
  at: Schema.Finite,
});

const decodePlaces = Schema.decodeUnknownEffect(Schema.Array(PlaceRow));

const ItemRow = Schema.Struct({
  entryId: Schema.String,
  ...Domain.EntryItem.fields,
});

const decodeItems = Schema.decodeUnknownEffect(Schema.Array(ItemRow));

/** An attention item as it's kept, with its flags as numbers and JSON. */
const AttentionRow = Schema.Struct({
  ...Domain.AttentionFound.fields,
  yours: Schema.Number,
  work: Schema.Number,
  crossover: Schema.Number,
  priority: Schema.NullOr(Schema.Int),
  youActedLast: Schema.Number,
  involved: Schema.Number,
  signals: Schema.fromJsonString(Schema.Array(Domain.Signal)),
  labels: Schema.fromJsonString(Schema.Array(Schema.String)),
  notification: Schema.NullOr(
    Schema.fromJsonString(Domain.AttentionNotification),
  ),
  github: Schema.NullOr(Schema.fromJsonString(Domain.AttentionGitHub)),
  firstSeen: Schema.Finite,
  changedAt: Schema.Finite,
  hidden: Schema.NullOr(Schema.String),
  stack: Schema.Number,
});

type AttentionRow = typeof AttentionRow.Type;

const decodeAttention = Schema.decodeUnknownEffect(Schema.Array(AttentionRow));

const decodeAttentionChanges = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.AttentionChange.fields,
      what: Schema.fromJsonString(Schema.Array(Schema.String)),
      gone: Schema.Number,
    }),
  ),
);

const decodeAttentionNotes = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.AttentionNote.fields,
      url: Schema.String,
      decision: Schema.Number,
    }),
  ),
);

const decodeAttentionReleases = Schema.decodeUnknownEffect(
  Domain.Attention.fields.releases,
);

const decodeAttentionComments = Schema.decodeUnknownEffect(
  Schema.Array(Domain.AttentionComment),
);

const NoteRow = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  text: Schema.String,
  run: Schema.NullOr(Schema.String),
  commentId: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  expiresAt: Schema.NullOr(Schema.Finite),
  staleReason: Schema.NullOr(Schema.String),
  staleRun: Schema.NullOr(Schema.String),
  staleAt: Schema.NullOr(Schema.Finite),
});

const decodeNotes = Schema.decodeUnknownEffect(Schema.Array(NoteRow));

/** A kept note as the API has it. */
const toNote = ({
  commentId,
  staleReason,
  staleRun,
  staleAt,
  ...note
}: typeof NoteRow.Type): Domain.Note => ({
  ...note,
  comment: commentId,
  stale:
    staleReason === null || staleAt === null
      ? null
      : { reason: staleReason, run: staleRun, at: staleAt },
});

const decodeTasks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.Task.fields,
      links: Schema.fromJsonString(Domain.Task.fields.links),
    }),
  ),
);

/**
 * A Plannotator Inbox Upkeep is connected to, as the store keeps it: with the
 * token its door gave, which never leaves the server.
 */
export interface InboxPairingRow {
  readonly id: string;
  readonly name: string;
  readonly door: string | null;
  readonly local: boolean;
  readonly device: string;
  readonly token: string;
  readonly createdAt: number;
}

const decodeInboxPairings = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      door: Schema.NullOr(Schema.String),
      local: Schema.Number,
      device: Schema.String,
      token: Schema.String,
      createdAt: Schema.Number,
    }),
  ),
);

const sameTaskLink =
  (link: { readonly kind: Domain.TaskLinkKind; readonly ref: string }) =>
  (had: Domain.TaskLink) =>
    had.kind === link.kind && had.ref === link.ref;

/**
 * A task's links with these added, one per kind and ref: linking one it
 * has again only changes its machine, when one is given.
 */
const withTaskLinks = (
  links: ReadonlyArray<Domain.TaskLink>,
  added: ReadonlyArray<Api.TaskLinkInput>,
  at: number,
) =>
  added.reduce<ReadonlyArray<Domain.TaskLink>>(
    (kept, link) =>
      kept.some(sameTaskLink(link))
        ? kept.map((had) =>
            sameTaskLink(link)(had) && link.machine !== undefined
              ? {
                  kind: had.kind,
                  ref: had.ref,
                  machine: link.machine,
                  at: had.at,
                }
              : had,
          )
        : [
            ...kept,
            {
              kind: link.kind,
              ref: link.ref,
              machine: link.machine ?? null,
              at,
            },
          ],
    links,
  );

/** How many of your comments to the agent the page keeps showing. */
const attentionCommentLimit = 500;

/** A kept attention item, without where it sits, which depends on the time. */
const toFound = ({
  yours,
  work,
  crossover,
  youActedLast,
  involved,
  firstSeen,
  changedAt,
  hidden,
  stack,
  ...row
}: AttentionRow) => ({
  found: {
    ...row,
    yours: yours !== 0,
    work: work !== 0,
    crossover: crossover !== 0,
    youActedLast: youActedLast !== 0,
    involved: involved !== 0,
  } satisfies Domain.AttentionFound,
  firstSeen,
  changedAt,
  hidden: hidden === row.fingerprint,
  stack: stack !== 0,
});

/** Within this long of the last look, a look is the same visit. */
const visitMs = 30 * 60_000;

/** How long a worker counts as live after it last asked for work. */
export const workerLiveMs = 30 * 60_000;

/** How long what moved on attention items is kept. */
const attentionChangeDays = 30;

/** How far back Since you last looked reaches the first time. */
const firstLookHours = 24;

/** How far back the page's history of what went reaches. */
const goneDays = 7;

const jobName = (id: string) =>
  Catalogue.jobs.find((job) => job.id === id)?.name ?? id;

/** The entry of a parked job. */
const parkedKey = (job: string) => `needs:parked:${job}`;

/** The entry for a run, not a heal, that left something for a person. */
const runNeedsKey = (run: string) => `needs:run:${run}`;

/** The start of the entries for the permission prompts on a worker's machine. */
const promptPrefix = (worker: string) => `needs:permission:${worker}:`;

/** The entry of one permission prompt. */
export const promptKey = (worker: string, id: string) =>
  `${promptPrefix(worker)}${id}`;

/**
 * A prompt's entry, saying which agent waits, what it wants to do, where and
 * how far it reaches and why, with its session and the prompt itself so the
 * dashboard can answer it.
 */
const promptEntry = (worker: string, prompt: Domain.PermissionPrompt) => {
  const title = prompt.title ?? "An agent";

  const session = {
    worker,
    session: prompt.session,
    directory: prompt.directory,
    title,
    prompt,
  };

  const detail = [
    `Wants ${Domain.promptWants(prompt)}`,
    ...(prompt.command === null ? [] : [`runs ${prompt.command}`]),
    prompt.where === null
      ? `in ${prompt.directory} on ${worker}`
      : `at ${prompt.where}, on ${worker}`,
  ].join(", ");

  return {
    key: promptKey(worker, prompt.id),
    title: `${title} is waiting on permission`,
    detail: [
      detail,
      ...[prompt.exposure, prompt.reason].flatMap((line) =>
        line === null ? [] : [line],
      ),
    ].join(". "),
    url: null,
    session,
  };
};

/** An entry for something that needs a person, by its key. */
export interface Needs {
  readonly key: string;
  readonly title: string;
  readonly detail: string | null;
  readonly job: string | null;
  readonly run: string | null;
}

const decodeRepos = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Domain.TrackedRepo.fields,
      jobs: Schema.fromJsonString(Domain.TrackedRepo.fields.jobs),
    }),
  ),
);

/** A run to queue, and what started it. */
export interface NewRun {
  readonly job: Domain.JobId;
  readonly trigger: Domain.Trigger;
  readonly release: Domain.Release | null;
  /** The one repository it works on, or every one the job tracks without it. */
  readonly repo?: string | null;
  /** The batch it's one of, queued for each repository of a job that fans out. */
  readonly batch?: string | null;
  /** For a command run: what it's asked to do. */
  readonly command?: Domain.Command | null;
  /** For a heal: the failed run, its job, what to heal and its triage issue. */
  readonly heal?: {
    readonly of: string;
    readonly job: Domain.JobId;
    readonly target: Domain.Target;
    readonly issue?: string | null;
  };
}

export type AssistCommand = Extract<
  Domain.Command,
  { readonly kind: "assist" }
>;

export class Store extends Context.Service<
  Store,
  {
    /**
     * Queue a run, unless one of the same job for the same release is still
     * waiting, which is returned instead. A run for one repository is also
     * covered by a waiting run for every repository, and a run for every
     * repository takes over the waiting runs for one, in the oldest's place.
     */
    queueRun(run: NewRun): Effect.Effect<Domain.Run, StoreError>;
    /**
     * Queue a run for every repository as a batch, one run for each of
     * `repos` sharing a new batch ID, each as {@link queueRun} would. A
     * repository with a run already waiting keeps it, in the batch when it
     * wasn't in one. Returns the batch's runs.
     */
    queueBatch(
      run: NewRun,
      repos: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /** A batch's runs, in the order they were queued. */
    batchRuns(
      batch: string,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /** How each job's latest batch is getting on, by job. */
    latestBatches(): Effect.Effect<
      ReadonlyMap<string, Domain.BatchProgress>,
      StoreError
    >;
    /**
     * The latest runs, newest first, or with `before`, a run's id, the ones
     * queued before it. `states` keeps only runs in one of them, `open` only
     * failures nothing has settled yet, and `since` and `until` only those
     * queued from one time up to the other.
     */
    runs(filter: {
      readonly job?: string | undefined;
      readonly state?: Domain.RunState | undefined;
      readonly states?: ReadonlyArray<Domain.RunState> | undefined;
      readonly open?: boolean | undefined;
      readonly limit: number;
      readonly before?: string | undefined;
      readonly since?: number | undefined;
      readonly until?: number | undefined;
    }): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    run(id: string): Effect.Effect<Domain.Run, Api.RunNotFound | StoreError>;
    /** The latest run of each job that has one. */
    latestRuns(): Effect.Effect<ReadonlyMap<string, Domain.Run>, StoreError>;
    /** The latest run of each of these machine jobs on each worker, by job. */
    machineRuns(
      jobs: ReadonlyArray<string>,
    ): Effect.Effect<
      ReadonlyMap<string, ReadonlyArray<Domain.Run>>,
      StoreError
    >;
    /**
     * The failures of a machine job on one worker since its last run there
     * that passed: how many, and when the first was queued.
     */
    machineStreak(
      job: string,
      worker: string,
    ): Effect.Effect<
      { readonly count: number; readonly since: number | null },
      StoreError
    >;
    /** When each job last had a run queued by its schedule, by job. */
    lastScheduled(): Effect.Effect<ReadonlyMap<string, number>, StoreError>;
    /**
     * Take the oldest waiting run of one of these jobs for a worker, one run
     * by hand before the rest.
     */
    claim(
      jobs: ReadonlyArray<string>,
      worker: string,
    ): Effect.Effect<Option.Option<Domain.Run>, StoreError>;
    heartbeat(
      id: string,
      worker: string,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    appendLog(
      id: string,
      worker: string,
      lines: ReadonlyArray<Domain.LogEntry>,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /** End a run, returning it as it ended. */
    finish(
      id: string,
      worker: string,
      outcome: Domain.Outcome,
      error: string | null,
    ): Effect.Effect<
      Domain.Run,
      Api.RunNotFound | Api.RunNotClaimed | StoreError
    >;
    /** Fill in a heal's record from the worker running it. */
    updateHeal(
      id: string,
      worker: string,
      update: Api.HealUpdate,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /** Keep the session a heal's agent left, from the worker running it. */
    shareSession(
      id: string,
      worker: string,
      shared: Api.SessionExport,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /** A shared heal session, by its OpenCode session ID. */
    session(
      session: string,
    ): Effect.Effect<Api.SessionExport, Api.SessionNotFound | StoreError>;
    /** Record a run's summary, a commit it pushed, or that it needs a person. */
    report(
      id: string,
      worker: string,
      report: Api.RunReport,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /** What happened since `since`. */
    activity(since: number): Effect.Effect<Domain.Activity, StoreError>;
    /** How many heals of a job's runs, for one target, were queued since `since`. */
    healsSince(
      job: string,
      target: Domain.Target,
      since: number,
    ): Effect.Effect<number, StoreError>;
    /** Every heal queued since `since`, newest first. */
    heals(since: number): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /**
     * Every finished run queued since `since` that left something for a
     * person and kept an agent's session, newest first.
     */
    leftForYou(
      since: number,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /**
     * The last `limit` finished heals of a job's runs for one target before
     * the heal `id`, newest first.
     */
    earlierHeals(
      id: string,
      job: string,
      target: Domain.Target,
      limit: number,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /**
     * Park a job, replacing the reason and issue when it's already parked.
     * `issue` is its triage issue, which unparks it once resolved.
     */
    park(
      job: string,
      reason: string,
      issue: string | null,
    ): Effect.Effect<void, StoreError>;
    /** Unpark a job, returning whether it was parked. */
    unpark(job: string): Effect.Effect<boolean, StoreError>;
    /** The parked jobs, by job ID. */
    parked(): Effect.Effect<ReadonlyMap<string, Domain.Parked>, StoreError>;
    /**
     * Hold a consumer's heal until its heals free up, replacing an older one
     * for the same job and consumer.
     */
    wait(
      job: Domain.JobId,
      repo: string,
      run: string,
      issue: string | null,
    ): Effect.Effect<void, StoreError>;
    /** Drop a waiting heal, returning whether there was one. */
    stopWaiting(job: string, repo: string): Effect.Effect<boolean, StoreError>;
    /** Every waiting heal, oldest first. */
    waiting(): Effect.Effect<ReadonlyArray<Waiting>, StoreError>;
    /** Pause a job, keeping when, by whom and why when it's already paused. */
    pause(
      job: string,
      by: string,
      reason: string,
    ): Effect.Effect<void, StoreError>;
    /** Resume a paused job, returning whether it was paused. */
    resume(job: string): Effect.Effect<boolean, StoreError>;
    /** The paused jobs, by job ID. */
    paused(): Effect.Effect<ReadonlyMap<string, Domain.Paused>, StoreError>;
    /**
     * Keep a release a parked or paused job skipped, so it runs once the job
     * is let go. A later release of the same repository replaces it.
     */
    hold(
      job: Domain.JobId,
      release: Domain.Release,
    ): Effect.Effect<void, StoreError>;
    /** Take the releases held for a job, oldest first, leaving none held. */
    takeHeld(
      job: string,
    ): Effect.Effect<ReadonlyArray<Domain.Release>, StoreError>;
    /**
     * Keep the agents and machine stages a worker said it's set up with,
     * replacing its last, and drop its queued runs of stages it stopped
     * running. Returns how many runs were dropped, and whether anything a
     * reader shows moved: its setup, or the worker coming back after it
     * stopped counting as live.
     */
    setAgents(
      worker: string,
      setup: Domain.AgentSetup,
      machine?: Domain.WorkerMachine,
    ): Effect.Effect<
      { readonly changed: boolean; readonly dropped: number },
      StoreError
    >;
    /** Each worker's agents, by worker name. */
    agents(): Effect.Effect<ReadonlyArray<Domain.WorkerAgents>, StoreError>;
    /**
     * Keep a skill change from the worker running its agent. One now waiting
     * drops any other waiting on the same repository and title.
     */
    putSkillChange(
      id: string,
      worker: string,
      change: Api.SkillChangeInput,
    ): Effect.Effect<void, StoreError>;
    skillChange(
      id: string,
    ): Effect.Effect<Domain.SkillChange, Api.SkillChangeNotFound | StoreError>;
    /** The open skill changes, and those that ended in the last 30 days. */
    skillChanges(): Effect.Effect<
      ReadonlyArray<Domain.SkillChange>,
      StoreError
    >;
    setSkillChangeState(
      id: string,
      update: Api.SkillChangeStateUpdate,
    ): Effect.Effect<void, Api.SkillChangeNotFound | StoreError>;
    /**
     * Queue an assist run, unless the URL already has one queued or running,
     * which is returned instead: one run per issue or pull request at a time.
     */
    queueAssist(command: AssistCommand): Effect.Effect<Domain.Run, StoreError>;
    /**
     * Hold a draft from the worker that made it. Any older draft still
     * waiting on the same URL is dropped.
     */
    putAssistDraft(
      id: string,
      worker: string,
      draft: Api.AssistDraftInput,
    ): Effect.Effect<void, StoreError>;
    assistDraft(
      id: string,
    ): Effect.Effect<Domain.AssistDraft, Api.AssistDraftNotFound | StoreError>;
    /** The worker's drafts waiting for your answer, oldest first. */
    waitingAssistDrafts(
      worker: string,
    ): Effect.Effect<ReadonlyArray<Domain.AssistDraft>, StoreError>;
    /** The worker's drafts posted, dropped or failed since `since`, with a thread, oldest first. */
    endedAssistDrafts(
      worker: string,
      since: number,
    ): Effect.Effect<ReadonlyArray<Domain.AssistDraft>, StoreError>;
    /** A draft's pictures and videos, as base64, until it ends. */
    assistMedia(
      id: string,
    ): Effect.Effect<ReadonlyArray<Api.AssistMediaInput>, StoreError>;
    /**
     * Move a draft on. Once it isn't waiting, its media go. Only a draft
     * still waiting is changed unless `from` says otherwise, so two answers
     * can't both post it; returns whether it changed.
     */
    setAssistDraft(
      id: string,
      update: {
        readonly state?: Domain.AssistDraftState;
        readonly from?: ReadonlyArray<Domain.AssistDraftState>;
        readonly thread?: string;
        readonly comment?: string;
        readonly note?: string;
      },
    ): Effect.Effect<boolean, Api.AssistDraftNotFound | StoreError>;
    /** Keep a repository's skills, replacing what was last read of it. */
    putSkills(snapshot: Domain.SkillsSnapshot): Effect.Effect<void, StoreError>;
    /** The Skills page: every repository's skills, changes and workers. */
    skillsPage(): Effect.Effect<Domain.SkillsPage, StoreError>;
    /**
     * Keep a repository's release comparison as the worker read it, with the
     * choices that still apply. An incomplete or failed one keeps the last
     * complete comparison, marked stale.
     */
    putRelease(scan: Domain.ReleaseScan): Effect.Effect<void, StoreError>;
    /** The Releases page: each repository tracked for the unreleased job. */
    releasesPage(): Effect.Effect<Domain.ReleasesPage, StoreError>;
    /** One repository on the Releases page. */
    release(
      repo: string,
    ): Effect.Effect<Domain.ReleaseEntry, Api.ReleaseNotFound | StoreError>;
    /**
     * Choose an impact for some findings, or `overall`, on the comparison
     * `snapshot`, which must still be the one shown.
     */
    reviewRelease(
      repo: string,
      snapshot: string,
      targets: ReadonlyArray<string>,
      impact: Domain.Impact | "auto",
    ): Effect.Effect<
      Domain.ReleaseEntry,
      Api.ReleaseNotFound | Api.ReleaseStale | StoreError
    >;
    /** Keep the Omarchy theme `worker`'s desktop switched to, replacing the last. */
    putTheme(
      theme: Domain.OmarchyTheme,
      worker: string,
    ): Effect.Effect<void, StoreError>;
    /** The Omarchy theme a worker last sent, or none yet. */
    theme(): Effect.Effect<Domain.DesktopTheme, StoreError>;
    /** The chat display settings, with defaults for what isn't stored. */
    chatSettings(): Effect.Effect<Domain.ChatSettings, StoreError>;
    /** Replace the chat display settings. */
    putChatSettings(
      settings: Domain.ChatSettings,
    ): Effect.Effect<Domain.ChatSettings, StoreError>;
    /**
     * Keep what the attention job found: add new items, update the ones
     * whose fingerprint moved and record what moved, and, for a complete
     * snapshot, drop the ones it no longer found.
     */
    recordAttention(snapshot: Api.AttentionSnapshot): Effect.Effect<
      {
        readonly added: number;
        readonly changed: number;
        readonly gone: number;
      },
      StoreError
    >;
    /** The Attention page as of now. */
    attention(): Effect.Effect<Domain.Attention, StoreError>;
    /**
     * Note a look at the Attention page. A look more than half an hour after
     * the last starts a new visit, which shows what moved since that one.
     */
    looked(): Effect.Effect<void, StoreError>;
    /**
     * An item's page as last read, and the item's fingerprint now; both
     * null once the item's gone.
     */
    attentionDetail(url: string): Effect.Effect<
      {
        readonly fingerprint: string | null;
        readonly detail: Domain.AttentionDetail | null;
      },
      StoreError
    >;
    /** Keep an item's page as a worker read it, over the one before. */
    putAttentionDetail(
      detail: Domain.AttentionDetail,
    ): Effect.Effect<void, StoreError>;
    /**
     * Hide an attention item until anything about it changes, hide it for
     * good, or show it again.
     */
    hideAttention(
      url: string,
      hide: Api.AttentionHide,
    ): Effect.Effect<void, StoreError>;
    /**
     * Show a notification as read before the next collection does: its items
     * lose their unread and mention signals, and one that's only the
     * notification is hidden, as it won't be found again.
     */
    markAttentionRead(thread: string): Effect.Effect<void, StoreError>;
    /** Keep something you told the agent about an item. */
    commentAttention(comment: {
      readonly url: string;
      readonly text: string;
    }): Effect.Effect<Domain.AttentionComment, StoreError>;
    /** Every note, oldest first; only those agents still read with `current`. */
    notes(
      current?: boolean,
    ): Effect.Effect<ReadonlyArray<Domain.Note>, StoreError>;
    addNote(note: {
      readonly scope: string;
      readonly text: string;
      readonly expiresAt?: number | null;
      readonly run?: string | null;
    }): Effect.Effect<Domain.Note, StoreError>;
    /** Change a note's text or expiry, clearing its out-of-date flag. */
    editNote(
      id: string,
      edit: { readonly text?: string; readonly expiresAt?: number | null },
    ): Effect.Effect<Domain.Note, Api.NoteNotFound | StoreError>;
    removeNote(id: string): Effect.Effect<void, Api.NoteNotFound | StoreError>;
    /** Flag a note as out of date, or clear the flag with null to keep it. */
    staleNote(
      id: string,
      stale: { readonly reason: string; readonly run: string | null } | null,
    ): Effect.Effect<Domain.Note, Api.NoteNotFound | StoreError>;
    /** The open tasks, newest updated first; the ended ones too with `all`. */
    tasks(all?: boolean): Effect.Effect<ReadonlyArray<Domain.Task>, StoreError>;
    task(id: string): Effect.Effect<Domain.Task, Api.TaskNotFound | StoreError>;
    addTask(task: Api.TaskAdd): Effect.Effect<Domain.Task, StoreError>;
    /**
     * Change a task's title, state or summary, setting when it ended as it
     * moves to done or failed and clearing it as it moves back.
     */
    editTask(
      id: string,
      edit: Api.TaskEdit,
    ): Effect.Effect<Domain.Task, Api.TaskNotFound | StoreError>;
    /** Link something to a task, or change the machine of a link it has. */
    linkTask(
      id: string,
      link: Api.TaskLinkInput,
    ): Effect.Effect<Domain.Task, Api.TaskNotFound | StoreError>;
    unlinkTask(
      id: string,
      link: { readonly kind: Domain.TaskLinkKind; readonly ref: string },
    ): Effect.Effect<Domain.Task, Api.TaskNotFound | StoreError>;
    removeTask(id: string): Effect.Effect<void, Api.TaskNotFound | StoreError>;
    /**
     * Take a session or pane on under a task: link it (and the coordinator,
     * as the newest link) and take it off every other task, returning those.
     */
    takeTask(
      id: string,
      take: {
        readonly link: Api.TaskLinkInput;
        readonly coordinator: string | undefined;
      },
    ): Effect.Effect<
      {
        readonly task: Domain.Task;
        readonly movedFrom: ReadonlyArray<{
          readonly task: string;
          readonly title: string;
        }>;
      },
      Api.TaskNotFound | StoreError
    >;
    /** The Inboxes Upkeep is connected to, oldest first, with their tokens. */
    inboxPairings(): Effect.Effect<ReadonlyArray<InboxPairingRow>, StoreError>;
    /** Keep a connection to an Inbox, replacing one to the same Inbox. */
    saveInboxPairing(pairing: InboxPairingRow): Effect.Effect<void, StoreError>;
    /** Forget the connection to an Inbox; one not kept changes nothing. */
    removeInboxPairing(id: string): Effect.Effect<void, StoreError>;
    /** Keep an entry for the wiki, queued for a `wiki` run to file. */
    addWikiEntry(
      entry: Api.WikiEntryInput & { readonly run?: string | null },
    ): Effect.Effect<Domain.WikiEntry, StoreError>;
    /**
     * Keep entries sent together for the wiki, as a group one `wiki` run
     * files together, in the order they came. One alone is no group.
     */
    addWikiEntries(
      entries: ReadonlyArray<Api.WikiEntryInput>,
      run: string | null,
    ): Effect.Effect<ReadonlyArray<Domain.WikiEntry>, StoreError>;
    /** The latest 200 entries for the wiki, newest first. */
    wikiEntries(): Effect.Effect<ReadonlyArray<Domain.WikiEntry>, StoreError>;
    /**
     * Hand the run the oldest queued entries, as many as fit one agent's
     * prompt, marking each `filing` for it: the oldest entry's whole group,
     * or entries sent alone. An entry a run that's no longer running was
     * filing comes back too, so a lost run loses nothing.
     */
    claimWikiEntries(
      run: string,
    ): Effect.Effect<ReadonlyArray<Domain.WikiEntry>, StoreError>;
    /** How many entries wait to be filed, including those a lost run held. */
    wikiEntriesWaiting(): Effect.Effect<number, StoreError>;
    /**
     * Settle the run's entries as filed in a commit, failed and why, or
     * queued again for the next run. Returns whether another run should
     * follow now, for entries still waiting: only after a run got through its
     * batch. Entries a run put back, as git, GitHub or a token failed around
     * the agent, wait for the scheduled run, so a failure that lasts doesn't
     * have runs fail one after another.
     */
    settleWikiEntries(
      run: string,
      settled: {
        readonly ids: ReadonlyArray<string>;
        readonly state: "filed" | "failed" | "queued";
        readonly commit: string | null;
        readonly note: string | null;
      },
    ): Effect.Effect<boolean, StoreError>;
    /** Replace the wiki's pages, and their search index, with these. */
    putWikiPages(
      pages: ReadonlyArray<Omit<Domain.WikiPage, "at">>,
    ): Effect.Effect<void, StoreError>;
    /** Every page of the wiki, by path. */
    wikiPages(): Effect.Effect<ReadonlyArray<Domain.WikiPage>, StoreError>;
    /** The pages matching every word of a search, best first, at most 20. */
    searchWiki(
      text: string,
    ): Effect.Effect<ReadonlyArray<Domain.WikiHit>, StoreError>;
    /** What was last seen of each source these repositories follow, or every one's with null. */
    sourceStates(
      repos: ReadonlyArray<string> | null,
    ): Effect.Effect<ReadonlyArray<Domain.SourceState>, StoreError>;
    /**
     * Keep a repository's checks. A link whose `seen` moved, or that's new,
     * marks its source pending a review; one that failed keeps what was seen
     * before with the error; links not checked are forgotten.
     */
    recordSourceChecks(
      repo: string,
      checks: ReadonlyArray<Domain.SourceCheck>,
    ): Effect.Effect<void, StoreError>;
    /** Mark every source of these repositories pending a full review. */
    pendFullReviews(
      repos: ReadonlyArray<string>,
    ): Effect.Effect<void, StoreError>;
    /**
     * Queue a `source-review` for each repository in turn, while fewer than
     * `daily` were queued in the last 24 hours.
     */
    queueSourceReviews(
      repos: ReadonlyArray<string>,
      daily: number,
    ): Effect.Effect<
      {
        readonly queued: ReadonlyArray<string>;
        readonly waiting: ReadonlyArray<string>;
      },
      StoreError
    >;
    /** A review of these sources of a repository is done. */
    settleSourceReview(
      repo: string,
      sources: ReadonlyArray<string>,
    ): Effect.Effect<void, StoreError>;
    /**
     * Keep what a review proposed. One with the title of a proposal still
     * waiting updates it, one put off comes back waiting, and one dropped
     * before is left out. Returns those kept, in the order given.
     */
    putProposals(
      repo: string,
      mode: Domain.ProposalMode,
      proposals: ReadonlyArray<Api.ProposalInput>,
    ): Effect.Effect<ReadonlyArray<Domain.Proposal>, StoreError>;
    /**
     * Every proposal waiting or put off, newest first, then the latest 100
     * decided. One put off past its time comes back waiting.
     */
    proposals(): Effect.Effect<ReadonlyArray<Domain.Proposal>, StoreError>;
    proposal(
      id: string,
    ): Effect.Effect<Domain.Proposal, Api.ProposalNotFound | StoreError>;
    updateProposal(
      id: string,
      update: Api.ProposalUpdate & { readonly until?: number | null },
    ): Effect.Effect<Domain.Proposal, Api.ProposalNotFound | StoreError>;
    /**
     * The proposals for `worker` to ask you about in the Inbox: waiting ones
     * no worker asks yet, or it does, leaving out one a `proposal-revise` run
     * is rewriting, then those it asked whose outcome isn't said yet.
     */
    proposalsAsking(
      worker: string,
    ): Effect.Effect<ReadonlyArray<Domain.Proposal>, StoreError>;
    /** Take a waiting proposal for `worker` to ask about, unless another has. */
    takeProposal(
      id: string,
      worker: string,
    ): Effect.Effect<boolean, StoreError>;
    /** Where a proposal was asked, or null once its outcome is said. */
    proposalAsked(
      id: string,
      asked: string | null,
      thread: string | null,
    ): Effect.Effect<void, Api.ProposalNotFound | StoreError>;
    /**
     * Keep what the context agent made of the items it was given. Answers
     * about a comment that's gone, or been answered, since are skipped.
     */
    recordContext(
      context: Api.AttentionContext,
    ): Effect.Effect<void, StoreError>;
    /**
     * Drop a queued run, or mark a running one cancelled, which ends its
     * worker's held heartbeat so it stops. `by` is who cancelled it, for the
     * run's error.
     */
    cancel(
      id: string,
      by: string,
    ): Effect.Effect<
      Api.Cancelled,
      Api.RunNotFound | Api.RunFinished | StoreError
    >;
    /**
     * Settle what's left of jobs no longer in the catalogue: drop their queued
     * runs and cancel their open failures, with their heals. Returns the jobs
     * settled.
     */
    settleRemovedJobs(): Effect.Effect<ReadonlyArray<string>, StoreError>;
    log(
      id: string,
      after: number,
      limit: number,
    ): Effect.Effect<
      ReadonlyArray<Domain.LogLine>,
      Api.RunNotFound | StoreError
    >;
    /** A run's last `limit` log lines, oldest first. */
    logTail(
      id: string,
      limit: number,
    ): Effect.Effect<
      ReadonlyArray<Domain.LogLine>,
      Api.RunNotFound | StoreError
    >;
    /** Check a run is running on this worker. */
    claimed(
      id: string,
      worker: string,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /**
     * Delete finished runs queued before `before` and their logs, keeping the
     * latest `keep` of each job. Returns how many runs went.
     */
    prune(before: number, keep: number): Effect.Effect<number, StoreError>;
    /**
     * Put a run its worker was stopped in back in the queue, the first time
     * that happens to it. Returns it requeued, or none when it's been cut
     * off before, so a run that brings its worker down can't loop.
     */
    requeue(
      id: string,
      worker: string,
    ): Effect.Effect<
      Option.Option<Domain.Run>,
      Api.RunNotFound | Api.RunNotClaimed | StoreError
    >;
    /**
     * Deal with every running run with no heartbeat since `before`: requeue
     * it the first time, as for `requeue`, and fail it after that.
     */
    failLost(before: number): Effect.Effect<
      {
        readonly requeued: ReadonlyArray<Domain.Run>;
        readonly failed: ReadonlyArray<Domain.Run>;
      },
      StoreError
    >;
    /**
     * Record the latest releases, returning those that changed. A repository
     * seen for the first time is only recorded, and a tag that differs from
     * the one recorded only by a leading `v` is the same release.
     */
    recordReleases(
      releases: ReadonlyArray<Domain.Release>,
    ): Effect.Effect<ReadonlyArray<Domain.Release>, StoreError>;
    /** What needs you, newest first, until each is settled or dismissed. */
    needsYou(): Effect.Effect<ReadonlyArray<Domain.Entry>, StoreError>;
    /** Dismiss what needs you until it comes up again. */
    dismiss(
      id: string,
    ): Effect.Effect<Domain.Entry, Api.EntryNotFound | StoreError>;
    /**
     * Clear what a run left for a person: its attention, and the entry that
     * raised it, while it's still about this run.
     */
    dismissRun(
      id: string,
    ): Effect.Effect<Domain.Run, Api.RunNotFound | StoreError>;
    /** The heals of `job` still waiting on a person, besides ones that parked it. */
    healsNeeding(
      job: string,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /**
     * Settle heals of `job` a later run showed aren't needed any more: they
     * stop needing attention, and each of the job's heal entries with no heal
     * left needing a person is dismissed. Given `by`, the run that showed it,
     * they're settled by it too, for heals whose failure nothing else settles.
     */
    settleHeals(
      job: string,
      ids: ReadonlyArray<string>,
      by?: string,
    ): Effect.Effect<void, StoreError>;
    /**
     * The heals of `job` that are queued or running, oldest first, besides
     * ones reviewing a handed-off run.
     */
    activeHeals(
      job: string,
    ): Effect.Effect<ReadonlyArray<Domain.Run>, StoreError>;
    /**
     * Join a failed run to a heal already under way for the same job and
     * target, instead of starting another: it's `healing`, linked to it.
     */
    joinHeal(id: string, heal: string): Effect.Effect<void, StoreError>;
    /**
     * Move a failed run nothing is healing on to `state`, such as `parked`
     * when its job was parked instead.
     */
    moveFailed(
      id: string,
      state: Domain.RunState,
    ): Effect.Effect<void, StoreError>;
    /**
     * Link the retry a heal queued to the heal, to the runs it heals, which
     * are then `retrying`, and back to the run it retries.
     */
    retried(
      heal: string,
      retry: string,
    ): Effect.Effect<void, Api.RunNotFound | StoreError>;
    /**
     * Settle failed runs that `by` got through for after all, as `healed`
     * when a heal was involved or `recovered` when none was: each of `ids`
     * that's a failed run, and the failed runs each one that's a heal heals.
     */
    settleRuns(
      ids: ReadonlyArray<string>,
      by: string,
    ): Effect.Effect<void, StoreError>;
    /** Raise or update an entry that needs a person. */
    needs(needs: Needs): Effect.Effect<void, StoreError>;
    /** Settle an entry that needed a person, so it leaves the inbox. */
    settle(key: string): Effect.Effect<void, StoreError>;
    /**
     * Keep the permission prompts waiting on `worker`'s machine: raise an
     * entry for each new one, and settle those no longer waiting.
     */
    putPrompts(
      worker: string,
      prompts: ReadonlyArray<Domain.PermissionPrompt>,
    ): Effect.Effect<void, StoreError>;
    /**
     * Keep the check-ins on the long turns running on `worker`'s machine,
     * replacing what it sent last: a new one on an open task becomes its
     * summary, one that needs you raises an entry, and the entries of turns
     * no longer stuck or running settle.
     */
    putCheckIns(
      worker: string,
      checkIns: ReadonlyArray<Domain.CheckIn>,
    ): Effect.Effect<void, StoreError>;
    /** Every machine's latest check-ins on its running turns, by session. */
    checkIns(): Effect.Effect<ReadonlyMap<string, Domain.CheckIn>, StoreError>;
    /**
     * Keep a session move as `Moves` encodes it, replacing the one with its
     * id, and forget those that ended over a day ago.
     */
    putSessionMove(
      id: string,
      body: string,
      ended: boolean,
    ): Effect.Effect<void, StoreError>;
    /** Every session move kept, as `Moves` encoded each. */
    sessionMoves(): Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * The agent sessions `worker`'s runs worked in over the last two days,
     * for it to report what's scheduled on them.
     */
    workerSessions(
      worker: string,
    ): Effect.Effect<ReadonlyArray<Domain.WorkerSession>, StoreError>;
    /** Keep the schedules `worker` reported, replacing what it sent last. */
    putSchedules(
      worker: string,
      schedules: ReadonlyArray<Domain.SessionSchedule>,
    ): Effect.Effect<void, StoreError>;
    /** The schedules on the agent's session the run `id` worked in. */
    runSchedules(
      id: string,
    ): Effect.Effect<Domain.RunSchedules, Api.RunNotFound | StoreError>;
    /**
     * Of these job sessions, each with the run it works for (null for one
     * outside a run), or none to look the run up by the session it kept, the
     * ones whose work is resolved: the run finished and nothing on it waits
     * for you. Not a run left needing you, a failure still being healed or
     * whose heal needs you, a needs-you item still raised for it, a proposal
     * or skill change still open on the session, a held Shepherd fix on a
     * pull request it works for, or a schedule on it.
     */
    resolvedJobSessions(
      sessions: ReadonlyArray<{
        readonly session: string;
        readonly run: string | null | undefined;
      }>,
    ): Effect.Effect<ReadonlySet<string>, StoreError>;
    /** Delete read or dismissed entries last changed before `before`. */
    pruneInbox(before: number): Effect.Effect<number, StoreError>;
    /**
     * Record a GitHub webhook delivery. Returns false when it was recorded
     * before, as a delivery the queue sends again is.
     */
    recordEvent(event: Domain.GitHubEvent): Effect.Effect<boolean, StoreError>;
    /** Forget a delivery whose handling failed, so it's handled when it comes back. */
    forgetEvent(delivery: string): Effect.Effect<void, StoreError>;
    /** The GitHub events received since `since`, newest first. */
    events(
      since: number,
    ): Effect.Effect<ReadonlyArray<Domain.GitHubEvent>, StoreError>;
    /** Delete the GitHub events received before `before`. Returns how many went. */
    pruneEvents(before: number): Effect.Effect<number, StoreError>;
    /**
     * Keep what the timeline job found, read as `login`. An item already kept
     * only has its issue or pull request brought up to date, on every item of
     * that group. Returns how many were new.
     */
    recordTimeline(
      login: string,
      items: ReadonlyArray<Domain.TimelineItem>,
    ): Effect.Effect<number, StoreError>;
    /** Which of these Activity items are kept. */
    knownTimeline(
      ids: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * A page of the Activity page: the groups with the latest activity first,
     * each with its newest items, after the cursor `before` when it's given.
     */
    timeline(filter: {
      readonly before?: string | undefined;
      readonly kinds?: ReadonlyArray<Domain.TimelineKind> | undefined;
      readonly repos?: ReadonlyArray<string> | undefined;
      readonly who?: Domain.TimelineWho | undefined;
      readonly limit: number;
    }): Effect.Effect<Domain.Timeline, StoreError>;
    /**
     * Delete the Activity items, and Catch up placements, from before
     * `before`. Returns how many items went.
     */
    pruneTimeline(before: number): Effect.Effect<number, StoreError>;
    /** Mark work, personal or both caught up as of `at`. */
    caughtUp(marked: Api.CaughtUp): Effect.Effect<void, StoreError>;
    /** Keep the catch-up job's rules, replacing the last. */
    recordCatchUpRules(
      rules: Domain.CatchUpRules,
    ): Effect.Effect<void, StoreError>;
    /** Keep the catch-up job's placements, replacing earlier ones for the same group and area. */
    recordPlacements(
      placements: ReadonlyArray<Domain.CatchUpPlacement>,
    ): Effect.Effect<void, StoreError>;
    /** Every placement kept, for the worker to leave what it decided alone. */
    placements(): Effect.Effect<
      ReadonlyArray<Domain.CatchUpPlacement>,
      StoreError
    >;
    /** Replace the repositories kept as using a repository. */
    recordConsumers(found: Api.RepoConsumers): Effect.Effect<void, StoreError>;
    /**
     * The Catch up page, each context from `from` when given, or else from
     * its mark, or a week back before its first.
     */
    catchUp(
      from: number | undefined,
    ): Effect.Effect<Domain.CatchUp, StoreError>;
    /** Keep a regression decision from the worker running the run it was made in. */
    recordRegressionDecision(
      id: string,
      worker: string,
      decision: Api.RegressionDecision,
    ): Effect.Effect<void, Api.RunNotFound | Api.RunNotClaimed | StoreError>;
    /** How many regression decisions `model` made since `since`. */
    regressionDecisions(
      since: number,
      model: string,
    ): Effect.Effect<number, StoreError>;
    /**
     * How likely `model` last thought the update from `from` to `to` of
     * `package` is to change an app, when it decided since `since`.
     */
    regressionDecided(query: {
      readonly package: string;
      readonly from: string;
      readonly to: string;
      readonly model: string;
      readonly since: number;
    }): Effect.Effect<Option.Option<number>, StoreError>;
    /** Delete the regression decisions made before `before`. Returns how many went. */
    pruneRegressionDecisions(before: number): Effect.Effect<number, StoreError>;
    /** Every tracked repository, by name. */
    repos(): Effect.Effect<ReadonlyArray<Domain.TrackedRepo>, StoreError>;
    /** The GitHub login the timeline job last read as, or "" before it has run. */
    viewerLogin(): Effect.Effect<string, StoreError>;
    /**
     * Track a repository with the jobs it's opted into, replacing them when
     * it's already tracked. Names are matched ignoring case.
     */
    track(
      repo: string,
      jobs: ReadonlyArray<string>,
    ): Effect.Effect<Domain.TrackedRepo, StoreError>;
    /** Stop tracking a repository, returning whether it was tracked. */
    untrack(repo: string): Effect.Effect<boolean, StoreError>;
    /** Record tracked repositories' titles, as their READMEs give them. */
    setTitles(
      titles: ReadonlyArray<Api.RepoTitle>,
    ): Effect.Effect<void, StoreError>;
    /** Record names from a worker, leaving any name set by hand. */
    setNames(
      names: ReadonlyArray<Api.RepoLabel>,
    ): Effect.Effect<void, StoreError>;
    /**
     * Set a repository's name by hand, or clear it with null. None when it
     * isn't tracked.
     */
    rename(
      repo: string,
      name: string | null,
    ): Effect.Effect<Option.Option<Domain.TrackedRepo>, StoreError>;
    addToken(
      scope: Api.TokenScope,
      name: string,
      tokenHash: string,
    ): Effect.Effect<boolean, StoreError>;
    tokenName(
      scope: Api.TokenScope,
      tokenHash: string,
    ): Effect.Effect<Option.Option<string>, StoreError>;
    tokens(
      scope: Api.TokenScope,
    ): Effect.Effect<ReadonlyArray<Api.Token>, StoreError>;
    removeToken(
      scope: Api.TokenScope,
      name: string,
    ): Effect.Effect<boolean, StoreError>;
    pushVapid(): Effect.Effect<Option.Option<VapidKeys>, StoreError>;
    setPushVapid(keys: VapidKeys): Effect.Effect<VapidKeys, StoreError>;
    /** What the push notifier last had on the phone, as it wrote it. */
    pushSeen(): Effect.Effect<Option.Option<string>, StoreError>;
    setPushSeen(value: string): Effect.Effect<void, StoreError>;
    upsertPushSubscription(
      subscription: {
        readonly endpoint: string;
        readonly keys: { readonly p256dh: string; readonly auth: string };
        readonly client: {
          readonly id: string;
          readonly name: string;
          readonly platform: "web" | "android";
        };
      },
      tokenName: string | null,
    ): Effect.Effect<void, StoreError>;
    deletePushSubscription(endpoint: string): Effect.Effect<void, StoreError>;
    pushSubscriptions(): Effect.Effect<
      ReadonlyArray<StoredPushSubscription>,
      StoreError
    >;
    /** Every device's saved notification settings, by push client id. */
    notificationSettings(): Effect.Effect<
      ReadonlyMap<string, Domain.NotificationSettings>,
      StoreError
    >;
    /** One device's notification settings, the defaults when it saved none. */
    notificationSettingsOf(
      client: string,
    ): Effect.Effect<Domain.NotificationSettings, StoreError>;
    putNotificationSettings(
      client: string,
      settings: Domain.NotificationSettings,
    ): Effect.Effect<Domain.NotificationSettings, StoreError>;
    /**
     * Write a consistent copy of the whole store to `path`, which mustn't
     * exist yet, while it stays in use.
     */
    copyTo(path: string): Effect.Effect<void, StoreError>;
    /** Shepherd's pull requests and settings. */
    readonly shepherd: Shepherd.ShepherdStore;
    /** Configured reports and their saved run entries. */
    readonly reports: ReportsStore.ReportsStore;
    /** Publish a live change to open dashboards without a database write. */
    readonly announce: (change: Domain.StateChange) => Effect.Effect<void>;
    /** Every change from now on, as it's written. */
    readonly changes: Stream.Stream<Domain.StateChange>;
    /**
     * Start hearing of changes, for as long as the scope is open. Taking the
     * subscription before reading means nothing written in between is missed.
     */
    readonly subscribe: Effect.Effect<
      PubSub.Subscription<Domain.StateChange>,
      never,
      Scope.Scope
    >;
  }
>()("@upkeep/server/Store") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    const storeError = (cause: unknown) => new StoreError({ cause });

    const selectRuns = Effect.fnUntraced(function* (
      statement: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    ) {
      const rows = yield* statement.pipe(Effect.flatMap(decodeRuns));

      return rows.map(toRun);
    });

    const placeRun = Effect.fnUntraced(function* ({
      job,
      trigger,
      release,
      repo,
      batch,
      command,
      heal,
    }: NewRun) {
      const commandColumn = command == null ? null : JSON.stringify(command);

      const scope = repo ?? null;

      const same = sql`
          job = ${job}
            AND state = 'queued'
            AND coalesce(release_repo, '') = ${release?.repo ?? ""}
            AND coalesce(release_tag, '') = ${release?.tag ?? ""}
            AND coalesce(command, '') = ${commandColumn ?? ""}
            AND coalesce(heal_of, '') = ${heal?.of ?? ""}
            AND coalesce(heal_target, '') = ${heal === undefined ? "" : targetColumn(heal.target)}
        `;

      // Repositories are matched ignoring case, as GitHub does, and a run
      // for every repository covers one for a single repository
      const waiting = yield* selectRuns(sql`
          SELECT * FROM runs
          WHERE ${same}
            AND (
              scope_repo IS NULL
              OR lower(scope_repo) = ${scope?.toLowerCase() ?? ""}
            )
          ORDER BY scope_repo IS NULL DESC
          LIMIT 1
        `);

      if (waiting[0] !== undefined) return waiting[0];

      // A run for every repository would only do again what the waiting
      // runs for one do, so the oldest becomes it and the rest go. A manual
      // one stays manual, so it keeps its place ahead of the others. A
      // batch's runs stay as they are, each its own run.
      if (scope === null) {
        const scoped = yield* selectRuns(sql`
            SELECT * FROM runs
            WHERE ${same} AND scope_repo IS NOT NULL AND batch IS NULL
            ORDER BY queued_at, id
          `);

        const [oldest, ...rest] = scoped;

        if (oldest !== undefined) {
          const manual =
            trigger === "manual" ||
            scoped.some((each) => each.trigger === "manual");

          if (rest.length > 0) {
            const gone = rest.map((each) => each.id);

            // What was retrying a run that goes is retrying the one kept
            yield* sql`
              UPDATE runs SET retry = ${oldest.id}
              WHERE ${sql.in("retry", gone)}
            `;
            yield* sql`DELETE FROM runs WHERE ${sql.in("id", gone)}`;
          }

          const [widened] = yield* selectRuns(sql`
              UPDATE runs
              SET scope_repo = NULL, trigger = ${manual ? "manual" : trigger}
              WHERE id = ${oldest.id}
              RETURNING *
            `);

          if (widened !== undefined) return widened;
        }
      }

      const [created] = yield* selectRuns(sql`
          INSERT INTO runs ${sql.insert({
            id: yield* random.ulid,
            job,
            trigger,
            releaseRepo: release?.repo ?? null,
            releaseTag: release?.tag ?? null,
            releaseUrl: release?.url ?? null,
            scopeRepo: scope,
            batch: batch ?? null,
            command: commandColumn,
            state: "queued",
            queuedAt: yield* Clock.currentTimeMillis,
            healOf: heal?.of ?? null,
            healJob: heal?.job ?? null,
            healTarget: heal === undefined ? null : targetColumn(heal.target),
            healActions: heal === undefined ? null : "[]",
            healIssue: heal?.issue ?? null,
          })}
          RETURNING *
        `);

      if (created === undefined) {
        return yield* Effect.die(new Error("The new run wasn't returned"));
      }

      return created;
    });

    /** Whether a run links to the heal, as the run it heals or one that joined it. */
    const linked = (heal: string) =>
      sql`EXISTS (SELECT 1 FROM json_each(runs.heals) WHERE value = ${heal})`;

    /** Whether a run's heal, other than `except`, is queued or running. */
    const healGoing = (except: string | null, agent = false) => sql`
      EXISTS (
        SELECT 1 FROM json_each(runs.heals) AS other
        JOIN runs AS going ON going.id = other.value
        WHERE going.id IS NOT ${except}
          AND ${
            agent
              ? sql`going.state = 'running' AND going.heal_session IS NOT NULL`
              : sql`going.state IN ('queued', 'running')`
          }
      )
    `;

    /**
     * Where a failure stands once something working on it stops: still
     * retrying while its retry is queued or running, still being healed while
     * another heal is, and `fallback` once nothing is. A retry and a heal share
     * the run's one state, so neither ending may forget the other.
     */
    const stands = (fallback: Domain.RunState, except: string | null = null) =>
      sql`
        CASE
          WHEN EXISTS (
            SELECT 1 FROM runs AS again
            WHERE again.id = runs.retry
              AND again.state IN ('queued', 'running')
          ) THEN 'retrying'
          WHEN ${healGoing(except, true)} THEN 'with-agent'
          WHEN ${healGoing(except)} THEN 'healing'
          ELSE ${fallback}
        END
      `;

    /**
     * Link a heal to the run it heals, which starts being healed if nothing
     * was healing it yet.
     */
    const linkHeal = (of: string, heal: string) => sql`
      UPDATE runs
      SET heals = json_insert(heals, '$[#]', ${heal}),
        state = CASE
          WHEN state IN ('failed', 'heal-waiting') THEN 'healing'
          ELSE state
        END
      WHERE id = ${of} AND NOT ${linked(heal)}
    `;

    const queueRun = Effect.fn("Store.queueRun")(
      function* (newRun: NewRun) {
        const queued = yield* placeRun(newRun);

        if (newRun.heal !== undefined)
          yield* linkHeal(newRun.heal.of, queued.id);

        return queued;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const queueBatch = Effect.fn("Store.queueBatch")(
      function* (newRun: NewRun, repos: ReadonlyArray<string>) {
        const batch = yield* random.ulid;
        const queued: Array<Domain.Run> = [];

        for (const repo of repos) {
          const run = yield* placeRun({ ...newRun, repo, batch });

          // A waiting run for the repository, such as an event's, joins it
          const [joined] =
            run.batch === null || run.batch === undefined
              ? yield* selectRuns(sql`
                  UPDATE runs SET batch = ${batch}
                  WHERE id = ${run.id}
                  RETURNING *
                `)
              : [];

          queued.push(joined ?? run);
        }

        return queued;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const batchRuns = Effect.fn("Store.batchRuns")(function* (batch: string) {
      return yield* selectRuns(sql`
        SELECT * FROM runs WHERE batch = ${batch} ORDER BY queued_at, id
      `);
    }, Effect.mapError(storeError));

    const latestBatches = Effect.fn("Store.latestBatches")(function* () {
      const rows = yield* sql`
        WITH latest AS (
          SELECT job, batch FROM (
            SELECT job, batch, ROW_NUMBER() OVER (
              PARTITION BY job ORDER BY queued_at DESC, id DESC
            ) AS rank
            FROM runs WHERE batch IS NOT NULL
          ) WHERE rank = 1
        )
        SELECT latest.job, latest.batch AS id,
          min(runs.queued_at) AS queued_at,
          count(*) AS total,
          sum(runs.state = 'queued') AS queued,
          sum(runs.state = 'running') AS running,
          sum(runs.state IN ('succeeded', 'skipped')) AS passed,
          sum(runs.state NOT IN ('queued', 'running', 'succeeded', 'skipped'))
            AS failed,
          CASE WHEN sum(runs.state IN ('queued', 'running')) = 0
            THEN max(runs.finished_at) END AS finished_at
        FROM latest JOIN runs ON runs.batch = latest.batch
        GROUP BY latest.job, latest.batch
      `.pipe(Effect.flatMap(decodeBatches));

      return new Map(rows.map(({ job, ...progress }) => [job, progress]));
    }, Effect.mapError(storeError));

    /**
     * Join a failure to a heal already under way for the same job and target,
     * instead of starting another.
     */
    const joinHeal = Effect.fn("Store.joinHeal")(function* (
      id: string,
      heal: string,
    ) {
      yield* linkHeal(id, heal);
    }, Effect.mapError(storeError));

    /** The job's heals of failures that are queued or running, oldest first. */
    const activeHeals = Effect.fn("Store.activeHeals")(function* (job: string) {
      return yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE heal_job = ${job} AND state IN ('queued', 'running')
          AND heal_of NOT IN (
            SELECT id FROM runs WHERE state = 'handed-off'
          )
        ORDER BY queued_at, id
      `);
    }, Effect.mapError(storeError));

    /**
     * Move a failed run nothing is healing on, such as to `parked` when its
     * job is parked, or `needs-you` when it left something for you.
     */
    const moveFailed = Effect.fn("Store.moveFailed")(function* (
      id: string,
      state: Domain.RunState,
    ) {
      yield* sql`
        UPDATE runs SET state = ${state} WHERE id = ${id} AND state = 'failed'
      `;
    }, Effect.mapError(storeError));

    /**
     * Where the runs a heal was healing stand once it's stopped, unless
     * another of their heals is still going or they've been settled.
     */
    const leaveHeal = (heal: string, state: Domain.RunState) =>
      sql`
        UPDATE runs
        -- A heal that retried leaves the failure retrying only while the
        -- retry still is: one that already failed left it failed
        SET state = ${stands(state === "retrying" ? "failed" : state, heal)}
        WHERE state IN ('healing', 'with-agent', 'retrying')
          AND ${linked(heal)}
          AND NOT ${healGoing(heal)}
      `.pipe(Effect.asVoid);

    /** Where the runs a heal was healing stand now it's ended. */
    const endHeal = (heal: Domain.Run) =>
      RunStates.isHealResult(heal.state)
        ? leaveHeal(heal.id, RunStates.failureAfter(heal.state))
        : leaveHeal(heal.id, "failed");

    /**
     * Follow a run ending on the runs it's linked to: a heal's failures, the
     * failures one that passed settles, or the failures a retry that didn't
     * pass was retrying, which are back to having nothing healing them, or to
     * waiting on GitHub when GitHub stopped the retry too. A heal ending also
     * settles what the handoff it was for left behind.
     */
    const ended = (done: Domain.Run) => {
      if (done.heal !== null)
        return endHeal(done).pipe(Effect.andThen(settleHandoffs(sql)));

      if (RunStates.passing.includes(done.state))
        return settleBy(done).pipe(Effect.asVoid);

      // Every failure it was retrying, as one retry can be several's
      return sql`
        UPDATE runs
        SET state = ${stands(done.state === "github-down" ? "github-down" : "failed")}
        WHERE retry = ${done.id} AND state = 'retrying' AND heal_of IS NULL
      `.pipe(Effect.asVoid);
    };

    /**
     * Settle the failures a run that passed shows are over: earlier runs of
     * the same job and command, for the same released repository, that it
     * covers, or of a skill change, those about the same skills. One a heal
     * was involved in is `healed`, any other `recovered`.
     */
    /**
     * Drop the heals that haven't started once every failure they're for has
     * been settled: nothing is left for them to fix. As with one cancelled
     * before it started, such a heal was never one, so it's unlinked and a
     * failure it leaves with no heals was `recovered`, not `healed`. One
     * already running is left to finish.
     */
    const dropSettledHeals = Effect.gen(function* () {
      const settled = sql`('healed', 'recovered')`;

      const dropped = yield* sql<{ readonly id: string }>`
        DELETE FROM runs
        WHERE heal_of IS NOT NULL AND state = 'queued'
          AND EXISTS (
            SELECT 1 FROM runs AS failed
            WHERE failed.id = runs.heal_of AND failed.state IN ${settled}
          )
          AND NOT EXISTS (
            SELECT 1 FROM runs AS failed
            WHERE EXISTS (
                SELECT 1 FROM json_each(failed.heals) WHERE value = runs.id
              )
              AND failed.state NOT IN ${settled}
          )
        RETURNING id
      `;

      if (dropped.length === 0) return;

      const ids = dropped.map(({ id }) => id);

      const unlinked = yield* sql<{ readonly id: string }>`
        UPDATE runs
        SET heals = (
          SELECT json_group_array(value) FROM json_each(runs.heals)
          WHERE NOT ${sql.in("value", ids)}
        )
        WHERE EXISTS (
          SELECT 1 FROM json_each(runs.heals) WHERE ${sql.in("value", ids)}
        )
        RETURNING id
      `;

      if (unlinked.length === 0) return;

      yield* sql`
        UPDATE runs SET state = 'recovered'
        WHERE state = 'healed' AND heals = '[]'
          AND ${sql.in(
            "id",
            unlinked.map(({ id }) => id),
          )}
      `;
    });

    const settleBy = (passed: Domain.Run) =>
      Effect.gen(function* () {
        const [self] = yield* sql`
          SELECT id, job, state, scope_repo, release_repo, command, queued_at
          FROM runs WHERE id = ${passed.id}
        `.pipe(Effect.flatMap(decodeSettling));

        if (self === undefined) return;

        const earlier = yield* sql`
          SELECT id, job, state, scope_repo, release_repo, command, queued_at
          FROM runs
          WHERE job = ${self.job} AND heal_of IS NULL
            AND ${sql.in("state", Domain.openStates)}
            AND (queued_at, id) < (${self.queuedAt}, ${self.id})
        `.pipe(Effect.flatMap(decodeSettling));

        const landed = yield* landedSkills(sql, sql`runs.id = ${self.id}`);

        const ids = earlier
          .filter((row) =>
            RunStates.settles(
              self,
              row,
              landed.get(self.id) ?? RunStates.skillScope(self),
            ),
          )
          .map(({ id }) => id);

        if (ids.length === 0) return;

        yield* sql`
          UPDATE runs
          SET state = CASE WHEN heals != '[]' THEN 'healed' ELSE 'recovered' END,
            settled_by = ${self.id}
          WHERE ${sql.in("id", ids)}
        `;
        yield* settleHealRuns(sql);
        yield* dropSettledHeals;
        yield* clearAttention(sql, sql.in("id", ids));
      }).pipe(Effect.catchTag("SchemaError", Effect.die));

    /**
     * Settle failed runs a later run got through for, by its consumers rather
     * than as a whole, given by their own IDs or their heals'.
     */
    const settleRuns = Effect.fn("Store.settleRuns")(function* (
      ids: ReadonlyArray<string>,
      by: string,
    ) {
      if (ids.length === 0) return;

      yield* sql`
        UPDATE runs
        SET state = CASE WHEN heals != '[]' THEN 'healed' ELSE 'recovered' END,
          settled_by = ${by}
        WHERE (
            ${sql.in("id", ids)}
            OR EXISTS (
              SELECT 1 FROM json_each(runs.heals) WHERE ${sql.in("value", ids)}
            )
          )
          AND heal_of IS NULL
          AND ${sql.in("state", Domain.openStates)}
      `;
      yield* settleHealRuns(sql);
      yield* dropSettledHeals;

      // A run that left something for you no longer needs you once settled
      yield* clearAttention(sql, sql`settled_by = ${by}`);
    }, Effect.mapError(storeError));

    /**
     * Link a retry to the run it retries: a failure run again by hand, or the
     * runs a heal that queued it heals.
     */
    const retried = Effect.fn("Store.retried")(
      function* (id: string, retry: string) {
        const current = yield* run(id);

        if (current.heal === null) {
          if (!Domain.isOpen(current)) return;

          yield* sql`
            UPDATE runs SET retry = ${retry}, state = 'retrying'
            WHERE id = ${id}
          `;
          yield* sql`UPDATE runs SET retry_of = ${id} WHERE id = ${retry}`;

          return;
        }

        yield* sql`UPDATE runs SET retry = ${retry} WHERE id = ${id}`;
        yield* sql`
          UPDATE runs SET retry_of = ${current.heal.of} WHERE id = ${retry}
        `;
        yield* sql`
          UPDATE runs
          SET retry = ${retry},
            state = CASE
              WHEN state IN ('healing', 'with-agent') THEN 'retrying'
              ELSE state
            END
          WHERE ${linked(id)}
        `;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const runs = Effect.fn("Store.runs")(function* (filter: {
      readonly job?: string | undefined;
      readonly state?: Domain.RunState | undefined;
      readonly states?: ReadonlyArray<Domain.RunState> | undefined;
      /** Only failures nothing has settled yet, other than commands'. */
      readonly open?: boolean | undefined;
      readonly limit: number;
      readonly before?: string | undefined;
      readonly since?: number | undefined;
      readonly until?: number | undefined;
    }) {
      const conditions = [
        ...(filter.job === undefined ? [] : [sql`job = ${filter.job}`]),
        ...(filter.since === undefined
          ? []
          : [sql`queued_at >= ${filter.since}`]),
        ...(filter.until === undefined
          ? []
          : [sql`queued_at < ${filter.until}`]),
        ...(filter.state === undefined ? [] : [sql`state = ${filter.state}`]),
        ...(filter.states === undefined || filter.states.length === 0
          ? []
          : [sql.in("state", filter.states)]),
        ...(filter.open === true
          ? [
              sql.in("state", Domain.openStates),
              sql`heal_of IS NULL`,
              sql`NOT ${sql.in("job", Domain.seenJobs)}`,
            ]
          : []),
        // In the list's own order, so runs queued in the same millisecond
        // aren't skipped or repeated between pages
        ...(filter.before === undefined
          ? []
          : [
              sql`(queued_at, id) < (SELECT queued_at, id FROM runs WHERE id = ${filter.before})`,
            ]),
      ];

      return yield* selectRuns(sql`
          SELECT * FROM runs
          ${conditions.length === 0 ? sql`` : sql`WHERE ${sql.and(conditions)}`}
          ORDER BY queued_at DESC, id DESC
          LIMIT ${filter.limit}
        `);
    }, Effect.mapError(storeError));

    const findRun = (id: string) =>
      selectRuns(sql`SELECT * FROM runs WHERE id = ${id}`).pipe(
        Effect.map((rows) => Option.fromNullishOr(rows[0])),
        Effect.mapError(storeError),
      );

    const run = Effect.fn("Store.run")(function* (id: string) {
      const found = yield* findRun(id);

      if (Option.isNone(found)) return yield* new Api.RunNotFound({ id });

      return found.value;
    });

    const latestRuns = Effect.fn("Store.latestRuns")(function* () {
      const rows = yield* selectRuns(sql`
          SELECT * FROM runs AS r
          WHERE id = (
            SELECT id FROM runs WHERE job = r.job
            ORDER BY queued_at DESC, id DESC LIMIT 1
          )
        `);

      return new Map(rows.map((row) => [row.job, row]));
    }, Effect.mapError(storeError));

    const machineRuns = Effect.fn("Store.machineRuns")(function* (
      jobs: ReadonlyArray<string>,
    ) {
      if (jobs.length === 0) return new Map<string, Array<Domain.Run>>();

      const rows = yield* selectRuns(sql`
          SELECT * FROM runs AS r
          WHERE ${sql.in("job", jobs)}
            AND json_extract(command, '$.worker') IS NOT NULL
            AND id = (
              SELECT id FROM runs
              WHERE job = r.job
                AND json_extract(command, '$.worker')
                  = json_extract(r.command, '$.worker')
              ORDER BY queued_at DESC, id DESC LIMIT 1
            )
          ORDER BY json_extract(command, '$.worker')
        `);

      const byJob = new Map<string, Array<Domain.Run>>();

      for (const row of rows)
        byJob.set(row.job, [...(byJob.get(row.job) ?? []), row]);

      return byJob;
    }, Effect.mapError(storeError));

    const machineStreak = Effect.fn("Store.machineStreak")(function* (
      job: string,
      worker: string,
    ) {
      const own = sql`
        job = ${job} AND json_extract(command, '$.worker') = ${worker}
      `;

      const rows = yield* sql<{ count: number; since: number | null }>`
        SELECT count(*) AS count, min(queued_at) AS since FROM runs
        WHERE ${own}
          AND state IN ('failed', 'needs-you')
          AND NOT EXISTS (
            SELECT 1 FROM runs AS later
            WHERE ${own}
              AND ${sql.in("state", RunStates.passing)}
              AND later.queued_at > runs.queued_at
          )
      `;

      return { count: rows[0]?.count ?? 0, since: rows[0]?.since ?? null };
    }, Effect.mapError(storeError));

    const lastScheduled = Effect.fn("Store.lastScheduled")(function* () {
      const rows = yield* sql<{ job: string; at: number }>`
        SELECT job, max(queued_at) AS at FROM runs
        WHERE trigger = 'schedule'
        GROUP BY job
      `;

      return new Map(rows.map((row) => [row.job, row.at]));
    }, Effect.mapError(storeError));

    const claim = Effect.fn("Store.claim")(
      function* (jobs: ReadonlyArray<string>, worker: string) {
        if (jobs.length === 0) return Option.none();

        const now = yield* Clock.currentTimeMillis;

        const rows = yield* selectRuns(sql`
          UPDATE runs
          SET state = 'running', worker = ${worker}, started_at = ${now},
            heartbeat_at = ${now}
          WHERE id = (
            SELECT id FROM runs
            WHERE state = 'queued' AND ${sql.in("job", jobs)}
              AND (trigger = 'manual'
                OR job NOT IN (SELECT job FROM paused))
              -- Never the same work twice at once: a run of a job for the
              -- same repository, or with no repository for the same release
              -- and command, as one running waits for it, so lanes running
              -- several at a time, and workers, don't double up
              AND (${sql.in("job", parallelJobs)} OR NOT EXISTS (
                SELECT 1 FROM runs AS going
                WHERE going.state = 'running' AND going.job = runs.job
                  -- Ignoring case, as queueing matches repositories
                  AND lower(going.scope_repo) IS lower(runs.scope_repo)
                  AND going.release_repo IS runs.release_repo
                  AND going.release_tag IS runs.release_tag
                  -- Two surveys of one repository are the same work, whatever
                  -- head start each was given
                  AND (going.scope_repo IS NOT NULL
                    OR going.command IS runs.command)
              ))
              -- A command for one worker waits for that one
              AND coalesce(json_extract(command, '$.worker'), ${worker})
                = ${worker}
              -- The scheduled catch-up goes to the first worker, or to the
              -- fallback once the first has had a while to come on
              AND (job <> ${Catalogue.catchUp.id} OR trigger <> 'schedule'
                OR EXISTS (
                  SELECT 1 FROM worker_agents w
                  WHERE w.worker = ${worker}
                    AND (w.catch_up = 'first'
                      OR (w.catch_up = 'fallback'
                        AND runs.queued_at <= ${now - Api.catchUpFallbackMs}))
                ))
            -- What someone asked for goes before what started itself, and a
            -- batch's runs after the rest, so a batch doesn't hold up a lane
            ORDER BY trigger = 'manual' AND batch IS NULL DESC,
              batch IS NOT NULL, queued_at, id
            LIMIT 1
          )
          RETURNING *
        `);

        return Option.fromNullishOr(rows[0]);
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    /** Check the run is running on this worker before it reports on it. */
    const claimed = Effect.fnUntraced(function* (id: string, worker: string) {
      const found = yield* run(id);

      if (found.state !== "running" || found.worker !== worker) {
        return yield* new Api.RunNotClaimed({ id, worker });
      }
    });

    const heartbeat = Effect.fn("Store.heartbeat")(function* (
      id: string,
      worker: string,
    ) {
      yield* claimed(id, worker);

      yield* sql`
        UPDATE runs SET heartbeat_at = ${yield* Clock.currentTimeMillis}
        WHERE id = ${id}
      `.pipe(Effect.mapError(storeError));
    });

    const appendLog = Effect.fn("Store.appendLog")(
      function* (
        id: string,
        worker: string,
        lines: ReadonlyArray<Domain.LogEntry>,
      ) {
        yield* claimed(id, worker);

        if (!Arr.isReadonlyArrayNonEmpty(lines)) return;

        const last = yield* sql<{ seq: number | null }>`
          SELECT max(seq) AS seq FROM log_lines WHERE run_id = ${id}
        `.pipe(Effect.mapError(storeError));

        const first = (last[0]?.seq ?? 0) + 1;

        yield* sql`
          INSERT INTO log_lines ${sql.insert(
            Arr.map(lines, (line, index) => ({
              runId: id,
              seq: first + index,
              at: line.at,
              level: line.level,
              message: line.message,
            })),
          )}
        `.pipe(Effect.mapError(storeError));

        yield* sql`
          UPDATE runs SET heartbeat_at = ${yield* Clock.currentTimeMillis}
          WHERE id = ${id}
        `.pipe(Effect.mapError(storeError));
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const finish = Effect.fn("Store.finish")(
      function* (
        id: string,
        worker: string,
        outcome: Domain.Outcome,
        error: string | null,
      ) {
        yield* claimed(id, worker);

        const current = yield* run(id);

        // A heal ends as what it did, which its failed runs then follow
        const state =
          current.heal === null
            ? outcome
            : RunStates.healResult(
                {
                  attention: current.attention,
                  decision: current.heal.decision,
                  actions: current.heal.actions,
                  commit: current.heal.commit,
                  retry: current.retry ?? null,
                  changed: current.changes.length > 0,
                },
                outcome === "failed" || outcome === "github-down",
              );

        const [done] = yield* selectRuns(sql`
          UPDATE runs
          SET state = ${state}, finished_at = ${yield* Clock.currentTimeMillis},
            error = ${error}
          WHERE id = ${id}
          RETURNING *
        `).pipe(Effect.mapError(storeError));

        if (done === undefined) {
          return yield* Effect.die(
            new Error("The finished run wasn't returned"),
          );
        }

        yield* ended(done).pipe(Effect.mapError(storeError));

        return done;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const updateHeal = Effect.fn("Store.updateHeal")(
      function* (id: string, worker: string, update: Api.HealUpdate) {
        yield* claimed(id, worker);

        const current = yield* run(id);

        if (current.heal === null) return;

        const actions =
          update.action === undefined
            ? current.heal.actions
            : [...current.heal.actions, update.action];

        yield* sql`
          UPDATE runs SET ${sql.update({
            healDecision: update.decision ?? current.heal.decision,
            healReason: update.reason ?? current.heal.reason,
            healDecidedBy: update.decidedBy ?? current.heal.decidedBy,
            healModel: update.model ?? current.heal.model,
            healVariant: update.variant ?? current.heal.variant,
            healActions: JSON.stringify(actions),
            healCommit: update.commit ?? current.heal.commit,
            healSession: update.session ?? current.heal.session,
            healDirectory: update.directory ?? current.heal.directory,
          })}
          WHERE id = ${id}
        `.pipe(Effect.mapError(storeError));

        // The agent's session starting puts the failure with it
        if (update.session !== undefined) {
          yield* sql`
            UPDATE runs SET state = 'with-agent'
            WHERE state = 'healing' AND ${linked(id)}
          `.pipe(Effect.mapError(storeError));
        }
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const shareSession = Effect.fn("Store.shareSession")(
      function* (id: string, worker: string, shared: Api.SessionExport) {
        yield* claimed(id, worker);

        const current = yield* run(id);

        if (current.heal?.session == null) return;

        yield* sql`
          INSERT OR REPLACE INTO heal_sessions ${sql.insert({
            runId: id,
            session: current.heal.session,
            repo: shared.repo,
            export: shared.export,
            at: yield* Clock.currentTimeMillis,
          })}
        `;
        yield* sql`UPDATE runs SET heal_shared = 1 WHERE id = ${id}`;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const session = Effect.fn("Store.session")(function* (id: string) {
      const rows = yield* sql<{
        readonly repo: string;
        readonly export: string;
      }>`
        SELECT repo, export FROM heal_sessions
        WHERE session = ${id} ORDER BY at DESC LIMIT 1
      `.pipe(Effect.mapError(storeError));

      const [found] = rows;

      if (found === undefined) return yield* new Api.SessionNotFound({ id });

      return { repo: found.repo, export: found.export };
    });

    const report = Effect.fn("Store.report")(
      function* (id: string, worker: string, update: Api.RunReport) {
        yield* claimed(id, worker);

        const current = yield* run(id);

        yield* sql`
          UPDATE runs SET ${sql.update({
            summary: update.summary ?? current.summary,
            changes: JSON.stringify(
              update.change === undefined
                ? current.changes
                : [...current.changes, update.change],
            ),
            attention: (update.attention ?? current.attention) ? 1 : 0,
            period: jsonColumn(update.period ?? current.period),
            agent: jsonColumn(update.agent ?? current.agent),
            // Any run's agent session is kept where a heal's is, so Needs you
            // and the session's schedules find it the same way
            healSession:
              update.session?.session ??
              current.heal?.session ??
              current.session?.session ??
              null,
            healDirectory:
              update.session?.directory ??
              current.heal?.directory ??
              current.session?.directory ??
              null,
          })}
          WHERE id = ${id}
        `.pipe(Effect.mapError(storeError));

        // A heal that leaves something for a person needs them, unless it
        // parked the job, which raises its own entry.
        const healing = current.heal;

        if (
          update.attention === true &&
          healing !== null &&
          healing.decision !== "park"
        ) {
          const job =
            healing.target.kind === "upkeep"
              ? jobName(healing.job)
              : `${jobName(healing.job)} on ${Domain.targetName(healing.target)}`;

          yield* needs({
            key: `needs:heal:${healing.job}:${healing.decision ?? "ask"}`,
            title:
              healing.decision === "fix"
                ? `A fix for ${job} needs you`
                : `Heal asks you about ${job}`,
            detail: update.summary ?? current.summary,
            job: healing.job,
            run: id,
          });
        }

        // Any other run that leaves something for a person needs them too,
        // such as an update it held back for you to check
        if (
          healing === null &&
          update.attention === true &&
          !current.attention
        ) {
          yield* needs({
            key: runNeedsKey(id),
            title: `${jobName(current.job)}${current.repo == null ? "" : ` on ${current.repo}`} needs you`,
            detail: update.summary ?? current.summary,
            job: current.job,
            run: id,
          });
        } else if (
          healing === null &&
          current.attention &&
          update.summary !== undefined
        ) {
          yield* sql`
            UPDATE entries SET detail = ${update.summary}
            WHERE key = ${runNeedsKey(id)} AND dismissed_at IS NULL
          `.pipe(Effect.mapError(storeError));
        }
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const activity = Effect.fn("Store.activity")(function* (since: number) {
      const counts = yield* sql<{
        state: string;
        heals: number;
        count: number;
      }>`
        SELECT state, heal_of IS NOT NULL AS heals, count(*) AS count FROM runs
        WHERE queued_at >= ${since}
        GROUP BY state, heal_of IS NOT NULL
      `;

      const total = (state: string) =>
        counts
          .filter((row) => row.state === state)
          .reduce((sum, row) => sum + row.count, 0);

      // A failure counts as one however it's been healed since, and a heal
      // that didn't break as having succeeded, as before there were states
      const failed: ReadonlySet<string> = new Set(Domain.failedStates);

      const healed: ReadonlySet<string> = new Set(
        Domain.healResults.filter((result) => result !== "failed"),
      );

      const sum = (keep: (row: (typeof counts)[number]) => boolean) =>
        counts.filter(keep).reduce((all, row) => all + row.count, 0);

      const changed = yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE queued_at >= ${since} AND changes != '[]'
        ORDER BY queued_at DESC, id DESC
      `);

      const attention = yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE queued_at >= ${since} AND attention = 1
        ORDER BY queued_at DESC, id DESC
      `);

      return {
        since,
        runs: {
          succeeded: sum(
            (row) =>
              row.state === "succeeded" ||
              (row.heals !== 0 && healed.has(row.state)),
          ),
          skipped: total("skipped"),
          handedOff: total("handed-off"),
          failed: sum((row) =>
            row.heals === 0 ? failed.has(row.state) : row.state === "failed",
          ),
          cancelled: total("cancelled"),
          heals: counts
            .filter((row) => row.heals !== 0)
            .reduce((sum, row) => sum + row.count, 0),
        },
        changes: changed
          .flatMap((item) =>
            item.changes.map((change) => ({
              ...change,
              run: item.id,
              job: item.job,
            })),
          )
          .toSorted((a, b) => b.at - a.at),
        attention,
      };
    }, Effect.mapError(storeError));

    const healsSince = Effect.fn("Store.healsSince")(function* (
      job: string,
      target: Domain.Target,
      since: number,
    ) {
      // A heal of several consumers counts for each of them
      const rows = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM runs
        WHERE heal_job = ${job}
          AND (
            heal_target = ${targetColumn(target)}
            OR instr(',' || heal_target || ',', ',' || ${targetColumn(target)} || ',') > 0
          )
          AND queued_at >= ${since}
      `;

      return rows[0]?.count ?? 0;
    }, Effect.mapError(storeError));

    const heals = Effect.fn("Store.heals")(function* (since: number) {
      return yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE heal_of IS NOT NULL AND queued_at >= ${since}
        ORDER BY queued_at DESC, id DESC
      `);
    }, Effect.mapError(storeError));

    const leftForYou = Effect.fn("Store.leftForYou")(function* (since: number) {
      return yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE attention = 1 AND finished_at IS NOT NULL
          AND heal_session IS NOT NULL AND heal_directory IS NOT NULL
          AND queued_at >= ${since}
        ORDER BY queued_at DESC, id DESC
      `);
    }, Effect.mapError(storeError));

    const earlierHeals = Effect.fn("Store.earlierHeals")(function* (
      id: string,
      job: string,
      target: Domain.Target,
      limit: number,
    ) {
      return yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE heal_job = ${job}
          AND (
            heal_target = ${targetColumn(target)}
            OR instr(',' || heal_target || ',', ',' || ${targetColumn(target)} || ',') > 0
          )
          AND id != ${id}
          AND finished_at IS NOT NULL
          AND queued_at <= (SELECT queued_at FROM runs WHERE id = ${id})
        ORDER BY queued_at DESC, id DESC
        LIMIT ${limit}
      `);
    }, Effect.mapError(storeError));

    const park = Effect.fn("Store.park")(function* (
      job: string,
      reason: string,
      issue: string | null,
    ) {
      yield* sql`
        INSERT INTO parked ${sql.insert({
          job,
          reason,
          parkedAt: yield* Clock.currentTimeMillis,
          issue,
        })}
        ON CONFLICT (job) DO UPDATE
        SET reason = excluded.reason, parked_at = excluded.parked_at,
          issue = excluded.issue
      `;

      yield* needs({
        key: parkedKey(job),
        title: `${jobName(job)} is parked`,
        detail: reason,
        job,
        run: null,
      });
    }, Effect.mapError(storeError));

    const unpark = Effect.fn("Store.unpark")(function* (job: string) {
      const rows = yield* sql`
        DELETE FROM parked WHERE job = ${job} RETURNING job
      `;

      yield* settle(parkedKey(job));

      // The heals that parked it no longer wait on you
      yield* sql`
        UPDATE runs SET attention = 0
        WHERE heal_job = ${job} AND heal_decision = 'park' AND attention = 1
      `;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const parked = Effect.fn("Store.parked")(function* () {
      const rows = yield* sql`
        SELECT job, reason, parked_at AS at, issue FROM parked
      `.pipe(Effect.flatMap(decodeParked));

      return new Map(
        rows.map(({ job, ...entry }): [string, Domain.Parked] => [job, entry]),
      );
    }, Effect.mapError(storeError));

    const wait = Effect.fn("Store.wait")(function* (
      job: Domain.JobId,
      repo: string,
      runId: string,
      issue: string | null,
    ) {
      yield* sql`
        INSERT INTO waiting_heals ${sql.insert({
          job,
          repo,
          runId,
          issue,
          waitingAt: yield* Clock.currentTimeMillis,
        })}
        ON CONFLICT (job, repo) DO UPDATE
        SET run_id = excluded.run_id, issue = excluded.issue,
          waiting_at = excluded.waiting_at
      `;

      yield* sql`
        UPDATE runs SET state = 'heal-waiting'
        WHERE id = ${runId} AND state = 'failed'
      `;

      yield* unheld;
    }, Effect.mapError(storeError));

    // A failure no heal is waiting for any more, such as one a newer failure
    // took the place of, is back to having nothing healing it
    const unheld = sql`
      UPDATE runs SET state = 'failed'
      WHERE state = 'heal-waiting'
        AND id NOT IN (SELECT run_id FROM waiting_heals)
    `;

    const stopWaiting = Effect.fn("Store.stopWaiting")(function* (
      job: string,
      repo: string,
    ) {
      const rows = yield* sql`
        DELETE FROM waiting_heals WHERE job = ${job} AND repo = ${repo}
        RETURNING job
      `;

      yield* unheld;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const waiting = Effect.fn("Store.waiting")(function* () {
      return yield* sql`
        SELECT job, repo, run_id AS run, issue, waiting_at AS at
        FROM waiting_heals ORDER BY waiting_at
      `.pipe(Effect.flatMap(decodeWaiting));
    }, Effect.mapError(storeError));

    const pause = Effect.fn("Store.pause")(function* (
      job: string,
      by: string,
      reason: string,
    ) {
      yield* sql`
        INSERT INTO paused ${sql.insert({
          job,
          pausedAt: yield* Clock.currentTimeMillis,
          pausedBy: by,
          reason,
        })}
        ON CONFLICT (job) DO NOTHING
      `;
    }, Effect.mapError(storeError));

    const resume = Effect.fn("Store.resume")(function* (job: string) {
      const rows = yield* sql`
        DELETE FROM paused WHERE job = ${job} RETURNING job
      `;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const paused = Effect.fn("Store.paused")(function* () {
      const rows = yield* sql`
        SELECT job, paused_at AS at, paused_by AS by, reason FROM paused
      `.pipe(Effect.flatMap(decodePaused));

      return new Map(
        rows.map(({ job, ...entry }): [string, Domain.Paused] => [job, entry]),
      );
    }, Effect.mapError(storeError));

    const hold = Effect.fn("Store.hold")(function* (
      job: Domain.JobId,
      release: Domain.Release,
    ) {
      yield* sql`
        INSERT INTO held_releases ${sql.insert({
          job,
          repo: release.repo,
          tag: release.tag,
          url: release.url,
          heldAt: yield* Clock.currentTimeMillis,
        })}
        ON CONFLICT (job, repo) DO UPDATE
        SET tag = excluded.tag, url = excluded.url, held_at = excluded.held_at
      `;
    }, Effect.mapError(storeError));

    const takeHeld = Effect.fn("Store.takeHeld")(
      function* (job: string) {
        return yield* sql`
          DELETE FROM held_releases WHERE job = ${job}
          RETURNING repo, tag, url, held_at
        `.pipe(
          Effect.map((rows) =>
            rows.toSorted((a, b) => Number(a["heldAt"]) - Number(b["heldAt"])),
          ),
          Effect.flatMap(decodeReleases),
        );
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const setAgents = Effect.fn("Store.setAgents")(
      function* (
        worker: string,
        setup: Domain.AgentSetup,
        machine?: Domain.WorkerMachine,
      ) {
        const now = yield* Clock.currentTimeMillis;

        // The setup as it's stored, to tell whether it moved
        const stored = {
          decisions: setup.decisions,
          agents: JSON.stringify(setup.agents),
          launch: setup.launch ? 1 : 0,
          resume: setup.resume ? 1 : 0,
          review: setup.review ? 1 : 0,
          catchUp: setup.catchUp,
          inbox: setup.inbox,
          machine: machine === undefined ? null : JSON.stringify(machine),
        };

        const [before] = yield* sql<typeof stored & { readonly at: number }>`
          SELECT decisions, agents, launch, resume, review, catch_up, inbox,
            machine, at
          FROM worker_agents WHERE worker = ${worker}
        `;

        yield* sql`
          INSERT INTO worker_agents ${sql.insert({ worker, ...stored, at: now })}
          ON CONFLICT (worker) DO UPDATE
          SET decisions = excluded.decisions, agents = excluded.agents,
            launch = excluded.launch, resume = excluded.resume,
            review = excluded.review,
            catch_up = excluded.catch_up, inbox = excluded.inbox,
            machine = excluded.machine, at = excluded.at
        `;

        // Each of a worker's lanes asks every half minute or so, which on its
        // own only moves when it last asked. Saying so each time had every
        // open dashboard fetch the workers again a few times a second.
        const changed =
          before === undefined ||
          now - before.at >= workerLiveMs ||
          Struct.keys(stored).some((key) => before[key] !== stored[key]);

        if (machine === undefined || before?.machine === stored.machine)
          return { changed, dropped: 0 };

        const stopped = Catalogue.machineJobs
          .filter((job) => !Catalogue.runsOn(job, machine))
          .map((job) => job.id);

        if (stopped.length === 0) return { changed, dropped: 0 };

        const dropped = yield* sql<{ id: string }>`
          DELETE FROM runs
          WHERE state = 'queued' AND ${sql.in("job", stopped)}
            AND json_extract(command, '$.kind') = 'machine'
            AND json_extract(command, '$.worker') = ${worker}
          RETURNING id
        `;

        if (dropped.length > 0) {
          yield* sql`
            UPDATE runs
            SET retry = NULL,
              state = CASE
                WHEN state = 'retrying' THEN ${stands("failed")}
                ELSE state
              END
            WHERE ${sql.in(
              "retry",
              dropped.map(({ id }) => id),
            )}
          `;
        }

        return { changed, dropped: dropped.length };
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const agents = Effect.fn("Store.agents")(function* () {
      return yield* sql`
        SELECT worker, decisions, agents, launch, resume, review, catch_up,
          inbox, machine, at
        FROM worker_agents ORDER BY worker
      `.pipe(
        Effect.flatMap(decodeAgents),
        Effect.map((rows) =>
          rows.map(
            ({
              launch,
              resume,
              review,
              machine,
              ...row
            }): Domain.WorkerAgents => ({
              ...row,
              launch: launch !== 0,
              resume: resume !== 0,
              review: review !== 0,
              ...(machine !== null && { machine }),
            }),
          ),
        ),
      );
    }, Effect.mapError(storeError));

    const selectSkillChanges = (condition: Statement.Fragment) =>
      sql`
        SELECT id, repo, title, skills, work, reason, base, patch, subject,
          summary, session, worker, directory, state, commit_sha AS "commit",
          note, at
        FROM skill_changes WHERE ${condition}
        ORDER BY at DESC, id DESC
      `.pipe(Effect.flatMap(decodeSkillChanges));

    const putSkillChange = Effect.fn("Store.putSkillChange")(
      function* (id: string, worker: string, change: Api.SkillChangeInput) {
        const at = yield* Clock.currentTimeMillis;

        if (change.state === "waiting") {
          yield* sql`
            UPDATE skill_changes SET state = 'dropped', at = ${at}
            WHERE repo = ${change.repo} AND title = ${change.title}
              AND state = 'waiting' AND id != ${id}
          `;
        }

        yield* sql`
          INSERT INTO skill_changes ${sql.insert({
            id,
            repo: change.repo,
            title: change.title,
            skills: JSON.stringify(change.skills),
            work: change.work,
            reason: change.reason,
            base: change.base,
            patch: change.patch,
            subject: change.subject,
            summary: change.summary,
            session: change.session,
            worker,
            directory: change.directory,
            state: change.state,
            commitSha: change.commit,
            note: change.note,
            at,
          })}
          ON CONFLICT (id) DO UPDATE
          SET repo = excluded.repo, title = excluded.title,
            skills = excluded.skills, work = excluded.work,
            reason = excluded.reason, base = excluded.base,
            patch = excluded.patch, subject = excluded.subject,
            summary = excluded.summary, session = excluded.session,
            worker = excluded.worker, directory = excluded.directory,
            state = excluded.state, commit_sha = excluded.commit_sha,
            note = excluded.note, at = excluded.at
        `;

        if (change.state === "landed" || change.state === "dropped")
          yield* clearAttention(sql, skillChangesOver(sql));
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const skillChange = Effect.fn("Store.skillChange")(function* (id: string) {
      const [found] = yield* selectSkillChanges(sql`id = ${id}`).pipe(
        Effect.mapError(storeError),
      );

      if (found === undefined)
        return yield* new Api.SkillChangeNotFound({ id });

      return found;
    });

    const skillChanges = Effect.fn("Store.skillChanges")(function* () {
      const since = (yield* Clock.currentTimeMillis) - 30 * 86_400_000;

      return yield* selectSkillChanges(
        sql`state IN ('working', 'waiting', 'applying', 'stale') OR at >= ${since}`,
      );
    }, Effect.mapError(storeError));

    const setSkillChangeState = Effect.fn("Store.setSkillChangeState")(
      function* (id: string, update: Api.SkillChangeStateUpdate) {
        const rows = yield* sql`
          UPDATE skill_changes
          SET state = ${update.state},
            commit_sha = coalesce(${update.commit ?? null}, commit_sha),
            note = ${update.note === undefined ? sql`note` : update.note},
            at = ${yield* Clock.currentTimeMillis}
          WHERE id = ${id}
          RETURNING id
        `.pipe(Effect.mapError(storeError));

        if (rows.length === 0)
          return yield* new Api.SkillChangeNotFound({ id });

        // The runs that held it for you are done with once it's over
        if (update.state === "landed" || update.state === "dropped")
          yield* clearAttention(sql, skillChangesOver(sql)).pipe(
            Effect.mapError(storeError),
          );
      },
    );

    const queueAssist = Effect.fn("Store.queueAssist")(
      function* (command: AssistCommand) {
        const [going] = yield* selectRuns(sql`
          SELECT * FROM runs
          WHERE job = ${Catalogue.assist.id}
            AND state IN ('queued', 'running')
            AND lower(json_extract(command, '$.url')) = ${command.url.toLowerCase()}
          ORDER BY queued_at, id
          LIMIT 1
        `);

        if (going !== undefined) return going;

        return yield* placeRun({
          job: Catalogue.assist.id,
          trigger: "manual",
          release: null,
          command,
        });
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const selectAssistDrafts = (condition: Statement.Fragment) =>
      sql`
        SELECT id, url, ask, body, media, model, checked, head, run, worker,
          thread, state, comment, note, at
        FROM assist_drafts WHERE ${condition}
        ORDER BY at, id
      `.pipe(Effect.flatMap(decodeAssistDrafts));

    const putAssistDraft = Effect.fn("Store.putAssistDraft")(
      function* (id: string, worker: string, draft: Api.AssistDraftInput) {
        const at = yield* Clock.currentTimeMillis;

        const replaced = yield* sql<{ readonly id: string }>`
          UPDATE assist_drafts
          SET state = 'dropped', note = 'A newer draft replaced it', at = ${at}
          WHERE url = ${draft.url} AND state = 'waiting' AND id != ${id}
          RETURNING id
        `;

        if (replaced.length > 0)
          yield* sql`DELETE FROM assist_media WHERE ${sql.in(
            "draft",
            replaced.map((row) => row.id),
          )}`;

        const media = draft.media.map(({ name, type, data }) => ({
          name,
          type,
          size: Buffer.byteLength(data, "base64"),
        }));

        yield* sql`
          INSERT INTO assist_drafts ${sql.insert({
            id,
            url: draft.url,
            ask: draft.ask,
            body: draft.body,
            media: JSON.stringify(media),
            model: draft.model,
            checked: draft.checked,
            head: draft.head ?? null,
            run: draft.run,
            worker,
            thread: null,
            state: "waiting",
            comment: null,
            note: null,
            at,
          })}
        `;

        for (const each of draft.media)
          yield* sql`
            INSERT INTO assist_media ${sql.insert({ draft: id, ...each })}
          `;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const assistDraft = Effect.fn("Store.assistDraft")(function* (id: string) {
      const [found] = yield* selectAssistDrafts(sql`id = ${id}`).pipe(
        Effect.mapError(storeError),
      );

      if (found === undefined)
        return yield* new Api.AssistDraftNotFound({ id });

      return found;
    });

    const waitingAssistDrafts = Effect.fn("Store.waitingAssistDrafts")(
      function* (worker: string) {
        return yield* selectAssistDrafts(
          sql`worker = ${worker} AND state = 'waiting'`,
        );
      },
      Effect.mapError(storeError),
    );

    const endedAssistDrafts = Effect.fn("Store.endedAssistDrafts")(function* (
      worker: string,
      since: number,
    ) {
      return yield* selectAssistDrafts(
        sql`worker = ${worker} AND state IN ('posted', 'dropped', 'failed')
            AND thread IS NOT NULL AND at >= ${since}`,
      );
    }, Effect.mapError(storeError));

    const assistMedia = Effect.fn("Store.assistMedia")(function* (id: string) {
      return yield* sql`
        SELECT name, type, data FROM assist_media
        WHERE draft = ${id} ORDER BY name
      `.pipe(Effect.flatMap(decodeAssistMedia));
    }, Effect.mapError(storeError));

    const setAssistDraft = Effect.fn("Store.setAssistDraft")(
      function* (
        id: string,
        update: {
          readonly state?: Domain.AssistDraftState;
          readonly from?: ReadonlyArray<Domain.AssistDraftState>;
          readonly thread?: string;
          readonly comment?: string;
          readonly note?: string;
        },
      ) {
        const [found] = yield* sql<{ readonly state: string }>`
          SELECT state FROM assist_drafts WHERE id = ${id}
        `.pipe(Effect.mapError(storeError));

        if (found === undefined)
          return yield* new Api.AssistDraftNotFound({ id });

        const from = update.from ?? ["waiting"];

        if (!from.some((state) => state === found.state)) return false;

        const state = update.state ?? found.state;

        yield* sql`
          UPDATE assist_drafts
          SET state = ${state},
            thread = coalesce(${update.thread ?? null}, thread),
            comment = coalesce(${update.comment ?? null}, comment),
            note = coalesce(${update.note ?? null}, note),
            at = ${yield* Clock.currentTimeMillis}
          WHERE id = ${id}
        `.pipe(Effect.mapError(storeError));

        // A draft that's over has nothing left to post
        if (state !== "waiting" && state !== "posting")
          yield* sql`DELETE FROM assist_media WHERE draft = ${id}`.pipe(
            Effect.mapError(storeError),
          );

        return true;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const putSkills = Effect.fn("Store.putSkills")(function* (
      snapshot: Domain.SkillsSnapshot,
    ) {
      yield* sql`
        INSERT INTO skills_state ${sql.insert({
          repo: snapshot.repo,
          snapshot: JSON.stringify(snapshot),
          at: snapshot.checkedAt,
        })}
        ON CONFLICT (repo) DO UPDATE
        SET snapshot = excluded.snapshot, at = excluded.at
      `;
    }, Effect.mapError(storeError));

    const skillsPage = Effect.fn("Store.skillsPage")(function* () {
      const repos = yield* sql`
        SELECT snapshot FROM skills_state ORDER BY repo
      `.pipe(Effect.flatMap(decodeSnapshots), Effect.mapError(storeError));

      return {
        repos: repos.map((row) => row.snapshot),
        changes: yield* skillChanges(),
        workers: (yield* agents()).map(({ worker, at, launch }) => ({
          worker,
          at,
          launch,
        })),
      };
    });

    /** A repository's stored comparison and choices, if it has any. */
    const releaseReview = Effect.fnUntraced(function* (repo: string) {
      const [row] = yield* sql`
        SELECT scan, decisions FROM release_reviews WHERE repo = ${repo}
      `.pipe(Effect.flatMap(decodeReleaseReviews));

      return Option.fromNullishOr(row);
    });

    const putRelease = Effect.fn("Store.putRelease")(function* (
      scan: Domain.ReleaseScan,
    ) {
      const at = yield* Clock.currentTimeMillis;
      const stored = yield* releaseReview(scan.repo);
      const previous = Option.getOrNull(stored);
      const decisions = previous?.decisions ?? Releases.noDecisions;
      const kept = previous?.scan?.snapshot ?? null;

      const accepted =
        scan.snapshot === null
          ? { snapshot: kept, decisions, error: scan.error }
          : Releases.accept(kept, decisions, scan.snapshot);

      const next: Domain.ReleaseScan = {
        ...scan,
        snapshot: accepted.snapshot,
        error: scan.error ?? accepted.error,
      };

      yield* sql`
        INSERT INTO release_reviews ${sql.insert({
          repo: scan.repo,
          scan: JSON.stringify(next),
          decisions: JSON.stringify(accepted.decisions),
          at,
        })}
        ON CONFLICT (repo) DO UPDATE
        SET scan = excluded.scan, decisions = excluded.decisions,
          at = excluded.at
      `;
    }, Effect.mapError(storeError));

    /**
     * The repositories tracked for the unreleased job, by lower-case name, to
     * the name each shows by.
     */
    const releaseRepos = Effect.fnUntraced(function* () {
      return new Map(
        (yield* repos())
          .filter(({ jobs }) => jobs.includes(Catalogue.unreleased.id))
          .map(({ repo, name, title }) => [repo.toLowerCase(), name ?? title]),
      );
    });

    /** A stored comparison as the page shows it, by its tracked name. */
    const releaseEntry = (
      scan: Domain.ReleaseScan,
      decisions: Domain.ReleaseDecisions,
      name: string | null | undefined,
      now: number,
    ) =>
      Releases.entry(
        name === null || name === undefined ? scan : { ...scan, name },
        decisions,
        now,
      );

    const releasesPage = Effect.fn("Store.releasesPage")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const tracked = yield* releaseRepos();

      const rows = yield* sql`
        SELECT scan, decisions FROM release_reviews
        WHERE scan IS NOT NULL ORDER BY repo
      `.pipe(Effect.flatMap(decodeReleaseReviews), Effect.mapError(storeError));

      return {
        repos: rows.flatMap(({ scan, decisions }) =>
          scan === null || !tracked.has(scan.repo.toLowerCase())
            ? []
            : [
                releaseEntry(
                  scan,
                  decisions,
                  tracked.get(scan.repo.toLowerCase()),
                  now,
                ),
              ],
        ),
        workers: (yield* agents()).map(({ worker, at, launch }) => ({
          worker,
          at,
          launch,
        })),
      };
    });

    const release = Effect.fn("Store.release")(function* (repo: string) {
      const now = yield* Clock.currentTimeMillis;
      const tracked = yield* releaseRepos();

      const stored = yield* releaseReview(repo).pipe(
        Effect.mapError(storeError),
      );

      if (
        Option.isNone(stored) ||
        stored.value.scan === null ||
        !tracked.has(repo.toLowerCase())
      )
        return yield* new Api.ReleaseNotFound({ repo });

      return releaseEntry(
        stored.value.scan,
        stored.value.decisions,
        tracked.get(repo.toLowerCase()),
        now,
      );
    });

    const reviewRelease = Effect.fn("Store.reviewRelease")(function* (
      repo: string,
      snapshot: string,
      targets: ReadonlyArray<string>,
      impact: Domain.Impact | "auto",
    ) {
      const current = yield* release(repo);
      const shown = current.snapshot;

      if (shown === null || shown.id !== snapshot)
        return yield* new Api.ReleaseStale({
          repo,
          reason: "The comparison changed since the page was read; look again",
        });

      if (current.stale || !shown.complete)
        return yield* new Api.ReleaseStale({
          repo,
          reason:
            "The comparison is stale or incomplete; refresh it before choosing impacts",
        });

      const stored = yield* releaseReview(repo).pipe(
        Effect.mapError(storeError),
      );

      const decisions = Option.match(stored, {
        onNone: () => Releases.noDecisions,
        onSome: (row) => row.decisions,
      });

      const reviewed = Releases.review(shown, decisions, targets, impact);

      if (Result.isFailure(reviewed))
        return yield* new Api.ReleaseStale({ repo, reason: reviewed.failure });

      yield* sql`
        UPDATE release_reviews
        SET decisions = ${JSON.stringify(reviewed.success)},
          at = ${yield* Clock.currentTimeMillis}
        WHERE repo = ${repo}
      `.pipe(Effect.mapError(storeError));

      return yield* release(repo);
    });

    const putTheme = Effect.fn("Store.putTheme")(function* (
      theme: Domain.OmarchyTheme,
      worker: string,
    ) {
      const at = yield* Clock.currentTimeMillis;

      yield* sql`
        INSERT INTO desktop_theme ${sql.insert({
          id: 1,
          name: theme.name,
          colors: theme.colors,
          worker,
          at,
        })}
        ON CONFLICT (id) DO UPDATE
        SET name = excluded.name, colors = excluded.colors,
          worker = excluded.worker, at = excluded.at
      `;
    }, Effect.mapError(storeError));

    const theme = Effect.fn("Store.theme")(function* () {
      const rows = yield* sql`
        SELECT name, colors FROM desktop_theme WHERE id = 1
      `.pipe(Effect.flatMap(decodeThemes));

      return { theme: rows[0] ?? null };
    }, Effect.mapError(storeError));

    const chatSettings = Effect.fn("Store.chatSettings")(function* () {
      const rows = yield* sql<{ value: string }>`
        SELECT value FROM chat_settings WHERE id = 1
      `;

      return Domain.decodeChatSettings(rows[0]?.value);
    }, Effect.mapError(storeError));

    const putChatSettings = Effect.fn("Store.putChatSettings")(function* (
      settings: Domain.ChatSettings,
    ) {
      yield* sql`
        INSERT INTO chat_settings ${sql.insert({
          id: 1,
          value: JSON.stringify(settings),
        })}
        ON CONFLICT (id) DO UPDATE SET value = excluded.value
      `;

      return settings;
    }, Effect.mapError(storeError));

    const attentionState = Effect.fnUntraced(function* () {
      const rows = yield* sql<{ key: string; value: string }>`
        SELECT key, value FROM attention_state
      `;

      return new Map(rows.map(({ key, value }) => [key, value]));
    });

    const setAttentionState = (key: string, value: string) =>
      sql`
        INSERT INTO attention_state ${sql.insert({ key, value })}
        ON CONFLICT (key) DO UPDATE SET value = excluded.value
      `;

    const numberOf = (value: string | undefined) =>
      value === undefined ? null : Number(value);

    /** Mark the pull requests GitHub's links put in a stack, and only those. */
    const markStacks = Effect.fnUntraced(function* (
      relations: ReadonlyArray<Domain.AttentionRelation>,
    ) {
      const pulls = yield* sql<{ url: string }>`
        SELECT url FROM attention_items WHERE kind = 'pull'
      `;

      const stacked = Attention.stackedOf(
        relations,
        new Set(pulls.map(({ url }) => url)),
      );

      yield* sql`UPDATE attention_items SET stack = 0 WHERE stack != 0`;

      if (stacked.size > 0) {
        yield* sql`
          UPDATE attention_items SET stack = 1
          WHERE ${sql.in("url", [...stacked])}
        `;
      }
    });

    const recordAttention = Effect.fn("Store.recordAttention")(
      function* (snapshot: Api.AttentionSnapshot) {
        const now = yield* Clock.currentTimeMillis;
        const state = yield* attentionState();

        // The first collection has nothing to compare with, so it isn't
        // shown as everything being new
        const first = !state.has("collected_at");

        const kept = new Map(
          (yield* sql`SELECT * FROM attention_items`.pipe(
            Effect.flatMap(decodeAttention),
          )).map((row) => [row.url, toFound(row)]),
        );

        const counts = { added: 0, changed: 0, gone: 0 };

        const logChange = (
          item: Pick<Domain.AttentionFound, "url" | "repo" | "title">,
          what: ReadonlyArray<string>,
          gone: boolean,
        ) =>
          first
            ? Effect.void
            : sql`
                INSERT INTO attention_changes ${sql.insert({
                  url: item.url,
                  repo: item.repo,
                  title: item.title,
                  at: now,
                  what: JSON.stringify(what),
                  gone: gone ? 1 : 0,
                })}
              `;

        for (const item of snapshot.items) {
          const before = kept.get(item.url);

          kept.delete(item.url);

          if (
            before !== undefined &&
            before.found.fingerprint === item.fingerprint &&
            before.found.work === item.work &&
            before.found.crossover === item.crossover &&
            before.found.priority === item.priority
          ) {
            // Labels kept before workers sent them fill in quietly, as do
            // GitHub's details, such as a check finishing, which move nothing
            const labels = JSON.stringify(item.labels);

            if (JSON.stringify(before.found.labels) !== labels) {
              yield* sql`
                UPDATE attention_items SET labels = ${labels}
                WHERE url = ${item.url}
              `;
            }

            const github =
              item.github === null ? null : JSON.stringify(item.github);

            if (
              (before.found.github === null
                ? null
                : JSON.stringify(before.found.github)) !== github
            ) {
              yield* sql`
                UPDATE attention_items SET github = ${github}
                WHERE url = ${item.url}
              `;
            }

            if (before.found.workspace !== item.workspace) {
              yield* sql`
                UPDATE attention_items SET workspace = ${item.workspace}
                WHERE url = ${item.url}
              `;
            }

            continue;
          }

          const what = Attention.whatMoved(before?.found, item);

          yield* sql`
            INSERT OR REPLACE INTO attention_items ${sql.insert({
              ...item,
              yours: item.yours ? 1 : 0,
              work: item.work ? 1 : 0,
              crossover: item.crossover ? 1 : 0,
              youActedLast: item.youActedLast ? 1 : 0,
              involved: item.involved ? 1 : 0,
              signals: JSON.stringify(item.signals),
              labels: JSON.stringify(item.labels),
              notification:
                item.notification === null
                  ? null
                  : JSON.stringify(item.notification),
              github: item.github === null ? null : JSON.stringify(item.github),
              firstSeen: before?.firstSeen ?? now,
              changedAt: now,
            })}
          `;

          if (before === undefined) counts.added += 1;
          else counts.changed += 1;

          // Activity with nothing to say is only worth showing on your own
          if (what.length > 1 || what[0] !== "Updated" || item.yours) {
            yield* logChange(item, what, false);
          }
        }

        if (snapshot.complete) {
          for (const { found } of kept.values()) {
            yield* sql`DELETE FROM attention_items WHERE url = ${found.url}`;
            yield* sql`DELETE FROM attention_details WHERE url = ${found.url}`;
            yield* logChange(
              found,
              ["Closed, or no longer involves you"],
              true,
            );
            counts.gone += 1;
          }
        }

        if (snapshot.relations !== undefined) {
          yield* markStacks(snapshot.relations);
        }

        yield* setAttentionState("collected_at", `${now}`);
        yield* setAttentionState("stale_days", `${snapshot.staleDays}`);
        yield* setAttentionState(
          "work_time",
          snapshot.workTime === null ? "" : `${snapshot.workTime}`,
        );
        yield* sql`
          DELETE FROM attention_changes
          WHERE at < ${now - attentionChangeDays * 86_400_000}
        `;

        return counts;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const attention = Effect.fn("Store.attention")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const state = yield* attentionState();
      const staleDays = numberOf(state.get("stale_days")) ?? 14;
      const since = numberOf(state.get("since"));
      const workTime = state.get("work_time");

      // Repositories with a run that left something for a person, with a
      // heal of several consumers counting for each, unless a heal has taken
      // it on
      const needing = new Set(
        (yield* sql<{ repo: string }>`
          SELECT DISTINCT lower(coalesce(heal_target, release_repo)) AS repo
          FROM runs
          WHERE attention = 1
            AND NOT ${sql.in("state", Domain.healingStates)}
            AND coalesce(heal_target, release_repo) IS NOT NULL
        `).flatMap(({ repo }) => repo.split(",")),
      );

      const rows = yield* sql`
        SELECT * FROM attention_items ORDER BY changed_at DESC
      `.pipe(Effect.flatMap(decodeAttention));

      // Catch up's areas, so each item is tagged and narrowed by the same
      const [rulesRow] = yield* decodeRules(
        yield* sql`SELECT rules FROM catch_up_rules WHERE id = 1`,
      );

      const areas = CatchUp.areasOf(
        rulesRow?.rules ?? null,
        (yield* sql<{ repo: string }>`SELECT repo FROM repos`).map(
          (row) => row.repo,
        ),
        yield* sql<{ repo: string; consumer: string }>`
          SELECT repo, consumer FROM repo_consumers
        `,
      );

      const notes = new Map(
        (yield* sql`SELECT * FROM attention_notes`.pipe(
          Effect.flatMap(decodeAttentionNotes),
        )).map(({ url, decision, ...note }): [string, Domain.AttentionNote] => [
          url,
          { ...note, decision: decision !== 0 },
        ]),
      );

      // The pull requests Shepherd looks after, unless stopped, by
      // `owner/name#number`
      const shepherding = new Map(
        (yield* sql<{ id: string; repo: string; number: number }>`
          SELECT id, repo, number FROM shepherd_prs
          WHERE number IS NOT NULL AND state != 'stopped'
        `).map(
          (pr) => [`${pr.repo.toLowerCase()}#${pr.number}`, pr.id] as const,
        ),
      );

      const hiddenForever = new Set(
        (yield* sql<{ url: string }>`
          SELECT url FROM attention_hidden_forever
        `).map((row) => row.url),
      );

      const items = rows.map((row): Domain.AttentionItem => {
        const { found, firstSeen, changedAt, hidden, stack } = toFound(row);
        const forever = hiddenForever.has(found.url);

        const shepherd =
          found.kind === "pull" && found.number !== null
            ? shepherding.get(`${found.repo.toLowerCase()}#${found.number}`)
            : undefined;

        const signals =
          found.yours && needing.has(found.repo.toLowerCase())
            ? [...found.signals, { kind: "upkeep" as const, detail: null }]
            : found.signals;

        const note = notes.get(found.url) ?? null;

        // A note keeps it out of Going stale until its recheck date, and
        // only while nothing about the item has moved since
        const noted =
          note !== null &&
          note.fingerprint === found.fingerprint &&
          note.recheckAt !== null &&
          note.recheckAt > now;

        // A review write-up that says a decision comes first moves it from
        // Needs your review to Needs a decision until a newer one says not
        const decided = note?.decision === true;

        return {
          ...found,
          signals,
          section: Attention.sectionOf(
            {
              ...found,
              signals,
              noted,
              decided,
              shepherd: shepherd !== undefined,
            },
            now,
            staleDays,
          ),
          firstSeen,
          changedAt,
          hidden: hidden || forever,
          hiddenForever: forever,
          note,
          area: Attention.areaOf(found, areas),
          stack,
          ...(shepherd !== undefined && { shepherd }),
        };
      });

      // What moved since you last looked, and what went over the last week
      // whenever you looked, which the page keeps apart as a history
      const changes = yield* sql`
        SELECT url, repo, title, at, what, gone
        FROM attention_changes
        WHERE (gone = 0 AND at > ${since ?? now - firstLookHours * 3_600_000})
          OR (gone = 1 AND at > ${now - goneDays * 86_400_000})
        ORDER BY at DESC
        LIMIT 1000
      `.pipe(Effect.flatMap(decodeAttentionChanges));

      const releases = yield* sql`
        SELECT repo, tag, url, seen_at FROM releases ORDER BY seen_at DESC
      `.pipe(Effect.flatMap(decodeAttentionReleases));

      const comments = yield* sql`
        SELECT * FROM attention_comments
        ORDER BY created_at DESC
        LIMIT ${attentionCommentLimit}
      `.pipe(Effect.flatMap(decodeAttentionComments));

      const rules = (yield* sql`
        SELECT * FROM notes
        WHERE scope = 'attention'
          AND (expires_at IS NULL OR expires_at > ${now})
        ORDER BY created_at
      `.pipe(Effect.flatMap(decodeNotes))).map(
        ({ id, text, commentId, createdAt }): Domain.AttentionRule => ({
          id,
          text,
          comment: commentId,
          createdAt,
        }),
      );

      // The refresh endpoint's rule: a run waiting, running or finished
      // within the window means a refresh would queue nothing
      const [last] = yield* sql<{
        state: string;
        finishedAt: number | null;
        queuedAt: number;
      }>`
        SELECT state, finished_at, queued_at FROM runs
        WHERE job = ${Catalogue.attention.id}
        ORDER BY queued_at DESC
        LIMIT 1
      `;

      const refreshAt =
        last === undefined ||
        last.state === "queued" ||
        last.state === "running"
          ? null
          : (last.finishedAt ?? last.queuedAt) + Api.attentionRefreshMs;

      return {
        items,
        comments,
        rules,
        releases,
        refreshAt: refreshAt !== null && refreshAt > now ? refreshAt : null,
        changes: changes.map((change) => ({
          ...change,
          gone: change.gone !== 0,
        })),
        since,
        collectedAt: numberOf(state.get("collected_at")),
        workTime:
          workTime === undefined || workTime === ""
            ? null
            : workTime === "true",
        staleDays,
      } satisfies Domain.Attention;
    }, Effect.mapError(storeError));

    const decodeDetail = Schema.decodeUnknownEffect(
      Schema.fromJsonString(Domain.AttentionDetail),
    );

    /**
     * An item's page as last read, and the item's fingerprint now, so a page
     * from before its last change is read again; both null once it's gone.
     */
    const attentionDetail = Effect.fn("Store.attentionDetail")(function* (
      url: string,
    ) {
      const [item] = yield* sql<{ fingerprint: string }>`
        SELECT fingerprint FROM attention_items WHERE url = ${url}
      `;

      const [row] = yield* sql<{ detail: string }>`
        SELECT detail FROM attention_details WHERE url = ${url}
      `;

      return {
        fingerprint: item?.fingerprint ?? null,
        detail: row === undefined ? null : yield* decodeDetail(row.detail),
      };
    }, Effect.mapError(storeError));

    /** Keep an item's page as a worker read it, over the one before. */
    const putAttentionDetail = Effect.fn("Store.putAttentionDetail")(function* (
      detail: Domain.AttentionDetail,
    ) {
      yield* sql`
          INSERT OR REPLACE INTO attention_details ${sql.insert({
            url: detail.url,
            fingerprint: detail.fingerprint,
            at: detail.at,
            detail: JSON.stringify(detail),
          })}
        `;
    }, Effect.mapError(storeError));

    const looked = Effect.fn("Store.looked")(
      function* () {
        const now = yield* Clock.currentTimeMillis;
        const last = numberOf((yield* attentionState()).get("looked"));

        // A new visit shows what moved since the last one
        if (last !== null && now - last > visitMs) {
          yield* setAttentionState("since", `${last}`);
        }

        yield* setAttentionState("looked", `${now}`);
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const hideAttention = Effect.fn("Store.hideAttention")(
      function* (url: string, hide: Api.AttentionHide) {
        yield* sql`
          UPDATE attention_items
          SET hidden = ${hide === "until-changed" ? sql`fingerprint` : null}
          WHERE url = ${url}
        `;

        if (hide === "forever") {
          yield* sql`
            INSERT OR REPLACE INTO attention_hidden_forever ${sql.insert({
              url,
              at: yield* Clock.currentTimeMillis,
            })}
          `;
        } else {
          yield* sql`DELETE FROM attention_hidden_forever WHERE url = ${url}`;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    // Signals only a notification gives, which reading it settles
    const settled: ReadonlySet<Domain.SignalKind> = new Set([
      "unread",
      "mentioned",
    ]);

    const markAttentionRead = Effect.fn("Store.markAttentionRead")(
      function* (thread: string) {
        const rows = yield* sql`
          SELECT * FROM attention_items
          WHERE json_extract(notification, '$.id') = ${thread}
        `.pipe(Effect.flatMap(decodeAttention));

        for (const row of rows) {
          const { found } = toFound(row);

          const notification =
            found.notification === null
              ? null
              : { ...found.notification, unread: false };

          yield* sql`
            UPDATE attention_items
            SET notification = ${JSON.stringify(notification)},
              signals = ${JSON.stringify(
                found.signals.filter((signal) => !settled.has(signal.kind)),
              )},
              hidden = ${found.kind === "notification" ? sql`fingerprint` : sql`hidden`}
            WHERE url = ${found.url}
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const commentAttention = Effect.fn("Store.commentAttention")(
      function* (target: { readonly url: string; readonly text: string }) {
        const comment = {
          id: yield* random.ulid,
          url: target.url,
          text: target.text,
          createdAt: yield* Clock.currentTimeMillis,
          outcome: null,
          doneAt: null,
        } satisfies Domain.AttentionComment;

        yield* sql`
          INSERT INTO attention_comments ${sql.insert({
            id: comment.id,
            url: comment.url,
            text: comment.text,
            createdAt: comment.createdAt,
          })}
        `;

        return comment;
      },
      Effect.mapError(storeError),
    );

    const notes = Effect.fn("Store.notes")(function* (current = false) {
      const now = yield* Clock.currentTimeMillis;

      return (yield* sql`
        SELECT * FROM notes
        WHERE ${current ? sql`expires_at IS NULL OR expires_at > ${now}` : sql`1 = 1`}
        ORDER BY created_at
      `.pipe(Effect.flatMap(decodeNotes))).map(toNote);
    }, Effect.mapError(storeError));

    const note = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* sql`SELECT * FROM notes WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeNotes),
      );

      if (row === undefined) return yield* new Api.NoteNotFound({ id });

      return toNote(row);
    });

    const addNote = Effect.fn("Store.addNote")(function* (added: {
      readonly scope: string;
      readonly text: string;
      readonly expiresAt?: number | null;
      readonly run?: string | null;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const id = yield* random.ulid;

      yield* sql`
        INSERT INTO notes ${sql.insert({
          id,
          scope: added.scope,
          text: added.text,
          run: added.run ?? null,
          createdAt: now,
          updatedAt: now,
          expiresAt: added.expiresAt ?? null,
        })}
      `;

      return yield* note(id);
    }, Effect.mapError(storeError));

    const editNote = Effect.fn("Store.editNote")(
      function* (
        id: string,
        edit: { readonly text?: string; readonly expiresAt?: number | null },
      ) {
        const before = yield* note(id);

        yield* sql`
          UPDATE notes SET
            text = ${edit.text ?? before.text},
            expires_at = ${edit.expiresAt === undefined ? before.expiresAt : edit.expiresAt},
            updated_at = ${yield* Clock.currentTimeMillis},
            stale_reason = NULL, stale_run = NULL, stale_at = NULL
          WHERE id = ${id}
        `;

        return yield* note(id);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const removeNote = Effect.fn("Store.removeNote")(
      function* (id: string) {
        yield* note(id);
        yield* sql`DELETE FROM notes WHERE id = ${id}`;
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const staleNote = Effect.fn("Store.staleNote")(
      function* (
        id: string,
        stale: { readonly reason: string; readonly run: string | null } | null,
      ) {
        yield* note(id);

        yield* stale === null
          ? sql`
              UPDATE notes
              SET stale_reason = NULL, stale_run = NULL, stale_at = NULL
              WHERE id = ${id}
            `
          : sql`
              UPDATE notes SET
                stale_reason = ${stale.reason},
                stale_run = ${stale.run},
                stale_at = ${yield* Clock.currentTimeMillis}
              WHERE id = ${id}
            `;

        return yield* note(id);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const tasks = Effect.fn("Store.tasks")(function* (all = false) {
      return yield* sql`
        SELECT * FROM tasks
        WHERE ${all ? sql`1 = 1` : sql`state NOT IN ('done', 'failed')`}
        ORDER BY updated_at DESC, id DESC
      `.pipe(Effect.flatMap(decodeTasks));
    }, Effect.mapError(storeError));

    const taskRow = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* sql`SELECT * FROM tasks WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeTasks),
      );

      if (row === undefined) return yield* new Api.TaskNotFound({ id });

      return row;
    });

    const task = Effect.fn("Store.task")(
      function* (id: string) {
        return yield* taskRow(id);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const addTask = Effect.fn("Store.addTask")(function* (added: Api.TaskAdd) {
      const now = yield* Clock.currentTimeMillis;
      const id = yield* random.ulid;
      const state = added.state ?? "working";

      yield* sql`
        INSERT INTO tasks ${sql.insert({
          id,
          title: added.title,
          state,
          summary: added.summary ?? null,
          links: JSON.stringify(withTaskLinks([], added.links ?? [], now)),
          createdAt: now,
          updatedAt: now,
          endedAt: Domain.taskEnded(state) ? now : null,
        })}
      `;

      return yield* taskRow(id);
    }, Effect.mapError(storeError));

    const editTask = Effect.fn("Store.editTask")(
      function* (id: string, edit: Api.TaskEdit) {
        const before = yield* taskRow(id);
        const now = yield* Clock.currentTimeMillis;
        const state = edit.state ?? before.state;

        // A task that was already over keeps when it first ended
        const endedAt = !Domain.taskEnded(state)
          ? null
          : Domain.taskEnded(before.state)
            ? before.endedAt
            : now;

        yield* sql`
          UPDATE tasks SET
            title = ${edit.title ?? before.title},
            state = ${state},
            summary = ${edit.summary === undefined ? before.summary : edit.summary},
            ended_at = ${endedAt},
            updated_at = ${now}
          WHERE id = ${id}
        `;

        return yield* taskRow(id);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const setTaskLinks = Effect.fnUntraced(function* (
      id: string,
      links: ReadonlyArray<Domain.TaskLink>,
      now: number,
    ) {
      yield* sql`
        UPDATE tasks
        SET links = ${JSON.stringify(links)}, updated_at = ${now}
        WHERE id = ${id}
      `;

      return yield* taskRow(id);
    });

    const linkTask = Effect.fn("Store.linkTask")(
      function* (id: string, link: Api.TaskLinkInput) {
        const before = yield* taskRow(id);
        const now = yield* Clock.currentTimeMillis;

        return yield* setTaskLinks(
          id,
          withTaskLinks(before.links, [link], now),
          now,
        );
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const unlinkTask = Effect.fn("Store.unlinkTask")(
      function* (
        id: string,
        link: { readonly kind: Domain.TaskLinkKind; readonly ref: string },
      ) {
        const before = yield* taskRow(id);
        const kept = before.links.filter((had) => !sameTaskLink(link)(had));

        if (kept.length === before.links.length) return before;

        return yield* setTaskLinks(id, kept, yield* Clock.currentTimeMillis);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const takeTask = Effect.fn("Store.takeTask")(
      function* (
        id: string,
        take: {
          readonly link: Api.TaskLinkInput;
          readonly coordinator: string | undefined;
        },
      ) {
        const before = yield* taskRow(id);
        const now = yield* Clock.currentTimeMillis;
        const same = sameTaskLink(take.link);

        const all = (yield* sql`SELECT * FROM tasks`.pipe(
          Effect.flatMap(decodeTasks),
        )).filter((other) => other.id !== id);

        const movedFrom: Array<{ task: string; title: string }> = [];

        for (const other of all) {
          if (!other.links.some(same)) continue;

          yield* setTaskLinks(
            other.id,
            other.links.filter((had) => !same(had)),
            now,
          );
          movedFrom.push({ task: other.id, title: other.title });
        }

        // Relinked, so it's the newest link, which is the one that owns the task's wakes
        const coordinator = take.coordinator;

        const kept =
          coordinator === undefined
            ? before.links
            : before.links.filter(
                (had) => !(had.kind === "session" && had.ref === coordinator),
              );

        const task = yield* setTaskLinks(
          id,
          withTaskLinks(
            kept,
            [
              take.link,
              ...(coordinator === undefined
                ? []
                : [{ kind: "session" as const, ref: coordinator }]),
            ],
            now,
          ),
          now,
        );

        return { task, movedFrom };
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const removeTask = Effect.fn("Store.removeTask")(
      function* (id: string) {
        yield* taskRow(id);
        yield* sql`DELETE FROM tasks WHERE id = ${id}`;
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const inboxPairings = Effect.fn("Store.inboxPairings")(function* () {
      const rows = yield* sql`
        SELECT * FROM inbox_pairings ORDER BY created_at, id
      `.pipe(Effect.flatMap(decodeInboxPairings));

      return rows.map((row): InboxPairingRow => ({
        ...row,
        local: row.local !== 0,
      }));
    }, Effect.mapError(storeError));

    const saveInboxPairing = Effect.fn("Store.saveInboxPairing")(function* (
      pairing: InboxPairingRow,
    ) {
      yield* sql`
        INSERT OR REPLACE INTO inbox_pairings ${sql.insert({
          ...pairing,
          local: pairing.local ? 1 : 0,
        })}
      `;
    }, Effect.mapError(storeError));

    const removeInboxPairing = Effect.fn("Store.removeInboxPairing")(function* (
      id: string,
    ) {
      yield* sql`DELETE FROM inbox_pairings WHERE id = ${id}`;
    }, Effect.mapError(storeError));

    const selectWikiEntries = (
      condition: Statement.Fragment,
      newest: boolean,
    ) =>
      sql`
        SELECT id, about, text, instructions, links, repos, run, session,
          entry_group AS "group", state, commit_sha AS "commit", note, at
        FROM wiki_entries WHERE ${condition}
        ORDER BY ${newest ? sql`at DESC, id DESC` : sql`at, id`}
        LIMIT 200
      `.pipe(Effect.flatMap(decodeWikiEntries));

    const insertWikiEntry = Effect.fnUntraced(function* (
      entry: Api.WikiEntryInput,
      run: string | null,
      group: string | null,
      at: number,
    ) {
      const id = yield* random.ulid;

      yield* sql`
        INSERT INTO wiki_entries ${sql.insert({
          id,
          about: entry.about,
          text: entry.text,
          instructions:
            entry.instructions === undefined || entry.instructions.trim() === ""
              ? null
              : entry.instructions,
          links: JSON.stringify(entry.links ?? []),
          repos: JSON.stringify(entry.repos ?? []),
          run,
          session: entry.session ?? null,
          entry_group: group,
          state: "queued",
          at,
        })}
      `;

      return id;
    });

    const addWikiEntry = Effect.fn("Store.addWikiEntry")(function* (
      entry: Api.WikiEntryInput & { readonly run?: string | null },
    ) {
      const id = yield* insertWikiEntry(
        entry,
        entry.run ?? null,
        null,
        yield* Clock.currentTimeMillis,
      );

      const [added] = yield* selectWikiEntries(sql`id = ${id}`, true);

      if (added === undefined)
        return yield* Effect.die(`The wiki entry ${id} wasn't kept`);

      return added;
    }, Effect.mapError(storeError));

    const addWikiEntries = Effect.fn("Store.addWikiEntries")(
      function* (
        entries: ReadonlyArray<Api.WikiEntryInput>,
        run: string | null,
      ) {
        const group = entries.length > 1 ? yield* random.ulid : null;
        const now = yield* Clock.currentTimeMillis;

        // A millisecond apart, so the group is filed in the order it came
        const ids = yield* Effect.forEach(entries, (entry, index) =>
          insertWikiEntry(entry, run, group, now + index),
        );

        return ids.length === 0
          ? []
          : yield* selectWikiEntries(sql.in("id", ids), false);
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const wikiEntries = Effect.fn("Store.wikiEntries")(function* () {
      return yield* selectWikiEntries(sql`1 = 1`, true);
    }, Effect.mapError(storeError));

    // An entry waiting to be filed: queued, or held by a run that's gone
    const waitingWikiEntry = sql`(
      state = 'queued'
      OR (
        state = 'filing'
        AND NOT EXISTS (
          SELECT 1 FROM runs
          WHERE runs.id = wiki_entries.filing_run AND runs.state = 'running'
        )
      )
    )`;

    const claimWikiEntries = Effect.fn("Store.claimWikiEntries")(function* (
      run: string,
    ) {
      // The oldest entry's group, all together, or the oldest entries sent
      // alone, so one piece of work isn't split between runs or mixed with
      // others
      const [oldest] = yield* sql<{ group: string | null }>`
        SELECT entry_group AS "group" FROM wiki_entries
        WHERE ${waitingWikiEntry}
        ORDER BY at, id
        LIMIT 1
      `;

      if (oldest === undefined) return [];

      // As many as fit one agent's prompt, which goes to OpenCode as one
      // argument that Linux caps at 128 KiB; the rest wait for the next run
      const waiting = yield* sql<{ id: string; size: number }>`
        SELECT id,
          length(about) + length(text) + length(links) + length(repos)
            + coalesce(length(instructions), 0) AS size
        FROM wiki_entries
        WHERE ${waitingWikiEntry}
          AND ${oldest.group === null ? sql`entry_group IS NULL` : sql`entry_group = ${oldest.group}`}
        ORDER BY at, id
        LIMIT ${oldest.group === null ? wikiClaimCount : wikiGroupClaimCount}
      `;

      const ids: Array<string> = [];
      let total = 0;

      for (const entry of waiting) {
        if (ids.length > 0 && total + entry.size > wikiClaimBudget) break;

        ids.push(entry.id);
        total += entry.size;
      }

      if (ids.length === 0) return [];

      // Still waiting, so two runs claiming at once never share an entry
      yield* sql`
        UPDATE wiki_entries SET state = 'filing', filing_run = ${run}
        WHERE ${sql.in("id", ids)} AND ${waitingWikiEntry}
      `;

      return yield* selectWikiEntries(
        sql`state = 'filing' AND filing_run = ${run}`,
        false,
      );
    }, Effect.mapError(storeError));

    const wikiEntriesWaiting = Effect.fn("Store.wikiEntriesWaiting")(
      function* () {
        const [row] = yield* sql<{ count: number }>`
          SELECT count(*) AS count FROM wiki_entries WHERE ${waitingWikiEntry}
        `;

        return row?.count ?? 0;
      },
      Effect.mapError(storeError),
    );

    const settleWikiEntries = Effect.fn("Store.settleWikiEntries")(function* (
      run: string,
      settled: {
        readonly ids: ReadonlyArray<string>;
        readonly state: "filed" | "failed" | "queued";
        readonly commit: string | null;
        readonly note: string | null;
      },
    ) {
      // Queued again, it waits as it did before any run claimed it
      const queued = settled.state === "queued";

      if (settled.ids.length > 0)
        yield* sql`
          UPDATE wiki_entries SET
            state = ${settled.state},
            filing_run = ${queued ? null : run},
            commit_sha = ${queued ? null : settled.commit},
            note = ${queued ? null : settled.note}
          WHERE filing_run = ${run} AND state = 'filing'
            AND ${sql.in("id", settled.ids)}
        `;

      return !queued && (yield* wikiEntriesWaiting()) > 0;
    }, Effect.mapError(storeError));

    const putWikiPages = Effect.fn("Store.putWikiPages")(function* (
      pages: ReadonlyArray<Omit<Domain.WikiPage, "at">>,
    ) {
      const at = yield* Clock.currentTimeMillis;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM wiki_pages`;
          yield* sql`DELETE FROM wiki_search`;

          for (const page of pages) {
            yield* sql`
              INSERT INTO wiki_pages ${sql.insert({
                path: page.path,
                title: page.title,
                kind: page.kind,
                repos: JSON.stringify(page.repos),
                links: JSON.stringify(page.links),
                tags: JSON.stringify(page.tags),
                checked: page.checked,
                body: page.body,
                at,
              })}
            `;
            yield* sql`
              INSERT INTO wiki_search (path, title, body)
              VALUES (${page.path}, ${page.title}, ${page.body})
            `;
          }
        }),
      );
    }, Effect.mapError(storeError));

    const wikiPages = Effect.fn("Store.wikiPages")(function* () {
      return yield* sql`
        SELECT path, title, kind, repos, links, tags, checked, body, at
        FROM wiki_pages ORDER BY path
      `.pipe(Effect.flatMap(decodeWikiPages));
    }, Effect.mapError(storeError));

    const searchWiki = Effect.fn("Store.searchWiki")(function* (text: string) {
      const query = ftsQuery(text);

      if (query === "") return [];

      return yield* sql`
        SELECT wiki_search.path AS path, wiki_search.title AS title,
          wiki_pages.kind AS kind,
          snippet(wiki_search, 2, '**', '**', '…', 16) AS snippet
        FROM wiki_search JOIN wiki_pages ON wiki_pages.path = wiki_search.path
        WHERE wiki_search MATCH ${query}
        ORDER BY bm25(wiki_search, 0, 4, 1)
        LIMIT 20
      `.pipe(Effect.flatMap(decodeWikiHits));
    }, Effect.mapError(storeError));

    const sourceStates = Effect.fn("Store.sourceStates")(function* (
      repos: ReadonlyArray<string> | null,
    ) {
      if (repos?.length === 0) return [];

      const rows = yield* sql`
        SELECT repo, source, link, seen, previous, checked_at, changed_at,
          reviewed_at, pending, full, error
        FROM source_state
        WHERE ${repos === null ? sql`1 = 1` : sql.in("repo", repos)}
        ORDER BY repo, source, link
      `.pipe(Effect.flatMap(decodeSourceStates));

      return rows.map((row): Domain.SourceState => ({
        ...row,
        pending: row.pending !== 0,
        full: row.full !== 0,
      }));
    }, Effect.mapError(storeError));

    const recordSourceChecks = Effect.fn("Store.recordSourceChecks")(function* (
      repo: string,
      checks: ReadonlyArray<Domain.SourceCheck>,
    ) {
      const now = yield* Clock.currentTimeMillis;

      // Each expression reads the row as it was, so a link that moved keeps
      // what it was before the first change still waiting for a review
      for (const check of checks)
        yield* sql`
            INSERT INTO source_state
              (repo, source, link, seen, checked_at, changed_at, pending, error)
            VALUES (
              ${repo}, ${check.source}, ${check.link}, ${check.seen}, ${now},
              ${check.seen === null ? null : now},
              ${check.seen === null ? 0 : 1}, ${check.error}
            )
            ON CONFLICT (repo, source, link) DO UPDATE SET
              checked_at = excluded.checked_at,
              error = excluded.error,
              previous = CASE
                WHEN excluded.seen IS NOT NULL
                  AND excluded.seen IS NOT source_state.seen
                  AND source_state.pending = 0
                THEN source_state.seen ELSE source_state.previous END,
              changed_at = CASE
                WHEN excluded.seen IS NOT NULL
                  AND excluded.seen IS NOT source_state.seen
                THEN excluded.checked_at ELSE source_state.changed_at END,
              pending = CASE
                WHEN excluded.seen IS NOT NULL
                  AND excluded.seen IS NOT source_state.seen
                THEN 1 ELSE source_state.pending END,
              seen = COALESCE(excluded.seen, source_state.seen)
          `;

      const kept = new Set(
        checks.map((check) => `${check.source}\n${check.link}`),
      );

      for (const row of yield* sourceStates([repo]))
        if (!kept.has(`${row.source}\n${row.link}`))
          yield* sql`
              DELETE FROM source_state
              WHERE repo = ${repo} AND source = ${row.source}
                AND link = ${row.link}
            `;
    }, Effect.mapError(storeError));

    const pendFullReviews = Effect.fn("Store.pendFullReviews")(function* (
      repos: ReadonlyArray<string>,
    ) {
      if (repos.length === 0) return;

      yield* sql`
        UPDATE source_state SET pending = 1, full = 1
        WHERE ${sql.in("repo", repos)}
      `;
    }, Effect.mapError(storeError));

    const queueSourceReviews = Effect.fn("Store.queueSourceReviews")(function* (
      repos: ReadonlyArray<string>,
      daily: number,
    ) {
      const now = yield* Clock.currentTimeMillis;

      const recent = yield* runs({
        job: Catalogue.sourceReview.id,
        since: now - 24 * 60 * 60 * 1000,
        limit: 1000,
      });

      const room = Math.max(daily - recent.length, 0);
      const queued = repos.slice(0, room);

      for (const repo of queued)
        yield* queueRun({
          job: Catalogue.sourceReview.id,
          trigger: "schedule",
          release: null,
          repo,
        });

      return { queued, waiting: repos.slice(room) };
    }, Effect.mapError(storeError));

    const settleSourceReview = Effect.fn("Store.settleSourceReview")(function* (
      repo: string,
      sources: ReadonlyArray<string>,
    ) {
      if (sources.length === 0) return;

      yield* sql`
          UPDATE source_state SET
            pending = 0, full = 0, previous = NULL,
            reviewed_at = ${yield* Clock.currentTimeMillis}
          WHERE repo = ${repo} AND ${sql.in("source", sources)}
        `;
    }, Effect.mapError(storeError));

    const selectProposals = (condition: Statement.Fragment, limit = 500) =>
      sql`
        SELECT id, repo, source, title, why, how, trade_offs, patch, base,
          mode, state, until, note, commit_sha AS "commit", session, asked,
          thread, at
        FROM proposals WHERE ${condition}
        ORDER BY at DESC, id DESC
        LIMIT ${limit}
      `.pipe(Effect.flatMap(decodeProposals));

    // Put off long enough: back to waiting for an answer
    const reviveLater = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      yield* sql`
        UPDATE proposals SET state = 'waiting', until = NULL, at = ${now}
        WHERE state = 'later' AND until IS NOT NULL AND until <= ${now}
      `;
    });

    const proposal = Effect.fn("Store.proposal")(
      function* (id: string) {
        const [found] = yield* selectProposals(sql`id = ${id}`, 1);

        if (found === undefined) return yield* new Api.ProposalNotFound({ id });

        return found;
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
      Effect.catchTag("SchemaError", (cause) => Effect.fail(storeError(cause))),
    );

    const putProposals = Effect.fn("Store.putProposals")(function* (
      repo: string,
      mode: Domain.ProposalMode,
      inputs: ReadonlyArray<Api.ProposalInput>,
    ) {
      const kept: Array<Domain.Proposal> = [];

      for (const input of inputs) {
        const now = yield* Clock.currentTimeMillis;

        const [earlier] = yield* selectProposals(
          sql`repo = ${repo} AND lower(title) = lower(${input.title})
            AND state IN ('waiting', 'later', 'dropped')`,
          1,
        );

        if (earlier?.state === "dropped") continue;

        const fields = {
          source: input.source ?? null,
          why: input.why,
          how: input.how,
          tradeOffs: input.tradeOffs ?? null,
          patch: input.patch ?? null,
          base: input.base ?? null,
          mode,
        };

        const id = earlier?.id ?? (yield* random.ulid);

        yield* earlier === undefined
          ? sql`
              INSERT INTO proposals ${sql.insert({
                id,
                repo,
                title: input.title,
                ...fields,
                state: "waiting",
                at: now,
              })}
            `
          : sql`
              UPDATE proposals SET
                source = ${fields.source}, why = ${fields.why},
                how = ${fields.how}, trade_offs = ${fields.tradeOffs},
                patch = ${fields.patch}, base = ${fields.base},
                mode = ${mode}, state = 'waiting', until = NULL, at = ${now}
              WHERE id = ${id}
            `;

        kept.push(yield* proposal(id).pipe(Effect.orDie));
      }

      return kept;
    }, Effect.mapError(storeError));

    const proposals = Effect.fn("Store.proposals")(function* () {
      yield* reviveLater;

      const open = yield* selectProposals(
        sql`state IN ('waiting', 'later', 'building', 'applying')`,
      );

      const decided = yield* selectProposals(
        sql`state NOT IN ('waiting', 'later', 'building', 'applying')`,
        100,
      );

      return [...open, ...decided];
    }, Effect.mapError(storeError));

    const updateProposal = Effect.fn("Store.updateProposal")(
      function* (
        id: string,
        update: Api.ProposalUpdate & { readonly until?: number | null },
      ) {
        const before = yield* proposal(id);

        yield* sql`
          UPDATE proposals SET
            state = ${update.state ?? before.state},
            title = ${update.title ?? before.title},
            why = ${update.why ?? before.why},
            how = ${update.how ?? before.how},
            trade_offs = ${update.tradeOffs === undefined ? before.tradeOffs : update.tradeOffs},
            commit_sha = ${update.commit === undefined ? before.commit : update.commit},
            note = ${update.note === undefined ? before.note : update.note},
            session = ${update.session === undefined ? before.session : update.session},
            until = ${update.until === undefined ? before.until : update.until},
            at = ${yield* Clock.currentTimeMillis}
          WHERE id = ${id}
        `;

        return yield* proposal(id);
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const proposalsAsking = Effect.fn("Store.proposalsAsking")(function* (
      worker: string,
    ) {
      yield* reviveLater;

      // An agent rewriting one has it asked again once the rewrite lands
      return yield* selectProposals(sql`
        (state = 'waiting' AND (asker IS NULL OR asker = ${worker})
          AND NOT EXISTS (
            SELECT 1 FROM runs
            WHERE state IN ('queued', 'running')
              AND json_extract(command, '$.kind') = 'proposal-revise'
              AND json_extract(command, '$.proposal') = proposals.id
          ))
        OR (asker = ${worker} AND asked IS NOT NULL)
      `);
    }, Effect.mapError(storeError));

    const takeProposal = Effect.fn("Store.takeProposal")(function* (
      id: string,
      worker: string,
    ) {
      const taken = yield* sql<{ id: string }>`
        UPDATE proposals SET asker = ${worker}
        WHERE id = ${id} AND state = 'waiting'
          AND (asker IS NULL OR asker = ${worker})
        RETURNING id
      `;

      return taken.length > 0;
    }, Effect.mapError(storeError));

    const proposalAsked = Effect.fn("Store.proposalAsked")(
      function* (id: string, asked: string | null, thread: string | null) {
        yield* proposal(id);

        yield* sql`
          UPDATE proposals SET asked = ${asked}, thread = COALESCE(${thread}, thread)
          WHERE id = ${id}
        `;
      },
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const recordContext = Effect.fn("Store.recordContext")(
      function* (context: Api.AttentionContext) {
        const now = yield* Clock.currentTimeMillis;

        for (const note of context.notes) {
          yield* sql`
            INSERT OR REPLACE INTO attention_notes ${sql.insert({
              url: note.url,
              text: note.text,
              recheckAt: note.recheckAt,
              fingerprint: note.fingerprint,
              at: now,
              detail: note.detail ?? null,
              decision: note.decision === true ? 1 : 0,
              head: note.head ?? null,
            })}
          `;
        }

        for (const answer of context.comments) {
          const [comment] = yield* sql<{ id: string }>`
            SELECT id FROM attention_comments
            WHERE id = ${answer.id} AND done_at IS NULL
          `;

          if (comment === undefined) continue;

          yield* sql`
            UPDATE attention_comments
            SET outcome = ${answer.outcome}, done_at = ${now}
            WHERE id = ${answer.id}
          `;

          if (answer.rule !== null) {
            yield* sql`
              INSERT INTO notes ${sql.insert({
                id: yield* random.ulid,
                scope: "attention",
                text: answer.rule,
                commentId: answer.id,
                createdAt: now,
                updatedAt: now,
              })}
            `;
          }
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const cancel = Effect.fn("Store.cancel")(
      function* (id: string, by: string) {
        const found = yield* run(id);

        if (found.state === "queued") {
          yield* sql`DELETE FROM runs WHERE id = ${id}`.pipe(
            Effect.mapError(storeError),
          );

          // A failure waiting on a retry that's dropped has nothing retrying
          // it any more
          yield* sql`
            UPDATE runs
            SET retry = NULL,
              state = CASE
                WHEN state = 'retrying' THEN ${stands("failed")}
                ELSE state
              END
            WHERE retry = ${id}
          `.pipe(Effect.mapError(storeError));

          // A heal dropped before it started was never one
          if (found.heal !== null) {
            yield* leaveHeal(id, "failed");
            yield* sql`
              UPDATE runs
              SET heals = (
                SELECT json_group_array(value) FROM json_each(runs.heals)
                WHERE value != ${id}
              )
              WHERE ${linked(id)}
            `;
          }

          return { run: found, dropped: true };
        }

        if (found.state !== "running") {
          return yield* new Api.RunFinished({ id, state: found.state });
        }

        const [cancelled] = yield* selectRuns(sql`
          UPDATE runs
          SET state = 'cancelled',
            finished_at = ${yield* Clock.currentTimeMillis},
            error = ${`Cancelled by ${by}`}
          WHERE id = ${id}
          RETURNING *
        `).pipe(Effect.mapError(storeError));

        if (cancelled === undefined) {
          return yield* Effect.die(
            new Error("The cancelled run wasn't returned"),
          );
        }

        yield* ended(cancelled);

        return { run: cancelled, dropped: false };
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    /**
     * Settle what's left of jobs no longer in the catalogue, such as one that
     * was renamed: no worker runs them, so nothing later settles their
     * failures. Queued runs are dropped, open failures cancelled, and their
     * heals and what they asked of you settled with them. Returns the jobs
     * settled.
     */
    const settleRemovedJobs = Effect.fn("Store.settleRemovedJobs")(
      function* () {
        const known = Catalogue.jobs.map((job) => job.id);

        const dropped = yield* sql<{ id: string; job: string }>`
          DELETE FROM runs
          WHERE state = 'queued' AND NOT ${sql.in("job", known)}
          RETURNING id, job
        `;

        if (dropped.length > 0) {
          yield* sql`
            UPDATE runs
            SET retry = NULL,
              state = CASE
                WHEN state = 'retrying' THEN ${stands("failed")}
                ELSE state
              END
            WHERE ${sql.in(
              "retry",
              dropped.map(({ id }) => id),
            )}
          `;
        }

        const cancelled = yield* sql<{ id: string; job: string }>`
          UPDATE runs SET state = 'cancelled', attention = 0
          WHERE heal_of IS NULL
            AND NOT ${sql.in("job", known)}
            AND ${sql.in("state", Domain.openStates)}
          RETURNING id, job
        `;

        if (cancelled.length > 0) {
          const ids = cancelled.map(({ id }) => id);

          yield* sql`
            UPDATE runs SET settled_by = heal_of, attention = 0
            WHERE settled_by IS NULL AND ${sql.in("heal_of", ids)}
          `;
          yield* sql`DELETE FROM waiting_heals WHERE ${sql.in("run_id", ids)}`;
          yield* sql`
            UPDATE entries SET dismissed_at = ${yield* Clock.currentTimeMillis}
            WHERE dismissed_at IS NULL
              AND ${sql.in(
                "key",
                ids.map((id) => runNeedsKey(id)),
              )}
          `;
        }

        return [...new Set([...dropped, ...cancelled].map(({ job }) => job))];
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const log = Effect.fn("Store.log")(function* (
      id: string,
      after: number,
      limit: number,
    ) {
      yield* run(id);

      return yield* sql`
        SELECT seq, at, level, message FROM log_lines
        WHERE run_id = ${id} AND seq > ${after}
        ORDER BY seq LIMIT ${limit}
      `.pipe(Effect.flatMap(decodeLog), Effect.mapError(storeError));
    });

    const logTail = Effect.fn("Store.logTail")(function* (
      id: string,
      limit: number,
    ) {
      yield* run(id);

      return yield* sql`
        SELECT * FROM (
          SELECT seq, at, level, message FROM log_lines
          WHERE run_id = ${id}
          ORDER BY seq DESC LIMIT ${limit}
        ) ORDER BY seq
      `.pipe(Effect.flatMap(decodeLog), Effect.mapError(storeError));
    });

    const requeued = sql`
      state = 'queued', worker = NULL, started_at = NULL, heartbeat_at = NULL,
        requeued = requeued + 1
    `;

    const requeue = Effect.fn("Store.requeue")(
      function* (id: string, worker: string) {
        yield* claimed(id, worker);

        const rows = yield* selectRuns(sql`
          UPDATE runs SET ${requeued}
          WHERE id = ${id} AND requeued = 0
          RETURNING *
        `).pipe(Effect.mapError(storeError));

        return Option.fromNullishOr(rows[0]);
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const failLost = Effect.fn("Store.failLost")(
      function* (before: number) {
        const failed = yield* selectRuns(sql`
          UPDATE runs
          SET state = 'failed', finished_at = ${yield* Clock.currentTimeMillis},
            error = 'Lost: the worker stopped sending heartbeats, again'
          WHERE state = 'running' AND heartbeat_at < ${before} AND requeued > 0
          RETURNING *
        `);

        const requeuedRuns = yield* selectRuns(sql`
          UPDATE runs SET ${requeued}
          WHERE state = 'running' AND heartbeat_at < ${before}
          RETURNING *
        `);

        // A run lost for good broke, which the runs linked to it then follow
        for (const lost of failed) yield* ended(lost);

        return { requeued: requeuedRuns, failed };
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const prune = Effect.fn("Store.prune")(
      function* (before: number, keep: number) {
        const doomed = sql`
          SELECT id FROM (
            SELECT id, queued_at, ROW_NUMBER() OVER (
              PARTITION BY job ORDER BY queued_at DESC, id DESC
            ) AS rank
            FROM runs
            WHERE state NOT IN ('queued', 'running')
          )
          WHERE rank > ${keep} AND queued_at < ${before}
        `;

        yield* sql`DELETE FROM log_lines WHERE run_id IN (${doomed})`;
        yield* sql`DELETE FROM heal_sessions WHERE run_id IN (${doomed})`;

        // Drafts that ended, with any media an ending left behind
        yield* sql`
          DELETE FROM assist_drafts
          WHERE state NOT IN ('waiting', 'posting') AND at < ${before}
        `;
        yield* sql`
          DELETE FROM assist_media
          WHERE draft NOT IN (
            SELECT id FROM assist_drafts WHERE state IN ('waiting', 'posting')
          )
        `;

        const deleted = yield* sql<{ readonly id: string }>`
          DELETE FROM runs WHERE id IN (${doomed}) RETURNING id
        `;

        return deleted.length;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const recordReleases = Effect.fn("Store.recordReleases")(
      function* (releases: ReadonlyArray<Domain.Release>) {
        const now = yield* Clock.currentTimeMillis;
        const changed: Array<Domain.Release> = [];

        for (const release of releases) {
          const known = yield* sql`
            SELECT repo, tag, url FROM releases WHERE repo = ${release.repo}
          `.pipe(Effect.flatMap(decodeReleases));

          const previous = known[0];

          // A tag with or without its leading `v`, such as the releases job
          // and an event reporting the same release, is the same release
          if (
            previous !== undefined &&
            previous.tag.replace(/^v/, "") === release.tag.replace(/^v/, "")
          )
            continue;

          yield* sql`
            INSERT INTO releases ${sql.insert({
              repo: release.repo,
              tag: release.tag,
              url: release.url,
              seenAt: now,
            })}
            ON CONFLICT (repo) DO UPDATE
            SET tag = excluded.tag, url = excluded.url, seen_at = excluded.seen_at
          `;

          if (previous === undefined) continue;

          changed.push(release);
        }

        return changed;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    /**
     * Add to an entry, or start it. Joining an existing entry brings it back
     * unread and undismissed; `replace` also takes the new title and detail,
     * for an entry that says what's happening now. An unread entry stays worth
     * reading if any of it is; one you've read or dismissed is placed by what
     * joined it, which is all that's new.
     */
    const upsertEntry = Effect.fnUntraced(function* (
      entry: {
        readonly key: string;
        readonly kind: Domain.EntryKind;
        readonly title: string;
        readonly detail: string | null;
        readonly url: string | null;
        readonly job: string | null;
        readonly run: string | null;
        readonly routine: boolean;
        readonly you: boolean;
        readonly at: number;
        readonly session?: Domain.EntrySession | null;
      },
      replace: boolean,
    ) {
      const rows = yield* sql<{ id: string }>`
        INSERT INTO entries ${sql.insert({
          id: yield* random.ulid,
          key: entry.key,
          kind: entry.kind,
          title: entry.title,
          detail: entry.detail,
          url: entry.url,
          job: entry.job,
          run: entry.run,
          routine: entry.routine ? 1 : 0,
          you: entry.you ? 1 : 0,
          count: 1,
          firstAt: entry.at,
          lastAt: entry.at,
          // Your own doing is history you already know, so start read
          readAt: entry.you ? entry.at : null,
          session: entry.session == null ? null : JSON.stringify(entry.session),
        })}
        ON CONFLICT (key) DO UPDATE SET
          title = ${replace ? sql`excluded.title` : sql`entries.title`},
          detail = ${replace ? sql`excluded.detail` : sql`coalesce(entries.detail, excluded.detail)`},
          url = coalesce(entries.url, excluded.url),
          job = coalesce(excluded.job, entries.job),
          run = coalesce(excluded.run, entries.run),
          session = coalesce(excluded.session, entries.session),
          routine = CASE
            WHEN entries.read_at IS NULL AND entries.dismissed_at IS NULL
              THEN entries.routine AND excluded.routine
            ELSE excluded.routine
          END,
          you = entries.you OR excluded.you,
          count = entries.count + 1,
          last_at = max(entries.last_at, excluded.last_at),
          read_at = ${entry.you ? sql`entries.read_at` : sql`NULL`},
          dismissed_at = NULL
        RETURNING id
      `;

      const id = rows[0]?.id;

      if (id === undefined) {
        return yield* Effect.die(new Error("The inbox entry wasn't returned"));
      }

      return id;
    });

    const needs = Effect.fn("Store.needs")(function* (raised: Needs) {
      yield* upsertEntry(
        {
          ...raised,
          kind: "needs",
          url: null,
          routine: false,
          you: false,
          at: yield* Clock.currentTimeMillis,
        },
        true,
      );
    }, Effect.mapError(storeError));

    const settle = Effect.fn("Store.settle")(function* (key: string) {
      yield* sql`
        UPDATE entries SET dismissed_at = ${yield* Clock.currentTimeMillis}
        WHERE key = ${key} AND dismissed_at IS NULL
      `;
    }, Effect.mapError(storeError));

    // Each prompt is raised once, so one you dismissed stays dismissed while
    // it waits; the rest settle once it's answered or gone.
    const putPrompts = Effect.fn("Store.putPrompts")(
      function* (
        worker: string,
        prompts: ReadonlyArray<Domain.PermissionPrompt>,
      ) {
        const prefix = promptPrefix(worker);
        const now = yield* Clock.currentTimeMillis;

        const known = yield* sql<{ key: string; dismissedAt: number | null }>`
          SELECT key, dismissed_at FROM entries
          WHERE substr(key, 1, ${prefix.length}) = ${prefix}
        `;

        const raised = new Set(known.map((row) => row.key));
        const entries = prompts.map((prompt) => promptEntry(worker, prompt));
        const waiting = new Set(entries.map((entry) => entry.key));

        for (const entry of entries) {
          if (raised.has(entry.key)) continue;

          // A heal's agent links its run, which says what it's working on
          const [heal] = yield* sql<{ id: string }>`
            SELECT id FROM runs WHERE heal_session = ${entry.session.session}
            ORDER BY queued_at DESC LIMIT 1
          `;

          yield* upsertEntry(
            {
              ...entry,
              kind: "needs",
              job: null,
              run: heal?.id ?? null,
              routine: false,
              you: false,
              at: now,
            },
            true,
          );
        }

        const answered = known
          .filter((row) => row.dismissedAt === null && !waiting.has(row.key))
          .map((row) => row.key);

        if (answered.length > 0) {
          yield* sql`
            UPDATE entries SET dismissed_at = ${now}
            WHERE ${sql.in("key", answered)}
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const decodeCheckIns = Schema.decodeUnknownEffect(
      Schema.Array(Schema.fromJsonString(Domain.CheckIn)),
    );

    // A stuck turn is raised once while it stays stuck, so one you dismissed
    // stays dismissed; it settles once it's fine again or its turn ends
    const putCheckIns = Effect.fn("Store.putCheckIns")(
      function* (worker: string, checkIns: ReadonlyArray<Domain.CheckIn>) {
        const now = yield* Clock.currentTimeMillis;

        const needsKey = (session: string) =>
          `needs:checkin:${worker}:${session}`;

        const before = new Map(
          (yield* decodeCheckIns(
            (yield* sql<{ body: string }>`
              SELECT body FROM check_ins WHERE worker = ${worker}
            `).map((row) => row.body),
          )).map((checkIn) => [checkIn.session, checkIn]),
        );

        yield* sql`DELETE FROM check_ins WHERE worker = ${worker}`;

        for (const checkIn of checkIns) {
          const previous = before.get(checkIn.session);

          yield* sql`
            INSERT INTO check_ins (session, worker, body)
            VALUES (${checkIn.session}, ${worker}, ${JSON.stringify(checkIn)})
            ON CONFLICT (session) DO UPDATE SET
              worker = excluded.worker, body = excluded.body
          `;

          // Only a new check-in moves the task's summary, and never an ended task's
          if (checkIn.task !== null && previous?.at !== checkIn.at) {
            yield* sql`
              UPDATE tasks SET summary = ${checkIn.status}, updated_at = ${now}
              WHERE id = ${checkIn.task} AND ended_at IS NULL
            `;
          }

          if (checkIn.needsYou && previous?.needsYou !== true) {
            const title = checkIn.title ?? "An agent";

            yield* upsertEntry(
              {
                key: needsKey(checkIn.session),
                kind: "needs",
                title: `${title} looks stuck`,
                detail: `${checkIn.status}, in ${checkIn.directory ?? "its folder"} on ${worker}`,
                url: null,
                job: null,
                run: null,
                routine: false,
                you: false,
                at: now,
                session: {
                  worker,
                  session: checkIn.session,
                  directory: checkIn.directory ?? "",
                  title,
                },
              },
              true,
            );
          }
        }

        const stillStuck = new Set(
          checkIns.flatMap((checkIn) =>
            checkIn.needsYou ? [needsKey(checkIn.session)] : [],
          ),
        );

        const settled = [...before.values()].flatMap((checkIn) => {
          const key = needsKey(checkIn.session);

          return stillStuck.has(key) ? [] : [key];
        });

        if (settled.length > 0) {
          yield* sql`
            UPDATE entries SET dismissed_at = ${now}
            WHERE ${sql.in("key", settled)} AND dismissed_at IS NULL
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const checkIns = Effect.fn("Store.checkIns")(function* () {
      const rows = yield* sql<{ body: string }>`SELECT body FROM check_ins`;

      return new Map(
        (yield* decodeCheckIns(rows.map((row) => row.body))).map((checkIn) => [
          checkIn.session,
          checkIn,
        ]),
      );
    }, Effect.mapError(storeError));

    const putSessionMove = Effect.fn("Store.putSessionMove")(
      function* (id: string, body: string, ended: boolean) {
        const now = yield* Clock.currentTimeMillis;

        yield* sql`
          INSERT INTO session_moves (id, body, updated_at)
          VALUES (${id}, ${body}, ${ended ? now : Number.MAX_SAFE_INTEGER})
          ON CONFLICT (id) DO UPDATE SET
            body = excluded.body, updated_at = excluded.updated_at
        `;
        // An open move's row sorts as never ended, so only ended ones age out
        yield* sql`
          DELETE FROM session_moves WHERE updated_at < ${now - 24 * 60 * 60 * 1000}
        `;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const sessionMoves = Effect.fn("Store.sessionMoves")(function* () {
      const rows = yield* sql<{ body: string }>`
        SELECT body FROM session_moves ORDER BY id
      `;

      return rows.map((row) => row.body);
    }, Effect.mapError(storeError));

    const workerSessions = Effect.fn("Store.workerSessions")(function* (
      worker: string,
    ) {
      const since = (yield* Clock.currentTimeMillis) - 2 * 24 * 60 * 60 * 1000;

      return yield* sql<Domain.WorkerSession>`
        SELECT heal_session AS session, max(heal_directory) AS directory
        FROM runs
        WHERE worker = ${worker} AND heal_session IS NOT NULL
          AND heal_directory IS NOT NULL AND queued_at >= ${since}
        GROUP BY heal_session
      `;
    }, Effect.mapError(storeError));

    const resolvedJobSessions = Effect.fn("Store.resolvedJobSessions")(
      function* (
        sessions: ReadonlyArray<{
          readonly session: string;
          readonly run: string | null | undefined;
        }>,
      ) {
        const resolved = new Set<string>();

        for (const { session, run: given } of sessions) {
          // An unmarked session is a job's only when a run kept it
          const run =
            given !== undefined
              ? given
              : (yield* sql<{ id: string }>`
                  SELECT id FROM runs WHERE heal_session = ${session}
                  ORDER BY queued_at DESC LIMIT 1
                `)[0]?.id;

          if (run === undefined) continue;

          const held = sql`
            fix.state = 'done' AND fix.outcome IN ('ask', 'follow-up')
            AND fix.pushed = 0 AND fix.settled IS NULL
            AND fix.pr IN (SELECT id FROM shepherd_prs)
          `;

          const forRun =
            run === null
              ? sql`0`
              : sql`
                  NOT EXISTS (
                    SELECT 1 FROM runs
                    WHERE id = ${run} AND finished_at IS NOT NULL AND attention = 0
                  )
                  OR EXISTS (
                    SELECT 1 FROM runs
                    WHERE heal_of = ${run} AND (finished_at IS NULL OR attention = 1)
                  )
                  OR EXISTS (
                    SELECT 1 FROM entries
                    WHERE kind = 'needs' AND dismissed_at IS NULL AND run = ${run}
                  )
                  OR EXISTS (
                    SELECT 1 FROM shepherd_fixes AS fix
                    WHERE fix.run = ${run} AND ${held}
                  )
                `;

          const [row] = yield* sql<{ waiting: number }>`
            SELECT (
              ${forRun}
              OR EXISTS (
                SELECT 1 FROM proposals
                WHERE session = ${session}
                  AND state IN ('waiting', 'building', 'applying')
              )
              OR EXISTS (
                SELECT 1 FROM skill_changes
                WHERE session = ${session}
                  AND state IN ('working', 'waiting', 'applying')
              )
              OR EXISTS (
                SELECT 1 FROM shepherd_fixes AS fix
                JOIN shepherd_prs AS pr ON pr.id = fix.pr
                WHERE pr.fork = ${session} AND ${held}
              )
              OR EXISTS (SELECT 1 FROM schedules WHERE session = ${session})
            ) AS waiting
          `;

          if (row?.waiting === 0) resolved.add(session);
        }

        return resolved;
      },
      Effect.mapError(storeError),
    );

    const putSchedules = Effect.fn("Store.putSchedules")(
      function* (
        worker: string,
        schedules: ReadonlyArray<Domain.SessionSchedule>,
      ) {
        yield* sql`DELETE FROM schedules WHERE worker = ${worker}`;

        for (const schedule of schedules) {
          yield* sql`
            INSERT INTO schedules (id, worker, session, body)
            VALUES (
              ${schedule.id}, ${worker}, ${schedule.session},
              ${JSON.stringify(schedule)}
            )
            ON CONFLICT (id) DO UPDATE SET
              worker = excluded.worker, session = excluded.session,
              body = excluded.body
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const runSchedules = Effect.fn("Store.runSchedules")(function* (
      id: string,
    ) {
      const current = yield* run(id);
      const session = current.session?.session ?? null;

      if (session === null || current.worker === null)
        return { worker: null, session: null, schedules: [] };

      const rows = yield* sql<{ body: string }>`
        SELECT body FROM schedules WHERE session = ${session} ORDER BY id
      `.pipe(Effect.mapError(storeError));

      const schedules = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.fromJsonString(Domain.SessionSchedule)),
      )(rows.map((row) => row.body)).pipe(Effect.mapError(storeError));

      return { worker: current.worker, session, schedules };
    });

    const ruleRows = sql`
      SELECT repo AS place, routine, at FROM inbox_rules ORDER BY repo
    `.pipe(Effect.flatMap(decodePlaces));

    const ruleMap = ruleRows.pipe(
      Effect.map(
        (rules) =>
          new Map(rules.map((rule) => [rule.place, rule.routine !== 0])),
      ),
    );

    const selectEntries = Effect.fnUntraced(function* (
      statement: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    ) {
      const rows = yield* statement.pipe(Effect.flatMap(decodeEntries));

      if (rows.length === 0) return [];

      const items = yield* sql`
        SELECT entry_id, repo, sha, text, url, at FROM entry_items
        WHERE ${sql.in(
          "entry_id",
          rows.map((row) => row.id),
        )}
        ORDER BY at, repo
      `.pipe(Effect.flatMap(decodeItems));

      const byEntry = Arr.groupBy(items, (item) => item.entryId);

      const moves = yield* sql`
        SELECT key AS place, routine, at FROM entry_moves
        WHERE ${sql.in(
          "key",
          rows.map((row) => row.key),
        )}
      `.pipe(Effect.flatMap(decodePlaces));

      const moved = new Map(
        moves.map((move) => [move.place, move.routine !== 0]),
      );

      const rules = yield* ruleMap;

      return rows.map(
        ({
          key,
          routine,
          placedBy: _placedBy,
          you,
          items: _items,
          ...row
        }): Domain.Entry => {
          const entryItems = (byEntry[row.id] ?? []).map(
            ({ entryId: _entryId, ...item }) => item,
          );

          return {
            ...row,
            ...Entries.placed(
              {
                kind: row.kind,
                routine: routine !== 0,
                repos: entryItems.map((item) => item.repo),
              },
              moved.get(key),
              rules,
            ),
            you: you !== 0,
            items: entryItems,
          };
        },
      );
    });

    // A RETURNING clause only reads the table it changes, so the job of an
    // entry's run is read separately, for the inbox
    const entryColumns = sql`
      id, key, kind, title, detail, url, job, run, routine, you, count,
      first_at, last_at, read_at, session, NULL AS run_job
    `;

    // What needs you stays until it's dealt with, however long ago it came
    // up. An entry for a run whose agent left work for you gets the agent's
    // session, which can ask you in the Inbox. One for a failure a heal has
    // taken on waits, as the heal asks you itself if it must.
    const notHealing = sql`
      NOT EXISTS (
        SELECT 1 FROM runs AS healed
        WHERE healed.id = entries.run
          AND ${sql.in("healed.state", Domain.healingStates)}
      )
    `;

    const needsYou = Effect.fn("Store.needsYou")(function* () {
      return yield* selectEntries(sql`
        SELECT
          entries.id, entries.key, entries.kind, entries.title,
          entries.detail, entries.url, entries.job, entries.run,
          entries.routine, entries.you, entries.count, entries.first_at,
          entries.last_at, entries.read_at,
          coalesce(entries.session, CASE WHEN asker.id IS NOT NULL THEN
            json_object(
              'worker', asker.worker, 'session', asker.heal_session,
              'directory', asker.heal_directory, 'title', entries.title
            )
          END) AS session,
          CASE WHEN entries.session IS NULL THEN asker.id END AS ask,
          (SELECT runs.job FROM runs WHERE runs.id = entries.run) AS run_job
        FROM entries
        LEFT JOIN runs AS asker ON asker.id = entries.run
          AND entries.kind = 'needs' AND asker.attention = 1
          AND asker.heal_session IS NOT NULL
          AND asker.heal_directory IS NOT NULL
          AND asker.worker IS NOT NULL
        WHERE entries.kind = 'needs' AND entries.dismissed_at IS NULL
          AND ${notHealing}
        ORDER BY entries.last_at DESC, entries.id DESC
        LIMIT 500
      `);
    }, Effect.mapError(storeError));

    const dismiss = Effect.fn("Store.dismiss")(
      function* (id: string) {
        const now = yield* Clock.currentTimeMillis;

        const [entry] = yield* selectEntries(sql`
          UPDATE entries SET dismissed_at = ${now}, read_at = coalesce(read_at, ${now})
          WHERE id = ${id}
          RETURNING ${entryColumns}
        `).pipe(Effect.mapError(storeError));

        if (entry === undefined) return yield* new Api.EntryNotFound({ id });

        if (entry.kind !== "needs") return entry;

        // A heal's entry is shared by every heal of its job that chose the
        // same, so each of those runs is dealt with, not only the latest.
        const [row] = yield* sql<{ key: string }>`
          SELECT key FROM entries WHERE id = ${id}
        `;

        // A permission prompt only links the run its agent works for, which
        // the prompt going doesn't settle
        if (row?.key.startsWith("needs:permission:") === true) return entry;

        const heal = /^needs:heal:(.+):(\w+)$/.exec(row?.key ?? "");

        yield* sql`
          UPDATE runs SET attention = 0
          WHERE attention = 1 AND (
            id = ${entry.run}
            ${
              heal === null
                ? sql``
                : sql`OR (heal_job = ${heal[1]} AND coalesce(heal_decision, 'ask') = ${heal[2]})`
            }
          )
        `;

        return entry;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const dismissRun = Effect.fn("Store.dismissRun")(
      function* (id: string) {
        yield* run(id);

        const now = yield* Clock.currentTimeMillis;

        const [dismissed] = yield* selectRuns(sql`
          UPDATE runs SET attention = 0 WHERE id = ${id} RETURNING *
        `).pipe(Effect.mapError(storeError));

        if (dismissed === undefined)
          return yield* Effect.die(
            new Error("The dismissed run wasn't returned"),
          );

        // A heal's entry is shared by the job's heals that chose the same, so
        // it moves to the latest of them still waiting on you, and goes once
        // none is
        const latest = (column: string) => sql`
          SELECT ${sql(column)} FROM runs
          WHERE runs.attention = 1 AND 'needs:heal:' || runs.heal_job || ':' || coalesce(runs.heal_decision, 'ask') = entries.key
          ORDER BY runs.queued_at DESC LIMIT 1
        `;

        yield* sql`
          UPDATE entries
          SET run = (${latest("id")}),
            detail = coalesce((${latest("summary")}), detail)
          WHERE run = ${id} AND kind = 'needs' AND dismissed_at IS NULL
            AND EXISTS (${latest("id")})
        `;

        yield* sql`
          UPDATE entries SET dismissed_at = ${now}
          WHERE kind = 'needs' AND dismissed_at IS NULL AND run = ${id}
        `;

        // A handoff's heal you've dealt with is done
        yield* settleHandoffs(sql);

        return dismissed;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const healsNeeding = Effect.fn("Store.healsNeeding")(function* (
      job: string,
    ) {
      return yield* selectRuns(sql`
        SELECT * FROM runs
        WHERE heal_job = ${job} AND attention = 1
          AND coalesce(heal_decision, 'ask') != 'park'
        ORDER BY queued_at, id
      `);
    }, Effect.mapError(storeError));

    const settleHeals = Effect.fn("Store.settleHeals")(
      function* (job: string, ids: ReadonlyArray<string>, by?: string) {
        if (ids.length === 0) return;

        yield* sql`
          UPDATE runs
          SET attention = 0, settled_by = coalesce(settled_by, ${by ?? null})
          WHERE heal_job = ${job} AND ${sql.in("id", ids)}
        `;

        // An entry is shared by the job's heals that chose the same, so it
        // goes once none of them still needs a person.
        yield* sql`
          UPDATE entries
          SET dismissed_at = ${yield* Clock.currentTimeMillis}
          WHERE kind = 'needs' AND dismissed_at IS NULL
            AND key LIKE ${`needs:heal:${job}:%`}
            AND NOT EXISTS (
              SELECT 1 FROM runs
              WHERE heal_job = ${job} AND attention = 1
                AND 'needs:heal:' || heal_job || ':' || coalesce(heal_decision, 'ask') = entries.key
            )
        `;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", (cause) => Effect.fail(storeError(cause))),
    );

    const pruneInbox = Effect.fn("Store.pruneInbox")(function* (
      before: number,
    ) {
      const rows = yield* sql`
        DELETE FROM entries
        WHERE last_at < ${before}
          AND (read_at IS NOT NULL OR dismissed_at IS NOT NULL)
        RETURNING id
      `;

      return rows.length;
    }, Effect.mapError(storeError));

    const recordEvent = Effect.fn("Store.recordEvent")(function* (
      event: Domain.GitHubEvent,
    ) {
      const rows = yield* sql`
        INSERT INTO github_events ${sql.insert({
          delivery: event.delivery,
          event: event.event,
          action: event.action,
          repo: event.repo,
          body: JSON.stringify(event),
          at: event.at,
          receivedAt: yield* Clock.currentTimeMillis,
        })}
        ON CONFLICT (delivery) DO NOTHING
        RETURNING delivery
      `;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const forgetEvent = Effect.fn("Store.forgetEvent")(function* (
      delivery: string,
    ) {
      yield* sql`DELETE FROM github_events WHERE delivery = ${delivery}`;
    }, Effect.mapError(storeError));

    const events = Effect.fn("Store.events")(function* (since: number) {
      const rows = yield* sql<{ body: string }>`
        SELECT body FROM github_events
        WHERE received_at >= ${since}
        ORDER BY received_at DESC
      `;

      return yield* decodeEvents(rows.map((row) => row.body));
    }, Effect.mapError(storeError));

    const pruneEvents = Effect.fn("Store.pruneEvents")(function* (
      before: number,
    ) {
      const rows = yield* sql`
        DELETE FROM github_events WHERE received_at < ${before}
        RETURNING delivery
      `;

      return rows.length;
    }, Effect.mapError(storeError));

    const recordTimeline = Effect.fn("Store.recordTimeline")(
      function* (login: string, items: ReadonlyArray<Domain.TimelineItem>) {
        yield* sql`
          INSERT INTO timeline_state (id, login) VALUES (1, ${login})
          ON CONFLICT (id) DO UPDATE SET login = excluded.login
        `;

        let added = 0;

        for (const item of items) {
          const rows = yield* sql`
            INSERT INTO timeline_items ${sql.insert({
              id: item.id,
              kind: item.kind,
              action: item.action,
              repo: item.repo,
              actor: item.actor,
              at: item.at,
              title: item.title,
              url: item.url,
              groupKey: item.subject?.key ?? item.id,
              subject:
                item.subject === null ? null : JSON.stringify(item.subject),
            })}
            ON CONFLICT (id) DO NOTHING
            RETURNING id
          `;

          added += rows.length;
        }

        // Each group takes the subject its newest item came with, so a pull
        // request's title and state follow it wherever it was seen
        const subjects = new Map(
          items
            .toSorted((a, b) => a.at - b.at)
            .flatMap((item) =>
              item.subject === null
                ? []
                : [[item.subject.key, JSON.stringify(item.subject)] as const],
            ),
        );

        for (const [key, subject] of subjects)
          yield* sql`
            UPDATE timeline_items SET subject = ${subject}
            WHERE group_key = ${key}
          `;

        return added;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const knownTimeline = Effect.fn("Store.knownTimeline")(function* (
      ids: ReadonlyArray<string>,
    ) {
      if (ids.length === 0) return [];

      const rows = yield* sql<{ id: string }>`
        SELECT id FROM timeline_items WHERE ${sql.in("id", ids)}
      `;

      return rows.map((row) => row.id);
    }, Effect.mapError(storeError));

    const timeline = Effect.fn("Store.timeline")(function* (filter: {
      readonly before?: string | undefined;
      readonly kinds?: ReadonlyArray<Domain.TimelineKind> | undefined;
      readonly repos?: ReadonlyArray<string> | undefined;
      readonly who?: Domain.TimelineWho | undefined;
      readonly limit: number;
    }) {
      const [state] = yield* sql<{ login: string }>`
        SELECT login FROM timeline_state WHERE id = 1
      `;

      const login = state?.login ?? "";
      const bot = sql`actor LIKE '%[bot]'`;

      const who = (() => {
        switch (filter.who) {
          case "you":
            return [sql`actor = ${login} COLLATE NOCASE`];
          case "bots":
            return [bot];
          case "others":
            return [
              sql`(actor IS NULL OR (actor <> ${login} COLLATE NOCASE AND NOT ${bot}))`,
            ];
          case undefined:
            return [];
        }
      })();

      const conditions = [
        ...(filter.kinds === undefined || filter.kinds.length === 0
          ? []
          : [sql.in("kind", filter.kinds)]),
        ...(filter.repos === undefined || filter.repos.length === 0
          ? []
          : [sql.in("repo", filter.repos)]),
        ...who,
      ];

      const where =
        conditions.length === 0 ? sql`` : sql`WHERE ${sql.and(conditions)}`;

      const cursor =
        filter.before === undefined
          ? undefined
          : timelineCursor.read(filter.before);

      const groups = yield* decodeTimelineGroups(
        yield* sql`
          SELECT group_key, MAX(at) AS last_at, COUNT(*) AS count
          FROM timeline_items ${where}
          GROUP BY group_key
          ${
            cursor === undefined
              ? sql``
              : sql`HAVING (MAX(at), group_key) < (${cursor.lastAt}, ${cursor.key})`
          }
          ORDER BY last_at DESC, group_key DESC
          LIMIT ${filter.limit}
        `,
      );

      const last = groups.at(-1);

      if (last === undefined) return { groups: [], next: null };

      // Each group's newest items only, however many it has
      const rows = yield* decodeTimelineRows(
        yield* sql`
          SELECT id, kind, action, repo, actor, at, title, url, group_key, subject
          FROM (
            SELECT *, ROW_NUMBER() OVER (
              PARTITION BY group_key ORDER BY at DESC, id DESC
            ) AS place
            FROM timeline_items
            WHERE ${sql.and([
              ...conditions,
              sql.in(
                "group_key",
                groups.map((group) => group.groupKey),
              ),
            ])}
          )
          WHERE place <= ${itemsPerGroup}
          ORDER BY at DESC, id DESC
        `,
      );

      return {
        groups: groups.map((group): Domain.TimelineGroup => {
          const items = rows.filter((row) => row.groupKey === group.groupKey);

          return {
            key: group.groupKey,
            subject: items[0]?.subject ?? null,
            lastAt: group.lastAt,
            items: items.map((row): Domain.TimelineItem => ({
              id: row.id,
              kind: row.kind,
              action: row.action,
              repo: row.repo,
              actor: row.actor,
              at: row.at,
              title: row.title,
              url: row.url,
              subject: row.subject,
            })),
            more: group.count - items.length,
          };
        }),
        next:
          groups.length < filter.limit
            ? null
            : timelineCursor.make(last.lastAt, last.groupKey),
      };
    }, Effect.mapError(storeError));

    const pruneTimeline = Effect.fn("Store.pruneTimeline")(function* (
      before: number,
    ) {
      const rows = yield* sql`
        DELETE FROM timeline_items WHERE at < ${before}
        RETURNING id
      `;

      // A placement only matters while its group can still show
      yield* sql`DELETE FROM catch_up_placements WHERE at < ${before}`;

      return rows.length;
    }, Effect.mapError(storeError));

    const caughtUp = Effect.fn("Store.caughtUp")(function* (
      marked: Api.CaughtUp,
    ) {
      const contexts =
        marked.contexts === "both" ? ["work", "personal"] : [marked.contexts];

      for (const context of contexts)
        yield* sql`
          INSERT INTO catch_up_marks (context, at) VALUES (${context}, ${marked.at})
          ON CONFLICT (context) DO UPDATE SET at = excluded.at
        `;
    }, Effect.mapError(storeError));

    const recordCatchUpRules = Effect.fn("Store.recordCatchUpRules")(function* (
      rules: Domain.CatchUpRules,
    ) {
      yield* sql`
        INSERT INTO catch_up_rules (id, rules) VALUES (1, ${JSON.stringify(rules)})
        ON CONFLICT (id) DO UPDATE SET rules = excluded.rules
      `;
    }, Effect.mapError(storeError));

    const recordPlacements = Effect.fn("Store.recordPlacements")(
      function* (placements: ReadonlyArray<Domain.CatchUpPlacement>) {
        for (const placement of placements)
          yield* sql`
            INSERT INTO catch_up_placements ${sql.insert({
              key: placement.key,
              area: placement.area,
              keep: placement.keep ? 1 : 0,
              why: placement.why,
              subject:
                placement.subject === null
                  ? null
                  : JSON.stringify(placement.subject),
              at: placement.at,
            })}
            ON CONFLICT (key, area) DO UPDATE
            SET keep = excluded.keep, why = excluded.why,
              subject = excluded.subject, at = excluded.at
          `;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const readPlacements = Effect.fnUntraced(function* () {
      const rows = yield* decodePlacements(
        yield* sql`SELECT key, area, keep, why, subject, at FROM catch_up_placements`,
      );

      return rows.map(({ keep, ...placement }): Domain.CatchUpPlacement => ({
        ...placement,
        keep: keep !== 0,
      }));
    });

    const placements = Effect.fn("Store.placements")(
      () => readPlacements(),
      Effect.mapError(storeError),
    );

    const recordConsumers = Effect.fn("Store.recordConsumers")(
      function* (found: Api.RepoConsumers) {
        const at = yield* Clock.currentTimeMillis;

        yield* sql`DELETE FROM repo_consumers WHERE repo = ${found.repo}`;

        for (const consumer of new Set(found.consumers))
          yield* sql`
            INSERT OR IGNORE INTO repo_consumers ${sql.insert({
              repo: found.repo,
              consumer,
              seenAt: at,
            })}
          `;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    /**
     * The Catch up page. Each context starts at `from` when given, or else
     * at its mark, or a week back before its first.
     */
    const catchUp = Effect.fn("Store.catchUp")(function* (
      picked: number | undefined,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const week = now - Api.catchUpFirstDays * 86_400_000;

      const marks = yield* decodeMarks(
        yield* sql`SELECT context, at FROM catch_up_marks`,
      );

      const markOf = (context: Domain.CatchUpContext) =>
        marks.find((mark) => mark.context === context)?.at ?? null;

      const kept = { work: markOf("work"), personal: markOf("personal") };

      const from = {
        work: picked ?? kept.work ?? week,
        personal: picked ?? kept.personal ?? week,
      };

      const earliest = Math.min(from.work, from.personal);

      const [rulesRow] = yield* decodeRules(
        yield* sql`SELECT rules FROM catch_up_rules WHERE id = 1`,
      );

      const [state] = yield* sql<{ login: string }>`
        SELECT login FROM timeline_state WHERE id = 1
      `;

      // Others' items only: yours are what you already know about
      const rows = yield* decodeTimelineRows(
        yield* sql`
          SELECT id, kind, action, repo, actor, at, title, url, group_key, subject
          FROM timeline_items
          WHERE at >= ${earliest}
            AND (actor IS NULL OR actor <> ${state?.login ?? ""} COLLATE NOCASE)
          ORDER BY at DESC, id DESC
          LIMIT ${maxCatchUpItems}
        `,
      );

      const byGroup = new Map<string, Array<(typeof rows)[number]>>();

      for (const row of rows)
        byGroup.set(row.groupKey, [...(byGroup.get(row.groupKey) ?? []), row]);

      const groups = [...byGroup].map(([key, items]): Domain.TimelineGroup => ({
        key,
        subject: items[0]?.subject ?? null,
        lastAt: items[0]?.at ?? 0,
        items: items.map((row): Domain.TimelineItem => ({
          id: row.id,
          kind: row.kind,
          action: row.action,
          repo: row.repo,
          actor: row.actor,
          at: row.at,
          title: row.title,
          url: row.url,
          subject: row.subject,
        })),
        more: 0,
      }));

      const placed = yield* readPlacements();

      const consumers = yield* sql<{ repo: string; consumer: string }>`
        SELECT repo, consumer FROM repo_consumers
      `;

      const tracked = yield* sql<{ repo: string }>`SELECT repo FROM repos`;

      const failed = yield* decodeFailed(
        yield* sql`
          SELECT r.id, r.job, r.scope_repo AS repo, r.release_repo,
            r.release_tag, r.error, r.queued_at AS at,
            (SELECT group_concat(h.heal_target) FROM runs h WHERE h.heal_of = r.id)
              AS targets
          FROM runs r
          WHERE ${sql.in("r.state", Domain.failedStates)}
            AND r.settled_by IS NULL AND r.heal_of IS NULL
            AND r.queued_at >= ${earliest}
        `,
      );

      const changed = yield* decodeChanged(
        yield* sql`
          SELECT id, changes FROM runs
          WHERE queued_at >= ${earliest} AND changes != '[]'
            AND job <> ${Catalogue.watch.id}
        `,
      );

      const [waiting] = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM runs
        WHERE job = ${Catalogue.catchUp.id} AND state IN ('queued', 'running')
      `;

      return CatchUp.catchUpPage({
        now,
        marks: kept,
        from,
        rules: rulesRow?.rules ?? null,
        groups,
        login: state?.login ?? "",
        placements: placed,
        consumers,
        tracked: tracked.map((row) => row.repo),
        // One entry a run, with the repositories it worked on or heals
        failed: failed.map((run) => ({
          id: run.id,
          job: run.job,
          repos:
            run.repo === null
              ? [
                  ...new Set(
                    (run.targets ?? "")
                      .split(",")
                      .filter((each) => each.includes("/")),
                  ),
                ]
              : [run.repo],
          release:
            run.releaseRepo === null || run.releaseTag === null
              ? null
              : `${run.releaseRepo}@${run.releaseTag}`,
          error: run.error,
          at: run.at,
        })),
        changes: changed.flatMap((run) =>
          run.changes.map((change) => ({
            repo: change.repo,
            run: run.id,
            at: change.at,
          })),
        ),
        attention: yield* attention(),
        ciJob: Catalogue.ci.id,
        sorting: (waiting?.count ?? 0) > 0,
      });
    }, Effect.mapError(storeError));

    const recordRegressionDecision = Effect.fn(
      "Store.recordRegressionDecision",
    )(function* (id: string, worker: string, decision: Api.RegressionDecision) {
      yield* claimed(id, worker);

      yield* sql`
        INSERT INTO regression_decisions ${sql.insert({
          runId: id,
          package: decision.package,
          fromVersion: decision.from,
          toVersion: decision.to,
          model: decision.model,
          probability: decision.probability,
          verdict: decision.verdict,
          at: yield* Clock.currentTimeMillis,
        })}
      `.pipe(Effect.mapError(storeError));
    });

    const regressionDecisions = Effect.fn("Store.regressionDecisions")(
      function* (since: number, model: string) {
        const rows = yield* sql<{ count: number }>`
          SELECT count(*) AS count FROM regression_decisions
          WHERE model = ${model} AND at >= ${since}
        `;

        return rows[0]?.count ?? 0;
      },
      Effect.mapError(storeError),
    );

    const regressionDecided = Effect.fn("Store.regressionDecided")(
      function* (query: {
        readonly package: string;
        readonly from: string;
        readonly to: string;
        readonly model: string;
        readonly since: number;
      }) {
        const rows = yield* sql<{ probability: number }>`
          SELECT probability FROM regression_decisions
          WHERE package = ${query.package}
            AND from_version = ${query.from}
            AND to_version = ${query.to}
            AND model = ${query.model}
            AND at >= ${query.since}
          ORDER BY at DESC LIMIT 1
        `;

        return Option.fromNullishOr(rows[0]?.probability);
      },
      Effect.mapError(storeError),
    );

    const pruneRegressionDecisions = Effect.fn(
      "Store.pruneRegressionDecisions",
    )(function* (before: number) {
      const rows = yield* sql`
        DELETE FROM regression_decisions WHERE at < ${before}
        RETURNING id
      `;

      return rows.length;
    }, Effect.mapError(storeError));

    const selectRepos = (
      statement: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    ) => statement.pipe(Effect.flatMap(decodeRepos));

    const repoColumns = sql.literal(
      "repo, jobs, added_at, title, name, named_by",
    );

    const repos = Effect.fn("Store.repos")(function* () {
      return yield* selectRepos(sql`
        SELECT ${repoColumns} FROM repos ORDER BY repo COLLATE NOCASE
      `);
    }, Effect.mapError(storeError));

    const viewerLogin = Effect.fn("Store.viewerLogin")(function* () {
      const [state] = yield* sql<{ login: string }>`
        SELECT login FROM timeline_state WHERE id = 1
      `;

      return state?.login ?? "";
    }, Effect.mapError(storeError));

    const track = Effect.fn("Store.track")(function* (
      repo: string,
      jobs: ReadonlyArray<string>,
    ) {
      const [tracked] = yield* selectRepos(sql`
        INSERT INTO repos ${sql.insert({
          repo,
          jobs: JSON.stringify(jobs),
          addedAt: yield* Clock.currentTimeMillis,
        })}
        ON CONFLICT (repo) DO UPDATE
        SET repo = excluded.repo, jobs = excluded.jobs
        RETURNING ${repoColumns}
      `);

      if (tracked === undefined) {
        return yield* Effect.die(new Error("The tracked repo wasn't returned"));
      }

      return tracked;
    }, Effect.mapError(storeError));

    const untrack = Effect.fn("Store.untrack")(function* (repo: string) {
      const rows =
        yield* sql`DELETE FROM repos WHERE repo = ${repo} RETURNING repo`;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const setTitles = Effect.fn("Store.setTitles")(
      function* (titles: ReadonlyArray<Api.RepoTitle>) {
        for (const { repo, title } of titles) {
          yield* sql`UPDATE repos SET title = ${title} WHERE repo = ${repo}`;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const setNames = Effect.fn("Store.setNames")(
      function* (names: ReadonlyArray<Api.RepoLabel>) {
        for (const { repo, name } of names) {
          yield* sql`
            UPDATE repos SET name = ${name}, named_by = 'worker'
            WHERE repo = ${repo} AND (named_by IS NULL OR named_by = 'worker')
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

    const rename = Effect.fn("Store.rename")(function* (
      repo: string,
      name: string | null,
    ) {
      const [renamed] = yield* selectRepos(sql`
        UPDATE repos SET name = ${name}, named_by = ${name === null ? null : "you"}
        WHERE repo = ${repo}
        RETURNING ${repoColumns}
      `);

      return Option.fromUndefinedOr(renamed);
    }, Effect.mapError(storeError));

    const addToken = Effect.fn("Store.addToken")(function* (
      scope: Api.TokenScope,
      name: string,
      tokenHash: string,
    ) {
      const rows = yield* sql`
          INSERT INTO tokens ${sql.insert({
            scope,
            name,
            tokenHash,
            createdAt: yield* Clock.currentTimeMillis,
          })}
          ON CONFLICT DO NOTHING
          RETURNING name
        `;

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const tokenName = Effect.fn("Store.tokenName")(function* (
      scope: Api.TokenScope,
      tokenHash: string,
    ) {
      const rows = yield* sql<{ name: string }>`
          SELECT name FROM tokens
          WHERE scope = ${scope} AND token_hash = ${tokenHash}
        `;

      return Option.fromNullishOr(rows[0]?.name);
    }, Effect.mapError(storeError));

    const tokens = Effect.fn("Store.tokens")(function* (scope: Api.TokenScope) {
      return yield* sql`
          SELECT name, created_at FROM tokens
          WHERE scope = ${scope} ORDER BY created_at
        `.pipe(Effect.flatMap(decodeTokens));
    }, Effect.mapError(storeError));

    const removeToken = Effect.fn("Store.removeToken")(function* (
      scope: Api.TokenScope,
      name: string,
    ) {
      const rows = yield* sql`
          DELETE FROM tokens WHERE scope = ${scope} AND name = ${name}
          RETURNING name
        `;

      if (scope === "admin" && rows.length > 0) {
        yield* sql`DELETE FROM push_subscriptions WHERE token_name = ${name}`;
      }

      return rows.length > 0;
    }, Effect.mapError(storeError));

    const pushVapid = Effect.fn("Store.pushVapid")(function* () {
      const rows = yield* sql`
        SELECT public_key, private_key FROM push_vapid WHERE id = 1
      `.pipe(Effect.flatMap(decodeVapidRows));

      const row = rows[0];

      return row === undefined
        ? Option.none<VapidKeys>()
        : Option.some<VapidKeys>({
            publicKey: row.publicKey,
            privateKey: row.privateKey,
          });
    }, Effect.mapError(storeError));

    const setPushVapid = Effect.fn("Store.setPushVapid")(function* (
      keys: VapidKeys,
    ) {
      const now = yield* Clock.currentTimeMillis;

      yield* sql`
        INSERT OR IGNORE INTO push_vapid (id, public_key, private_key, created_at)
        VALUES (1, ${keys.publicKey}, ${keys.privateKey}, ${now})
      `;

      const rows = yield* sql`
        SELECT public_key, private_key FROM push_vapid WHERE id = 1
      `.pipe(Effect.flatMap(decodeVapidRows));

      const row = rows[0];

      return row === undefined
        ? keys
        : { publicKey: row.publicKey, privateKey: row.privateKey };
    }, Effect.mapError(storeError));

    const pushSeen = Effect.fn("Store.pushSeen")(function* () {
      const rows = yield* sql<{ value: string }>`
        SELECT value FROM push_seen WHERE id = 1
      `;

      return Option.fromNullishOr(rows[0]?.value);
    }, Effect.mapError(storeError));

    const setPushSeen = Effect.fn("Store.setPushSeen")(function* (
      value: string,
    ) {
      yield* sql`
        INSERT INTO push_seen ${sql.insert({ id: 1, value })}
        ON CONFLICT (id) DO UPDATE SET value = excluded.value
      `;
    }, Effect.mapError(storeError));

    const upsertPushSubscription = Effect.fn("Store.upsertPushSubscription")(
      function* (
        subscription: {
          readonly endpoint: string;
          readonly keys: { readonly p256dh: string; readonly auth: string };
          readonly client: {
            readonly id: string;
            readonly name: string;
            readonly platform: "web" | "android";
          };
        },
        tokenName: string | null,
      ) {
        const now = yield* Clock.currentTimeMillis;

        yield* sql`
          DELETE FROM push_subscriptions
          WHERE endpoint = ${subscription.endpoint}
            AND client_id != ${subscription.client.id}
        `;
        yield* sql`
          INSERT INTO push_subscriptions (
            client_id, endpoint, p256dh, auth, client_name, platform,
            token_name, created_at, updated_at
          )
          VALUES (
            ${subscription.client.id},
            ${subscription.endpoint},
            ${subscription.keys.p256dh},
            ${subscription.keys.auth},
            ${subscription.client.name},
            ${subscription.client.platform},
            ${tokenName},
            ${now},
            ${now}
          )
          ON CONFLICT(client_id) DO UPDATE SET
            endpoint = excluded.endpoint,
            p256dh = excluded.p256dh,
            auth = excluded.auth,
            client_name = excluded.client_name,
            platform = excluded.platform,
            token_name = excluded.token_name,
            updated_at = excluded.updated_at
        `;
      },
      Effect.mapError(storeError),
    );

    const deletePushSubscription = Effect.fn("Store.deletePushSubscription")(
      function* (endpoint: string) {
        yield* sql`
          DELETE FROM push_subscriptions WHERE endpoint = ${endpoint}
        `;
      },
      Effect.mapError(storeError),
    );

    const pushSubscriptions = Effect.fn("Store.pushSubscriptions")(
      function* () {
        const rows = yield* sql`
        SELECT
          client_id, endpoint, p256dh, auth, client_name, platform,
          token_name, created_at, updated_at
        FROM push_subscriptions
        ORDER BY created_at
      `.pipe(Effect.flatMap(decodePushSubscriptionRows));

        return rows.map((row): StoredPushSubscription => ({
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
          client: {
            id: row.clientId,
            name: row.clientName,
            platform: row.platform,
          },
          tokenName: row.tokenName,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }));
      },
      Effect.mapError(storeError),
    );

    const notificationSettings = Effect.fn("Store.notificationSettings")(
      function* () {
        const rows = yield* sql<{ clientId: string; value: string }>`
          SELECT client_id, value FROM push_settings
        `;

        return new Map(
          rows.map((row) => [
            row.clientId,
            Domain.decodeNotificationSettings(row.value),
          ]),
        );
      },
      Effect.mapError(storeError),
    );

    const notificationSettingsOf = Effect.fn("Store.notificationSettingsOf")(
      function* (client: string) {
        const rows = yield* sql<{ value: string }>`
          SELECT value FROM push_settings WHERE client_id = ${client}
        `;

        return Domain.decodeNotificationSettings(rows[0]?.value);
      },
      Effect.mapError(storeError),
    );

    const putNotificationSettings = Effect.fn("Store.putNotificationSettings")(
      function* (client: string, settings: Domain.NotificationSettings) {
        yield* sql`
          INSERT INTO push_settings ${sql.insert({
            clientId: client,
            value: JSON.stringify(settings),
          })}
          ON CONFLICT (client_id) DO UPDATE SET value = excluded.value
        `;

        return settings;
      },
      Effect.mapError(storeError),
    );

    const copyTo = Effect.fn("Store.copyTo")(function* (path: string) {
      yield* sql`VACUUM INTO ${path}`;
    }, Effect.mapError(storeError));

    // The inbox's What changed is gone, so only what needs you is kept. A
    // cleanup rather than a migration, so it can't come before one in flight.
    yield* Effect.gen(function* () {
      const dropped = yield* sql`
        DELETE FROM entries WHERE kind != 'needs' RETURNING id
      `;

      yield* sql`
        DELETE FROM entry_items
        WHERE entry_id NOT IN (SELECT id FROM entries)
      `;
      yield* sql`DELETE FROM entry_moves`;
      yield* sql`DELETE FROM inbox_rules`;

      if (dropped.length > 0) {
        yield* Effect.logInfo(
          `Dropped ${dropped.length} inbox entries of what changed`,
        );
      }
    }).pipe(sql.withTransaction, Effect.catchCause(Effect.logError));

    // A change goes out once its write has succeeded, so whoever hears of it
    // reads what was written. A reader that falls behind loses the oldest.
    const changes = yield* PubSub.sliding<Domain.StateChange>(1024);

    const announce =
      <Args extends ReadonlyArray<unknown>, A, E>(
        touched: (write: {
          readonly args: NoInfer<Args>;
          readonly result: NoInfer<A>;
        }) => ReadonlyArray<Domain.StateChange>,
        write: (...args: Args) => Effect.Effect<A, E>,
      ) =>
      (...args: Args) =>
        write(...args).pipe(
          Effect.tap((result) =>
            PubSub.publishAll(changes, touched({ args, result })),
          ),
        );

    const touches =
      (...topics: ReadonlyArray<Domain.Topic>) =>
      (): ReadonlyArray<Domain.StateChange> =>
        topics.map((topic) => ({ topic }));

    // A change to one run, which a worker waiting on its cancel listens for
    const touchesRun =
      (...topics: ReadonlyArray<Domain.Topic>) =>
      ({
        args: [run],
      }: {
        readonly args: readonly [string, ...Array<unknown>];
      }): ReadonlyArray<Domain.StateChange> =>
        topics.map((topic) => ({ topic, run }));

    // What runs every minute or so only counts when it moved something
    const touchesIf =
      <A>(moved: (result: A) => boolean, topic: Domain.Topic) =>
      ({ result }: { readonly result: A }): ReadonlyArray<Domain.StateChange> =>
        moved(result) ? [{ topic }] : [];

    return Store.of({
      queueRun: announce(touches("runs"), queueRun),
      queueBatch: announce(touches("runs"), queueBatch),
      batchRuns,
      latestBatches,
      runs,
      run,
      latestRuns,
      machineRuns,
      machineStreak,
      lastScheduled,
      claim: announce(
        touchesIf(
          (taken: Option.Option<Domain.Run>) => Option.isSome(taken),
          "runs",
        ),
        claim,
      ),
      heartbeat,
      appendLog: announce(touchesRun("log"), appendLog),
      finish: announce(touchesRun("runs", "log", "inbox"), finish),
      updateHeal: announce(touchesRun("runs"), updateHeal),
      shareSession: announce(touchesRun("runs"), shareSession),
      session,
      report: announce(touchesRun("runs", "inbox"), report),
      activity,
      healsSince,
      heals,
      leftForYou,
      earlierHeals,
      park: announce(touches("runs"), park),
      unpark: announce(touches("runs"), unpark),
      parked,
      wait: announce(touches("runs"), wait),
      stopWaiting: announce(touches("runs"), stopWaiting),
      waiting,
      pause: announce(touches("runs"), pause),
      resume: announce(touches("runs"), resume),
      paused,
      hold,
      takeHeld,
      setAgents: announce(
        ({ result: { changed, dropped } }) => [
          ...(changed ? [{ topic: "workers" as const }] : []),
          ...(dropped > 0 ? [{ topic: "runs" as const }] : []),
        ],
        setAgents,
      ),
      agents,
      putSkillChange: announce(
        touches("skills", "runs", "inbox"),
        putSkillChange,
      ),
      skillChange,
      skillChanges,
      setSkillChangeState: announce(
        touches("skills", "runs", "inbox"),
        setSkillChangeState,
      ),
      queueAssist: announce(touches("runs"), queueAssist),
      putAssistDraft,
      assistDraft,
      waitingAssistDrafts,
      endedAssistDrafts,
      assistMedia,
      setAssistDraft,
      putSkills: announce(touches("skills"), putSkills),
      skillsPage,
      putRelease: announce(touches("releases"), putRelease),
      releasesPage,
      release,
      reviewRelease: announce(touches("releases"), reviewRelease),
      putTheme: announce(touches("theme"), putTheme),
      theme,
      chatSettings,
      putChatSettings: announce(touches("settings"), putChatSettings),
      recordAttention: announce(touches("attention"), recordAttention),
      attention,
      attentionDetail,
      putAttentionDetail: announce(
        touches("attention-detail"),
        putAttentionDetail,
      ),
      looked: announce(touches("attention"), looked),
      hideAttention: announce(touches("attention"), hideAttention),
      markAttentionRead: announce(touches("attention"), markAttentionRead),
      commentAttention: announce(touches("attention"), commentAttention),
      notes,
      addNote: announce(touches("inbox", "attention"), addNote),
      editNote: announce(touches("inbox", "attention"), editNote),
      removeNote: announce(touches("inbox", "attention"), removeNote),
      staleNote: announce(touches("inbox", "attention"), staleNote),
      tasks,
      task,
      addTask: announce(touches("tasks"), addTask),
      editTask: announce(touches("tasks"), editTask),
      linkTask: announce(touches("tasks"), linkTask),
      unlinkTask: announce(touches("tasks"), unlinkTask),
      takeTask: announce(touches("tasks"), takeTask),
      removeTask: announce(touches("tasks"), removeTask),
      inboxPairings,
      saveInboxPairing,
      removeInboxPairing,
      addWikiEntry,
      addWikiEntries,
      wikiEntries,
      claimWikiEntries,
      wikiEntriesWaiting,
      settleWikiEntries,
      putWikiPages,
      wikiPages,
      searchWiki,
      sourceStates,
      recordSourceChecks,
      pendFullReviews,
      queueSourceReviews,
      settleSourceReview,
      putProposals: announce(touches("inbox"), putProposals),
      proposals,
      proposal,
      updateProposal: announce(touches("inbox"), updateProposal),
      proposalsAsking,
      takeProposal,
      proposalAsked,
      recordContext: announce(touches("attention"), recordContext),
      cancel: announce(touchesRun("runs"), cancel),
      settleRemovedJobs: announce(
        ({ result }: { readonly result: ReadonlyArray<string> }) =>
          result.length === 0
            ? []
            : [{ topic: "runs" as const }, { topic: "inbox" as const }],
        settleRemovedJobs,
      ),
      log,
      logTail,
      claimed,
      prune: announce(
        touchesIf((pruned: number) => pruned > 0, "runs"),
        prune,
      ),
      requeue: announce(touchesRun("runs"), requeue),
      failLost: announce(
        touchesIf(
          ({
            requeued,
            failed,
          }: {
            readonly requeued: ReadonlyArray<unknown>;
            readonly failed: ReadonlyArray<unknown>;
          }) => requeued.length + failed.length > 0,
          "runs",
        ),
        failLost,
      ),
      recordReleases: announce(
        touchesIf(
          (changed: ReadonlyArray<Domain.Release>) => changed.length > 0,
          "inbox",
        ),
        recordReleases,
      ),
      needsYou,
      dismiss: announce(touches("inbox"), dismiss),
      dismissRun: announce(touchesRun("runs", "inbox"), dismissRun),
      healsNeeding,
      settleHeals: announce(
        ({ args: [, ids] }) =>
          ids.length === 0 ? [] : [{ topic: "runs" }, { topic: "inbox" }],
        settleHeals,
      ),
      activeHeals,
      joinHeal: announce(touchesRun("runs"), joinHeal),
      moveFailed: announce(touchesRun("runs"), moveFailed),
      retried: announce(touches("runs"), retried),
      settleRuns: announce(
        ({ args: [ids] }) => (ids.length === 0 ? [] : [{ topic: "runs" }]),
        settleRuns,
      ),
      needs: announce(touches("inbox"), needs),
      settle: announce(touches("inbox"), settle),
      putPrompts: announce(touches("inbox"), putPrompts),
      putCheckIns: announce(touches("inbox", "tasks"), putCheckIns),
      checkIns,
      // A move changes the sessions each machine has, which the dashboard
      // fetches again on `workers`
      putSessionMove: announce(touches("workers"), putSessionMove),
      sessionMoves,
      workerSessions,
      resolvedJobSessions,
      putSchedules: announce(touches("schedules"), putSchedules),
      runSchedules,
      pruneInbox: announce(
        touchesIf((pruned: number) => pruned > 0, "inbox"),
        pruneInbox,
      ),
      recordEvent,
      forgetEvent,
      events,
      pruneEvents,
      recordTimeline: announce(
        touchesIf((added: number) => added > 0, "timeline"),
        recordTimeline,
      ),
      knownTimeline,
      timeline,
      pruneTimeline: announce(
        touchesIf((pruned: number) => pruned > 0, "timeline"),
        pruneTimeline,
      ),
      caughtUp: announce(touches("catch-up"), caughtUp),
      recordCatchUpRules: announce(touches("catch-up"), recordCatchUpRules),
      recordPlacements: announce(touches("catch-up"), recordPlacements),
      placements,
      recordConsumers: announce(touches("catch-up"), recordConsumers),
      catchUp,
      recordRegressionDecision,
      regressionDecisions,
      regressionDecided,
      pruneRegressionDecisions,
      repos,
      viewerLogin,
      track: announce(touches("inbox"), track),
      untrack: announce(touches("inbox"), untrack),
      setTitles: announce(touches("inbox"), setTitles),
      setNames: announce(touches("inbox"), setNames),
      rename: announce(touches("inbox"), rename),
      addToken,
      tokenName,
      tokens,
      removeToken,
      pushVapid,
      setPushVapid,
      pushSeen,
      setPushSeen,
      upsertPushSubscription,
      deletePushSubscription,
      pushSubscriptions,
      notificationSettings,
      notificationSettingsOf,
      putNotificationSettings,
      copyTo,
      shepherd: yield* Shepherd.make.pipe(
        Effect.map((shepherd) => {
          const shepherdTouched = touches("shepherd");

          return {
            ...shepherd,
            add: announce(shepherdTouched, shepherd.add),
            remove: announce(shepherdTouched, shepherd.remove),
            level: announce(shepherdTouched, shepherd.level),
            stop: announce(shepherdTouched, shepherd.stop),
            resume: announce(shepherdTouched, shepherd.resume),
            setRepo: announce(shepherdTouched, shepherd.setRepo),
            report: announce(shepherdTouched, shepherd.report),
            onEvent: announce(
              ({ result }) =>
                result.stale + result.joined + result.ended > 0
                  ? [{ topic: "shepherd" }]
                  : [],
              shepherd.onEvent,
            ),
            claim: announce(
              touchesIf(
                (taken: Option.Option<Api.ShepherdClaim>) =>
                  Option.isSome(taken),
                "shepherd",
              ),
              shepherd.claim,
            ),
            finish: announce(shepherdTouched, shepherd.finish),
            reported: announce(shepherdTouched, shepherd.reported),
            answer: announce(shepherdTouched, shepherd.answer),
            settle: announce(shepherdTouched, shepherd.settle),
            hours: announce(shepherdTouched, shepherd.hours),
            setRepoHours: announce(shepherdTouched, shepherd.setRepoHours),
            pause: announce(shepherdTouched, shepherd.pause),
          } satisfies Shepherd.ShepherdStore;
        }),
      ),
      reports: yield* ReportsStore.make.pipe(
        Effect.map((reports) => {
          const reportsTouched = touches("reports");

          return {
            ...reports,
            create: announce(reportsTouched, reports.create),
            update: announce(reportsTouched, reports.update),
            remove: announce(reportsTouched, reports.remove),
            putEntry: announce(reportsTouched, reports.putEntry),
          } satisfies ReportsStore.ReportsStore;
        }),
      ),
      announce: (change) => PubSub.publish(changes, change).pipe(Effect.asVoid),
      changes: Stream.fromPubSub(changes),
      subscribe: PubSub.subscribe(changes),
    });
  });

  /** A store in the given SQLite database file, migrated before use. */
  static readonly layerFile = (filename: string) =>
    Layer.effect(Store, Store.make).pipe(
      Layer.provide(SqliteMigrator.layer({ loader: migrations })),
      Layer.provide(
        SqliteClient.layer({
          filename,
          transformQueryNames: String.camelToSnake,
          transformResultNames: String.snakeToCamel,
        }),
      ),
      Layer.provide(SecureRandom.layerWebCrypto),
    );

  /**
   * The store at `$UPKEEP_SERVER_DB`, or `server.db` in
   * `$XDG_STATE_HOME/upkeep`, creating its directory when needed.
   */
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = yield* storeFile;

      yield* fs.makeDirectory(path.dirname(filename), { recursive: true });

      return Store.layerFile(filename);
    }),
  );
}

/** Where the store is: `$UPKEEP_SERVER_DB`, or `server.db` in `$XDG_STATE_HOME/upkeep`. */
export const storeFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  return yield* Config.String("UPKEEP_SERVER_DB").pipe(
    Config.withDefault(path.join(stateHome, "upkeep", "server.db")),
  );
});
