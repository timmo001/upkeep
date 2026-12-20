/**
 * A Tear model of the import over the real services' layers and tables in
 * memory: a legacy store (a file, opened read-only) made from the trial's
 * seed with every table the plan knows, rows on both sides of each rule's
 * edge and secrets in the three secret tables and in the text of rows that
 * become Log, Held and Work. The model imports it, stops part way and
 * imports again, in any order, on a test clock set before the services build.
 *
 * It checks that a finished import balances its ledger; that a rerun, with or
 * without an interrupted run before it, changes nothing in the new store (the
 * same content hash); that the new store holds what the legacy rules say it
 * should (counts per table, from the legacy rows themselves, with routine Log
 * rows past the Log's seven days pruned once their day is rolled up), queues
 * no run, writes no note of its own to the Log, marks the old watcher's
 * handled replies handled and lands a Grok Build definition and every report
 * Automations takes; that every imported row, in every table it lands in,
 * keeps its legacy time; that every row the ledger counts as exported is a
 * line of the export; that no secret reaches the new store (the push keys
 * aside, which the Notifier keeps) or any file of the export; and that the
 * legacy file never changes.
 */
import { BunServices } from "@effect/platform-bun";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  assert,
  expect,
  host,
  test,
  choice,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Work } from "@upkeep/api/work/Service";
