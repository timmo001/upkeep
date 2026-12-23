/**
 * The Activity sheet's Runs and checks tab, Now. The server starts with
 * sessions, a run, and checks for several coordinators; mid-trial it queues
 * and cancels runs, starts and finishes checks, links and ends sessions, and
 * sends and reads messages, and the page can resize, open a row's detail,
 * switch between this coordinator and all of them, and open at another
 * coordinator. The page opens on the sheet at this tab.
 *
 * Invariants: every live item the server has for the coordinator shows, with
 * its why and until, and nothing else does; each change lands in its row in
 * place and nothing refetches (the snapshot is read once for each stream
 * opened, and the checks and work time once); a check shows how fresh the
 * last run of it is; the work-time banner shows exactly outside work time; a
 * row that can open something has a menu, which right-click, the menu key and
 * a held press open without picking the row.
 */
import * as Checks from "@upkeep/api/checks/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Ran } from "@upkeep/api/checks/Schema";
import { CoordinatorId, SessionId } from "@upkeep/api/ids";
import * as Live from "@upkeep/api/live/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import { AutomationId } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";
import { keyOf } from "./live/apply.ts";
import { linkSession, repo, seedAutomation, sha } from "./live/seed.ts";
import {
  type Action,
  choice,
  expect,
  rightTest,
  rowsOf,
} from "./live/suite.ts";
import { serverView } from "./system-harness.ts";

const coordinators = ["general", "upkeep", "kestrel"];

const demo = AutomationId.make("demo");

type Act =
  | { kind: "queue" }
  | { kind: "cancel" }
  | { kind: "start"; n: number }
  | { kind: "finish"; n: number }
  | { kind: "link"; n: number }
  | { kind: "end"; n: number }
  | { kind: "fyi"; n: number }
  | { kind: "read" };

const View = Schema.Struct({
  live: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      coordinator: Schema.String,
      why: Schema.String,
      until: Schema.String,
    }),
  ),
  workTime: Schema.Boolean,
});

const seed = Effect.gen(function* () {
  yield* seedAutomation({ id: "demo", title: "Demo", coordinator: "upkeep" });
  yield* linkSession({
    session: "s-general",
    role: "coordinator",
    coordinator: "general",
    why: "General's own session",
    title: "General",
  });
  yield* linkSession({
    session: "s-upkeep",
    role: "coordinator",
    coordinator: "upkeep",
    why: "Upkeep's own session",
    title: "Upkeep",
  });
  yield* linkSession({
    session: "s-builder",
    role: "builder",
    parent: "s-upkeep",
    why: "Building the right column",
    title: "Builder",
  });

  yield* Runs.Service.use((runs) =>
    runs.queue({
      automation: demo,
      fired: Fired.cases.ByHand.make({ by: "dashboard" }),
    }),
  );

  const checks = yield* Checks.Service;
  const ran = Ran.cases.Session.make({ session: SessionId.make("s-upkeep") });

  // A lint that passed, and the same one running again: it reads as fresh
  const passed = yield* checks.start({
    key: "lint-passed",
    repo: repo("timmo001/upkeep"),
    commit: sha(1),
    name: "mise run lint",
    kind: "lint",
    speed: "fast",
    inputs: "inputs-1",
    ran,
  });

  yield* checks.finish({ check: passed.id, passed: true, summary: "Clean" });
  yield* checks.start({
    key: "lint-again",
    repo: repo("timmo001/upkeep"),
    commit: sha(2),
    name: "mise run lint",
    kind: "lint",
    speed: "fast",
    inputs: "inputs-1",
    ran,
  });
  yield* checks.start({
    key: "kestrel-suite",
    repo: repo("timmo001/kestrel"),
    commit: sha(3),
    name: "mise run test",
    kind: "test",
    speed: "full",
    inputs: "inputs-2",
    ran,
  });

  yield* Coordinators.Service.use((service) =>
    service.send({
      kind: "fyi",
      from: CoordinatorId.make("general"),
      to: CoordinatorId.make("upkeep"),
      body: "A first FYI",
    }),
  );
}).pipe(Effect.orDie);

