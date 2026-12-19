/**
 * The chat area's browser suite. Phase 0 holds the shell to the rules every
 * area keeps while the window changes size, sheets open and close over the
 * chat, and items are held on the server mid-trial: every column area drawn,
 * the chat drawn once, and the header counting the open held items the
 * server has, loaded once over the authenticated page's RPC and kept current
 * by the `held.changes` stream (held mid-trial only before the page's first
 * press, as the harness explains). C1 adds the chat's own actions and
 * invariants in wave 5.
 */
import { choice, expect } from "@anomaly/tear/mbt";
import { CoordinatorId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { Effect, Schema } from "effect";
import {
  type Action,
  dashboardTest,
  launchers,
  serverView,
} from "./system-harness.ts";

const columns = [
  "upkeep-sessions",
  "upkeep-chat",
  "upkeep-rail",
  "upkeep-live",
  "upkeep-github",
  "upkeep-log",
];

/** Holds item `n` once: holding it again returns the one already held. */
const hold = (n: number) =>
  Effect.flatMap(Held.Service, (held) =>
    held.hold({
      key: `shell-${n}`,
      kind: "decision",
      coordinator: CoordinatorId.make("general"),
      title: `Seeded decision ${n}`,
      summary: "Held for the shell's check",
      recommendation: "Keep the default",
      choices: [],
      about: {},
    }),
  );

interface Hold {
  readonly hold: number;
}

export default dashboardTest<never, Hold>({
  id: "chat",
  maxSteps: 8,
  seed: hold(0),
  act: (action) => hold(action.hold),
  observe: Effect.flatMap(Held.Service, (held) =>
    held.list({ states: ["open"] }),
  ).pipe(Effect.map((open) => open.length)),
  choices: (_w, snap) => [
    choice<Action<never, Hold>>({ page: { kind: "resize", to: "wide" } }),
    choice<Action<never, Hold>>({ page: { kind: "resize", to: "narrow" } }),
    choice<Action<never, Hold>>({ page: { kind: "resize", to: "phone" } }),
    ...launchers.map((sheet) =>
      choice<Action<never, Hold>>({ page: { kind: "open", sheet } }),
    ),
    choice<Action<never, Hold>>({ page: { kind: "close" } }),
    // Tear-browser stops a stream reaching the page after a press (see the
    // harness), so the server holds only before one
    ...(snap.inputs === 0
      ? [
          choice<Action<never, Hold>>({ server: { hold: 1 } }),
          choice<Action<never, Hold>>({ server: { hold: 2 } }),
        ]
      : []),
  ],
  check: (w, snap) => {
    expect(snap.areas, "every-column-area-drawn").toEqual(columns);
    expect(snap.heldCount, "header-counts-servers-held").toEqual(
      serverView(w, Schema.Number),
    );
    expect(snap.rpcCalls["held.list"], "header-lists-held-once").toEqual(1);
  },
});
