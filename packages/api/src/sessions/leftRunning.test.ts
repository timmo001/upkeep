/**
 * What's left running as an agent ends is asked for and answered in optional
 * fields, so a server, worker or client from before it still ends agents.
 */
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { WorkerSessionRef, WorkerStopSession } from "../channel.ts";
import { SessionId } from "../ids.ts";
import { EndAnswer } from "./Schema.ts";

/** How RPC puts a value on the wire and reads it back, each side by its own schema. */
const across = <A>(
  from: Schema.Codec<A, unknown>,
  to: Schema.Codec<unknown, unknown>,
  value: A,
) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(to))(
    JSON.parse(
      JSON.stringify(Schema.encodeSync(Schema.toCodecJson(from))(value)),
    ),
  );

const session = SessionId.make("ses_1");
const answer = Schema.UndefinedOr(Schema.Array(Schema.String));

test("an older server and an older worker end agents as before", () => {
  // An older server asks for nothing, and takes the empty answer that gets
  expect(across(WorkerSessionRef, WorkerStopSession, { session })).toEqual({
    session,
  });
  expect(() => across(EndAnswer, Schema.Void, undefined)).not.toThrow();

  // An older worker drops the question, and its answer reads as nothing left
  expect(
    across(WorkerStopSession, WorkerSessionRef, {
      session,
      leftRunning: true,
    }),
  ).toEqual({ session });
  expect(across(Schema.Void, answer, undefined)).toBeUndefined();
  expect(across(Schema.Void, EndAnswer, undefined)).toBeUndefined();
});
