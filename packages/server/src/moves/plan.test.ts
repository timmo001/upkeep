/**
 * What a move decides without touching anything, as properties: the workers
 * that go with a session are exactly the live ones it started on its machine,
 * through any depth, parents before their own workers and each once, and
 * never the session itself; a start is refused for its first reason in the
 * order the words promise; only a waiting move can be cancelled; and an ended
 * move is shown for an hour.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MachineId, SessionId } from "@upkeep/api/ids";
import {
  awayFrom,
  handOverAfter,
  handOverMargin,
  handOverWait,
  shutDownWait,
  stopCutOffAfter,
} from "@upkeep/api/moves/handover";
import { Move, MoveState, moveEnded } from "@upkeep/api/moves/Schema";
import { Schema } from "effect";
import {
  cancelRefusal,
  capitalise,
  fenceWait,
  handOverList,
  type Placed,
  shownFor,
  startRefusal,
  visible,
  workersOf,
} from "./plan.ts";

const machines = ["alpha", "beta", "gamma"].map((name) => MachineId.make(name));

const states = MoveState.literals;

const machineIndex = gen.int({ min: 0, max: 2 });

const placed = (
  parents: ReadonlyArray<number>,
  where: ReadonlyArray<number>,
  ended: ReadonlyArray<boolean>,
): ReadonlyArray<Placed> =>
  parents.map((parent, index) => ({
    id: SessionId.make(`s${index}`),
    parent:
      parent < 0 || parent >= index ? undefined : SessionId.make(`s${parent}`),
    machine:
      machines[where[index] ?? 0] ?? machines[0] ?? MachineId.make("alpha"),
    ended: ended[index] ?? false,
  }));

propTest(
  "the workers of a session are the live ones it started on its machine, each once, parents first, and never the session itself",
  property(
    gen.array(gen.int({ min: -1, max: 20 }), { minLength: 1, maxLength: 14 }),
    gen.array(machineIndex, { minLength: 14, maxLength: 14 }),
    gen.array(gen.bool(), { minLength: 14, maxLength: 14 }),
    machineIndex,
    (parents, where, ended, on) => {
      const all = placed(parents, where, ended);
      const machine = machines[on] ?? MachineId.make("alpha");
      const root = SessionId.make("s0");
      const found = workersOf(root, all, machine);
      const byId = new Map(all.map((session) => [session.id, session]));

      expect(new Set(found).size).toBe(found.length);
      expect(found).not.toContain(root);

      found.forEach((id, index) => {
        const session = byId.get(id);
        const parent = session?.parent;

        expect(session?.machine).toBe(machine);
        expect(session?.ended).toBe(false);
        expect(
          parent === root ||
            (parent !== undefined && found.slice(0, index).includes(parent)),
        ).toBe(true);
      });

      for (const session of all) {
        const goes =
          !session.ended &&
          session.machine === machine &&
          session.id !== root &&
          session.parent !== undefined &&
          (session.parent === root || found.includes(session.parent));

        expect(found.includes(session.id)).toBe(goes);
      }
    },
  ),
);

const some = (picked: ReadonlyArray<boolean>) =>
  machines.filter((_, index) => picked[index] === true);

propTest(
  "a start is refused for the first reason in order: the same machine, a machine nothing moves to, a move already going, then an offline origin",
  property(
    machineIndex,
    machineIndex,
    gen.array(gen.bool(), { minLength: 3, maxLength: 3 }),
    gen.array(gen.bool(), { minLength: 3, maxLength: 3 }),
    gen.bool(),
    (fromAt, toAt, targetsAt, connectedAt, clash) => {
      const from = machines[fromAt] ?? MachineId.make("alpha");
      const to = machines[toAt] ?? MachineId.make("alpha");
      const targets = some(targetsAt);
      const connected = some(connectedAt);

      const reason = startRefusal({
        title: "Session",
        from,
        to,
        targets,
        connected,
        clash: clash ? { to } : undefined,
      });

      const expected =
        from === to
          ? `It's already on ${capitalise(to)}`
          : !targets.includes(to)
            ? `${capitalise(to)} isn't a machine sessions move to`
            : clash
              ? `Session is already moving to ${capitalise(to)}`
              : !connected.includes(from)
                ? `${capitalise(from)} is offline, so its sessions can't move until it's back`
                : undefined;

      expect(reason).toBe(expected);
    },
  ),
);

propTest(
  "only a waiting move that hasn't started landing can be cancelled, and every other state says why",
  property(gen.constantFrom(...states), gen.bool(), (state, landing) => {
    expect(cancelRefusal(state, landing) === undefined).toBe(
      state === "waiting" && !landing,
    );
  }),
);

const decodeMove = Schema.decodeUnknownSync(Move);

const move = (state: Move["state"], createdAt: number, updatedAt: number) =>
  decodeMove({
    id: `mv${createdAt}`,
    session: "s",
    title: "t",
    from: "alpha",
    to: "beta",
    state,
    sessions: [],
    message: null,
    createdAt,
    updatedAt,
  });

propTest(
  "the list shows every move going on and the ended ones of the last hour, newest first",
  property(
    gen.array(gen.constantFrom(...states), { minLength: 0, maxLength: 10 }),
    gen.array(gen.int({ min: 0, max: 10_000 }), {
      minLength: 10,
      maxLength: 10,
    }),
    gen.array(gen.int({ min: 0, max: 2 * shownFor }), {
      minLength: 10,
      maxLength: 10,
    }),
    (rows, created, ages) => {
      const now = 3 * shownFor;

      const moves = rows.map((state, index) =>
        move(state, created[index] ?? 0, now - (ages[index] ?? 0)),
      );

      const shown = visible(moves, now);

      for (const each of moves)
        expect(shown.includes(each)).toBe(
          !moveEnded(each.state) || now - each.updatedAt < shownFor,
        );

      for (let index = 1; index < shown.length; index++)
        expect(
          (shown[index - 1]?.createdAt ?? 0) >= (shown[index]?.createdAt ?? 0),
        ).toBe(true);
    },
  ),
);

test("each way a machine goes away has its wait, and a worker stopped by hand has none", () => {
  expect(handOverWait("shutting-down")).toBe(shutDownWait);

  for (const reason of ["rebooting", "restarting", undefined] as const) {
    expect(handOverWait(reason)).toBe(handOverAfter);
    expect(fenceWait(reason)).toBe(handOverAfter);
  }

  expect(handOverWait("stopped")).toBeUndefined();
  expect(fenceWait("shutting-down")).toBe(0);
  expect(fenceWait("stopped")).toBeUndefined();
});

test("a machine is away no longer than the server has been up", () => {
  expect(awayFrom(10, 500)).toBe(500);
  expect(awayFrom(900, 500)).toBe(900);
  expect(awayFrom(undefined, 500)).toBe(500);
});

test("a worker cut off stops well before its sessions are handed over", () => {
  expect(handOverAfter - stopCutOffAfter).toBeGreaterThanOrEqual(
    handOverMargin,
  );
});

test("a handover goes down the list without the machine that left, the coordinators' last", () => {
  const [a, b, home] = ["a", "b", "home"].map((id) => MachineId.make(id));

  if (a === undefined || b === undefined || home === undefined) return;

  expect(handOverList([a, home, b], a, home)).toEqual([b, home]);
  expect(handOverList([], a, home)).toEqual([]);
  expect(handOverList([a], a, home)).toBeUndefined();
  expect(handOverList([a, b], b, home)).toEqual([a]);
});
