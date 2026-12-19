/**
 * The stream operations as the CLI follows them: the table holds an item's
 * schema, not the stream's, so each streamed item is encoded as JSON and a
 * stream that fails ends as `OpFailed` rather than a defect.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell a streamed change and a failure as the plain data the wire carries */
import { expect, test } from "bun:test";
import { Effect, Exit, Layer, Option, Stream } from "effect";
import { RpcSchema } from "effect/rpc";
import { Api, type CallError } from "../client.ts";
import { encodeOutput } from "./codec.ts";
import { follow, OpFailed } from "./run.ts";
import { find, operations } from "./table.ts";

const op = find("runs.changes");

if (op === undefined) throw new Error("No runs.changes");

const ended = {
  _tag: "Ended",
  run: "run-1",
  automation: "selftest",
  result: "nothing",
};

const api = (items: Stream.Stream<unknown, CallError>) =>
  Layer.succeed(
    Api,
    Api.of({
      call: () => Effect.die("A stream operation was called as one value"),
      follow: () => items,
    }),
  );

test("a stream operation's success is its item, never the stream", () => {
  const streams = operations.filter((each) => each.stream);

  expect(streams.length).toBeGreaterThan(0);

  for (const each of streams)
    expect({
      tag: each.tag,
      isStream: RpcSchema.isStreamSchema(each.success),
    }).toEqual({ tag: each.tag, isStream: false });
});

test("a streamed item encodes through its operation's schema", async () => {
  const json = await Effect.runPromise(encodeOutput(op, ended));

  expect(json).toEqual(ended);
});

test("following a stream operation prints each item as JSON", async () => {
  const items = await Effect.runPromise(
    Stream.runCollect(follow(op, null)).pipe(
      Effect.provide(api(Stream.make(ended, ended))),
    ),
  );

  expect(items).toEqual([ended, ended]);
});

test("a stream that fails ends as OpFailed, not a defect", async () => {
  const exit = await Effect.runPromise(
    Stream.runCollect(follow(op, null)).pipe(
      Effect.provide(api(Stream.fail({ _tag: "Unauthorized" }))),
      Effect.exit,
    ),
  );

  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))
    : undefined;

  expect(failure).toBeInstanceOf(OpFailed);
});
