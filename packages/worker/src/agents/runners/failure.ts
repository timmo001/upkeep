/**
 * Pure: what a `session.execution.failed` event says went wrong, for the
 * server to sort. OpenCode's structured error carries its own `type`, a
 * message, and when the provider gave them an HTTP status, the response body
 * and how long to wait; the worker passes them on as they are.
 */
import { SessionId } from "@upkeep/api/ids";
import type { Failed } from "@upkeep/api/sessions/Schema";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Option, Schema } from "effect";

const Payload = Schema.Struct({
  sessionID: SessionId,
  error: Schema.Struct({
    type: Schema.String,
    message: Schema.String,
    status: Schema.optionalKey(Schema.Int),
    response: Schema.optionalKey(
      Schema.Struct({ body: Schema.optionalKey(Schema.String) }),
    ),
    retryAfterMs: Schema.optionalKey(Schema.Finite),
  }),
});

const decode = Schema.decodeUnknownOption(Payload);

/** The failure a `session.execution.failed` event reports; nothing for any other event or one that can't be read. */
export const failureOf = (event: Wire.Event): Failed | undefined => {
  if (event.type !== "session.execution.failed") return undefined;

  const payload = decode(event.data);

  if (Option.isNone(payload)) return undefined;

  const { sessionID, error } = payload.value;

  return {
    session: sessionID,
    type: error.type,
    message: error.message,
    ...(error.status !== undefined && { status: error.status }),
    ...(error.response?.body !== undefined && { body: error.response.body }),
    ...(error.retryAfterMs !== undefined && {
      retryAfterMs: Math.round(error.retryAfterMs),
    }),
  };
};
