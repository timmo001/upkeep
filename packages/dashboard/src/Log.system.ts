/**
 * The Activity sheet's Log browser suite (on its Log tab). The server starts with enough rows
 * for a few coordinators to page, some that aren't notable, talk between
 * coordinators and failed runs whose raw logs are kept or gone; mid-trial it
 * appends rows, which the page's tail brings in. The page can switch between
 * the notable rows and every row, this coordinator and all of them, scroll to
 * older rows and open a raw log, and resize or open at another coordinator.
 *
 * Invariants: the rows drawn are the server's newest first for the page's
 * filter, in place at the index they hold, none twice and none out of order
 * (so a tailed row appears once, at the top, and a page of older rows follows
 * the last without a gap); an older page is read only for each scroll to the
 * end, a tailed row costs no read; a failed run's raw log shows its words
 * while kept and says it's gone once it isn't; a row whose data names a held
 * item or a session offers to open each, in its detail and in its menu, which
 * right-click, the menu key and a held press open without picking the row.
 */
import { CoordinatorId, RunId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import { DateTime, Effect, Option, Schema } from "effect";
import {
  type Action,
  choice,
  expect,
  rightTest,
  rowsOf,
} from "./live/suite.ts";
import { serverView } from "./system-harness.ts";

const coordinators = ["general", "upkeep", "kestrel"];

const queries = ["note", "failed", "zzz", ""];

type Act = { kind: "append"; coordinator: string; notable: boolean; n: number };

const View = Schema.Struct({
  /** Newest first, by the page's filter: `<coordinator or *>:<notable only>`. */
  lists: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        text: Schema.String,
        /** Whether the row's data names a held item, and a session. */
        held: Schema.Boolean,
        session: Schema.Boolean,
      }),
    ),
  ),
  /** Whether each seeded run's raw log is still kept. */
  raws: Schema.Record(Schema.String, Schema.Boolean),
});

const seed = Effect.gen(function* () {
  const log = yield* Log.Service;
  const now = yield* DateTime.now;
  const id = (value: string) => CoordinatorId.make(value);

  // Enough general rows to page
  for (let n = 0; n < 58; n++)
    yield* log.append({
      kind: "system",
      text: `General note ${n}`,
      notable: true,
      level: "info",
      coordinator: id("general"),
    });

  for (let n = 0; n < 8; n++)
    yield* log.append({
      kind: "check",
      text: `Quiet check ${n}`,
      notable: false,
      level: "info",
      coordinator: id("general"),
    });

  for (let n = 0; n < 7; n++)
    yield* log.append({
      kind: "work",
      text: `Upkeep work ${n}`,
      notable: n % 2 === 0,
      level: "info",
      coordinator: id("upkeep"),
    });

  yield* log.append({
    kind: "talk",
    text: "Upkeep asked Kestrel: is the camera list stable?",
    notable: true,
    level: "info",
    coordinator: id("upkeep"),
  });

  for (let n = 0; n < 3; n++)
    yield* log.append({
      kind: "session",
      text: `Kestrel session ${n}`,
      notable: true,
      level: "info",
      coordinator: id("kestrel"),
    });

  // Rows about a held item, as a pull-back and a recorded answer log them, and one with only the item
  yield* log.append({
    kind: "system",
    text: "Ship it? Pulled back by kestrel: merged",
    notable: true,
    level: "info",
    coordinator: id("kestrel"),
    data: { held: "held_pulled", session: "ses_kestrel" },
  });
  yield* log.append({
    kind: "system",
    text: "Held item dismissed",
    notable: true,
    level: "info",
    coordinator: id("kestrel"),
    data: { held: "held_dismissed" },
  });

  // Failed runs: two with their raw log kept, two whose raw log has been let go
  const failed: ReadonlyArray<{
    run: string;
    coordinator: string;
    kept: boolean;
  }> = [
    { run: "r1", coordinator: "upkeep", kept: true },
    { run: "r2", coordinator: "upkeep", kept: false },
    { run: "r3", coordinator: "general", kept: true },
    { run: "r4", coordinator: "general", kept: false },
  ];

  for (const { run, coordinator, kept } of failed) {
    yield* log.append({
      kind: "run",
      text: `Run ${run} failed`,
      notable: true,
      level: "error",
      coordinator: id(coordinator),
      run: RunId.make(run),
      data: { result: "failed" },
    });

    yield* log.keepRaw({
      run: RunId.make(run),
      text: `RAW-${run} the agent said no`,
      until: kept
        ? DateTime.add(now, { days: 7 })
        : DateTime.subtract(now, { days: 1 }),
    });
  }
}).pipe(Effect.orDie);