const act = (action: Act) => {
  switch (action.kind) {
    case "queue":
      return Runs.Service.use((runs) =>
        runs.queue({
          automation: demo,
          fired: Fired.cases.ByHand.make({ by: "dashboard" }),
        }),
      ).pipe(Effect.ignore);
    case "cancel":
      return Runs.Service.use((runs) =>
        Effect.gen(function* () {
          const open = yield* runs.list({ automation: demo });
          const first = open[0];

          if (first !== undefined) yield* runs.cancel({ run: first.id });
        }),
      ).pipe(Effect.ignore);
    case "start":
      return Checks.Service.use((checks) =>
        checks.start({
          key: `extra-${action.n}`,
          repo: repo("timmo001/upkeep"),
          commit: sha(10 + action.n),
          name: `mise run test:${action.n}`,
          kind: "test",
          speed: "fast",
          inputs: `inputs-${action.n}`,
          ran: Ran.cases.Session.make({ session: SessionId.make("s-upkeep") }),
        }),
      ).pipe(Effect.ignore);
    case "finish":
      return Checks.Service.use((checks) =>
        Effect.gen(function* () {
          const found = (yield* checks.list({
            states: ["running"],
            limit: 50,
          })).find((check) => check.name === `mise run test:${action.n}`);

          if (found !== undefined)
            yield* checks.finish({
              check: found.id,
              passed: true,
              summary: "Passed",
            });
        }),
      ).pipe(Effect.ignore);
    case "link":
      return linkSession({
        session: `s-extra-${action.n}`,
        role: "builder",
        parent: "s-upkeep",
        why: `Extra worker ${action.n}`,
        title: `Extra ${action.n}`,
      }).pipe(Effect.ignore);
    case "end":
      return Sessions.Service.use((sessions) =>
        sessions.end({ session: SessionId.make(`s-extra-${action.n}`) }),
      ).pipe(Effect.ignore);
    case "fyi":
      return Coordinators.Service.use((service) =>
        service.send({
          kind: "fyi",
          from: CoordinatorId.make("general"),
          to: CoordinatorId.make("upkeep"),
          body: `FYI number ${action.n}`,
        }),
      ).pipe(Effect.ignore);
    case "read":
      return Coordinators.Service.use((service) =>
        Effect.gen(function* () {
          const unread = yield* service.messages({
            coordinator: CoordinatorId.make("upkeep"),
            unreadOnly: true,
          });

          const first = unread[0];

          if (first !== undefined)
            yield* service.markRead({ message: first.id });
        }),
      ).pipe(Effect.ignore);
  }
};

const observe = Effect.gen(function* () {
  const live = (yield* Live.Service.use((service) => service.snapshot({}))).map(
    (item) => ({
      key: keyOf(item),
      coordinator: item.coordinator,
      why: item.why,
      until: item.until ?? "",
    }),
  );

  const status = yield* Runs.Service.use((runs) => runs.workTime());

  return { live, workTime: status.workTime };
}).pipe(Effect.orDie);

const ids = [1, 2, 3];

const queries = ["lint", "builder", "zzz", ""];

