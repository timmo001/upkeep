/**
 * The Code Mode manifest: the OpenCode plugin turns each tool's input into a
 * strict object schema, and one that isn't an object disables the whole
 * `upkeep` namespace in every session.
 */
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { manifest } from "./agent";

const isObjectSchema = Schema.is(
  Schema.Struct({ type: Schema.Literal("object") }),
);

test("every tool's input is an object schema", () => {
  const notObjects = manifest()
    .tools.filter((tool) => !isObjectSchema(tool.input))
    .map((tool) => tool.name);

  expect(notObjects).toEqual([]);
});
