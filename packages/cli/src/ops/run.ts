/**
 * Runs one operation from JSON to JSON: fills a `key` where the contract
 * takes one and the caller gave none, decodes the input with the contract's
 * schema, calls the server and encodes the answer. Every failure arrives as
 * `OpFailed` carrying its JSON form (`_tag` and fields), so the CLI prints
 * it and the plugin hands it to the agent as the failed tool call's reason.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- the runner is generic over every operation, and decodes its JSON input through that operation's schema */
import { Effect, Predicate, Schema, Stream } from "effect";
import {
  Api,
  type CallError,
  newKey,
  retrying,
  type Retrying,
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

const failed = (op: Operation) => (error: CallError | InputInvalid) =>
  encodeFailure(op, error).pipe(
    Effect.flatMap((failure) => new OpFailed({ op: op.tag, failure })),
  );

const prepare = Effect.fnUntraced(function* (op: Operation, json: unknown) {
  return yield* decodeInput(op, yield* withKey(op, json));
});

/** One call of a non-stream operation. */
export const run = Effect.fn("ops.run")(
  function* (op: Operation, json: unknown, options: Retrying = { retries: 0 }) {
    const api = yield* Api;
    const payload = yield* prepare(op, json);

    const value = yield* retrying(options)(api.call(op, payload));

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
