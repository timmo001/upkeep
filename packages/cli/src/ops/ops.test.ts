/**
 * The ops table and the agent tools as properties: every tag of `ServerRpcs`
 * is in the table exactly once, every tool and every scope row names a tag
 * that exists, and the CLI's `--json` path decodes any text as the contract's
 * own schema decodes the value (and a filled `key` changes nothing else),
 * except that a field the schema would drop is refused by name.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop/no-unknown-parameters -- the tests drive the generic table with plain-data payloads and failures */
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { ServerRpcs } from "@upkeep/api/server";
import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Exit,
  Predicate,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { toolTags, tools } from "../tools/manifest.ts";
import { codecOf, decodeInput, jsonText, parseJson } from "./codec.ts";
import { withKey, withSession } from "./run.ts";
import { restricted } from "./scopes.ts";
import { find, operations } from "./table.ts";

const tags = [...ServerRpcs.requests.keys()];

test("every ServerRpcs tag is in the ops table exactly once", () => {
  expect(operations.map((op) => op.tag)).toEqual(tags);
  expect(new Set(operations.map((op) => op.tag)).size).toBe(tags.length);

  expect(operations.every((op) => `${op.service}.${op.op}` === op.tag)).toBe(
    true,
  );
});

test("every agent tool, and every scope row, names a tag that exists", () => {
  expect(toolTags.filter((tag) => !tags.includes(tag))).toEqual([]);

  expect(Object.keys(restricted).filter((tag) => !tags.includes(tag))).toEqual(
    [],
  );

  expect(new Set(toolTags).size).toBe(toolTags.length);
  expect(tools.map((tool) => tool.tag)).toEqual([...toolTags]);
});

test("a held.answer tool always answers as the session", () => {
  const tool = tools.find((each) => each.tag === "held.answer");

  expect(tool?.fixed).toEqual({ from: "session" });
});

const codec = (tag: string) => {
  const op = find(tag);

  if (op === undefined) throw new Error(`No ${tag}`);

  return { op, schema: codecOf(op.payload) };
};

type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

const scalar: Gen<Json> = gen.oneOf<Json>([
  gen.constant(null),
  gen.bool(),
  gen.int({ min: -5, max: 100 }),
  gen.string({ maxLength: 8 }),
]);

const json = gen.recursive<Json>(
  scalar,
  (self) =>
    gen.oneOf(
      gen.array(self, { maxLength: 3 }),
      gen.dictionary(gen.string({ maxLength: 6 }), self, { maxLength: 3 }),
    ),
  { maxDepth: 3 },
);

/** Inputs that are valid, so the generated ones aren't only refusals. */
const valid = [
  ["coordinators.list", null],
  ["work.projects", null],
  ["log.read", { limit: 5 }],
  [
    "runs.queue",
    { automation: "selftest", fired: { _tag: "ByHand", by: "cli" } },
  ],
] as const;

const objects = valid.filter(([, input]) => input !== null);

const decodeText = (tag: string, text: string) => {
  const { op } = codec(tag);

  return Effect.runSyncExit(
    Effect.flatMap(parseJson(op, text), (input) => decodeInput(op, input)),
  );
};

const direct = (tag: string, value: unknown) =>
  Schema.decodeUnknownExit(codec(tag).schema)(value);

test("the valid inputs decode", () => {
  for (const [tag, input] of valid)
    expect(Exit.isSuccess(decodeText(tag, JSON.stringify(input)))).toBe(true);
});

test("wiki.search takes query for text, and needs no limit", () => {
  expect(direct("wiki.search", { query: "bun" })).toEqual(
    Exit.succeed({ text: "bun", limit: 10 }),
  );
  expect(Exit.isFailure(direct("wiki.search", { limit: 3 }))).toBe(true);

  const input = tools.find((tool) => tool.tag === "wiki.search")?.input;

  expect(Object.keys(input?.properties ?? {})).toContain("query");
  expect(input?.required ?? []).toEqual([]);
});

