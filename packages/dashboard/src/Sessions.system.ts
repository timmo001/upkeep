/**
 * The left column's browser suite: the active coordinators, each with its
 * open work and the sessions under it nested by owner, as the server has
 * them. It seeds sessions with parents, one no owner claims (General's,
 * flagged) and a retired coordinator with a session of its own, through the
 * real services, then changes them live (a session's state and `until`, a
 * session ending, a session linking) while the page watches. It shows every
 * session that hasn't ended under the coordinator that owns it, or that
 * took its place, nested under its parent; the unowned one only under General
 * and marked; a retired coordinator never; and that a live change touches
 * only the rows it concerns and refetches nothing (`sessions.list` is called
 * once, on first paint). Live changes are made only before the page's first
 * press, as the harness explains.
 */
import { choice, expect } from "@anomaly/tear/mbt";
import {
  CoordinatorId,
  MachineId,
  SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { Role } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import * as WorkService from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { areaTest, type ChatAction } from "./chat/suite.ts";
import { type Action, launchers, serverView } from "./system-harness.ts";

const machine = MachineId.make("stand-in");

const session = (id: string) => SessionId.make(id);

const coordinator = (id: string) => CoordinatorId.make(id);

const link = (
  id: string,
  title: string,
  role: Role,
  owner: {
    readonly coordinator?: string;
    readonly work?: WorkId;
    readonly parent?: string;
  },
) =>
  Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.link({
      session: session(id),
      machine,
      runner: "headless",
      directory: "/work",
      title,
      role,
      ...(owner.coordinator !== undefined && {
        coordinator: coordinator(owner.coordinator),
      }),
      ...(owner.work !== undefined && { work: owner.work }),
      ...(owner.parent !== undefined && { parent: session(owner.parent) }),
    }),
  );

const newWork = (title: string, owner: string) =>
  Effect.flatMap(WorkService.Service, (works) =>
    works.create({
      kind: "task",
      title,
      stages: ["build"],
      coordinator: coordinator(owner),
    }),
  );

/** The sessions the suite changes by name, which the page lists when they haven't ended. */
const seed = Effect.gen(function* () {
  const upkeepWork = yield* newWork("Wire the column", "upkeep");
  const kestrelWork = yield* newWork("Camera list", "kestrel");
  const machinesWork = yield* newWork("Disk check", "machines");

  yield* link("ses_up_coord", "Upkeep coordinator", "coordinator", {
    coordinator: "upkeep",
  });
  yield* link("ses_up_build", "Build the column", "builder", {
    work: upkeepWork.id,
  });
  yield* link("ses_up_quick", "Fix a label", "quick", {
    parent: "ses_up_build",
  });
  yield* link("ses_up_inv", "Look into a hang", "investigator", {
    work: upkeepWork.id,
    parent: "ses_up_build",
  });
  yield* link("ses_ke_res", "Camera research", "researcher", {
    work: kestrelWork.id,
  });
  yield* link("ses_ma_build", "Check the disks", "builder", {
    work: machinesWork.id,
  });
  yield* link("ses_orphan", "Nobody's session", "builder", {});
  yield* link("ses_old", "Finished ages ago", "quick", {
    work: kestrelWork.id,
  });

  yield* Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.end({ session: session("ses_old") }),
  );

  yield* Effect.flatMap(Coordinators.Service, (coordinators) =>
    coordinators.retire({
      coordinator: coordinator("machines"),
      successor: coordinator("upkeep"),
    }),
  );
});

type Server =
  | { readonly kind: "touch"; readonly id: string; readonly n: number }
  | { readonly kind: "end"; readonly id: string }
  | { readonly kind: "add"; readonly n: number };

const act = (change: Server) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsService.Service;

    switch (change.kind) {
      case "touch":
        yield* sessions.observe({
          session: session(change.id),
          state: change.n % 2 === 0 ? "running" : "waiting",
          until: `u${change.n}`,
        });

        return;
      case "end":
        yield* sessions.end({ session: session(change.id) });

        return;
      case "add": {
        const [work] = yield* Effect.flatMap(WorkService.Service, (works) =>
          works.list({ coordinator: coordinator("kestrel") }),
        );

        yield* sessions.link({
          session: session(`ses_add_${change.n}`),
          machine,
          runner: "headless",
          directory: "/work",
          title: `Added ${change.n}`,
          role: "quick",
          ...(work !== undefined && { work: work.id }),
        });
      }
    }
  });

const View = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.String,
      until: Schema.NullOr(Schema.String),
      coordinator: Schema.String,
      parent: Schema.NullOr(Schema.String),
      flagged: Schema.Boolean,
    }),
  ),
  coordinators: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.String,
      successor: Schema.NullOr(Schema.String),
    }),
  ),
});

const observe = Effect.gen(function* () {
  const sessions = yield* Effect.flatMap(SessionsService.Service, (service) =>
    service.list({}),
  );

  const coordinators = yield* Effect.flatMap(Coordinators.Service, (service) =>
    service.list(),
  );

  return {
    sessions: sessions.map((each) => ({
      id: each.id,
      state: each.state,
      until: each.until ?? null,
      coordinator: each.owner.coordinator,
      parent: each.owner.parent ?? null,
      flagged: each.owner.flagged === "unowned",
    })),
    coordinators: coordinators.map((each) => ({
      id: each.id,
      state: each.state,
      successor: each.successor ?? null,
    })),
  };
});

