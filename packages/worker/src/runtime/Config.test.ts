/**
 * The worker's config file read through `layer` from a real file: a token
 * written as a plain string decodes, stays redacted and is the fallback for
 * the CLI's, and a file that breaks the schema fails with `ConfigInvalid`
 * naming it.
 */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import {
  Effect,
  FileSystem,
  Option,
  Predicate,
  Redacted,
  Result,
} from "effect";
import { layer, type Options, WorkerConfig } from "./Config.ts";

/** Reads `contents` as the worker's file, with the CLI's token when given. */
const readAs = (contents: string, token?: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped();
        const path = `${folder}/worker.json`;

        yield* fs.writeFileString(path, contents);

        const options: Options =
          token === undefined
            ? { config: path }
            : { config: path, token: Redacted.make(token) };

        return yield* Effect.gen(function* () {
          const config = yield* WorkerConfig;

          return {
            redacted: Option.match(config.token, {
              onNone: () => false,
              onSome: Redacted.isRedacted,
            }),
            token: Option.getOrUndefined(
              Option.map(config.token, Redacted.value),
            ),
            shown: Option.getOrUndefined(Option.map(config.token, String)),
          };
        }).pipe(Effect.provide(layer(options)), Effect.result);
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

test("a token written as a plain string in worker.json is read, and stays redacted", async () => {
  const read = await readAs(JSON.stringify({ token: "worker-secret" }));

  if (!Result.isSuccess(read)) throw new Error(String(read.failure));

  expect(read.success.redacted).toBe(true);
  expect(read.success.token).toBe("worker-secret");
  expect(read.success.shown).not.toContain("worker-secret");
});

test("the CLI's token wins over the file's", async () => {
  const read = await readAs(JSON.stringify({ token: "from-file" }), "from-cli");

  if (!Result.isSuccess(read)) throw new Error(String(read.failure));

  expect(read.success.token).toBe("from-cli");
});

test("a file that breaks the schema fails with ConfigInvalid naming it", async () => {
  const read = await readAs(JSON.stringify({ token: "" }));

  if (!Result.isFailure(read)) throw new Error("The file was accepted");

  expect(Predicate.isTagged(read.failure, "ConfigInvalid")).toBe(true);
  expect(read.failure.path).toEndWith("/worker.json");
});
