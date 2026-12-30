/**
 * Throwaway asks against a scripted OpenCode and Infra's real `layerSql`: a
 * valid answer decodes, bad JSON and a silent model fail as typed `AskFailed`
 * (`bad-json`, `timeout`), an unavailable OpenCode fails `unavailable`, and
 * every ask's session is made with all permissions denied and archived
 * whatever the outcome.
 */
import { BunServices } from "@effect/platform-bun";
import { layerMemory as infraLayer } from "@upkeep/server/settings/testing";
import { expect, test } from "bun:test";
import { Effect, Fiber, Layer, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SessionId } from "@upkeep/api/ids";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import {
  Ask,
  AskFailed,
  jsonIn,
  layer as askLayer,
  splitProfile,
} from "./Ask.ts";
import {
  OpenCodeAccess,
  OpenCodeProblem,
  type Interface,
  type NewSession,
} from "./OpenCodeAccess.ts";

const Verdict = Schema.Struct({
  verdict: Schema.Literals(["yes", "no", "unclear"]),
});

interface Script {
  readonly text: string;
  readonly never?: boolean;
  readonly down?: boolean;
  readonly abort?: boolean;
}

const run = async (script: Script) => {
  const created: Array<NewSession> = [];
  const archived: Array<string> = [];
  const calls: Array<string> = [];

  const opencode: Interface = {
    create: (input) =>
      script.down === true
        ? Effect.fail(
            new OpenCodeProblem({ kind: "unavailable", message: "down" }),
          )
        : Effect.sync(() => {
            created.push(input);

            return { id: SessionId.make("ses_ask") };
          }),
    prompt: () => Effect.void,
    wait: () => (script.never === true ? Effect.never : Effect.void),
    asking: () => Effect.succeed(false),
    lastAssistantText: () => Effect.succeed(script.text),
    lastTurn: () => Effect.succeed({}),
    interrupt: (id) => Effect.sync(() => void calls.push(`interrupt ${id}`)),
    archive: (id) =>
      Effect.sync(() => {
        archived.push(id);
        calls.push(`archive ${id}`);
      }),
    available: () => Effect.succeed(true),
  };

  const layer = askLayer.pipe(
    Layer.provideMerge(Layer.succeed(OpenCodeAccess, opencode)),
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(infraLayer),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(TestClock.layer()),
  );

  const current = makeCurrent(
    claimedRun({ id: "run_1", leaseUntil: 0 }),
    "agent",
  );

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ask = yield* Ask;

        const fiber = yield* Effect.forkChild(
          Effect.result(
            ask.decide({ question: "Is it fine?", schema: Verdict }),
          ),
        );

        if (script.abort === true) {
          for (let round = 0; round < 10; round++)
            yield* Effect.promise(() => Bun.sleep(5));

          yield* Fiber.interrupt(fiber);

          return undefined;
        }

        for (let round = 0; round < 100; round++) {
          yield* Effect.promise(() => Bun.sleep(5));
          yield* TestClock.adjust("30 seconds");
        }

        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(CurrentRun, current),
      ),
    ),
  );

  return {
    answer: result && Result.getOrUndefined(result),
    failure: result && Option.getOrUndefined(Result.getFailure(result)),
    created,
    archived,
    calls,
  };
};

test("a valid answer decodes, with every permission denied and the session archived", async () => {
  const { answer, created, archived } = await run({
    text: 'Sure.\n```json\n{ "verdict": "yes" }\n```',
  });

  expect(answer).toEqual({ verdict: "yes" });
  expect(created).toHaveLength(1);
  expect(created[0]?.permission).toEqual([
    { action: "*", resource: "*", effect: "deny" },
  ]);
  expect(created[0]?.metadata).toMatchObject({ upkeep: { ask: true } });
  expect(archived).toEqual(["ses_ask"]);
});

test("bad JSON is a typed bad-json failure and still archives", async () => {
  const { failure, archived } = await run({ text: "I can't say" });

  expect(failure).toBeInstanceOf(AskFailed);
  expect(failure?.reason).toBe("bad-json");
  expect(archived).toEqual(["ses_ask"]);
});

test("a model that never answers times out, and the session is still archived", async () => {
  const { failure, archived, calls } = await run({ text: "", never: true });

  expect(failure?.reason).toBe("timeout");
  expect(archived).toEqual(["ses_ask"]);
  expect(calls).toEqual(["interrupt ses_ask", "archive ses_ask"]);
});

test("an ask interrupted mid-wait interrupts its session before archiving it", async () => {
  const { calls } = await run({ text: "", never: true, abort: true });

  expect(calls).toEqual(["interrupt ses_ask", "archive ses_ask"]);
});

test("an unavailable OpenCode is an unavailable failure", async () => {
  const { failure } = await run({ text: "", down: true });

  expect(failure?.reason).toBe("unavailable");
});

test("the profile splits into provider, model and variant, and json is read with or without a fence", () => {
  expect(splitProfile("github-copilot/claude-sonnet-5.5#high")).toEqual({
    providerID: "github-copilot",
    modelID: "claude-sonnet-5.5",
    variant: "high",
  });
  expect(jsonIn('x {"a":1} y')).toBe('{"a":1}');
  expect(jsonIn("```\n{}\n```")).toBe("{}");
});
