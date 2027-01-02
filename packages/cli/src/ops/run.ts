/**
 * Runs one operation from JSON to JSON: fills a `key` where the contract
 * takes one and the caller gave none, decodes the input with the contract's
 * schema, calls the server and encodes the answer. A message to a coordinator,
 * an answer recorded for him or a pull-back of a held item carries the session
 * it comes from when the shell names one. Every failure arrives as
 * `OpFailed` carrying its JSON form (`_tag` and fields), so the CLI prints
 * it and the plugin hands it to the agent as the failed tool call's reason.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- the runner is generic over every operation, and decodes its JSON input through that operation's schema */
import { Config, Effect, Option, Predicate, Schema, Stream } from "effect";
import {
  Api,
  type CallError,
  newKey,
  retrying,
  type Retrying,
  sentOnce,
} from "../client.ts";
import {
  decodeInput,
  encodeFailure,
  encodeOutput,
  type InputInvalid,
} from "./codec.ts";
import type { Operation } from "./table.ts";

export class OpFailed extends Schema.TaggedError<OpFailed>()("OpFailed", {
  op: Schema.String,
  failure: Schema.Unknown,
}) {}

/** The input with a fresh `key` when the operation takes one and none was given. */
export const withKey = Effect.fnUntraced(function* (
  op: Operation,
  json: unknown,
) {
  if (!op.keyed || !Predicate.isObject(json) || "key" in json) return json;

  return { ...json, key: yield* newKey };
});

/** The tags whose input carries the session it comes from, and the field that does. */
const stamped: ReadonlyMap<string, string> = new Map([
  ["coordinators.send", "session"],
  ["held.hold", "session"],
  ["held.answer", "session"],
  ["held.escalate", "session"],
  ["held.withdraw", "session"],
  ["work.update", "session"],
  ["wiki.approve", "session"],
  ["wiki.reject", "session"],
  ["sessions.say", "by"],
  ["sessions.command", "by"],
  ["sessions.start", "by"],
  ["sessions.end", "by"],
  ["sessions.stopLeft", "by"],
]);

/** The input of an operation that says who it's from, with the session it comes from, `OPENCODE_SESSION_ID` when the shell has one and none was given: the server checks and shows which session spoke. */
export const withSession = Effect.fnUntraced(function* (
  op: Operation,
  json: unknown,
) {
  const field = stamped.get(op.tag);

  // An agent starting, ending or stopping is who its shell says, whatever it
  // wrote itself, and the CLI always asks what an end leaves running: a server
  // from before it ignores it
  const theirs =
    op.tag === "sessions.start" ||
    op.tag === "sessions.end" ||
    op.tag === "sessions.stopLeft";

  const asked =
    op.tag === "sessions.end" && Predicate.isObject(json)
      ? { ...json, leftRunning: true }
      : json;

  if (
    field === undefined ||
    !Predicate.isObject(asked) ||
    (field in asked && !theirs)
  )
    return asked;

  // Only a pull request's hold says who it's from
  if (op.tag === "held.hold" && !("pull" in asked)) return asked;

  const session = yield* Config.option(Config.String("OPENCODE_SESSION_ID"));

  return Option.isSome(session) ? { ...asked, [field]: session.value } : asked;
});

const failed = (op: Operation) => (error: CallError | InputInvalid) =>
  encodeFailure(op, error).pipe(
    Effect.flatMap((failure) => new OpFailed({ op: op.tag, failure })),
  );

const prepare = Effect.fnUntraced(function* (op: Operation, json: unknown) {
  return yield* decodeInput(
    op,
    yield* withSession(op, yield* withKey(op, json)),
  );
});

/** One call of a non-stream operation. */
export const run = Effect.fn("ops.run")(
  function* (op: Operation, json: unknown, options: Retrying = { retries: 0 }) {
    const api = yield* Api;
    const payload = yield* prepare(op, json);

    const value = yield* retrying(
      sentOnce.has(op.tag) ? { retries: 0 } : options,
    )(api.call(op, payload));

    return yield* encodeOutput(op, value);
  },
  (effect, op) => Effect.catch(effect, failed(op)),
);

/** The items of a stream operation, each as JSON. */
export const follow = (op: Operation, json: unknown) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const api = yield* Api;
      const payload = yield* prepare(op, json);

      return api
        .follow(op, payload)
        .pipe(Stream.mapEffect((item) => encodeOutput(op, item)));
    }),
  ).pipe(Stream.catch((error) => Stream.fromEffect(failed(op)(error))));
