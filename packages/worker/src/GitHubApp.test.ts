/**
 * How the worker keeps GitHub tokens: a token read is reused, but a failed
 * read is never kept, so once `gh` works again the next request gets a token
 * rather than failing until the cache expires.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { Effect, Exit } from "effect";
import { cachedToken } from "./GitHubApp";

propTest(
  "a failed token read is read again next time, and a token read is reused",
  property(
    gen.array(gen.bool(), { minLength: 1, maxLength: 8 }),
    gen.int({ min: 1, max: 12 }),
    (reads, requests, cx) =>
      Effect.runPromise(
        Effect.gen(function* () {
          // `gh` fails while the reads say so, as a broken shim did, then works
          let calls = 0;

          const read = Effect.suspend(() => {
            const works = reads[calls] ?? true;

            calls += 1;

            return works
              ? Effect.succeed(`token-${calls}`)
              : Effect.fail(new Error("mise ERROR no task auth found"));
          });

          const token = yield* cachedToken(read, "5 minutes");

          // Past the reads given, `gh` works
          const first = reads.includes(true)
            ? reads.indexOf(true)
            : reads.length;

          for (let request = 0; request < requests; request += 1) {
            const exit = yield* Effect.exit(token);

            // Each request reads again until a read works; that token is kept
            if (request < first) {
              expect(Exit.isFailure(exit)).toBe(true);
              expect(calls).toBe(request + 1);
            } else {
              cx.collect("reused");
              expect(exit).toEqual(Exit.succeed(`token-${first + 1}`));
              expect(calls).toBe(first + 1);
            }
          }
        }),
      ),
  ),
);
