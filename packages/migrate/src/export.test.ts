/**
 * The export's leak check over real files: it streams each file, so a
 * secret that straddles two of the stream's 64 KiB chunks is still found; a
 * file without one isn't named; and a folder inside the export is skipped
 * rather than read.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { grepExport } from "./export.ts";

const chunk = 64 * 1024;
const secret = "upk_0123456789abcdef";

test("a secret split across two chunks is found, a clean file isn't, and a folder is skipped", async () => {
  const found = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();

        // The secret starts four bytes before the first chunk ends
        yield* fs.writeFileString(
          `${dir}/split.jsonl`,
          `${"a".repeat(chunk - 4)}${secret}\n`,
        );
        yield* fs.writeFileString(
          `${dir}/clean.jsonl`,
          `${"b".repeat(chunk * 2)}\n`,
        );
        yield* fs.makeDirectory(`${dir}/nested`);

        return yield* grepExport(dir, [secret]);
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(found).toEqual(["split.jsonl"]);
});
