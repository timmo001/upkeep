/**
 * The export over real files. Its leak check streams each file, so a secret
 * that straddles two of the stream's 64 KiB chunks is still found; a file
 * without one isn't named; and a folder inside the export is skipped rather
 * than read. Its sink's flush writes what's left of every buffer, so a
 * table smaller than a batch, or the tail of a larger one, isn't lost.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { grepExport, openSink } from "./export.ts";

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

test("a flush writes every buffered line: a table smaller than a batch, and a batch and a half", async () => {
  const counts = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const sink = yield* openSink(dir, ["small", "big"], []);

        for (let index = 0; index < 3; index += 1)
          yield* sink.write("small", { index });

        for (let index = 0; index < 1500; index += 1)
          yield* sink.write("big", { index });

        yield* sink.flush;

        const lines = (name: string) =>
          fs
            .readFileString(`${dir}/${name}.jsonl`)
            .pipe(Effect.map((text) => text.trimEnd().split("\n")));

        const big = yield* lines("big");

        return {
          small: (yield* lines("small")).length,
          big: big.length,
          last: big.at(-1),
        };
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(counts).toEqual({ small: 3, big: 1500, last: '{"index":1499}' });
});
