/**
 * The Inbox line for a report, over the Inbox's real layer and an in-process
 * door: a run that ends with a landing report sends one message whose body
 * links to the report's sheet, and a run that ends with any other report,
 * the Daily summary's among them, sends none.
 */
import { expect, test } from "bun:test";
import { RunId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import { Output } from "@upkeep/api/steps";
import { Effect, Layer } from "effect";
import { serverHooks } from "../machines/testing.ts";
import { layer as reports } from "./reports.ts";
import { attachDoor, layer, machineId } from "./testing.ts";

const flush = Effect.forEach(
  Array.from({ length: 60 }),
  () => Effect.yieldNow,
  { discard: true },
);

const runEnd = (id: string, title: string, times = 1) => ({
  kind: "run" as const,
  text: `${title} done`,
  notable: true,
  level: "info" as const,
  run: RunId.make(`run_${id}`),
  data: {
    outputs: Array.from({ length: times }, () =>
      Output.cases.Report.make({ id, title, markdown: "# Hi" }),
    ),
  },
});

test("a landing report sends one Inbox line per report id with its sheet's link, and the Daily summary's and any other report send none", async () => {
  const sends = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        return yield* Effect.gen(function* () {
          const log = yield* Log.Service;
          const door = yield* attachDoor(machineId("a"));

          // Lets the listener subscribe before anything is logged
          yield* flush;

          yield* log.append(runEnd("review:a/b:main:abc", "Review of a/b"));

          yield* log.append(
            runEnd("daily-summary:2026-12-20", "Daily summary", 1),
          );

          yield* log.append(runEnd("landing:wiki", "Wiki landed", 3));

          yield* flush;

          return door.state.sends.map((sent) => sent.send);
        }).pipe(Effect.provide(reports.pipe(Layer.provideMerge(layer(hooks)))));
      }),
    ),
  );

  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ subject: "Wiki landed" });

  expect(sends[0]?.body).toBe(
    "Wiki landed\n\n/?sheet=report&id=landing%3Awiki",
  );
});
