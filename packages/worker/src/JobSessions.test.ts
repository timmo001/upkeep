/**
 * Tests that every session a job's agent starts is marked as its run's, so
 * the server's sweep archives it once the run is resolved, even when the run
 * never records it (as branch-drift's rebases don't): those `createSession`
 * starts, for branch-drift, drift, wiki and the rest, and those `ask` starts,
 * for one-shot decisions. A stand-in `opencode` records what each posts.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { Client, Domain } from "@upkeep/api";
import { expect } from "bun:test";
import { Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { createSession } from "./jobs/agent";
import * as JobSessions from "./JobSessions";
import { Reporter } from "./Reporter";

/** A ULID-shaped run id. */
const RunId = gen
  .array(gen.constantFrom(..."0123456789ABCDEFGHJKMNPQRSTVWXYZ".split("")), {
    minLength: 26,
    maxLength: 26,
  })
  .map((chars) => chars.join(""));

propTest(
  "a job's agent session is marked with its run, however it starts",
  // Each case runs the stand-in a few times, so fewer of them
  { maxRuns: 25, timeout: 30_000 },
  property(
    gen.option(RunId),
    gen.constantFrom("createSession", "ask"),
    async (run, starts) => {
      const posted = await Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const cwd = yield* fs.makeTempDirectoryScoped({
            prefix: "job-sessions-",
          });

          const log = path.join(cwd, "posted.jsonl");
          const opencode = path.join(cwd, "opencode");

          // `api post /api/session --data <json>` logs the json and answers
          // with a session here; anything else, such as `run`, says it's done
          yield* fs.writeFileString(
            opencode,
            [
              "#!/bin/sh",
              'if [ "$1" = api ]; then',
              `  printf '%s\\n' "$5" >> '${log}'`,
              `  printf '{"data":{"id":"ses_test","location":{"directory":"%s"}}}' '${cwd}'`,
              "else",
              "  echo done",
              "fi",
            ].join("\n"),
          );
          yield* fs.chmod(opencode, 0o755);

          const options = { cwd, trusted: "" };

          const start =
            starts === "createSession"
              ? createSession(opencode, null, options)
              : JobSessions.ask(opencode, "A decision", ["Decide"], options);

          yield* run === null
            ? start
            : start.pipe(
                Effect.provide(
                  Reporter.remote(run).pipe(
                    Layer.provide(
                      Client.layer({
                        url: "http://upkeep.test",
                        token: Redacted.make("unused"),
                      }).pipe(Layer.provide(FetchHttpClient.layer)),
                    ),
                  ),
                ),
              );

          return (yield* fs.readFileString(log))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      );

      expect(posted).toHaveLength(1);
      expect(posted[0]?.metadata).toEqual(Domain.jobSessionMetadata(run));
    },
  ),
);