/** How many times a session was changed, which its `until` (`u<n>`) says. */
const version = (until: string | null) =>
  until === null ? 0 : Number(until.slice(1));

export default areaTest<Server>({
  id: "sessions",
  maxSteps: 10,
  seed,
  act,
  observe,
  choices: (_w, snap) => {
    const rows = snap.column.coordinators.flatMap((section) =>
      section.sessions.map((row) => ({ row, version: version(row.until) })),
    );

    return [
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "wide" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "narrow" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "phone" },
      }),
      ...launchers.map((sheet) =>
        choice<Action<ChatAction, Server>>({ page: { kind: "open", sheet } }),
      ),
      choice<Action<ChatAction, Server>>({ page: { kind: "close" } }),
      // Tear-browser stops a stream reaching the page after a press (see the
      // harness), so the server changes things only before one
      ...(snap.inputs === 0
        ? [
            ...rows.flatMap(({ row, version: known }) => [
              choice<Action<ChatAction, Server>>({
                server: { kind: "touch", id: row.id, n: known + 1 },
              }),
              choice<Action<ChatAction, Server>>({
                server: { kind: "end", id: row.id },
              }),
            ]),
            choice<Action<ChatAction, Server>>({
              server: { kind: "add", n: 1 },
            }),
            choice<Action<ChatAction, Server>>({
              server: { kind: "add", n: 2 },
            }),
          ]
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const sections = snap.column.coordinators;

    // Active coordinators only, General first then by name
    const active = view.coordinators.filter((each) => each.state === "active");

    expect(
      sections.map((section) => section.id).toSorted(),
      "a-section-for-each-active-coordinator-and-no-retired-one",
    ).toEqual(active.map((each) => each.id).toSorted());

    expect(
      sections.map((section) => section.id),
      "general-first-then-by-name",
    ).toEqual(
      sections
        .toSorted(
          (a, b) =>
            Number(b.id === "general") - Number(a.id === "general") ||
            a.name.localeCompare(b.name),
        )
        .map((section) => section.id),
    );

    expect(
      sections.every((section) => section.description !== ""),
      "each-coordinator-shows-its-description",
    ).toEqual(true);

    // The coordinator that stands for an owner: itself, or its successor on
    const known = new Map(view.coordinators.map((each) => [each.id, each]));

    const standsFor = (id: string): string | undefined => {
      let current: string | undefined = id;

      for (let step = 0; step <= known.size; step++) {
        const found: (typeof view.coordinators)[number] | undefined =
          current === undefined ? undefined : known.get(current);

        if (found === undefined) return undefined;

        if (found.state === "active") return found.id;

        current = found.successor ?? undefined;
      }

      return undefined;
    };

    const live = view.sessions.filter((each) => each.state !== "ended");

    for (const each of live) {
      const under = sections.find((section) =>
        section.sessions.some((row) => row.id === each.id),
      );

      expect(
        under?.id,
        `running-${each.id}-sits-under-its-owner-chain`,
      ).toEqual(standsFor(each.coordinator));

      const row = under?.sessions.find((one) => one.id === each.id);

      expect(row?.state, `${each.id}-shows-the-servers-state`).toEqual(
        each.state,
      );
      expect(row?.until ?? null, `${each.id}-shows-the-servers-text`).toEqual(
        each.until,
      );
      expect(row?.unowned, `${each.id}-unowned-mark-follows-the-flag`).toEqual(
        each.flagged,
      );

      const parent = live.find((one) => one.id === each.parent);

      expect(
        row?.nestedUnder ?? null,
        `${each.id}-nests-under-its-parent`,
      ).toEqual(
        parent !== undefined &&
          standsFor(parent.coordinator) === standsFor(each.coordinator)
          ? parent.id
          : null,
      );
    }

    const drawn = sections.flatMap((section) =>
      section.sessions.map((row) => row.id),
    );

    expect(
      drawn.toSorted(),
      "a-session-that-has-ended-isnt-drawn-and-none-twice",
    ).toEqual(live.map((each) => each.id).toSorted());

    for (const section of sections) {
      for (const row of section.sessions) {
        if (row.unowned) {
          expect(section.id, "unowned-only-under-general").toEqual("general");
          expect(row.mark, "unowned-is-marked").toEqual(true);
        } else {
          expect(row.mark, "owned-is-not-marked").toEqual(false);
        }
      }
    }

    // A live change touches the rows it concerns, never a row it doesn't
    const touched = (id: string): boolean => {
      const own = view.sessions.find((each) => each.id === id);
      const parent = view.sessions.find((each) => each.id === own?.parent);

      return (
        own === undefined ||
        own.state === "ended" ||
        version(own.until) > 0 ||
        id.startsWith("ses_add_") ||
        // A session whose parent ended is drawn on its own, so it moves
        parent?.state === "ended" ||
        view.sessions.some((each) => each.parent === id && touched(each.id))
      );
    };

    for (const section of sections) {
      for (const row of section.sessions) {
        if (!touched(row.id))
          expect(row.edits, `${row.id}-untouched-row-is-not-redrawn`).toEqual(
            0,
          );
      }
    }

    // A column that moves between its dock and its sheet starts its areas again
    expect(
      (snap.rpcCalls["sessions.list"] ?? 0) <= 1 + snap.columnMoves,
      "column-lists-sessions-once-per-mount",
    ).toEqual(true);
    expect(snap.column.connection, "column-connected").toEqual("connected");
  },
});