import {
  DateTime,
  Effect,
  Exit,
  FileSystem,
  ManagedRuntime,
  Predicate,
  Random,
  Ref,
  Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import { ServerConfig } from "@upkeep/server/store/Config";
import { encodeValue, grepExport } from "./export.ts";
import { run } from "./Import.ts";
import type { LedgerLine } from "./ledger.ts";
import { openLegacy, type Raw } from "./legacy.ts";
import { contentHash as manifestContentHash, tablesOf } from "./manifest.ts";
import { Overlay } from "./overlay.ts";
import { runKind } from "./plan.ts";
import { layer, start } from "./testing.ts";

const day = 24 * 60 * 60 * 1000;

/** How many days the Log keeps routine rows before its prune. */
const rawDays = 7;

const decodeOverlay = Schema.decodeUnknownSync(Overlay);

const overlay = decodeOverlay({
  coordinators: { upkeep: { repos: ["owner/alpha"] } },
  machines: [
    {
      id: "machine-a",
      packagesRepo: "owner/packages",
      publishWorkflow: "Publish packages",
    },
    { id: "machine-b" },
  ],
  handledReplies: ["reply-1"],
});

/** A Grok Build definition, as the switch lands its imports: switched off, naming its source. */
const grokBuild = {
  path: "automations/grok-weekly-digest.md",
  text: `---
id: grok-weekly-digest
title: Weekly digest
description: A digest Grok Build made
coordinator: general
enabled: false
source: grok-build
when: any-time
coalesce: none
triggers:
  - schedule:
      cron: 0 9 * * 1
  - by-hand: {}
steps:
  - noop: {}
  - agent:
      role: researcher
      prompt: section:digest
      output: report
      timeBox: 30
---

## Prompt: digest

Write the week's digest.
`,
};

const repos = ["owner/alpha", "owner/beta", "org/gamma"] as const;

const jobs = ["releases", "deps", "ci", "wiki-check", "bump"] as const;

const runStates = [
  "queued",
  "running",
  "healing",
  "failed",
  "needs-you",
  "healed",
  "ok",
  "up-to-date",
  "skipped",
] as const;

const ddl = [
  "CREATE TABLE runs (id TEXT PRIMARY KEY, job TEXT, trigger TEXT, release_repo TEXT, state TEXT, queued_at INTEGER, started_at INTEGER, finished_at INTEGER, error TEXT, summary TEXT, attention INTEGER, scope_repo TEXT)",
  "CREATE TABLE log_lines (run_id TEXT, seq INTEGER, at INTEGER, level TEXT, message TEXT, PRIMARY KEY (run_id, seq))",
  "CREATE TABLE github_events (delivery TEXT PRIMARY KEY, event TEXT, action TEXT, repo TEXT, body TEXT, at INTEGER, received_at INTEGER)",
  "CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, state TEXT, summary TEXT, links TEXT, created_at INTEGER, updated_at INTEGER, ended_at INTEGER)",
  "CREATE TABLE entries (id TEXT PRIMARY KEY, key TEXT, kind TEXT, title TEXT, detail TEXT, url TEXT, job TEXT, run TEXT, first_at INTEGER, last_at INTEGER, dismissed_at INTEGER)",
  "CREATE TABLE skill_changes (id TEXT PRIMARY KEY, repo TEXT, title TEXT, reason TEXT, state TEXT, at INTEGER)",
  "CREATE TABLE wiki_entries (id TEXT PRIMARY KEY, about TEXT, text TEXT, repos TEXT, state TEXT, note TEXT, at INTEGER)",
  "CREATE TABLE notes (id TEXT PRIMARY KEY, scope TEXT, text TEXT, created_at INTEGER, expires_at INTEGER, stale_at INTEGER)",
  "CREATE TABLE release_reviews (repo TEXT PRIMARY KEY, scan TEXT, decisions TEXT, at INTEGER)",
  "CREATE TABLE releases (repo TEXT PRIMARY KEY, tag TEXT, url TEXT, seen_at INTEGER)",
  "CREATE TABLE source_state (repo TEXT, source TEXT, link TEXT, seen TEXT, checked_at INTEGER, changed_at INTEGER, PRIMARY KEY (repo, source, link))",
  "CREATE TABLE repo_consumers (repo TEXT, consumer TEXT, seen_at INTEGER, PRIMARY KEY (repo, consumer))",
  "CREATE TABLE shepherd_prs (id TEXT PRIMARY KEY, repo TEXT, number INTEGER, override TEXT, hours TEXT, state TEXT, stopped TEXT, added_at INTEGER)",
  "CREATE TABLE shepherd_events (id TEXT PRIMARY KEY, pr TEXT, key TEXT, kind TEXT, title TEXT, url TEXT, author TEXT, trusted INTEGER, at INTEGER, run TEXT)",
  "CREATE TABLE shepherd_fixes (run TEXT, pr TEXT, state TEXT, outcome TEXT, summary TEXT, pushed INTEGER, settled TEXT, at INTEGER, PRIMARY KEY (run, pr))",
  "CREATE TABLE heal_sessions (run_id TEXT PRIMARY KEY, session TEXT, repo TEXT, export TEXT, at INTEGER)",
  "CREATE TABLE shepherd_sessions (pr TEXT PRIMARY KEY, session TEXT, export TEXT, at INTEGER)",
  "CREATE TABLE push_subscriptions (client_id TEXT PRIMARY KEY, endpoint TEXT, p256dh TEXT, auth TEXT, client_name TEXT)",
  "CREATE TABLE report_definitions (id TEXT PRIMARY KEY, body TEXT)",
  "CREATE TABLE tokens (id TEXT PRIMARY KEY, name TEXT, token_hash TEXT)",
  "CREATE TABLE inbox_pairings (id TEXT PRIMARY KEY, token TEXT)",
  "CREATE TABLE push_vapid (id INTEGER PRIMARY KEY, public_key TEXT, private_key TEXT)",
  "CREATE TABLE catch_up_marks (id TEXT PRIMARY KEY, text TEXT)",
  "CREATE TABLE mystery (id TEXT PRIMARY KEY, text TEXT)",
  "CREATE TABLE parked (id TEXT PRIMARY KEY)",
] as const;

type Cell = string | number | null;

type Row = Record<string, Cell>;

const insert = (db: Database, table: string, rows: ReadonlyArray<Row>) => {
  for (const row of rows) {
    const columns = Object.keys(row);

    db.query(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ).run(...Object.values(row));
  }
};

/** Everything a table gets, made from `Random`, so a trial's seed makes the same store. */
const generate = Effect.gen(function* () {
  const between = (min: number, max: number) => Random.nextIntBetween(min, max);

  const pick = <A>(items: readonly [A, ...Array<A>]) =>
    between(0, items.length - 1).pipe(
      Effect.map((index) => items[index] ?? items[0]),
    );

  const maybe = <A>(value: A) =>
    between(0, 2).pipe(
      Effect.map((roll): A | null => (roll === 0 ? null : value)),
    );

  const ago = Effect.gen(function* () {
    return start - (yield* between(1, 20)) * day - (yield* between(0, day - 1));
  });

  const hex = Effect.gen(function* () {
    let text = "";

    for (let each = 0; each < 24; each += 1)
      text += (yield* between(0, 15)).toString(16);

    return text;
  });

  const many = <A>(max: number, make: (index: number) => Effect.Effect<A>) =>
    Effect.gen(function* () {
      const rows: Array<A> = [];
      const total = yield* between(0, max);

      for (let index = 0; index < total; index += 1)
        rows.push(yield* make(index));

      return rows;
    });

  const secrets = {
    token: `tok_${yield* hex}`,
    pairing: `pair_${yield* hex}`,
    vapid: `vapid_${yield* hex}`,
    p256dh: `p256_${yield* hex}`,
    auth: `auth_${yield* hex}`,
  };

  const all: [string, ...Array<string>] = [
    secrets.token,
    secrets.pairing,
    secrets.vapid,
    secrets.p256dh,
    secrets.auth,
  ];

  // Text that sometimes carries a secret, as a pasted command might
  const text = (label: string) =>
    Effect.gen(function* () {
      const carried = yield* between(0, 2);

      return carried === 0 ? `${label} with ${yield* pick(all)} in it` : label;
    });

  const runs = yield* many(8, (index) =>
    Effect.gen(function* () {
      const queued = yield* ago;
      const state = yield* pick(runStates);
      const started = yield* maybe(queued + 1000);

      return {
        id: `run-${index}`,
        job: yield* pick(jobs),
        trigger: "schedule",
        release_repo: null,
        state,
        queued_at: queued,
        started_at: started,
        finished_at: started === null ? null : started + 5000,
        error: state === "failed" ? yield* text("it broke") : null,
        summary: null,
        attention: yield* between(0, 1),
        scope_repo: yield* maybe(yield* pick(repos)),
      } satisfies Row;
    }),
  );

  const lines = [
    ...runs.flatMap((each) =>
      [0, 1].map((seq) => ({
        run_id: each.id,
        seq,
        at: each.queued_at + seq * 10,
        level: "info",
        message: `line ${seq}`,
      })),
    ),
    {
      run_id: "run-gone",
      seq: 0,
      at: start - 2 * day,
      level: "info",
      message: "orphan",
    },
  ];

  const deliveries = yield* many(8, (index) =>
    Effect.gen(function* () {
      const at = start - (yield* between(0, 5 * day));

      return {
        delivery: `delivery-${index}`,
        event: yield* pick(["push", "workflow_run", "pull_request"]),
        action: null,
        repo: yield* pick(repos),
        body: "{}",
        at,
        received_at: at,
      } satisfies Row;
    }),
  );

  const tasks = yield* many(6, (index) =>
    Effect.gen(function* () {
      const created = yield* ago;
      const state = yield* pick(["working", "needs-you", "done", "failed"]);

      return {
        id: `task-${index}`,
        title: `Task ${index}`,
        state,
        summary: yield* text("a summary"),
        links: JSON.stringify([
          { kind: "issue", ref: `${yield* pick(repos)}#${index + 1}` },
        ]),
        created_at: created,
        updated_at: created + 1000,
        ended_at:
          state === "done" || state === "failed" ? created + 2000 : null,
      } satisfies Row;
    }),
  );

  const entries = yield* many(8, (index) =>
    Effect.gen(function* () {
      const first = yield* ago;

      return {
        id: `entry-${index}`,
        key: `key-${index}`,
        kind: yield* pick([
          "needs",
          "release",
          "update",
          "drift",
          "fix",
          "commit",
        ]),
        title: `Entry ${index}`,
        detail: yield* text("detail"),
        url: yield* maybe(
          `https://github.com/${yield* pick(repos)}/issues/${index + 1}`,
        ),
        job: yield* maybe(yield* pick(jobs)),
        run: null,
        first_at: first,
        last_at: first + 500,
        dismissed_at: yield* maybe(first + 900),
      } satisfies Row;
    }),
  );

  const skills = yield* many(6, (index) =>
    Effect.gen(function* () {
      return {
        id: `skill-${index}`,
        repo: yield* pick(repos),
        title: yield* pick(["Docs", "Lint"]),
        reason: yield* text("reason"),
        state: yield* pick([
          "working",
          "waiting",
          "applying",
          "landed",
          "stale",
          "dropped",
        ]),
        at: yield* ago,
      } satisfies Row;
    }),
  );

  const wiki = yield* many(6, (index) =>
    Effect.gen(function* () {
      return {
        id: `wiki-${index}`,
        about: `repo ${index}`,
        text: yield* text("an entry"),
        repos: JSON.stringify([yield* pick(repos)]),
        state: yield* pick(["queued", "filing", "filed", "failed"]),
        note: null,
        at: yield* ago,
      } satisfies Row;
    }),
  );

  const notes = yield* many(6, (index) =>
    Effect.gen(function* () {
      return {
        id: `note-${index}`,
        scope: yield* pick(["upkeep", "attention", "owner/alpha", "other"]),
        text: yield* text("a standing note"),
        created_at: yield* ago,
        expires_at: yield* pick<number | null>([
          null,
          start - day,
          start + day,
        ]),
        stale_at: yield* maybe(start - day),
      } satisfies Row;
    }),
  );

  const releases = yield* many(3, (index) =>
    Effect.succeed({
      repo: repos[index] ?? "owner/alpha",
      tag: `v1.${index}.0`,
      url: `https://github.com/${repos[index] ?? "owner/alpha"}/releases/tag/v1.${index}.0`,
      seen_at: start - day,
    } satisfies Row),
  );

  const reviews = yield* many(3, (index) =>
    Effect.succeed({
      repo: repos[index] ?? "owner/alpha",
      scan: JSON.stringify({ found: index }),
      decisions: JSON.stringify({ taken: index }),
      at: start - day,
    } satisfies Row),
  );

  const sources = yield* many(4, (index) =>
    Effect.gen(function* () {
      return {
        repo: yield* pick(repos),
        source: yield* pick(["readme", "licence"]),
        link: `link-${index}`,
        seen: yield* maybe(`seen-${index}`),
        checked_at: yield* maybe(yield* ago),
        changed_at: yield* maybe(yield* ago),
      } satisfies Row;
    }),
  );

  const consumers = yield* many(3, (index) =>
    Effect.succeed({
      repo: "owner/alpha",
      consumer: `consumer-${index}`,
      seen_at: start - index * day,
    } satisfies Row),
  );

  const prs = yield* many(5, (index) =>
    Effect.gen(function* () {
      return {
        id: `pr-${index}`,
        repo: yield* pick(repos),
        number: yield* maybe(index + 1),
        override: yield* pick<string | null>([null, "standard", "strict"]),
        hours: yield* pick<string | null>([null, "work", "any"]),
        state: yield* pick(["active", "stopped"]),
        stopped: null,
        added_at: yield* ago,
      } satisfies Row;
    }),
  );

  const shepherdEvents = yield* many(6, (index) =>
    Effect.gen(function* () {
      return {
        id: `se-${index}`,
        pr: `pr-${yield* between(0, 6)}`,
        key: `se-key-${index}`,
        kind: yield* pick(["check", "review", "thread", "comment"]),
        title: yield* text("something happened"),
        url: null,
        author: "someone",
        trusted: yield* between(0, 1),
        at: yield* ago,
        run: null,
      } satisfies Row;
    }),
  );

  const fixes = yield* many(5, (index) =>
    Effect.gen(function* () {
      return {
        run: `run-${index}`,
        pr: `pr-${yield* between(0, 6)}`,
        state: yield* pick(["done", "running"]),
        outcome: yield* pick<string | null>([
          null,
          "ask",
          "follow-up",
          "pushed",
        ]),
        summary: yield* text("a fix"),
        pushed: yield* between(0, 1),
        settled: yield* pick<string | null>([null, "yes"]),
        at: yield* ago,
      } satisfies Row;
    }),
  );

  const heals = yield* many(3, (index) =>
    Effect.succeed({
      run_id: `run-${index}`,
      session: `session-${index % 2}`,
      repo: "owner/alpha",
      export: "{}",
      at: start - day,
    } satisfies Row),
  );

  const prSessions = yield* many(3, (index) =>
    Effect.succeed({
      pr: `pr-${index}`,
      session: `session-${index}`,
      export: "{}",
      at: start - day,
    } satisfies Row),
  );

  // A schedule of the old store's three kinds: a cron, none (an empty
  // string) and one Automations would refuse, which is exported instead
  const reports = yield* many(3, (index) =>
    Effect.gen(function* () {
      return {
        id: `Report ${index}`,
        body: JSON.stringify({
          title: `Report ${index}`,
          schedule: yield* pick(["0 9 * * 1", "", "often"]),
          prompt: "Summarise.",
        }),
      } satisfies Row;
    }),
  );

  // At least one, so the keys the text may carry are in the store
  const subscriptions = yield* many(2, (index) =>
    Effect.succeed({
      client_id: `client-${index + 1}`,
      endpoint: `https://push.example.com/${index + 1}`,
      p256dh: `p256-extra-${index}-padding`,
      auth: `auth-extra-${index}-padding`,
      client_name: `Phone ${index + 1}`,
    } satisfies Row),
  ).pipe(
    Effect.map((rest) => [
      {
        client_id: "client-0",
        endpoint: "https://push.example.com/0",
        p256dh: secrets.p256dh,
        auth: secrets.auth,
        client_name: "Phone 0",
      } satisfies Row,
      ...rest,
    ]),
  );

  const exported = yield* many(3, (index) =>
    Effect.succeed({
      id: `row-${index}`,
      text: `plain ${index}`,
    } satisfies Row),
  );

  return {
    secrets: all,
    write: (db: Database) => {
      for (const statement of ddl) db.run(statement);

      insert(db, "runs", runs);
      insert(db, "log_lines", lines);
      insert(db, "github_events", deliveries);
      insert(db, "tasks", tasks);
      insert(db, "entries", entries);
      insert(db, "skill_changes", skills);
      insert(db, "wiki_entries", wiki);
      insert(db, "notes", notes);
      insert(db, "releases", releases);
      insert(db, "release_reviews", reviews);
      insert(db, "source_state", sources);
      insert(db, "repo_consumers", consumers);
      insert(db, "shepherd_prs", prs);
      insert(db, "shepherd_events", shepherdEvents);
      insert(db, "shepherd_fixes", fixes);
      insert(db, "heal_sessions", heals);
      insert(db, "shepherd_sessions", prSessions);
      insert(db, "push_subscriptions", subscriptions);
      insert(db, "report_definitions", reports);
      insert(db, "tokens", [
        { id: "t1", name: "main", token_hash: secrets.token },
      ]);
      insert(db, "inbox_pairings", [{ id: "p1", token: secrets.pairing }]);
      insert(db, "push_vapid", [
        { id: 1, public_key: "public", private_key: secrets.vapid },
      ]);
      insert(db, "catch_up_marks", exported);
      insert(db, "mystery", exported);
      insert(db, "parked", [{ id: "parked-1" }]);
    },
  };
});

type Act = { op: "import" } | { op: "interrupt"; after: number };

const Reply = Schema.Struct({
  op: Schema.Literals(["import", "interrupt"]),
  completed: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  hash: Schema.NullOr(Schema.String),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Snap {
  readonly hash: string;
  readonly legacyChanged: boolean;
  readonly leaks: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
  /** Each export file whose lines differ from what the ledger says went there. */
  readonly lost: ReadonlyArray<string>;
}

interface State {
  hash: string | null;
}

const makeRuntime = () => ManagedRuntime.make(layer());

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly dir: string;
  readonly legacyPath: string;
  readonly exportDir: string;
  readonly secrets: ReadonlyArray<string>;
  readonly seed: string;
  readonly calls: { n: number };
  readonly legacyHash: string;
  complete: boolean;
  /** The last act's ledger, when it finished; an interrupted one leaves its export part made. */
  ledger: ReadonlyArray<LedgerLine> | undefined;
}

const onDisk = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>,
): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const fileHash = (path: string) =>
  onDisk(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      return createHash("sha256")
        .update(yield* fs.readFile(path))
        .digest("hex");
    }).pipe(Effect.orDie),
  );

