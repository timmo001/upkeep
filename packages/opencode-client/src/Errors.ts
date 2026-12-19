/**
 * What the OpenCode client fails with: no service to talk to, a refusal, or a
 * session the service doesn't have. They are typed so the runners map each to
 * the channel's `RunnerFailed` or `NotRunningHere`, never a defect.
 */
import { SessionId } from "@upkeep/api/ids";
import { Schema } from "effect";

/** OpenCode's service isn't registered, can't be read or can't be reached. */
export class OpenCodeUnavailable extends Schema.TaggedError<OpenCodeUnavailable>()(
  "OpenCodeUnavailable",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** The service answered with a status or a body the client can't accept. */
export class OpenCodeRejected extends Schema.TaggedError<OpenCodeRejected>()(
  "OpenCodeRejected",
  { status: Schema.Int, message: Schema.String },
) {}

/** The service has no such session: a 404 on a session's path. */
export class SessionGone extends Schema.TaggedError<SessionGone>()(
  "SessionGone",
  { session: SessionId },
) {}
