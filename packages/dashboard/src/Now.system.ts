/**
 * The right column's browser suite, Now and the coordinator panel (the rail's
 * checks live here, as the suites list has no Rail one). The server starts
 * with sessions, a run, and checks for several coordinators, an unread
 * message and wiki pages in the index; mid-trial it queues and cancels runs,
 * starts and finishes checks, links and ends sessions, and sends and reads
 * messages, and the page can resize, open a row's detail, switch between
 * this coordinator and all of them, and open at another coordinator.
 *
 * Invariants: every live item the server has for the coordinator shows, with
 * its why and until, and nothing else does; each change lands in its row in
 * place and nothing refetches (the snapshot is read once for each stream
 * opened, and the checks and work time once); a check shows how fresh the
 * last run of it is; the work-time banner shows exactly outside work time;
 * the coordinator panel shows the coordinator's name and description, its
 * unread messages, and the pages of its brief.
 */
import * as Checks from "@upkeep/api/checks/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Ran } from "@upkeep/api/checks/Schema";
import { CoordinatorId, SessionId } from "@upkeep/api/ids";
import * as Live from "@upkeep/api/live/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Wiki from "@upkeep/api/wiki/Service";
import { AutomationId } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";
import { keyOf } from "./live/apply.ts";
import {
  linkSession,
  repo,
  seedAutomation,
  seedPage,
  sha,
} from "./live/seed.ts";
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
  coordinators: Schema.Record(
    Schema.String,
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      unread: Schema.Array(Schema.String),
      brief: Schema.Array(Schema.String),
    }),
  ),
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

  yield* seedPage({
    path: "repos/timmo001/upkeep",
    title: "timmo001/upkeep",
    kind: "repo",
    coordinators: ["upkeep"],
    markdown: "# timmo001/upkeep\n\nKeeps repositories up to date.\n",
    decision: {
      heading: "Replace, don't add",
      text: "One way to do each thing.",
    },
    verified: true,
  });
  yield* seedPage({
    path: "repos/timmo001/kestrel",
    title: "timmo001/kestrel",
    kind: "repo",
    coordinators: ["kestrel"],
    markdown: "# timmo001/kestrel\n\nCameras.\n",
    verified: true,
  });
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
  const service = yield* Coordinators.Service;
  const wiki = yield* Wiki.Service;
  const known: Record<string, (typeof View.Type)["coordinators"][string]> = {};

  for (const name of coordinators) {
    const id = CoordinatorId.make(name);
    const record = yield* service.get({ coordinator: id });

    const unread = yield* service.messages({
      coordinator: id,
      unreadOnly: true,
    });

    const brief = yield* wiki.brief({ coordinator: id });

    known[name] = {
      name: record.name,
      description: record.description,
      unread: unread.map((message) => message.id),
      brief: brief.pages.map((page) => page.path),
    };
  }

  return { live, workTime: status.workTime, coordinators: known };
}).pipe(Effect.orDie);

const ids = [1, 2, 3];

export default rightTest<never, Act>({
  id: "now",
  maxSteps: 12,
  seed,
  act,
  observe,
  choices: (_w, snap) => {
    const live = rowsOf(snap, "upkeep-live");
    const rows = live.filter((row) => row.data["kind"] !== undefined);
    const detail = live.find((row) => row.row.startsWith("detail:"));

    return [
      choice<Action<never, Act>>({ page: { kind: "resize", to: "wide" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "phone" } }),
      choice<Action<never, Act>>({
        page: { kind: "press", selector: "upkeep-live header button" },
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
            selector: `upkeep-live [data-row="${row.row}"] button.link`,
          },
        }),
      ),
      ...(detail === undefined
        ? []
        : [
            choice<Action<never, Act>>({
              page: {
                kind: "press",
                selector: `upkeep-live [data-row="${detail.row}"] button`,
              },
            }),
          ]),
      ...rowsOf(snap, "upkeep-rail").flatMap((row) =>
        row.data["decisions"] === undefined
          ? []
          : [
              choice<Action<never, Act>>({
                page: {
                  kind: "press",
                  selector: `upkeep-rail [data-row="${row.row}"] button`,
                },
              }),
            ],
      ),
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
    expect(
      snap.replaced["upkeep-rail"] ?? 0,
      "a-message-lands-in-its-row",
    ).toEqual(0);

    if (ready) {
      const everyone = host["everyone"] === "true";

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

      expect(shown, "every-live-item-shows-with-its-why-and-until").toEqual(
        expected,
      );

      // The sessions column follows `live.changes` too, once a mount, with no
      // snapshot: every other stream is Now's, each with its one snapshot.
      // A column that moves between its dock and its sheet starts again.
      const unpaired =
        (snap.rpcCalls["live.changes"] ?? 0) -
        (snap.rpcCalls["live.snapshot"] ?? 0);

      expect(
        unpaired >= 0 && unpaired <= 1 + snap.columnMoves,
        "snapshot-only-when-a-stream-opens",
      ).toEqual(true);
      expect(
        (snap.rpcCalls["checks.list"] ?? 0) <= 1 + snap.columnMoves,
        "checks-read-once",
      ).toEqual(true);
      expect(
        (snap.rpcCalls["runs.workTime"] ?? 0) <= 1 + snap.columnMoves,
        "work-time-read-once",
      ).toEqual(true);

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

    const rail = rowsOf(snap, "upkeep-rail");
    const known = view.coordinators[snap.coordinator];

    if (
      snap.hosts["upkeep-rail"]?.["load"] === "ready" &&
      known !== undefined
    ) {
      expect(
        rail.find((row) => row.row === `name:${snap.coordinator}`)?.text,
        "the-panel-names-the-coordinator",
      ).toEqual(known.name);

      expect(
        rail.find((row) => row.row === `description:${snap.coordinator}`)?.text,
        "the-panel-describes-the-coordinator",
      ).toEqual(known.description);

      expect(
        rail
          .filter((row) => row.data["from"] !== undefined)
          .map((row) => row.row)
          .toSorted(),
        "the-panel-shows-the-unread-messages",
      ).toEqual([...known.unread].toSorted());

      expect(
        rail
          .filter((row) => row.data["decisions"] !== undefined)
          .map((row) => row.row)
          .toSorted(),
        "the-knowledge-list-is-the-brief",
      ).toEqual([...known.brief].toSorted());
    }
  },
});