/** Every row of every table in the new store, as text, but for the push subscriptions the Notifier must keep keys in. */
const dumpStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const chunks: Array<string> = [];

  for (const { name } of yield* tablesOf(sql)) {
    if (name === "push_subscriptions") continue;

    const rows = yield* sql<Raw>`SELECT * FROM ${sql(name)}`.pipe(Effect.orDie);

    chunks.push(JSON.stringify([name, rows], encodeValue));
  }

  return chunks.join("\n");
});

const contentHash = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  manifestContentHash(sql),
);

const count = (sql: SqlClient.SqlClient, table: string, where: string) =>
  sql<{
    readonly n: number;
  }>`SELECT count(*) AS n FROM ${sql(table)} WHERE ${sql.unsafe(where)}`.pipe(
    Effect.map((rows) => rows[0]?.n ?? 0),
    Effect.orDie,
  );

const iso = (ms: number) => new Date(ms).toISOString();

/** What the new store should hold, worked out from the legacy rows alone. */
const problemsOf = (legacyPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const work = yield* Work;
    const db = new Database(legacyPath, { readonly: true });

    const n = (text: string) =>
      db.query<{ n: number }, []>(text).all()[0]?.n ?? 0;

    const problems: Array<string> = [];

    const expect_ = (label: string, got: number, want: number) => {
      if (got !== want) problems.push(`${label}: ${got}, expected ${want}`);
    };

    const { zone } = yield* ServerConfig;

    const dayOf = (ms: number) =>
      DateTime.formatIsoDate(DateTime.setZone(DateTime.makeUnsafe(ms), zone));

    const logged = new Set(
      (yield* sql<{
        readonly key: string;
      }>`SELECT key FROM log_entries WHERE key LIKE 'import/%'`.pipe(
        Effect.orDie,
      )).map((row) => row.key),
    );

    const rolledDays = new Set(
      (yield* sql<{
        readonly day: string;
      }>`SELECT DISTINCT day FROM log_rollups`.pipe(Effect.orDie)).map(
        (row) => row.day,
      ),
    );

    // A legacy row that becomes a Log row is one, unless it was routine,
    // older than the Log keeps raw rows, and pruned after its day rolled up
    const asLogRows = (
      label: string,
      legacy: ReadonlyArray<{
        readonly key: string;
        readonly at: number;
        readonly routine: boolean;
      }>,
    ) => {
      for (const row of legacy) {
        if (logged.has(row.key)) continue;

        if (!row.routine)
          problems.push(`${label}: ${row.key} is notable but not in the Log`);
        else if (row.at >= start - rawDays * day)
          problems.push(`${label}: ${row.key} is missing, though recent`);
        else if (!rolledDays.has(dayOf(row.at)))
          problems.push(
            `${label}: ${row.key} was pruned before its day was rolled up`,
          );
      }
    };

    asLogRows(
      "runs as Log rows",
      db
        .query<
          {
            id: string;
            state: string;
            attention: number | null;
            queued_at: number;
            started_at: number | null;
            finished_at: number | null;
          },
          []
        >(
          "SELECT id, state, attention, queued_at, started_at, finished_at FROM runs",
        )
        .all()
        .map((run) => ({
          key: `import/runs/${run.id}`,
          at: run.finished_at ?? run.started_at ?? run.queued_at,
          routine: runKind(run) === "routine",
        })),
    );

    expect_(
      "open needs held",
      yield* count(sql, "held", "key LIKE 'import/entries/%'"),
      n(
        "SELECT count(*) AS n FROM entries WHERE kind = 'needs' AND dismissed_at IS NULL",
      ),
    );

    asLogRows(
      "entries not open as Log rows",
      db
        .query<{ id: string; kind: string; last_at: number }, []>(
          "SELECT id, kind, last_at FROM entries WHERE NOT (kind = 'needs' AND dismissed_at IS NULL)",
        )
        .all()
        .map((entry) => ({
          key: `import/entries/${entry.id}`,
          at: entry.last_at,
          routine: !["release", "fix", "needs"].includes(entry.kind),
        })),
    );

    asLogRows(
      "ended tasks as Log rows",
      db
        .query<{ id: string; ended_at: number | null; updated_at: number }, []>(
          "SELECT id, ended_at, updated_at FROM tasks WHERE state IN ('done', 'failed')",
        )
        .all()
        .map((task) => ({
          key: `import/tasks/${task.id}`,
          at: task.ended_at ?? task.updated_at,
          routine: false,
        })),
    );

    expect_(
      "routine Log rows past the Log's raw window, after the import's prune",
      yield* count(
        sql,
        "log_entries",
        `notable = 0 AND at < '${iso(start - rawDays * day)}'`,
      ),
      0,
    );

    expect_(
      "import notes in the Log (held items, proposals and Work it made)",
      yield* count(
        sql,
        "log_entries",
        "key IS NULL AND (text LIKE 'Held for you:%' OR text LIKE 'Proposed %' OR text LIKE 'Created %' OR text LIKE 'Moved %')",
      ),
      0,
    );

    const made = (yield* work.list({})).filter((each) =>
      each.links.some(
        (link) =>
          Predicate.isTagged(link, "Url") &&
          link.url.startsWith("upkeep-legacy:tasks/"),
      ),
    );

    expect_(
      "open tasks as Work",
      made.length,
      n(
        "SELECT count(*) AS n FROM tasks WHERE state NOT IN ('done', 'failed')",
      ),
    );

    expect_(
      "open skill changes held",
      yield* count(sql, "held", "key LIKE 'import/skill_changes/%'"),
      n(
        "SELECT count(*) AS n FROM (SELECT DISTINCT repo, title FROM skill_changes WHERE state IN ('working', 'waiting', 'applying', 'stale'))",
      ),
    );

    expect_(
      "unfiled entries held",
      yield* count(sql, "held", "key LIKE 'import/wiki_entries/%'"),
      n("SELECT count(*) AS n FROM wiki_entries WHERE state != 'filed'"),
    );

    const noteKey =
      "CASE WHEN scope LIKE '%/%' THEN scope WHEN scope = 'upkeep' THEN 'upkeep' ELSE 'coordinator' END";

    expect_(
      "standing note entries proposed, one per repository or Coordination",
      yield* count(sql, "wiki_proposals", "key LIKE 'import/notes/%'"),
      n(
        `SELECT count(DISTINCT ${noteKey}) AS n FROM notes WHERE stale_at IS NULL AND (expires_at IS NULL OR expires_at > ${start})`,
      ),
    );

    expect_(
      "push subscriptions",
      yield* count(sql, "push_subscriptions", "1 = 1"),
      n("SELECT count(*) AS n FROM push_subscriptions"),
    );

    expect_(
      "recent delivery ids",
      yield* count(sql, "github_events", "1 = 1"),
      n(
        `SELECT count(*) AS n FROM github_events WHERE ${start} - received_at < ${2 * day}`,
      ),
    );

    expect_(
      "Shepherd's pull requests",
      yield* count(sql, "shepherd_prs", "1 = 1"),
      n("SELECT count(*) AS n FROM shepherd_prs WHERE number IS NOT NULL"),
    );

    expect_(
      "release reviews as step state",
      yield* count(sql, "automation_step_state", "automation = 'bump'"),
      n(
        "SELECT count(*) AS n FROM release_reviews WHERE lower(repo) IN (SELECT lower(repo) FROM releases)",
      ),
    );

    // The old bump's consumer graph is exported, never taken for skill syncs
    expect_(
      "skill consumers' step state",
      yield* count(
        sql,
        "automation_step_state",
        "automation = 'skill-consumers'",
      ),
      0,
    );

    expect_("runs queued by the import", yield* count(sql, "runs", "1 = 1"), 0);

    expect_(
      "the old watcher's handled replies marked handled",
      yield* count(
        sql,
        "inbox_routed",
        "message = 'reply-1' AND routed = 'imported'",
      ),
      1,
    );

    expect_(
      "the Grok Build definition",
      yield* count(sql, "automations", "id = 'grok-weekly-digest'"),
      1,
    );

    expect_(
      "reports landed as definitions",
      yield* count(sql, "automations", "id LIKE 'report-%'"),
      n(
        "SELECT count(*) AS n FROM report_definitions WHERE json_extract(body, '$.schedule') != 'often'",
      ),
    );

    // Every imported row's time, by its key, from the legacy row it came from
    const rows = <A>(text: string) => db.query<A, []>(text).all();
    const logAt = new Map<string, number>();
    const heldAt = new Map<string, number>();

    const both = (key: string, at: number) => {
      logAt.set(key, at);
      heldAt.set(key, at);
    };

    for (const run of rows<{
      id: string;
      queued_at: number;
      started_at: number | null;
      finished_at: number | null;
    }>("SELECT id, queued_at, started_at, finished_at FROM runs"))
      logAt.set(
        `import/runs/${run.id}`,
        run.finished_at ?? run.started_at ?? run.queued_at,
      );

    for (const task of rows<{
      id: string;
      ended_at: number | null;
      updated_at: number;
    }>("SELECT id, ended_at, updated_at FROM tasks"))
      logAt.set(`import/tasks/${task.id}`, task.ended_at ?? task.updated_at);

    for (const entry of rows<{ id: string; first_at: number; last_at: number }>(
      "SELECT id, first_at, last_at FROM entries",
    )) {
      heldAt.set(`import/entries/${entry.id}`, entry.first_at);
      logAt.set(`import/entries/${entry.id}`, entry.last_at);
    }

    for (const each of rows<{ table: string; id: string; at: number }>(
      "SELECT 'skill_changes' AS \"table\", id, at FROM skill_changes UNION ALL SELECT 'wiki_entries', id, at FROM wiki_entries",
    ))
      both(`import/${each.table}/${each.id}`, each.at);

    for (const fix of rows<{ run: string; pr: string; at: number }>(
      "SELECT run, pr, at FROM shepherd_fixes",
    ))
      both(`import/shepherd_fixes/${fix.run}/${fix.pr}`, fix.at);

    for (const heal of rows<{ run_id: string; at: number }>(
      "SELECT run_id, at FROM heal_sessions",
    ))
      logAt.set(`import/heal_sessions/${heal.run_id}`, heal.at);

    for (const each of rows<{ pr: string; at: number }>(
      "SELECT pr, at FROM shepherd_sessions",
    ))
      logAt.set(`import/shepherd_sessions/${each.pr}`, each.at);

    const proposalAt = new Map(
      rows<{ key: string; at: number }>(
        `SELECT 'import/notes/' || ${noteKey} AS key, min(created_at) AS at FROM notes WHERE stale_at IS NULL AND (expires_at IS NULL OR expires_at > ${start}) GROUP BY ${noteKey}`,
      ).map((entry) => [entry.key, entry.at]),
    );

    const eventAt = new Map(
      rows<{ id: string; at: number }>(
        "SELECT id, at FROM shepherd_events",
      ).map((event) => [`import/shepherd_events/${event.id}`, event.at]),
    );

    const prAt = new Map(
      rows<{ repo: string; number: number | null; added_at: number }>(
        "SELECT repo, number, added_at FROM shepherd_prs",
      ).map((pr) => [`${pr.repo}#${pr.number}`, pr.added_at]),
    );

    const taskAt = new Map(
      rows<{ id: string; created_at: number }>(
        "SELECT id, created_at FROM tasks",
      ).map((task) => [`upkeep-legacy:tasks/${task.id}`, task.created_at]),
    );

    const stateAt = new Map<string, number>();

    for (const review of rows<{ repo: string; tag: string; at: number }>(
      "SELECT r.repo, l.tag, r.at FROM release_reviews r JOIN releases l ON lower(l.repo) = lower(r.repo)",
    ))
      stateAt.set(
        `bump/release-review/${review.repo}@${review.tag}`,
        review.at,
      );

    // A repository's source state keeps its newest change, or its newest
    // check when nothing changed, or the import's own time
    const sourceTimes = new Map<string, Array<number>>();

    for (const source of rows<{
      repo: string;
      changed_at: number | null;
      checked_at: number | null;
    }>(
      "SELECT repo, changed_at, checked_at FROM source_state WHERE seen IS NOT NULL",
    )) {
      const times = sourceTimes.get(source.repo) ?? [];
      const at = source.changed_at ?? source.checked_at;

      if (at !== null) times.push(at);

      sourceTimes.set(source.repo, times);
    }

    for (const [repo, times] of sourceTimes)
      stateAt.set(
        `drift/source/${repo}`,
        times.length === 0 ? start : Math.max(...times),
      );

    const kept = (
      label: string,
      got: ReadonlyArray<{ readonly key: string; readonly at: string }>,
      want: ReadonlyMap<string, number>,
    ) => {
      for (const row of got) {
        const at = want.get(row.key);

        if (at === undefined)
          problems.push(`${label} ${row.key} has no legacy row`);
        else if (row.at !== iso(at))
          problems.push(
            `${label} ${row.key} kept ${row.at}, expected ${iso(at)}`,
          );
      }
    };

    const timed = (query: string) =>
      sql
        .unsafe<{ readonly key: string; readonly at: string }>(query)
        .pipe(Effect.orDie);

    kept(
      "Log row",
      yield* timed("SELECT key, at FROM log_entries WHERE key LIKE 'import/%'"),
      logAt,
    );
    kept(
      "held item",
      yield* timed(
        "SELECT key, created_at AS at FROM held WHERE key LIKE 'import/%'",
      ),
      heldAt,
    );
    kept(
      "wiki proposal",
      yield* timed(
        "SELECT key, at FROM wiki_proposals WHERE key LIKE 'import/%'",
      ),
      proposalAt,
    );
    kept(
      "Shepherd event",
      yield* timed(
        "SELECT key, at FROM shepherd_events WHERE key LIKE 'import/%'",
      ),
      eventAt,
    );
    kept(
      "Shepherd's pull request",
      yield* timed(
        "SELECT repo || '#' || number AS key, added_at AS at FROM shepherd_prs",
      ),
      prAt,
    );
    kept(
      "step state",
      yield* timed(
        "SELECT automation || '/' || key AS key, updated_at AS at FROM automation_step_state",
      ),
      stateAt,
    );
    kept(
      "Work",
      made.map((each) => ({
        key:
          each.links.flatMap((link) =>
            Predicate.isTagged(link, "Url") &&
            link.url.startsWith("upkeep-legacy:tasks/")
              ? [link.url]
              : [],
          )[0] ?? "",
        at: DateTime.formatIso(each.createdAt),
      })),
      taskAt,
    );

    db.close();

    return problems;
  });

