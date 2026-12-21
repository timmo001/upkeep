/**
 * Properties of what the page makes of moves: a change applied to the list
 * keeps each move once, newest first, and never takes a move back to an older
 * state; an open move holds the session it was asked for and the sessions it
 * carries, and an ended one holds none; the chat says an open move, or a
 * failure within the hour that nothing has moved the session since; a row's
 * chip says where it's moving to, under a permission and above its state.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import { type Move, MoveId, type MoveState } from "@upkeep/api/moves/Schema";
import { chipOf } from "./nav.ts";
import {
  applyMove,
  failedFor,
  heldBy,
  holding,
  isOnline,
  latest,
  noWhere,
} from "./moves.ts";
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
      isOnline({ known: true, online: new Set(), targets: [] }, machine),
    ).toBe(false);
  }),
);
