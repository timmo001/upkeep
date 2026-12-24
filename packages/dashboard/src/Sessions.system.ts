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
 * press, as the harness explains. It also holds the sheets pinned at the
 * column's foot to the command menu's list, in view and opening what is pressed.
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
  directory = "/work",
) =>
  Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.link({
      session: session(id),
      machine,
      runner: "headless",
      directory,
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
  yield* link(
    "ses_up_build",
    "Upkeep: build the column",
    "builder",
    { work: upkeepWork.id },
    "/work/upkeep/src",
  );
  yield* link("ses_up_quick", "Fix a label", "quick", {
    parent: "ses_up_build",
  });
  yield* link("ses_up_inv", "Look into a hang", "investigator", {
    work: upkeepWork.id,
    parent: "ses_up_build",
  });
  yield* link(
    "ses_ke_res",
    "xt: camera research",
    "researcher",
    { work: kestrelWork.id },
    "/work/xx/thing",
  );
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

  // Some agents idle, which the page folds away once they've been so for long enough
  for (const id of ["ses_ke_res", "ses_ma_build", "ses_up_inv", "ses_up_quick"])
    yield* Effect.flatMap(SessionsService.Service, (sessions) =>
      sessions.observe({ session: session(id), state: "idle" }),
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
      role: Schema.String,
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
      name: Schema.String,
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
      role: each.role,
      state: each.state,
      until: each.until ?? null,
      coordinator: each.owner.coordinator,
      parent: each.owner.parent ?? null,
      flagged: each.owner.flagged === "unowned",
    })),
    coordinators: coordinators.map((each) => ({
      id: each.id,
      name: each.name,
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
  choices: (w, snap) => {
    const rows = serverView(w, View)
      .sessions.filter(
        (each) => each.state !== "ended" && each.role !== "coordinator",
      )
      .map((each) => ({ id: each.id, version: version(each.until) }));

    // The rows the page draws, which are the ones a person can act on
    const drawnRows = snap.column.coordinators.flatMap((section) =>
      section.sessions.map((row) => row.id),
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
      ...launchers.map((id) =>
        choice<Action<ChatAction, Server>>({
          page: { kind: "sheet-pick", id },
        }),
      ),
      choice<Action<ChatAction, Server>>({ page: { kind: "more-press" } }),
      choice<Action<ChatAction, Server>>({ page: { kind: "close" } }),
      ...snap.column.folds.map((fold) =>
        choice<Action<ChatAction, Server>>({
          page: { kind: "fold-key", id: fold.id },
        }),
      ),
      ...(snap.column.skewed
        ? []
        : [
            choice<Action<ChatAction, Server>>({ page: { kind: "skew" } }),
            // A new coordinator, and one whose repository is already Kestrel's
            ...[
              { name: "Pond life", repo: "timmo001/pond" },
              { name: "Koi", repo: "timmo001/kestrel" },
            ].map((typed) =>
              choice<Action<ChatAction, Server>>({
                page: { kind: "add-coordinator", ...typed },
              }),
            ),
            ...drawnRows.flatMap((id) => [
              ...(["context", "key", "more"] as const).map((via) =>
                choice<Action<ChatAction, Server>>({
                  page: { kind: "row-menu", id, via },
                }),
              ),
              choice<Action<ChatAction, Server>>({
                page: { kind: "row-stop", id },
              }),
              choice<Action<ChatAction, Server>>({
                page: { kind: "row-archive", id },
              }),
            ]),
            ...(drawnRows.length >= 2
              ? [
                  choice<Action<ChatAction, Server>>({
                    page: { kind: "bulk-archive", ids: drawnRows.slice(0, 2) },
                  }),
                ]
              : []),
          ]),
      // Tear-browser stops a stream reaching the page after a press (see the
      // harness), so the server changes things only before one
      ...(snap.inputs === 0
        ? [
            ...rows.flatMap(({ id, version: known }) => [
              choice<Action<ChatAction, Server>>({
                server: { kind: "touch", id, n: known + 1 },
              }),
              choice<Action<ChatAction, Server>>({
                server: { kind: "end", id },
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

    expect(
      view.coordinators.filter((each) => each.name === "Pond life").length <= 1,
      "pressing-add-twice-adds-one-coordinator",
    ).toEqual(true);
    expect(
      view.coordinators.filter((each) => each.name === "Koi"),
      "a-clashing-repository-adds-nothing",
    ).toEqual([]);

    const adding = snap.column.adding;

    if (adding !== null && !adding.busy) {
      if (adding.name === "Koi" && adding.open) {
        expect(adding.errors, "a-clash-says-whose-the-repository-is").toEqual([
          "timmo001/kestrel already belongs to Kestrel",
        ]);
        expect(adding.values, "a-clash-keeps-what-was-typed").toEqual([
          "Koi",
          "Looks after things",
          "timmo001/kestrel",
          "",
        ]);
      }

      if (
        adding.name === "Pond life" &&
        !adding.open &&
        snap.chat.last === "add-coordinator" &&
        view.coordinators.some((each) => each.name === "Pond life")
      )
        expect(adding.selected, "an-added-coordinator-is-the-open-one").toEqual(
          "pond-life",
        );
    }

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

    expect(snap.column.navList, "the-column-is-a-groundwork-nav-list").toEqual(
      true,
    );

    // Agents hang off their coordinator on Groundwork's tree lines, one set for each nested row
    expect(snap.column.tree, "the-column-draws-tree-lines").toEqual(true);

    if (sections.some((section) => section.sessions.length > 0))
      expect(
        snap.column.treeLines > 0,
        "a-nested-row-draws-its-tree-lines",
      ).toEqual(true);

    expect(
      snap.column.coordinators.every((section) => section.name !== ""),
      "a-coordinator-row-shows-its-name",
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

    // A coordinator's own session is its row's state, not a row of its own
    const live = view.sessions.filter(
      (each) => each.state !== "ended" && each.role !== "coordinator",
    );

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

    // Agents idle for long enough sit in their group's Idle row: an agent and
    // everything under it that's idle, as the page works it out. The open
    // session never folds, so a suite with one open doesn't check it
    const nestedIn = (child: (typeof live)[number]) => {
      const parent = live.find((one) => one.id === child.parent);

      return parent !== undefined &&
        standsFor(parent.coordinator) === standsFor(child.coordinator)
        ? parent
        : undefined;
    };

    const stale = (each: (typeof live)[number]): boolean =>
      each.state === "idle" &&
      live.filter((one) => nestedIn(one) === each).every(stale);

    const subtree = (each: (typeof live)[number]): ReadonlyArray<string> => [
      each.id,
      ...live.filter((one) => nestedIn(one) === each).flatMap(subtree),
    ];

    const folding =
      snap.column.skewed && snap.chat.worker === ""
        ? live.filter((each) => nestedIn(each) === undefined && stale(each))
        : [];

    const folded = new Set(folding.flatMap(subtree));

    if (snap.column.skewed && snap.chat.worker === "") {
      expect(
        snap.column.folds.reduce((total, fold) => total + fold.count, 0),
        "idle-rows-count-every-agent-that-has-been-idle-long-enough",
      ).toEqual(folded.size);

      for (const fold of snap.column.folds) {
        expect(
          fold.count,
          `idle-row-of-${fold.id}-counts-its-own-agents`,
        ).toEqual(
          folding
            .filter((each) => standsFor(each.coordinator) === fold.id)
            .flatMap(subtree).length,
        );
      }
    } else {
      expect(
        snap.column.folds.length,
        "nothing-folds-until-an-agent-has-been-idle-for-long",
      ).toEqual(0);
    }

    expect(
      drawn.filter((id) => !folded.has(id)).toSorted(),
      "a-session-that-has-ended-isnt-drawn-and-none-twice",
    ).toEqual(
      live
        .map((each) => each.id)
        .filter((id) => !folded.has(id))
        .toSorted(),
    );

    expect(
      new Set(drawn).size,
      "a-session-is-drawn-at-most-once-folded-or-not",
    ).toEqual(drawn.length);

    // A session's menu: Open first, Stop only in a turn, the copies, Select,
    // and Archive last; it opened
    const { menu, bulk } = snap.column;

    if (menu !== null) {
      expect(menu.open, `menu-opens-by-${menu.via}-on-${menu.id}`).toEqual(
        true,
      );
      expect(menu.items[0], "menu-opens-with-open").toEqual("open");
      expect(menu.items.at(-1), "menu-ends-with-archive").toEqual("archive");
      expect(
        menu.items.includes("stop"),
        `menu-of-${menu.id}-offers-stop-only-in-a-turn`,
      ).toEqual(["running", "waiting", "permission"].includes(menu.state));
      expect(
        ["copy-id", "copy-resume", "select-like"].every((value) =>
          menu.items.includes(value),
        ),
        "menu-has-the-copies-and-select",
      ).toEqual(true);
    }

    // Enter or Space on an Idle row's label opens or closes it, as a press does
    if (snap.column.foldKey !== null)
      expect(
        snap.column.foldKey.after,
        `enter-on-the-idle-row-of-${snap.column.foldKey.id}-toggles-it`,
      ).toEqual(!snap.column.foldKey.before);

    // Bulk archive lists what was ticked, and the sessions it ended are gone
    if (bulk !== null) {
      expect(bulk.heading !== "", "bulk-dialog-has-a-heading").toEqual(true);
      expect(
        bulk.titles.length,
        "bulk-dialog-lists-each-session-ticked",
      ).toEqual(bulk.ticked);
    }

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

    // A row's repository is its folder's, named in the badge unless it is its
    // group's own; the topic is the title without its prefix, capitalised
    const rowOf = (id: string) =>
      sections
        .flatMap((section) => section.sessions)
        .find((row) => row.id === id);

    const built = rowOf("ses_up_build");
    const researched = rowOf("ses_ke_res");

    if (built !== undefined)
      expect(
        built.label,
        "the-groups-own-repository-has-no-badge-and-no-prefix",
      ).toEqual("Build the column");

    if (researched !== undefined)
      expect(
        researched.label,
        "another-repository-is-the-badge-above-the-topic",
      ).toEqual("[XX] Thing Camera research");

    for (const row of sections.flatMap((section) => section.sessions)) {
      expect(row.label !== "", "a-row-always-says-something").toEqual(true);
    }

    // The sheets are pinned at the column's foot, those the command menu offers,
    // the less used ones folded behind Show more, with Decisions' count the
    // header shows, the open sheet marked, kept in view however long the tree,
    // and each press opens its sheet
    const { sheets } = snap.column;

    expect(sheets.keys, "the-column-always-lists-three-sheets").toEqual([
      "decisions",
      "pull-requests",
      "automations",
    ]);
    expect(sheets.more.keys, "show-more-holds-the-rest").toEqual([
      "activity",
      "commits",
      "work",
      "settings",
    ]);
    // Shut until pressed, then as it was left, through sheets opened another way
    // and the column drawn again
    expect(sheets.more.open, "show-more-is-as-it-was-left").toEqual(
      sheets.more.pressed,
    );
    expect(sheets.chip, "decisions-carries-the-count-the-header-shows").toEqual(
      (snap.heldCount ?? 0) > 0 ? String(snap.heldCount) : "",
    );
    expect(
      [sheets.current, sheets.more.current],
      "the-open-sheet-is-marked-current",
    ).toEqual([snap.sheet ?? "", snap.sheet ?? ""]);

    if (sheets.foot !== null)
      expect(
        sheets.foot.top >= 0 && sheets.foot.bottom <= snap.windowHeight + 1,
        "the-sheets-stay-in-view-below-a-long-tree",
      ).toEqual(true);

    if (sheets.picked !== null)
      expect(
        sheets.picked.sheet,
        `pressing-${sheets.picked.id}-in-the-column-opens-it`,
      ).toEqual(sheets.picked.id);

    // The left column moving between its dock and its sheet starts its areas
    // again; the command menu lists sessions once as the page gets its server
    expect(
      (snap.rpcCalls["sessions.list"] ?? 0) <= 2 + snap.leftMoves,
      "column-lists-sessions-once-per-mount",
    ).toEqual(true);
    expect(snap.column.connection, "column-connected").toEqual("connected");
  },
});
