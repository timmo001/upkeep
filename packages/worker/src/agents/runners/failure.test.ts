/**
 * A failed turn's event is passed on as OpenCode wrote it: type, message, and
 * the status, body and wait when it has them; nothing for another event or one
 * the server couldn't use.
 */
import { expect, test } from "bun:test";
import { SessionId } from "@upkeep/api/ids";
import type * as Wire from "@upkeep/opencode-client/Schema";
import type { Schema } from "effect";
import { failureOf } from "./failure.ts";

const event = (type: string, data: Schema.Json): Wire.Event => ({ type, data });

const session = SessionId.make("ses_abc");

test("a failed turn keeps its type, message, status, body and wait", () => {
  expect(
    failureOf(
      event("session.execution.failed", {
        sessionID: session,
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
    session,
    type: "provider.rate-limit",
    message: "slow down",
    status: 429,
    body: "{}",
    retryAfterMs: 1000,
  });

  expect(
    failureOf(
      event("session.execution.failed", {
        sessionID: session,
        error: { type: "aborted", message: "Step interrupted" },
      }),
    ),
  ).toEqual({ session, type: "aborted", message: "Step interrupted" });
});

test("a response with no body and a fractional wait still report the failure", () => {
  expect(
    failureOf(
      event("session.execution.failed", {
        sessionID: session,
        error: {
          type: "provider.quota",
          message: "limit",
          response: {},
          retryAfterMs: 1500.4,
        },
      }),
    ),
  ).toEqual({
    session,
    type: "provider.quota",
    message: "limit",
    retryAfterMs: 1500,
  });
});

test("another event, or one with no error, reports nothing", () => {
  expect(failureOf(event("session.idle", { sessionID: session }))).toBe(
    undefined,
  );
  expect(
    failureOf(event("session.execution.failed", { sessionID: session })),
  ).toBe(undefined);
});