const act = (action: Act) =>
  Log.Service.use((log) =>
    log.append({
      kind: "system",
      text: `Appended ${action.n}`,
      notable: action.notable,
      level: "info",
      coordinator: CoordinatorId.make(action.coordinator),
      key: `append-${action.n}`,
    }),
  ).pipe(Effect.ignore);

const heldIn = Schema.decodeUnknownOption(
  Schema.Struct({ held: Schema.NonEmptyString }),
);

const sessionIn = Schema.decodeUnknownOption(
  Schema.Struct({ session: Schema.NonEmptyString }),
);

const observe = Effect.gen(function* () {
  const log = yield* Log.Service;

  const lists: Record<
    string,
    ReadonlyArray<{ id: string; text: string; held: boolean; session: boolean }>
  > = {};

  for (const name of [...coordinators, "*"])
    for (const notableOnly of [true, false]) {
      const page = yield* log.read({
        ...(name !== "*" && { coordinator: CoordinatorId.make(name) }),
        notableOnly,
        limit: 500,
      });

      lists[`${name}:${notableOnly}`] = page.entries.map((entry) => ({
        id: entry.id,
        text: entry.text,
        held: Option.isSome(heldIn(entry.data)),
        session: Option.isSome(sessionIn(entry.data)),
      }));
    }

  const raws: Record<string, boolean> = {};

  for (const run of ["r1", "r2", "r3", "r4"])
    raws[run] = yield* log
      .raw({ run: RunId.make(run) })
      .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));

  return { lists, raws };
}).pipe(Effect.orDie);

