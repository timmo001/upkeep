/**
 * Turns an operation's JSON into the value its contract takes and back, with
 * the contract's own schemas through `Schema.toCodecJson`, so what the CLI
 * and the plugin's tools accept is exactly what the server's schema decodes.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- the codecs are generic over every operation's schema, and JSON in and out is untyped until decoded */
import { Effect, Schema, Stdio, Stream } from "effect";
import type { Operation } from "./table.ts";

export class InputInvalid extends Schema.TaggedError<InputInvalid>()(
  "InputInvalid",
  { op: Schema.String, message: Schema.String },
) {}

type JsonCodec = Schema.Codec<unknown, unknown>;

// Nothing at runtime tells a schema that needs services from one that doesn't;
// the contract's schemas need none to decode JSON, so this always holds
const needsNoServices = (codec: Schema.Top): codec is JsonCodec =>
  codec.ast !== undefined;

export const codecOf = (schema: Schema.Top): JsonCodec => {
  const codec = Schema.toCodecJson(schema);

  if (!needsNoServices(codec))
    throw new Error("A contract schema needs services to decode JSON");

  return codec;
};

const firstIssue = (message: string) => message.split("\n")[0] ?? message;

/**
 * What a `--json` argument holds: the text itself, or for `-` standard
 * input, which is how the plugin hands over an input too big for an argument
 * (Linux caps one at 128 KiB, so a large wiki page fails with E2BIG there).
 */
export const jsonText = Effect.fnUntraced(function* (
  op: Operation,
  text: string,
) {
  if (text !== "-") return text;

  const stdio = yield* Stdio.Stdio;

  return yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString).pipe(
    Effect.mapError(
      (error) =>
        new InputInvalid({
          op: op.tag,
          message: `The input couldn't be read from standard input: ${firstIssue(error.message)}`,
        }),
    ),
  );
});

/** The text a `--json` argument holds, parsed. Empty text means no input: `{}`, or `null` where the contract takes none. */
export const parseJson = Effect.fnUntraced(function* (
  op: Operation,
  text: string,
) {
  if (text.trim() === "") return op.empty ? null : {};

  return yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(text).pipe(
    Effect.mapError(
      (error) =>
        new InputInvalid({
          op: op.tag,
          message: `The input isn't JSON: ${firstIssue(error.message)}`,
        }),
    ),
  );
});

/** The value the contract's payload takes, from its JSON form. */
export const decodeInput = (op: Operation, json: unknown) =>
  Schema.decodeUnknownEffect(codecOf(op.payload))(json).pipe(
    Effect.mapError(
      (error) =>
        new InputInvalid({
          op: op.tag,
          message: firstIssue(error.message),
        }),
    ),
  );

/** A success, or one item of a stream, in its JSON form. */
export const encodeOutput = (op: Operation, value: unknown) =>
  Schema.encodeUnknownEffect(codecOf(op.success))(value).pipe(Effect.orDie);

/** A typed failure in its JSON form, `_tag` first, so an agent can act on it. */
export const encodeFailure = (op: Operation, error: unknown) =>
  Schema.encodeUnknownEffect(codecOf(op.error))(error).pipe(
    Effect.orElseSucceed(() => ({
      _tag:
        typeof error === "object" && error !== null && "_tag" in error
          ? String(error._tag)
          : "Failed",
      message: error instanceof Error ? error.message : String(error),
    })),
  );
