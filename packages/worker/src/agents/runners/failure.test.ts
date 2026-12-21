/**
 * A failed turn's event is passed on as OpenCode wrote it: type, message, and
 * the status, body and wait when it has them; nothing for another event or one
 * the server couldn't use.
 */
import { expect, test } from "bun:test";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { failureOf } from "./failure.ts";

const event = (type: string, data: unknown): Wire.Event =>
  ({ id: "evt_1", type, data }) as Wire.Event;

test("a failed turn keeps its type, message, status, body and wait", () => {
  expect(
    failureOf(
      event("session.execution.failed", {
        sessionID: "ses_abc",
        error: {
          type: "provider.rate-limit",
          message: "slow down",
          status: 429,
          response: { body: "{}" },
          retryAfterMs: 1000,
        },
      }),
    ),
  ).toEqual({
    session: "ses_abc",
    type: "provider.rate-limit",
    message: "slow down",
    status: 429,
    body: "{}",
    retryAfterMs: 1000,
  });

  expect(
    failureOf(
      event("session.execution.failed", {
        sessionID: "ses_abc",
        error: { type: "aborted", message: "Step interrupted" },
      }),
    ),
  ).toEqual({ session: "ses_abc", type: "aborted", message: "Step interrupted" });
});

test("another event, or one with no error, reports nothing", () => {
  expect(failureOf(event("session.idle", { sessionID: "ses_abc" }))).toBe(
    undefined,
  );
  expect(
    failureOf(event("session.execution.failed", { sessionID: "ses_abc" })),
  ).toBe(undefined);
});
