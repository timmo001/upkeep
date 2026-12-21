/**
 * The agent tools manifest: the plugin's copy of `protocol` is the contract's,
 * every JSON Schema `$ref` in a tool's input resolves, and `upkeep ops --json`
 * prints exactly the manifest the plugin reads.
 */
/* oxlint-disable timmo-effect/prefer-platform-services, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- the tests read the plugin's source and run the built binary the way the plugin does, and read its JSON manifest untyped */
import { protocol } from "@upkeep/api/protocol";
import { version } from "@upkeep/server";
import { expect, test } from "bun:test";
import { Predicate } from "effect";
import { manifest, tools } from "./manifest.ts";

const pluginProtocol = async () => {
  const text = await Bun.file(
    new URL("../../../opencode/src/protocol.ts", import.meta.url),
  ).text();

  return Number(/export const protocol = (\d+);/.exec(text)?.[1]);
};

const refs = (value: unknown): ReadonlyArray<string> =>
  typeof value !== "object" || value === null
    ? []
    : Object.entries(value).flatMap(([key, each]) =>
        key === "$ref" && typeof each === "string" ? [each] : refs(each),
      );

test("the plugin's protocol is the contract's", async () => {
  expect(await pluginProtocol()).toBe(protocol);
});

test("every $ref in a tool's input resolves in its own $defs", () => {
  for (const tool of tools) {
    const defs = Object.keys(
      Predicate.isObject(tool.input.$defs) ? tool.input.$defs : {},
    );

    const unresolved = refs(tool.input).filter(
      (ref) => !defs.includes(ref.replace("#/$defs/", "")),
    );

    expect({ tool: tool.name, unresolved }).toEqual({
      tool: tool.name,
      unresolved: [],
    });
  }
});

test("a tool's name is upkeep_<service>_<op> and it takes an object", () => {
  for (const tool of tools) {
    expect(tool.name).toBe(`upkeep_${tool.service}_${tool.op}`);
    expect(tool.input.type).toBe("object");
  }
});

test("held.answer says it always answers as the session", () => {
  const tool = tools.find((each) => each.tag === "held.answer");

  expect(tool?.description).toContain('from is always "session"');
});

test("held.withdraw pulls back as the session, never as the user, and says why", () => {
  const tool = tools.find((each) => each.tag === "held.withdraw");

  expect(tool?.fixed).toEqual({ by: "system" });
  expect(tool?.description).toContain('by is always "system"');
  expect(tool?.description).toContain("reason");
});

test("upkeep ops --json prints the manifest the plugin reads", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      new URL("../index.ts", import.meta.url).pathname,
      "ops",
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  const out = await new Response(child.stdout).text();

  expect(await child.exited).toBe(0);

  expect(JSON.parse(out)).toEqual(
    JSON.parse(JSON.stringify(manifest(version))),
  );
}, 20_000);