export default rightTest<never, Act>({
  id: "log",
  sheet: "activity",
  tab: "log",
  maxSteps: 14,
  seed,
  act,
  observe,
  choices: (w, snap) => {
    const host = snap.hosts["upkeep-log"] ?? {};
    const rows = rowsOf(snap, "upkeep-log");

    return [
      choice<Action<never, Act>>({ page: { kind: "resize", to: "wide" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "phone" } }),
      choice<Action<never, Act>>({
        page: {
          kind: "press",
          selector: 'upkeep-log [data-action="notable"] input:not(:checked)',
        },
      }),
      choice<Action<never, Act>>({
        page: {
          kind: "press",
          selector: 'upkeep-log [data-action="everyone"] input:not(:checked)',
        },
      }),
      choice<Action<never, Act>>({
        page: { kind: "scroll", selector: "upkeep-log .scroll", to: "end" },
      }),
      choice<Action<never, Act>>({
        page: { kind: "scroll", selector: "upkeep-log .scroll", to: "top" },
      }),
      ...queries.map((value) =>
        choice<Action<never, Act>>({
          page: {
            kind: "fill",
            selector: 'upkeep-log [data-filter="query"] input',
            value,
          },
        }),
      ),
      ...(host["selected"] !== "" && snap.width < 960
        ? [
            choice<Action<never, Act>>({
              page: { kind: "press", selector: "upkeep-log [data-back]" },
            }),
          ]
        : []),
      ...(host["next"] === "true"
        ? [
            choice<Action<never, Act>>({
              page: {
                kind: "press",
                selector: 'upkeep-log [data-action="older"]',
              },
            }),
          ]
        : []),
      ...coordinators.flatMap((name) =>
        name === snap.coordinator
          ? []
          : [
              choice<Action<never, Act>>({
                page: { kind: "coordinator", coordinator: name },
              }),
            ],
      ),
      // Picking a row reads its raw log, when it has one
      ...rows.flatMap((row) =>
        row.data["index"] !== undefined &&
        /Pulled back|dismissed/.test(row.text)
          ? (["right", "key", "hold"] as const).map((via) =>
              choice<Action<never, Act>>({
                page: {
                  kind: "menu",
                  selector: `upkeep-log [data-row="${row.row}"] .item`,
                  via,
                },
              }),
            )
          : [],
      ),
      // Picking a row reads its raw log, when it has one
      ...rows.flatMap((row) =>
        row.data["index"] !== undefined
          ? [
              choice<Action<never, Act>>({
                page: {
                  kind: "press",
                  selector: `upkeep-log [data-row="${row.row}"] [data-open]`,
                },
              }),
            ]
          : [],
      ),
      ...(snap.inputs === 0
        ? coordinators.flatMap((coordinator) =>
            [true, false].map((notable) =>
              choice<Action<never, Act>>({
                server: { kind: "append", coordinator, notable, n: w.step },
              }),
            ),
          )
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const host = snap.hosts["upkeep-log"] ?? {};

    expect(snap.replaced["upkeep-log"] ?? 0, "a-row-lands-in-place").toEqual(0);

    // Each run's raw log is a row of its own, so opening another run's isn't one replaced
    const raw = rowsOf(snap, "upkeep-log").find((row) =>
      row.row.startsWith("raw:"),
    );

    if (raw?.data["raw"] === "shown") {
      const runs = Object.keys(view.raws).filter((run) =>
        raw.text.includes(`RAW-${run} `),
      );

      expect(runs.length, "a-shown-raw-log-is-one-run's").toEqual(1);
      expect(view.raws[runs[0] ?? ""], "a-shown-raw-log-is-kept").toEqual(true);
    }

    if (raw?.data["raw"] === "gone") {
      const runs = Object.keys(view.raws).filter((run) =>
        raw.text.includes(`for ${run} is gone`),
      );

      expect(runs.length, "a-gone-raw-log-names-its-run").toEqual(1);
      expect(view.raws[runs[0] ?? ""], "a-gone-raw-log-is-not-kept").toEqual(
        false,
      );
    }

    if (host["load"] !== "ready") return;

    expect(
      snap.rpcCalls["log.tail"] ?? 0,
      "one-tail-for-each-filter-opened",
    ).toEqual(Number(host["epoch"] ?? "0"));

    expect(
      snap.rpcCalls["log.read"] ?? 0,
      "a-read-for-each-filter-opened-and-each-older-page",
    ).toEqual(Number(host["epoch"] ?? "0") + Number(host["pages"] ?? "0"));

    const key = `${host["everyone"] === "true" ? "*" : snap.coordinator}:${host["notableOnly"] ?? "true"}`;
    const expected = view.lists[key] ?? [];

    const shown = rowsOf(snap, "upkeep-log").filter(
      (row) => row.data["index"] !== undefined,
    );

    // The search narrows the rows already read, so their places differ from the server's
    const filtering =
      (host["query"] ?? "") !== "" ||
      (host["level"] ?? "") !== "" ||
      (host["kind"] ?? "") !== "";

    for (const row of shown) {
      const at = Number(row.data["index"]);

      if (filtering) {
        expect(
          expected.some((each) => each.id === row.row),
          "a-filtered-row-is-one-the-server-has",
        ).toEqual(true);

        continue;
      }

      expect(row.row, "a-row-is-where-the-server-has-it").toEqual(
        expected[at]?.id ?? "none",
      );
      expect(
        row.text.includes(expected[at]?.text ?? ""),
        "a-row-says-what-the-server-logged",
      ).toEqual(true);
      expect(
        row.text.includes("More actions"),
        "a-row-has-a-menu-when-it-can-open-something",
      ).toEqual(expected[at]?.held === true || expected[at]?.session === true);
    }

    expect(
      new Set(shown.map((row) => row.row)).size,
      "no-row-is-drawn-twice",
    ).toEqual(shown.length);

    // Where the width makes the list and the detail pages, one shows
    expect(
      host["page"],
      "the-page-is-the-list-the-detail-or-both-by-width",
    ).toEqual(
      snap.width < 960
        ? host["selected"] === ""
          ? "list"
          : "detail"
        : "split",
    );

    // A picked row that is read has its detail, saying what the server logged
    const picked = expected.find((each) => each.id === host["selected"]);

    const detail = rowsOf(snap, "upkeep-log").find((row) =>
      row.row.startsWith("detail:"),
    );

    if (picked !== undefined && detail !== undefined) {
      expect(
        detail.text.includes(picked.text),
        "the-detail-says-what-the-server-logged",
      ).toEqual(true);

      // A row about a held item opens it, and the session that acted
      expect(
        detail.text.includes("Open the decision"),
        "a-row-naming-a-decision-offers-to-open-it",
      ).toEqual(picked.held);
      expect(
        detail.text.includes("Open the session"),
        "a-row-naming-a-session-offers-to-open-it",
      ).toEqual(picked.session);
    }

    const count = Number(host["count"] ?? "0");

    expect(
      count <= expected.length,
      "never-more-rows-than-the-server-has",
    ).toEqual(true);

    if (filtering) return;

    if (count < expected.length)
      expect(
        host["next"],
        "older-rows-are-offered-while-there-are-some",
      ).toEqual("true");

    expect(
      count >= Math.min(expected.length, 50),
      "a-page-is-loaded-first",
    ).toEqual(true);
  },
});