test("--json - reads the input from standard input, however large, and any other text is the input itself", async () => {
  const { op } = codec("wiki.propose");
  const big = JSON.stringify({ text: "x".repeat(300_000) });

  const via = (text: string, stdin: string) =>
    Effect.runPromise(
      jsonText(op, text).pipe(
        Effect.provide(
          Stdio.layerTest({
            stdin: Stream.make(new TextEncoder().encode(stdin)),
          }),
        ),
      ),
    );

  expect(await via("-", big)).toBe(big);
  expect(await via('{"a":1}', big)).toBe('{"a":1}');
});

propTest(
  "the CLI's --json decode equals the schema's decode, for any value, but refuses what the schema would drop",
  { maxRuns: 300 },
  property(gen.constantFrom(...tags), json, (tag, value) => {
    const viaCli = decodeText(tag, JSON.stringify(value));
    const viaSchema = direct(tag, value);

    const exact = Schema.decodeUnknownExit(codec(tag).schema)(value, {
      onExcessProperty: "error",
    });

    if (Exit.isSuccess(viaCli)) expect(Exit.isSuccess(viaSchema)).toBe(true);

    if (Exit.isSuccess(exact)) expect(Exit.isSuccess(viaCli)).toBe(true);

    if (Exit.isSuccess(viaCli) && Exit.isSuccess(viaSchema))
      expect(viaCli.value).toEqual(viaSchema.value);
  }),
);

propTest(
  "a valid input with a field the contract doesn't know is refused, naming the field",
  { maxRuns: 100 },
  property(
    gen.constantFrom(...objects),
    gen.string({ minLength: 1, maxLength: 5 }),
    json,
    ([tag, input], name, extra) => {
      const field = `unknown-${name}`;

      const viaCli = decodeText(
        tag,
        JSON.stringify({ ...input, [field]: extra }),
      );

      expect(Exit.isFailure(viaCli)).toBe(true);
      expect(String(Exit.isFailure(viaCli) && viaCli.cause)).toContain(
        JSON.stringify(field).slice(1, -1),
      );
    },
  ),
);

propTest(
  "a key is filled only where the contract takes one and none was given",
  { maxRuns: 200 },
  property(
    gen.constantFrom(...tags),
    gen.string({ minLength: 1, maxLength: 6 }),
    (tag, key) => {
      const { op } = codec(tag);

      const filled = Effect.runSync(withKey(op, {}));
      const given = Effect.runSync(withKey(op, { key }));

      expect(given).toEqual({ key });
      expect(Predicate.hasProperty(filled, "key")).toBe(op.keyed);
    },
  ),
);

test("a message to a coordinator or a pull-back of a held item takes the session from OPENCODE_SESSION_ID when the shell has one and none was given", () => {
  const send = find("coordinators.send");
  const withdraw = find("held.withdraw");
  const other = find("coordinators.messages");

  if (send === undefined || withdraw === undefined || other === undefined)
    throw new Error(
      "the ops table lacks coordinators.send, held.withdraw or coordinators.messages",
    );

  const stamped = (
    op: typeof send,
    json: unknown,
    env: Readonly<Record<string, string>>,
  ) =>
    Effect.runSync(
      withSession(op, json).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
      ),
    );

  const env = { OPENCODE_SESSION_ID: "ses_shell" };

  expect(stamped(send, { to: "kestrel" }, env)).toEqual({
    to: "kestrel",
    session: "ses_shell",
  });
  expect(stamped(send, { session: "ses_given" }, env)).toEqual({
    session: "ses_given",
  });
  expect(stamped(send, { to: "kestrel" }, {})).toEqual({ to: "kestrel" });
  expect(stamped(withdraw, { held: "held_1" }, env)).toEqual({
    held: "held_1",
    session: "ses_shell",
  });
  expect(stamped(other, { coordinator: "kestrel" }, env)).toEqual({
    coordinator: "kestrel",
  });

  const end = find("sessions.end");

  if (end === undefined) throw new Error("the ops table lacks sessions.end");

  // Who ends one is never what the agent wrote, and what's left is always asked
  expect(stamped(end, { session: "ses_target", by: "ses_given" }, env)).toEqual(
    { session: "ses_target", by: "ses_shell", leftRunning: true },
  );
});