/**
 * The export's files against the ledger: each table's file holds a line per
 * row it exported, and `sessions.jsonl` a line per session kept. A file short
 * of its rows, or one the ledger doesn't account for, is named.
 */
const lostLines = (dir: string, ledger: ReadonlyArray<LedgerLine>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const want = new Map<string, number>();

    for (const line of ledger)
      if (line.exported > 0) want.set(`${line.table}.jsonl`, line.exported);

    const sessions = ledger
      .filter(
        (line) =>
          line.table === "heal_sessions" || line.table === "shepherd_sessions",
      )
      .reduce((sum, line) => sum + line.imported, 0);

    if (sessions > 0) want.set("sessions.jsonl", sessions);

    const names = (yield* fs.exists(dir)) ? yield* fs.readDirectory(dir) : [];
    const lost: Array<string> = [];

    for (const name of new Set([...want.keys(), ...names])) {
      const got = names.includes(name)
        ? (yield* fs.readFileString(`${dir}/${name}`))
            .split("\n")
            .filter((line) => line !== "").length
        : 0;

      const expected = want.get(name) ?? 0;

      if (got !== expected)
        lost.push(`${name}: ${got} lines, the ledger says ${expected}`);
    }

    return lost;
  }).pipe(Effect.orDie);

const heldHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const seed = ctx.seed.toString();

    const dir = await onDisk(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.makeTempDirectory({ prefix: "upkeep-import-" }),
      ).pipe(Effect.orDie),
    );

    const legacyPath = `${dir}/server.db.legacy`;

    const made = await Effect.runPromise(generate.pipe(Random.withSeed(seed)));

    const db = new Database(legacyPath, { create: true });

    made.write(db);
    db.close();

    return {
      runtime: makeRuntime(),
      dir,
      legacyPath,
      exportDir: `${dir}/export`,
      secrets: made.secrets,
      seed,
      calls: { n: 0 },
      legacyHash: await fileHash(legacyPath),
      complete: false,
      ledger: undefined,
    };
  },
  act: async (app, a): Promise<Reply> => {
    const stopAfter = a.op === "interrupt" ? a.after : Number.POSITIVE_INFINITY;

    const exit = await app.runtime.runPromiseExit(
      Effect.gen(function* () {
        const seen = yield* Ref.make(0);

        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const legacy = yield* openLegacy(app.legacyPath).pipe(Effect.orDie);

            return yield* run({
              legacy,
              legacyFile: app.legacyPath,
              exportDir: app.exportDir,
              overlay,
              extras: [grokBuild],
              checkpoint: Ref.updateAndGet(seen, (each) => each + 1).pipe(
                Effect.flatMap((each) =>
                  each >= stopAfter ? Effect.interrupt : Effect.void,
                ),
              ),
            });
          }),
        );

        return { result, hash: yield* contentHash };
      }).pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
    );

    if (Exit.isSuccess(exit)) {
      app.complete = true;
      app.ledger = exit.value.result.ledger;

      return { op: a.op, completed: true, error: null, hash: exit.value.hash };
    }

    app.ledger = undefined;

    return {
      op: a.op,
      completed: false,
      error:
        a.op === "interrupt" && Exit.hasInterrupts(exit)
          ? null
          : String(exit.cause),
      hash: null,
    };
  },
  observe: async (app): Promise<Snap> => {
    const snap = await app.runtime.runPromise(
      Effect.gen(function* () {
        const hash = yield* contentHash;
        const dump = yield* dumpStore;
        const leaks = app.secrets.filter((secret) => dump.includes(secret));

        const exportLeaks = yield* grepExport(app.exportDir, app.secrets).pipe(
          Effect.orElseSucceed(() => []),
        );

        const problems = app.complete ? yield* problemsOf(app.legacyPath) : [];

        const lost =
          app.ledger === undefined
            ? []
            : yield* lostLines(app.exportDir, app.ledger);

        return {
          hash,
          leaks: [...leaks, ...exportLeaks],
          problems,
          lost,
        };
      }),
    );

    return {
      ...snap,
      legacyChanged: (await fileHash(app.legacyPath)) !== app.legacyHash,
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    await onDisk(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.remove(app.dir, { recursive: true, force: true }),
      ).pipe(Effect.orDie),
    );
  },
});