export default rightTest<never, Act>({
  id: "now",
  sheet: "activity",
  tab: "live",
  maxSteps: 12,
  seed,
  act,
  observe,
  choices: (_w, snap) => {
    const live = rowsOf(snap, "upkeep-live");
    const rows = live.filter((row) => row.data["kind"] !== undefined);
    const host = snap.hosts["upkeep-live"] ?? {};

    return [
      choice<Action<never, Act>>({ page: { kind: "resize", to: "wide" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "phone" } }),
      choice<Action<never, Act>>({
        page: {
          kind: "press",
          selector: "upkeep-live [data-scope] input:not(:checked)",
        },
      }),
      ...coordinators.flatMap((name) =>
        name === snap.coordinator
          ? []
          : [
              choice<Action<never, Act>>({
                page: { kind: "coordinator", coordinator: name },
              }),
            ],
      ),
      ...rows.map((row) =>
        choice<Action<never, Act>>({
          page: {
            kind: "press",
            selector: `upkeep-live [data-row="${row.row}"] [data-explain]`,
          },
        }),
      ),
      ...rows.flatMap((row) =>
        row.data["kind"] === "Session"
          ? (["right", "key", "hold"] as const).flatMap((via) =>
              [undefined, "chat" as const].map((pick) =>
                choice<Action<never, Act>>({
                  page: {
                    kind: "menu",
                    selector: `upkeep-live [data-row="${row.row}"]`,
                    via,
                    ...(pick !== undefined && { pick }),
                  },
                }),
              ),
            )
          : [],
      ),
      ...["Session", "Run", "Check"].map((kind) =>
        choice<Action<never, Act>>({
          page: {
            kind: "press",
            selector: `upkeep-live [data-filter-kind="${kind}"]`,
          },
        }),
      ),
      ...queries.map((value) =>
        choice<Action<never, Act>>({
          page: {
            kind: "fill",
            selector: 'upkeep-live [data-filter="query"] input',
            value,
          },
        }),
      ),
      ...(host["selected"] !== "" && snap.width < 960
        ? [
            choice<Action<never, Act>>({
              page: { kind: "press", selector: "upkeep-live [data-back]" },
            }),
          ]
        : []),
      choice<Action<never, Act>>({ server: { kind: "queue" } }),
      choice<Action<never, Act>>({ server: { kind: "cancel" } }),
      choice<Action<never, Act>>({ server: { kind: "read" } }),
      ...ids.flatMap((n) => [
        choice<Action<never, Act>>({ server: { kind: "start", n } }),
        choice<Action<never, Act>>({ server: { kind: "finish", n } }),
        choice<Action<never, Act>>({ server: { kind: "link", n } }),
        choice<Action<never, Act>>({ server: { kind: "end", n } }),
        choice<Action<never, Act>>({ server: { kind: "fyi", n } }),
      ]),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const host = snap.hosts["upkeep-live"] ?? {};
    const ready = host["load"] === "ready";

    expect(
      snap.replaced["upkeep-live"] ?? 0,
      "a-change-lands-in-its-row",
    ).toEqual(0);

    if (ready) {
      const everyone = host["everyone"] === "true";

      const kinds = (host["kinds"] ?? "")
        .split(",")
        .filter((kind) => kind !== "");

      const filtering = (host["query"] ?? "") !== "" || kinds.length > 0;

      const expected = view.live
        .flatMap((item) =>
          everyone || item.coordinator === snap.coordinator
            ? [[item.key, item.why, item.until, item.coordinator].join("|")]
            : [],
        )
        .toSorted();

      const shown = rowsOf(snap, "upkeep-live")
        .flatMap((row) =>
          row.data["kind"] === undefined
            ? []
            : [
                [
                  row.row,
                  row.data["why"] ?? "",
                  row.data["until"] ?? "",
                  row.data["coordinator"] ?? "",
                ].join("|"),
              ],
        )
        .toSorted();

      // With no search or kind chosen every live item shows; with one, only some of them
      if (filtering)
        expect(
          shown.every((each) => expected.includes(each)),
          "a-filtered-list-shows-only-live-items",
        ).toEqual(true);
      else
        expect(shown, "every-live-item-shows-with-its-why-and-until").toEqual(
          expected,
        );

      for (const row of rowsOf(snap, "upkeep-live"))
        if (kinds.length > 0 && row.data["kind"] !== undefined)
          expect(
            kinds.includes(row.data["kind"]),
            "a-chosen-kind-hides-the-others",
          ).toEqual(true);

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

      // The sessions column (left) follows `live.changes` too, once a mount, with
      // no snapshot: every other stream is Now's, each with its one snapshot.
      // A column that moves between its dock and its sheet starts again, so only
      // the left moves count for the unpaired change streams, and the right ones
      // for what the Activity sheet reads.
      const unpaired =
        (snap.rpcCalls["live.changes"] ?? 0) -
        (snap.rpcCalls["live.snapshot"] ?? 0);

      expect(
        unpaired >= 0 && unpaired <= 1 + snap.leftMoves,
        "snapshot-only-when-a-stream-opens",
      ).toEqual(true);
      expect(
        (snap.rpcCalls["checks.list"] ?? 0) <= 1 + snap.rightMoves,
        "checks-read-once",
      ).toEqual(true);
      expect(
        (snap.rpcCalls["runs.workTime"] ?? 0) <= 1 + snap.rightMoves,
        "work-time-read-once",
      ).toEqual(true);

      for (const row of rowsOf(snap, "upkeep-live"))
        if (row.data["kind"] !== undefined)
          expect(
            row.text.includes("More actions"),
            "a-row-has-a-menu-when-it-can-open-something",
          ).toEqual(
            row.data["kind"] === "Session" || (row.data["work"] ?? "") !== "",
          );

      // Freshness comes from the checks read when the panel opened
      for (const row of rowsOf(snap, "upkeep-live")) {
        if (row.data["kind"] !== "Check") continue;

        if (
          row.text.includes("mise run lint") &&
          row.text.includes("timmo001/upkeep")
        )
          expect(row.data["fresh"], "a-passed-lint-reads-as-fresh").toEqual(
            "fresh",
          );

        if (row.text.includes("timmo001/kestrel"))
          expect(
            row.data["fresh"],
            "a-never-finished-check-isnt-fresh",
          ).toEqual("never");
      }

      // An open detail says why, and only for an item that's still there
      const detail = rowsOf(snap, "upkeep-live").find((row) =>
        row.row.startsWith("detail:"),
      );

      if (detail?.data["detail"] === "shown") {
        const key = detail.row.slice("detail:".length);
        const item = view.live.find((each) => each.key === key);

        expect(
          detail.scrolled,
          "the-detail-shows-below-the-list-not-in-it",
        ).toEqual(false);

        if (item !== undefined)
          expect(
            detail.text.includes(item.why),
            "the-detail-gives-the-why",
          ).toEqual(true);
      }
    }

    if (host["static"] === "ready") {
      const banner = rowsOf(snap, "upkeep-live").some(
        (row) => row.row === "work-time",
      );

      expect(banner, "held-for-work-time-shows-outside-work-time").toEqual(
        !view.workTime,
      );
    }
  },
});
