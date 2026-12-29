/**
 * Properties of the session menu and Select mode: a menu always opens with
 * Open and ends with a danger Archive after a separator, Stop is there only
 * while a session is in a turn, and a coordinator's has no "Select all like
 * this". A preset never ticks a coordinator's own session or one mid-work,
 * and each takes only what it says. An agent folds into the Idle row only
 * when idle past six hours and not open, asking, or holding a younger child,
 * and every session is still on exactly one row.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, MachineId, SessionId, WorkId } from "@upkeep/api/ids";
import { type Move, MoveId } from "@upkeep/api/moves/Schema";
import { Schema } from "effect";
import {
  archiveSummary,
  idleFoldAfter,
  machinesOf,
  menuItems,
  presetIds,
  presetOf,
  rowActionOf,
  staleIdle,
} from "./menu.ts";
import { foldKey, navOf, parseKey, sessionsOn } from "./nav.ts";
import type { Branch, Node, Row } from "./tree.ts";

const hour = 60 * 60 * 1000;

const now = 1_000 * hour;

const states = [
  "starting",
  "running",
  "waiting",
  "compacting",
  "idle",
  "ended",
] as const;

const coordinator = Schema.decodeUnknownSync(Coordinator)({
  id: "upkeep",
  name: "Upkeep",
  state: "active",
  description: "",
  remit: { repos: [], ownerGlobs: [], paths: [], machines: [], topics: [] },
});

const rowOf = (
  index: number,
  state: string,
  age: number,
  extra: Partial<Row> = {},
): Row => ({
  id: SessionId.make(`ses_${index}`),
  title: `agent ${index % 3}`,
  role: "worker",
  state,
  until: undefined,
  coordinator: CoordinatorId.make("upkeep"),
  work: undefined,
  parent: undefined,
  unowned: false,
  directory: undefined,
  machine: index % 2 === 0 ? "station" : "desktop",
  since: index,
  stateSince: now - age,
  ...extra,
});

const state = gen.constantFrom(...states);

const age = gen.int({ min: 0, max: 200 * 24 }).map((hours) => hours * hour);

const agent = gen.tuple(state, age);

const rowsOf = (agents: ReadonlyArray<readonly [string, number]>) =>
  agents.map(([each, old], index) => rowOf(index, each, old));

const branchOf = (rows: ReadonlyArray<Row>): Branch => ({
  coordinator,
  work: [],
  sessions: rows.map((row): Node => ({ row, children: [] })),
});

propTest(
  "a menu opens with Open and ends with a danger Archive after a separator, and Stop only shows in a turn",
  property(state, gen.bool(), (each, own) => {
    const items = menuItems(SessionId.make("ses_1"), {
      title: "t",
      state: each,
      coordinator: own,
    });

    expect(items[0]?.value).toBe("open");

    const last = items.at(-1);

    expect(last?.value).toBe("archive");
    expect(last?.danger).toBe(true);
    expect(last?.separator).toBe(true);

    expect(items.some((item) => item.value === "stop")).toBe(
      each === "running" || each === "waiting",
    );

    expect(items.some((item) => item.value === "select-like")).toBe(!own);

    for (const item of items)
      expect(rowActionOf(item.value ?? "")).toBeDefined();
  }),
);

propTest(
  "only a coordinator's menu offers the home screen, after Switch model, and only where it can be pinned",
  property(state, gen.bool(), gen.bool(), (each, own, pin) => {
    const values = menuOf({ coordinator: own, pin }, each).map(
      (item) => item.value,
    );

    expect(values.includes("pin")).toBe(own && pin);

    if (own && pin)
      expect(values.indexOf("pin")).toBe(values.indexOf("model") + 1);
  }),
);

const moveOf = (state: Move["state"]): Move => ({
  id: MoveId.make("move_1"),
  session: SessionId.make("ses_1"),
  title: "t",
  from: MachineId.make("station"),
  to: MachineId.make("desktop"),
  state,
  sessions: [SessionId.make("ses_1")],
  message: null,
  createdAt: now,
  updatedAt: now,
});

const whereOf = (
  online: ReadonlyArray<string>,
  targets: ReadonlyArray<string>,
  desktops: ReadonlyArray<string> = [],
) => ({
  known: true,
  online: new Set(online),
  targets,
  desktops,
  names: new Map<string, string>(),
});

const menuOf = (
  extra: Partial<Parameters<typeof menuItems>[1]>,
  each = "idle",
) =>
  menuItems(SessionId.make("ses_1"), {
    title: "t",
    state: each,
    coordinator: false,
    ...extra,
  });

const itemOf = (items: ReturnType<typeof menuOf>, value: string) =>
  items.find((item) => item.value === value);

propTest(
  "Rename, Switch model, Bring to front and Move follow Open in that order, then Stop and the copies",
  property(state, gen.bool(), (each, own) => {
    const values = menuOf(
      {
        machine: "station",
        coordinator: own,
        where: whereOf(
          ["station", "desktop"],
          ["desktop", "station"],
          ["desktop"],
        ),
      },
      each,
    ).map((item) => item.value);

    expect(values.slice(0, 5)).toEqual([
      "open",
      "rename",
      "model",
      "focus",
      "move",
    ]);

    if (values.includes("stop")) expect(values[5]).toBe("stop");
  }),
);

propTest(
  "a waiting start offers only Open, Copy session ID and Cancel start, whatever its state and machines, and no preset or machine takes it",
  property(state, gen.bool(), (each, own) => {
    const items = menuOf(
      {
        machine: "station",
        coordinator: own,
        queued: true,
        where: whereOf(["station", "desktop"], ["desktop"], ["desktop"]),
      },
      each,
    );

    expect(items.map((item) => [item.value, item.label])).toEqual([
      ["open", "Open"],
      ["copy-id", "Copy session ID"],
      ["archive", "Cancel start"],
    ]);

    const rows = [
      rowOf(1, "idle", 0, { queued: true, title: "t", machine: "station" }),
    ];

    for (const preset of [
      { kind: "idle" },
      { kind: "older", days: 1 },
      { kind: "title", title: "t" },
      { kind: "machine", machine: "station" },
    ] as const)
      expect(presetIds(preset, rows, new Set(), 10 * 86_400_000)).toEqual([]);

    expect(machinesOf(rows)).toEqual([]);
  }),
);

propTest(
  "Move is offered to any machine but its own, and is greyed out with a reason while it's moving or its machine is offline",
  property(
    state,
    gen.bool(),
    gen.constantFrom(undefined, "moving" as const, "landed" as const),
    (each, online, open) => {
      const items = menuOf(
        {
          machine: "station",
          move: open === undefined ? undefined : moveOf(open),
          where: whereOf(online ? ["station", "desktop"] : ["desktop"], [
            "desktop",
            "station",
          ]),
        },
        each,
      );

      const item = itemOf(items, "move");

      expect(item?.label).toBe("Move to another machine");

      if (open !== undefined) {
        expect(item?.disabled).toBe(true);
        expect(item?.description).toBe(
          open === "landed" ? "Landed on Desktop" : "Moving to Desktop",
        );
      } else if (!online) {
        expect(item?.disabled).toBe(true);
        expect(item?.description).toBe(
          "Station is offline, so it can move once it's back",
        );
      } else {
        expect(item?.disabled).toBeFalsy();
      }
    },
  ),
);

propTest(
  "Rename is greyed out with a reason while its machine is offline or an open move holds it, and offered otherwise",
  property(
    state,
    gen.bool(),
    gen.constantFrom(
      undefined,
      "moving" as const,
      "waiting" as const,
      "landed" as const,
    ),
    (each, online, open) => {
      const item = itemOf(
        menuOf(
          {
            machine: "station",
            move: open === undefined ? undefined : moveOf(open),
            where: whereOf(online ? ["station"] : ["desktop"], ["desktop"]),
          },
          each,
        ),
        "rename",
      );

      expect(item?.label).toBe("Rename");

      if (open !== undefined) {
        expect(item?.disabled).toBe(true);
        expect(item?.description).toContain("moving to Desktop");
      } else if (!online) {
        expect(item?.disabled).toBe(true);
        expect(item?.description).toBe(
          "Station is offline, so it can be renamed once it's back",
        );
      } else {
        expect(item?.disabled).toBeFalsy();
      }
    },
  ),
);

propTest(
  "Bring to front is greyed out with a reason while no Herdr desktop is connected or the session's machine is offline, and offered otherwise",
  property(state, gen.bool(), gen.bool(), (each, online, desktop) => {
    const item = itemOf(
      menuOf(
        {
          machine: "station",
          where: whereOf(
            online ? ["station"] : ["laptop"],
            ["laptop"],
            desktop ? ["laptop"] : [],
          ),
        },
        each,
      ),
      "focus",
    );

    expect(item?.label).toBe("Bring to front");

    if (!desktop) {
      expect(item?.disabled).toBe(true);
      expect(item?.description).toBe("No Herdr desktop is connected");
    } else if (!online) {
      expect(item?.disabled).toBe(true);
      expect(item?.description).toBe(
        "Station is offline, so it can come to the front once it's back",
      );
    } else {
      expect(item?.disabled).toBeFalsy();
    }
  }),
);

propTest(
  "Switch model says the model, and when a turn runs that a new one waits for its next step, and is greyed out offline or moving",
  property(state, gen.bool(), gen.bool(), (each, online, moving) => {
    const item = itemOf(
      menuOf(
        {
          model: "Opus",
          machine: "station",
          ...(moving && { move: moveOf("waiting") }),
          where: whereOf(online ? ["station"] : [], ["desktop", "station"], []),
        },
        each,
      ),
      "model",
    );

    expect(item?.label).toBe("Switch model");
    expect(item?.disabled === true).toBe(moving || !online);

    if (!moving && online)
      expect(item?.description).toBe(
        each === "running" || each === "waiting"
          ? "Opus. A new one applies from its next step"
          : "Opus",
      );
  }),
);

propTest(
  "before the machines are listed nothing is greyed out for being offline or having no desktop",
  property(state, (each) => {
    const items = menuOf({ machine: "station" }, each);

    expect(itemOf(items, "rename")?.disabled).toBeFalsy();
    expect(itemOf(items, "model")?.disabled).toBeFalsy();
    expect(itemOf(items, "focus")?.disabled).toBeFalsy();
  }),
);

propTest(
  "a session whose move is waiting offers Cancel move in place of Move, and one with nowhere else to go offers neither",
  property(state, gen.bool(), (each, alone) => {
    const waiting = menuOf(
      {
        machine: "station",
        move: moveOf("waiting"),
        where: whereOf(["station"], ["desktop", "station"]),
      },
      each,
    );

    expect(itemOf(waiting, "cancel-move")?.disabled).toBeFalsy();
    expect(waiting.some((item) => item.value === "move")).toBe(false);

    const none = menuOf(
      {
        machine: alone ? "station" : undefined,
        where: whereOf(["station"], alone ? ["station"] : ["desktop"]),
      },
      each,
    );

    expect(none.some((item) => item.value === "move")).toBe(false);
    expect(none.some((item) => item.value === "cancel-move")).toBe(false);
  }),
);

propTest(
  "Copy resume command and Move don't share an icon with anything else in the menu",
  property(state, gen.bool(), (each, own) => {
    const icons = menuOf(
      {
        machine: "station",
        coordinator: own,
        where: whereOf(["station", "desktop"], ["desktop", "station"]),
      },
      each,
    )
      .map((item) => item.icon)
      .filter((icon) => icon !== undefined);

    expect(new Set(icons).size).toBe(icons.length);
  }),
);

propTest(
  "no preset ticks a coordinator's own session or a session mid-work",
  property(
    gen.array(agent, { minLength: 0, maxLength: 12 }),
    gen.constantFrom(
      "older:1",
      "older:3",
      "older:7",
      "idle",
      "finished",
      "machine:station",
    ),
    (agents, value) => {
      const rows = [
        ...rowsOf(agents),
        rowOf(99, "idle", 30 * 24 * hour, { role: "coordinator" }),
      ];

      const preset = presetOf(value);

      if (preset === undefined || preset === "clear") throw new Error(value);

      const ticked = new Set(presetIds(preset, rows, new Set<WorkId>(), now));

      for (const row of rows) {
        if (!ticked.has(row.id)) continue;

        expect(row.role).not.toBe("coordinator");
        expect(["running", "waiting", "starting", "compacting"]).not.toContain(
          row.state,
        );
      }
    },
  ),
);

propTest(
  "Older than N days takes only what has been in its state longer, and Idle only idle sessions",
  property(gen.array(agent, { minLength: 0, maxLength: 12 }), (agents) => {
    const rows = rowsOf(agents);

    for (const days of [1, 3, 7])
      for (const id of presetIds(
        { kind: "older", days },
        rows,
        new Set<WorkId>(),
        now,
      )) {
        const row = rows.find((each) => each.id === id);

        expect(now - (row?.stateSince ?? now)).toBeGreaterThan(
          days * 24 * hour,
        );
      }

    for (const id of presetIds({ kind: "idle" }, rows, new Set<WorkId>(), now))
      expect(rows.find((each) => each.id === id)?.state).toBe("idle");
  }),
);

propTest(
  "finished workers are idle ones whose work isn't open",
  property(gen.bool(), (isOpen) => {
    const work = WorkId.make("work_1");
    const row = rowOf(1, "idle", 0, { work });

    const ids = presetIds(
      { kind: "finished" },
      [row, rowOf(2, "idle", 0)],
      new Set(isOpen ? [work] : []),
      now,
    );

    expect(ids).toEqual(isOpen ? [] : [row.id]);
  }),
);

propTest(
  "the machines offered are the sorted, distinct machines of agents, never a coordinator's",
  property(gen.array(agent, { minLength: 0, maxLength: 12 }), (agents) => {
    const machines = machinesOf([
      ...rowsOf(agents),
      rowOf(99, "idle", 0, { role: "coordinator", machine: "server" }),
    ]);

    expect(machines).toEqual([...new Set(machines)].toSorted());
    expect(machines).not.toContain("server");
  }),
);

propTest(
  "an agent folds into the Idle row only when idle past six hours, and every session stays on exactly one row",
  property(gen.array(agent, { minLength: 0, maxLength: 12 }), (agents) => {
    const rows = rowsOf(agents);

    const items = navOf({
      branches: [branchOf(rows)],
      unread: new Map(),
      asking: new Map(),
      repositories: [],
      work: [],
      now,
    });

    const children = items[0]?.children ?? [];

    const fold = children.find(
      (item) => item.value === foldKey(coordinator.id),
    );

    const folded = new Set(sessionsOn(fold?.children ?? []));

    for (const row of rows)
      expect(folded.has(row.id)).toBe(staleIdle(row, now));

    const all = sessionsOn(items);

    expect(all.toSorted()).toEqual(rows.map((row) => row.id).toSorted());

    const parsed = parseKey(fold?.value ?? "");

    if (fold !== undefined) {
      expect(parsed).toEqual({ fold: coordinator.id });
      expect(fold.label).toBe(`Idle (${folded.size})`);
      expect(fold.open).toBeFalsy();
    }
  }),
);

propTest(
  "the open session and one asking a permission never fold away, and selecting opens the Idle row",
  property(gen.int({ min: 0, max: 5 }), (index) => {
    const rows = [0, 1, 2, 3, 4, 5].map((each) =>
      rowOf(each, "idle", idleFoldAfter + 5 * hour),
    );

    const kept = rows[index];

    if (kept === undefined) throw new Error("no row");

    const shown = (input: {
      keep?: SessionId;
      asking?: Map<SessionId, number>;
      ticked?: Set<SessionId>;
    }) =>
      navOf({
        branches: [branchOf(rows)],
        unread: new Map(),
        asking: input.asking ?? new Map(),
        repositories: [],
        work: [],
        now,
        ...(input.keep !== undefined && { keep: input.keep }),
        ...(input.ticked !== undefined && { ticked: input.ticked }),
      })[0]?.children ?? [];

    const open = shown({ keep: kept.id });

    expect(open.some((item) => item.value === `session:${kept.id}`)).toBe(true);

    const asking = shown({ asking: new Map([[kept.id, 1]]) });

    expect(asking.some((item) => item.value === `session:${kept.id}`)).toBe(
      true,
    );

    const selecting = shown({ ticked: new Set() });

    expect(
      selecting.find((item) => item.value?.startsWith("idle:"))?.open,
    ).toBe(true);
  }),
);

propTest(
  "a coordinator's own session never folds away",
  property(age, (old) => {
    expect(staleIdle(rowOf(1, "idle", old, { role: "coordinator" }), now)).toBe(
      false,
    );
  }),
);

propTest(
  "the archive toast says nothing for one session that went, a count for several, and names and why for each failure",
  property(
    gen.int({ min: 1, max: 8 }),
    gen.int({ min: 0, max: 8 }),
    (total, failures) => {
      const failed = Array.from(
        { length: Math.min(failures, total) },
        (_, i) => `t${i}`,
      );

      const said = archiveSummary(total, failed, "denied");

      if (failed.length === 0) {
        expect(said?.tone ?? "success").toBe("success");
        expect(said === undefined).toBe(total === 1);

        return;
      }

      expect(said?.tone).toBe("danger");
      expect(said?.message).toContain("denied");

      for (const title of failed) expect(said?.message).toContain(title);
    },
  ),
);
