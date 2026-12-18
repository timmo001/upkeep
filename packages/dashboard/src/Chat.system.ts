/**
 * The chat area's browser suite. Phase 0 holds the shell to the rules every
 * area keeps while the window changes size; C1 adds the chat's own actions
 * and invariants in wave 5.
 */
import { choice, expect } from "@anomaly/tear/mbt";
import { type Action, dashboardTest } from "./system-harness.ts";

export default dashboardTest({
  id: "chat",
  maxSteps: 4,
  choices: () => [
    choice<Action>({ page: { kind: "resize", to: "wide" } }),
    choice<Action>({ page: { kind: "resize", to: "narrow" } }),
    choice<Action>({ page: { kind: "resize", to: "phone" } }),
  ],
  check: (_w, snap) => {
    expect(snap.areas.includes("upkeep-chat"), "chat-drawn").toEqual(true);
  },
});