export default test<Act, State, { import: typeof heldHost }>({
  id: "legacy-import",
  maxSteps: 5,
  hosts: { import: heldHost },
  state: () => ({ hash: null }),
  choices(): Array<Choice<Act>> {
    return [
      choice<Act>({ op: "import" }, 3),
      choice<Act>({ op: "interrupt", after: 3 }),
      choice<Act>({ op: "interrupt", after: 25 }),
      choice<Act>({ op: "interrupt", after: 80 }),
    ];
  },
  act(w, a) {
    w.hosts.import.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply);

    assert(
      reply.error === null,
      "an-import-never-fails",
      `${sent.action.op}: ${reply.error ?? ""}`,
    );

    if (!reply.completed || reply.hash === null) return;

    if (w.state.hash !== null)
      expect(reply.hash, "a-rerun-changes-nothing").toEqual(w.state.hash);

    w.state.hash = reply.hash;
  },
  check(w) {
    const { hash, legacyChanged, leaks, problems, lost } = w.snapshots.import;

    expect(leaks, "no-secret-in-the-new-store-or-export").toEqual([]);
    expect(problems, "the-new-store-holds-what-the-legacy-rules-say").toEqual(
      [],
    );
    expect(lost, "every-exported-row-is-in-the-export").toEqual([]);

    if (w.state.hash !== null)
      expect(hash, "nothing-changes-after-a-finished-import").toEqual(
        w.state.hash,
      );

    expect(legacyChanged, "the-legacy-file-never-changes").toEqual(false);
  },
});
