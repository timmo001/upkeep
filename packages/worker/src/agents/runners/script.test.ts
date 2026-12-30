/**
 * When a running script is stuck: quiet for two minutes with no call running,
 * or looping on the same call or far too many, each at its limit and just
 * under it, and reported once, then once more.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Duration, type Schema } from "effect";
import {
  againAfter,
  look,
  oldAfter,
  quietFor,
  sameLimit,
  sameLimitOld,
  type Scripts,
  totalLimit,
} from "./script.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

type Call = {
  readonly tool: string;
  readonly status: "running" | "completed";
  readonly input?: Schema.Json;
};

const done = (tool: string, input?: Schema.Json): Call => ({
  tool,
  status: "completed",
  ...(input !== undefined && { input }),
});

const running: Call = { tool: "gh.run_watch", status: "running" };

const same = (times: number) =>
  Array.from({ length: times }, () => done("browse.eval", { js: "1" }));

const different = (times: number) =>
  Array.from({ length: times }, (_, n) => done("triage.list", { offset: n }));

const script = (calls: ReadonlyArray<Call>, ran = start) => [
  {
    id: "msg_1",
    content: [
      {
        type: "tool",
        name: "execute",
        state: { status: "running", metadata: { toolCalls: [...calls] } },
        time: { ran },
      },
    ],
  },
];

/** What a script already looked at once is reported for. */
const seen = (calls: ReadonlyArray<Call>, age: number) => {
  const messages = script(calls, start - age);
  const first = look(new Map(), messages, start);

  return (first.stuck[0] ?? look(first.scripts, messages, start).stuck[0])
    ?.seen;
};

/** The reports over looks at `messages` at each of `at`, in ms from `start`. */
const reports = (
  messages: ReturnType<typeof script>,
  at: ReadonlyArray<number>,
) => {
  let scripts: Scripts = new Map();

  return at.map((after) => {
    const found = look(scripts, messages, start + after);
    scripts = found.scripts;

    return found.stuck.length;
  });
};

const quiet = Duration.toMillis(quietFor);
const again = Duration.toMillis(againAfter);
const old = Duration.toMillis(oldAfter);

test("a script with no call running is stuck after two quiet minutes, told once and once more", () => {
  expect(
    reports(script([done("gh.api")]), [
      0,
      quiet - 1,
      quiet,
      quiet + again - 1,
      quiet + again,
      quiet + 10 * again,
    ]),
  ).toEqual([0, 0, 1, 0, 1, 0]);
  expect(
    look(
      look(new Map(), script([done("gh.api")]), start).scripts,
      script([done("gh.api")]),
      start + quiet,
    ).stuck[0]?.seen,
  ).toBe("no new call for 2 minutes (the last was gh.api)");
});

test("a call still running is never quiet, and the two minutes start once it ends", () => {
  const waiting = script([running]);
  const first = look(new Map(), waiting, start);
  const later = look(first.scripts, waiting, start + 10 * quiet);
  const ended = script([done("gh.run_watch")]);
  const over = look(later.scripts, ended, start + 10 * quiet + 1);

  expect([later.stuck, over.stuck]).toEqual([[], []]);
  expect(look(over.scripts, ended, start + 11 * quiet + 1).stuck).toHaveLength(
    1,
  );
});

test("the same call, and too many calls, at each limit and just under it", () => {
  expect([
    seen(same(sameLimit - 1), 0),
    seen(same(sameLimit), 0),
    seen(same(sameLimitOld), old),
    seen(same(sameLimitOld - 1), old + 1),
    seen(same(sameLimitOld), old + 1),
    seen(different(totalLimit - 1), 0),
    seen(different(totalLimit), 0),
  ]).toEqual([
    undefined,
    "the same browse.eval call 1,000 times",
    undefined,
    undefined,
    "the same browse.eval call 500 times",
    undefined,
    "5,000 calls in all (the last was triage.list)",
  ]);
});

test("a quick loop is caught with a call running, a long call holds the loop rule off", () => {
  const loop = (made: number) => script([...same(made), running]);
  const first = look(new Map(), loop(sameLimit), start);

  expect(first.stuck).toEqual([]);
  expect(look(first.scripts, loop(sameLimit), start + 1).stuck).toEqual([]);
  expect(look(first.scripts, loop(sameLimit + 1), start + 1).stuck).toEqual([
    { script: "msg_1:0", seen: "the same browse.eval call 1,001 times" },
  ]);
});

test("a script that isn't running, or another tool, is never stuck", () => {
  const messages = [
    {
      id: "msg_1",
      content: [
        { type: "tool", name: "execute", state: { status: "completed" } },
        { type: "tool", name: "shell", state: { status: "running" } },
      ],
    },
  ];

  const first = look(new Map(), messages, start);

  expect(look(first.scripts, messages, start + 10 * quiet).stuck).toEqual([]);
});

propTest(
  "a script is only ever reported after two quiet minutes by this worker's own clock",
  property(
    gen.array(gen.int({ min: 1, max: 60_000 }), { maxLength: 12 }),
    (steps) => {
      let at = 0;
      const looks = [0, ...steps.map((step) => (at += step))];

      const found = reports(script([done("gh.api")], start - old), looks);

      for (const [index, count] of found.entries())
        if (count > 0) expect(looks[index]).toBeGreaterThanOrEqual(quiet);
    },
  ),
);
