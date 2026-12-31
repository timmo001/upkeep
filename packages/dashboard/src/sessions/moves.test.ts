/**
 * Properties of what the page makes of moves: a change applied to the list
 * keeps each move once, newest first, and never takes a move back to an older
 * state; an open move holds the session it was asked for and the sessions it
 * carries, and an ended one holds none; the chat says an open move, or a
 * failure within the hour that nothing has moved the session since; a row's
 * chip says where it's moving to, under a permission and above its state.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import type { Machine } from "@upkeep/api/machines/Schema";
import { type Move, MoveId, type MoveState } from "@upkeep/api/moves/Schema";
import { Profile, type Session } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import { chipOf } from "./nav.ts";
import {
  applyMove,
  elsewhereOf,
  failedFor,
  heldBy,
  holding,
  isOnline,
  lastFirst,
  latest,
  machineLabel,
  noWhere,
  unreachableNote,
} from "./moves.ts";
import { renamedTo } from "./title.ts";
import type { Row } from "./tree.ts";

const now = 1_000 * failedFor;

const states: ReadonlyArray<MoveState> = [
  "moving",
  "waiting",
  "landed",
  "done",
  "failed",
  "cancelled",
];

const open = new Set<MoveState>(["moving", "waiting", "landed"]);

const moveOf = (
  index: number,
  state: MoveState,
  extra: Partial<Move> = {},
): Move => ({
  id: MoveId.make(`move_${index}`),
  session: SessionId.make(`ses_${index}`),
  title: `t${index}`,
  from: MachineId.make("station"),
  to: MachineId.make("desktop"),
  state,
  sessions: [SessionId.make(`ses_${index}`), SessionId.make(`ses_w${index}`)],
  message: null,
  createdAt: index,
  updatedAt: index,
  ...extra,
});

const state = gen.constantFrom(...states);

const change = gen.tuple(
  gen.int({ min: 0, max: 5 }),
  state,
  gen.int({ min: 0, max: 20 }),
);

const row: Row = {
  id: SessionId.make("ses_1"),
  title: "t",
  role: "worker",
  state: "running",
  until: undefined,
  coordinator: CoordinatorId.make("upkeep"),
  work: undefined,
  parent: undefined,
  unowned: false,
  directory: undefined,
  since: 0,
  stateSince: now,
};

propTest(
  "changes leave each move once, newest first, and a move is never taken back to an older state",
  property(gen.array(change, { minLength: 0, maxLength: 20 }), (changes) => {
    const moves = changes.reduce<ReadonlyArray<Move>>(
      (list, [index, each, at]) =>
        applyMove(list, moveOf(index, each, { updatedAt: at })),
      [],
    );

    expect(new Set(moves.map((move) => move.id)).size).toBe(moves.length);

    expect(moves.map((move) => move.createdAt)).toEqual(
      moves.map((move) => move.createdAt).toSorted((a, b) => b - a),
    );

    for (const move of moves) {
      const newest = Math.max(
        ...changes
          .filter(([index]) => index === move.createdAt)
          .map(([, , at]) => at),
      );

      expect(move.updatedAt).toBe(newest);
    }
  }),
);

propTest(
  "an open move holds the session it was asked for and each one it carries; an ended one holds none",
  property(state, (each) => {
    const moves = [moveOf(1, each)];

    for (const session of ["ses_1", "ses_w1"]) {
      const held = holding(moves, SessionId.make(session));

      expect(held !== undefined).toBe(open.has(each));
      expect(heldBy(moves).has(SessionId.make(session))).toBe(open.has(each));
    }

    expect(holding(moves, SessionId.make("ses_other"))).toBeUndefined();
  }),
);

propTest(
  "the chat says an open move, or a failure within the hour that no later move has followed, and nothing else",
  property(
    state,
    gen.int({ min: 0, max: 2 * failedFor }),
    gen.bool(),
    (each, age, later) => {
      const earlier = moveOf(1, each, { updatedAt: now - age, createdAt: 1 });

      const moves = later
        ? [
            moveOf(2, "done", { sessions: earlier.sessions, createdAt: 2 }),
            earlier,
          ]
        : [earlier];

      const said = latest(moves, SessionId.make("ses_1"), now);

      if (open.has(each)) {
        expect(said?.id).toBe(earlier.id);

        return;
      }

      const shows = each === "failed" && age < failedFor && !later;

      expect(said?.id).toBe(shows ? earlier.id : undefined);
    },
  ),
);

propTest(
  "a row's chip says where it's moving to while its move is moving or waiting, under a permission and over its state",
  property(state, gen.int({ min: 0, max: 3 }), (each, asks) => {
    const move = moveOf(1, each);
    const { chip, tone } = chipOf(row, asks, now, move);

    if (asks > 0) {
      expect(chip.startsWith("permission")).toBe(true);
      expect(tone).toBe("danger");
    } else if (each === "moving" || each === "waiting") {
      expect(chip).toBe(`${each} → desktop`);
      expect(tone).toBe(each === "moving" ? "info" : "warning");
    } else {
      expect(chip.startsWith("running")).toBe(true);
    }
  }),
);

propTest(
  "nothing is called offline before the machines have been listed",
  property(gen.constantFrom("station", "desktop", "laptop"), (machine) => {
    expect(isOnline(noWhere, machine)).toBe(true);
    expect(
      isOnline(
        {
          known: true,
          online: new Set(),
          targets: [],
          desktops: [],
          names: new Map(),
        },
        machine,
      ),
    ).toBe(false);
  }),
);

const machineOf = (
  id: string,
  connected: boolean,
  tools: ReadonlyArray<string>,
  name?: string,
  more: Partial<
    Pick<Machine, "awaySince" | "restart" | "lastSeen" | "capabilities">
  > = {},
): Machine => ({
  id: MachineId.make(id),
  ...(name !== undefined && { name }),
  version: "0",
  protocol: 20,
  capabilities: { os: "linux", arch: "x64", runners: [], tools, steps: [] },
  placement: {
    lanes: 2,
    takesRuns: true,
    takesSessions: true,
    herdrHome: false,
  },
  connected,
  lastSeen: DateTime.makeUnsafe(0),
  startedAt: DateTime.makeUnsafe(0),
  ...more,
});

propTest(
  "a desktop is a connected machine with both herdr-app and hc, listed by name",
  property(
    gen.array(gen.tuple(gen.bool(), gen.bool(), gen.bool()), {
      minLength: 0,
      maxLength: 6,
    }),
    (flags) => {
      const machines = flags.map(([connected, app, hc], index) =>
        machineOf(`m${String.fromCharCode(97 + 5 - index)}`, connected, [
          ...(app ? ["herdr-app"] : []),
          ...(hc ? ["hc"] : []),
        ]),
      );

      const { desktops } = elsewhereOf(machines, []);

      expect(desktops).toEqual(
        machines
          .filter(
            (machine, index) =>
              machine.connected &&
              flags[index]?.[1] === true &&
              flags[index]?.[2] === true,
          )
          .map((machine) => machine.id)
          .toSorted((a, b) => a.localeCompare(b)),
      );
    },
  ),
);

propTest(
  "a machine is called by its name when it has one, and by its id with the first letter capitalised when it hasn't, in its label and a row's chip",
  property(
    gen.array(gen.tuple(gen.constantFrom("a", "b", "c", "d"), gen.bool()), {
      minLength: 0,
      maxLength: 4,
    }),
    gen.constantFrom("a", "b", "c", "d"),
    (flags, to) => {
      const machines = [...new Map(flags).entries()].map(([id, named]) =>
        machineOf(id, true, [], named ? `Name of ${id}` : undefined),
      );

      const names = elsewhereOf(machines, []).names;
      const found = machines.find((machine) => machine.id === to);

      expect(machineLabel(names, to)).toBe(
        found?.name ?? `${to.toUpperCase()}`,
      );
      expect(
        chipOf(
          row,
          0,
          now,
          moveOf(1, "moving", { to: MachineId.make(to) }),
          names,
        ).chip,
      ).toBe(`moving → ${found?.name ?? to}`);
    },
  ),
);

propTest(
  "the machine picked last is offered first and the rest keep their order; a last pick that isn't there changes nothing",
  property(
    gen.array(gen.constantFrom("a", "b", "c", "d"), {
      minLength: 0,
      maxLength: 4,
    }),
    gen.constantFrom("a", "b", "c", "d", "z", undefined),
    (picks, last) => {
      const machines: Array<string> = [...new Set(picks)];
      const listed = lastFirst(machines, last);

      expect([...listed].toSorted()).toEqual([...machines].toSorted());

      if (last !== undefined && machines.includes(last))
        expect(listed[0]).toBe(last);
      else expect(listed).toEqual(machines);

      expect(listed.filter((machine) => machine !== last)).toEqual(
        machines.filter((machine) => machine !== last),
      );
    },
  ),
);

propTest(
  "a rename saves the trimmed title, and nothing when it's empty or the one it has",
  property(gen.string(), gen.string(), (draft, title) => {
    const saved = renamedTo(draft, title);

    if (draft.trim() === "" || draft.trim() === title.trim())
      expect(saved).toBeUndefined();
    else expect(saved).toBe(draft.trim());

    expect(renamedTo(` ${title} `, title)).toBeUndefined();
  }),
);

propTest(
  "an unreachable session says its machine, what it is doing and since when, and only that it was not reachable when the worker said nothing",
  property(gen.string({ maxLength: 6 }), (installed) => {
    const clock = (at: Date) => `t${at.getTime()}`;
    const away = DateTime.makeUnsafe(5_000);
    const gone = machineOf("box", false, [], undefined, { awaySince: away });
    const names = new Map([["box", "Box"]]);

    // A worker that announced no restart, or an older server that sends no reason
    expect(unreachableNote(gone, names, clock, 5_000)).toBe(
      "Box hasn't been reachable since t5000.",
    );

    expect(
      unreachableNote(
        machineOf("box", false, [], undefined, {
          lastSeen: DateTime.makeUnsafe(7_000),
        }),
        names,
        clock,
        7_000,
      ),
    ).toBe("Box hasn't been reachable since t7000.");

    const restarting = machineOf("box", false, [], undefined, {
      awaySince: away,
      restart: { installed: `r${installed}9`, since: away },
    });

    expect(unreachableNote(restarting, names, clock, 5_000)).toBe(
      `Box is restarting onto r${installed}9 (since t5000). Messages show again once it's back.`,
    );

    expect(unreachableNote(undefined, names, clock, 5_000)).toBe(
      "The machine running this session isn't reachable.",
    );
  }),
);

test("an unreachable session says when its machine is shutting down, rebooting or was stopped, and a stop isn't said to come back", () => {
  const clock = (at: Date) => `t${at.getTime()}`;
  const away = DateTime.makeUnsafe(5_000);
  const names = new Map([["box", "Box"]]);

  const noteFor = (reason: "stopped" | "shutting-down" | "rebooting") =>
    unreachableNote(
      machineOf("box", false, [], undefined, {
        awaySince: away,
        restart: { reason, since: away },
      }),
      names,
      clock,
      5_000,
    );

  expect(noteFor("shutting-down")).toBe(
    "Box is shutting down (since t5000). Messages show again once it's back.",
  );

  expect(noteFor("rebooting")).toBe(
    "Box is rebooting (since t5000). Messages show again once it's back.",
  );

  expect(noteFor("stopped")).toBe("Box was stopped (since t5000).");

  // A stop for a reason reads as a pause, until it has lasted too long
  const paused = (after: number) =>
    unreachableNote(
      machineOf("box", false, [], undefined, {
        awaySince: away,
        restart: {
          reason: "stopped",
          pausedFor: "an OpenCode restart",
          since: away,
        },
      }),
      names,
      clock,
      5_000 + after,
    );

  expect(paused(30 * 60_000 - 1)).toBe(
    "Box is paused for an OpenCode restart (since t5000). It carries on by itself once that's done.",
  );

  expect(paused(30 * 60_000)).toBe(
    "Box was paused for an OpenCode restart (since t5000) and hasn't come back. It stays on Box until Upkeep is started there again.",
  );
});

test("an unreachable agent's line says whether it carries on elsewhere, when and from which copy, and stops promising once the time has passed", () => {
  const clock = (at: Date) => `t${at.getTime()}`;
  const since = 100_000;
  const later = since + 300_000;
  const names = new Map([["box", "Box"]]);

  const gone = (reason?: "stopped" | "shutting-down"): Machine =>
    machineOf("box", false, [], undefined, {
      awaySince: DateTime.makeUnsafe(since),
      ...(reason !== undefined && {
        restart: { reason, since: DateTime.makeUnsafe(since) },
      }),
      capabilities: {
        os: "linux",
        arch: "x64",
        runners: [],
        tools: [],
        steps: [],
        handover: true,
      },
    });

  const copied = { at: DateTime.makeUnsafe(90_000), bytes: 10 };

  const session = (more: Partial<Session> = {}): Session => ({
    id: SessionId.make("ses_1"),
    title: "t",
    role: "builder",
    owner: { coordinator: CoordinatorId.make("upkeep") },
    why: "",
    profile: Profile.make("stand-in/builder"),
    machine: MachineId.make("box"),
    runner: "headless",
    directory: "/work",
    state: "running",
    startedAt: DateTime.makeUnsafe(0),
    ...more,
  });

  const sinceAway = {
    from: MachineId.make("box"),
    createdAt: since + 1,
  };

  const cancelled = moveOf(1, "cancelled", sinceAway);

  const cases: ReadonlyArray<{
    readonly line: string;
    readonly agent?: Partial<Session>;
    readonly uncopied?: boolean;
    readonly machine?: Machine;
    readonly now?: number;
    readonly serverStarted?: number;
    readonly moves?: ReadonlyArray<Move>;
  }> = [
    {
      line: "It carries on from another machine at about m400000, from its copy saved at m90000.",
    },
    {
      machine: gone("shutting-down"),
      line: "It carries on from another machine at about m160000, from its copy saved at m90000.",
    },
    // A server that started since counts the wait from there
    {
      serverStarted: 200_000,
      line: "It carries on from another machine at about m500000, from its copy saved at m90000.",
    },
    {
      now: later + 14_000,
      line: "It carries on from another machine at about m400000, from its copy saved at m90000.",
    },
    {
      now: later + 15_000,
      line: "It's waiting for a machine that can take it, with its copy saved at m90000.",
    },
    {
      agent: { state: "idle" },
      line: "It's idle, so it carries on from another machine only once it has something to do, using its copy saved at m90000.",
    },
    {
      agent: { state: "idle", kept: true },
      line: "It carries on from another machine at about m400000, from its copy saved at m90000.",
    },
    {
      uncopied: true,
      line: "There's no copy of it, so it waits for Box.",
    },
    {
      agent: {
        snapshot: {
          at: DateTime.makeUnsafe(90_000),
          bytes: 0,
          skipped: "Too big",
        },
      },
      line: "There's no copy of it, so it waits for Box.",
    },
    {
      agent: {
        snapshot: {
          at: DateTime.makeUnsafe(90_000),
          bytes: 10,
          skipped: "Too big",
        },
      },
      line: "It carries on from another machine at about m400000, from an earlier copy, saved at m90000.",
    },
    {
      machine: gone("stopped"),
      line: "It stays on Box until Upkeep is started there again.",
    },
    { agent: { role: "coordinator" }, line: "It waits for Box." },
    {
      moves: [cancelled],
      line: "Its move was cancelled, so it waits for Box.",
    },
    // One the server gave up is handed over afresh
    {
      moves: [moveOf(1, "cancelled", { ...sinceAway, dropped: true })],
      line: "It carries on from another machine at about m400000, from its copy saved at m90000.",
    },
  ];

  expect(
    cases.map((each) =>
      unreachableNote(each.machine ?? gone(), names, clock, each.now ?? since, {
        session: session({
          ...(each.uncopied !== true && { snapshot: copied }),
          ...each.agent,
        }),
        moves: each.moves ?? [],
        serverStarted: each.serverStarted ?? 0,
        minute: (at) => `m${at.getTime()}`,
      })
        .split(/\)\. |t100000\. /)
        .at(-1),
    ),
  ).toEqual(cases.map((each) => each.line));

  // Once it has landed elsewhere, the move says nothing while Box is away, but
  // not before the page reads the session there
  const landed = moveOf(2, "landed", { from: MachineId.make("box") });

  const said = (unreachable: boolean) =>
    latest([landed], SessionId.make("ses_2"), since, [gone()], unreachable)
      ?.state;

  expect([said(true), said(false)]).toEqual(["landed", undefined]);
});
