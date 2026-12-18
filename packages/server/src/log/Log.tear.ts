/**
 * A Tear model of the Log: seeded, overlapping appends, reads, roll-ups and
 * prunes while the clock crosses midnights and the nightly fiber runs, all
 * against the real `layerSql` over an in-memory store. It checks that no
 * notable entry is ever lost, that a non-notable entry only goes once its day
 * is rolled up, that a finished day's counts match what was appended and never
 * change once written, and that a read's pages stay strictly ordered by id.
 * Keys are only reused on notable entries: a key lasts as long as its row, so
 * a pruned non-notable entry's key is free again. The nightly fiber is off
 * here (the test clock steps through every night of a long advance, which is
 * slow); `Log.test.ts` covers it.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { LogEntryId } from "@upkeep/api/ids";
import type { EntryKind } from "@upkeep/api/log/Schema";
import { Service } from "@upkeep/api/log/Service";
import {
  Clock,
  DateTime,
  Effect,
  ManagedRuntime,
  Random,
  Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layer, newEntry, newRead } from "./testing.ts";

type Who = "general" | "upkeep" | "nobody";

type Act =
  | {
      op: "append";
      notable: boolean;
      who: Who;
      kind: EntryKind;
      key: string | null;
      text: number;
    }
  | { op: "read"; limit: number; who: Who }
  | { op: "rollUp"; back: number }
  | { op: "prune" }
  | { op: "advance"; ms: number };

const Appended = Schema.Struct({
  appended: Schema.Struct({
    id: Schema.String,
    day: Schema.String,
    notable: Schema.Boolean,
  }),
});

const Listed = Schema.Struct({ ids: Schema.Array(Schema.String) });

const isAppended = Schema.is(Appended);
const isListed = Schema.is(Listed);

type Reply =
  | typeof Appended.Type
  | typeof Listed.Type
  | { rows: number }
  | { dropped: number }
  | { advanced: number };

interface Snap {
  readonly today: string;
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly notable: boolean;
    readonly day: string;
  }>;
  readonly rollups: ReadonlyArray<{
    readonly day: string;
    readonly total: number;
  }>;
  /** Roll-up rows whose counts differ from the first time they were seen. */
  readonly changed: ReadonlyArray<string>;
}

interface State {
  readonly notable: string[];
  readonly quiet: Array<{ id: string; day: string }>;
  readonly perDay: Record<string, number>;
  readonly keys: Record<string, string>;
  nextText: number;
}

const start = Date.parse("2026-03-10T23:30:00Z");

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

const days = (at: number) => DateTime.formatIsoDate(DateTime.makeUnsafe(at));

const testLayer = layer();

const decodeCounts = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int)),
);

interface App {
  readonly runtime: ManagedRuntime.ManagedRuntime<
    Service | SqlClient.SqlClient,
    unknown
  >;
  readonly seed: string;
  readonly calls: { n: number };
  readonly seen: Map<string, string>;
}

const on = <A>(
  app: App,
  effect: Effect.Effect<A, never, Service | SqlClient.SqlClient>,
) =>
  app.runtime.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const nowOf = Clock.currentTimeMillis;

const perform = (app: App, a: Act): Promise<Reply> =>
  on(
    app,
    Effect.gen(function* () {
      const log = yield* Service;

      switch (a.op) {
        case "append": {
          const entry = yield* log.append(
            newEntry({
              kind: a.kind,
              text: `entry ${a.text}`,
              notable: a.notable,
              level: "info",
              coordinator: a.who === "nobody" ? undefined : a.who,
              key: a.key,
            }),
          );

          return {
            appended: {
              id: entry.id,
              day: DateTime.formatIsoDate(entry.at),
              notable: entry.notable,
            },
          };
        }

        case "read": {
          const ids: Array<string> = [];
          let before: LogEntryId | undefined;

          for (;;) {
            const page = yield* log.read(
              newRead({
                limit: a.limit,
                coordinator: a.who === "nobody" ? undefined : a.who,
                before,
              }),
            );

            ids.push(...page.entries.map((each) => each.id));

            if (page.next === undefined) break;

            before = page.next;
          }

          return { ids };
        }

        case "rollUp": {
          const now = yield* nowOf;
          const rows = yield* log.rollUp({ day: days(now - a.back * day) });

          return { rows: rows.length };
        }

        case "prune": {
          const dropped = yield* log.prune();

          return { dropped: dropped.entries };
        }

        case "advance": {
          yield* TestClock.adjust(a.ms);

          return { advanced: a.ms };
        }
      }
    }),
  );

const logHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const runtime = ManagedRuntime.make(testLayer);

    await runtime.runPromise(TestClock.setTime(start));
    await runtime.runPromise(Effect.yieldNow);

    return {
      runtime,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      seen: new Map(),
    };
  },
  act: (app, a) => perform(app, a),
  observe: (app) =>
    on(
      app,
      Effect.gen(function* () {
        const log = yield* Service;
        const sql = yield* SqlClient.SqlClient;
        const today = days(yield* nowOf);

        const entries = (yield* log.read({ limit: 200 })).entries.map(
          (each) => ({
            id: each.id,
            notable: each.notable,
            day: DateTime.formatIsoDate(each.at),
          }),
        );

        const rows = yield* sql<{
          readonly day: string;
          readonly coordinator: string;
          readonly counts: string;
        }>`SELECT day, coordinator, counts FROM log_rollups`.pipe(Effect.orDie);

        const changed: Array<string> = [];
        const totals = new Map<string, number>();

        for (const row of rows) {
          const key = `${row.day}/${row.coordinator}`;
          const before = app.seen.get(key);

          if (before === undefined) app.seen.set(key, row.counts);
          else if (before !== row.counts) changed.push(key);

          totals.set(
            row.day,
            (totals.get(row.day) ?? 0) +
              Object.values(decodeCounts(row.counts)).reduce(
                (sum, count) => sum + count,
                0,
              ),
          );
        }

        return {
          today,
          entries,
          rollups: [...totals].map(([rolledDay, total]) => ({
            day: rolledDay,
            total,
          })),
          changed,
        };
      }),
    ),
  close: (app) => app.runtime.dispose(),
});

const who: ReadonlyArray<Who> = ["general", "upkeep", "nobody"];
const kinds: ReadonlyArray<EntryKind> = ["run", "check", "talk", "work"];

export default test<Act, State, { log: typeof logHost }>({
  id: "log",
  maxSteps: 14,
  concurrency: 2,
  hosts: { log: logHost },
  state: () => ({ notable: [], quiet: [], perDay: {}, keys: {}, nextText: 0 }),
  choices(w): Choice<Act>[] {
    const text = w.state.nextText;

    return [
      ...who.flatMap((each) =>
        kinds.map((kind) =>
          choice<Act>(
            { op: "append", notable: false, who: each, kind, key: null, text },
            2,
          ),
        ),
      ),
      choice<Act>(
        {
          op: "append",
          notable: true,
          who: "general",
          kind: "talk",
          key: null,
          text,
        },
        2,
      ),
      choice<Act>({
        op: "append",
        notable: true,
        who: "nobody",
        kind: "wiki",
        key: null,
        text,
      }),
      choice<Act>({
        op: "append",
        notable: true,
        who: "upkeep",
        kind: "run",
        key: "k1",
        text,
      }),
      choice<Act>({
        op: "append",
        notable: true,
        who: "upkeep",
        kind: "work",
        key: "k2",
        text,
      }),
      choice<Act>({ op: "read", limit: 1, who: "nobody" }),
      choice<Act>({ op: "read", limit: 3, who: "upkeep" }),
      choice<Act>({ op: "rollUp", back: 0 }),
      choice<Act>({ op: "rollUp", back: 1 }),
      choice<Act>({ op: "rollUp", back: 2 }),
      choice<Act>({ op: "prune" }),
      choice<Act>({ op: "advance", ms: 45 * minute }, 2),
      choice<Act>({ op: "advance", ms: 6 * hour }),
      choice<Act>({ op: "advance", ms: day }, 2),
      choice<Act>({ op: "advance", ms: 8 * day }),
    ];
  },
  act(w, a) {
    if (a.op === "append") w.state.nextText += 1;

    w.hosts.log.send(a);
  },
  reply(w, sent, reply) {
    if (isAppended(reply) && sent.action.op === "append") {
      const { id, day: at, notable } = reply.appended;
      const { key } = sent.action;

      if (key !== null) {
        const first = w.state.keys[key];

        if (first === undefined) w.state.keys[key] = id;

        assert(
          first === undefined || first === id,
          "key-returns-first-entry",
          `key ${key} gave ${id}, then ${first}`,
        );
      }

      if (notable) {
        if (!w.state.notable.includes(id)) w.state.notable.push(id);
      } else if (!w.state.quiet.some((each) => each.id === id)) {
        w.state.quiet.push({ id, day: at });
        w.state.perDay[at] = (w.state.perDay[at] ?? 0) + 1;
      }
    }

    if (isListed(reply)) {
      for (let i = 1; i < reply.ids.length; i++) {
        assert(
          (reply.ids[i - 1] ?? "") > (reply.ids[i] ?? ""),
          "read-pages-strictly-ordered",
          `${reply.ids[i - 1]} then ${reply.ids[i]}`,
        );
      }
    }
  },
  check(w) {
    const snap = w.snapshots.log;
    const present = new Set(snap.entries.map((each) => each.id));
    const rolled = new Map(snap.rollups.map((each) => [each.day, each.total]));

    for (const id of w.state.notable) {
      assert(present.has(id), "notable-never-lost", `${id} is gone`);
    }

    for (const each of w.state.quiet) {
      assert(
        present.has(each.id) || rolled.has(each.day),
        "dropped-only-once-rolled-up",
        `${each.id} is gone and ${each.day} has no roll-up`,
      );
    }

    for (const [rolledDay, total] of rolled) {
      assert(
        rolledDay < snap.today,
        "only-finished-days-roll-up",
        `${rolledDay} is rolled up on ${snap.today}`,
      );

      expect(total, `rollup-counts-match:${rolledDay}`).toEqual(
        w.state.perDay[rolledDay] ?? 0,
      );
    }

    expect(snap.changed, "rollup-never-changes").toEqual([]);

    for (let i = 1; i < snap.entries.length; i++) {
      assert(
        (snap.entries[i - 1]?.id ?? "") > (snap.entries[i]?.id ?? ""),
        "entries-ordered",
        "the log's newest-first order broke",
      );
    }
  },
});
