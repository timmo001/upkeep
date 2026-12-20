/**
 * `Packs` over a real folder: a pack is a file only the server's user can
 * read (0600 in a 0700 folder), written whole or not at all, read back
 * byte for byte, deleted on request, and swept at start unless its move is
 * still going on.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Option, Stream } from "effect";
import * as Config from "../store/Config.ts";
import { layer, Packs } from "./Packs.ts";

const run = <A, E>(
  body: (
    stateDir: string,
  ) => Effect.Effect<A, E, Packs | FileSystem.FileSystem>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        return yield* body(stateDir).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(Config.layerTest({ stateDir })),
              Layer.provideMerge(BunFileSystem.layer),
            ),
          ),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    ),
  );

const bytes = (text: string) => Stream.make(new TextEncoder().encode(text));

test("a pack is a private file, kept whole, read back, removed and swept", async () => {
  const result = await run((stateDir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const packs = yield* Packs;

      const size = yield* packs.write("mv_one", bytes("one"));

      yield* packs.write("mv_two", bytes("two"));
      yield* packs.write("mv_one", bytes("one again"));

      const file = `${stateDir}/moves/mv_one.pack`;

      const mode = (yield* fs.stat(file)).mode & 0o777;
      const folder = (yield* fs.stat(`${stateDir}/moves`)).mode & 0o777;

      const read = yield* packs.read("mv_one");

      const text = Option.isSome(read)
        ? new TextDecoder().decode(
            (yield* Stream.runCollect(read.value)).reduce(
              (all, chunk) => new Uint8Array([...all, ...chunk]),
              new Uint8Array(),
            ),
          )
        : undefined;

      // A body that fails partway leaves no pack and no part file
      yield* packs
        .write("mv_bad", Stream.concat(bytes("half"), Stream.fail("dropped")))
        .pipe(Effect.ignore);

      const afterFailure = yield* fs.readDirectory(`${stateDir}/moves`);

      yield* packs.remove("mv_two");
      yield* packs.write("mv_three", bytes("three"));
      yield* packs.sweep(new Set(["mv_three"]));

      return {
        size,
        mode,
        folder,
        text,
        afterFailure: afterFailure.toSorted(),
        left: (yield* fs.readDirectory(`${stateDir}/moves`)).toSorted(),
        gone: Option.isNone(yield* packs.read("mv_one")),
        named: Option.isNone(yield* packs.read("../mv_three")),
      };
    }),
  );

  expect(result.size).toBe(3);
  expect(result.mode).toBe(0o600);
  expect(result.folder).toBe(0o700);
  expect(result.text).toBe("one again");
  expect(result.afterFailure).toEqual(["mv_one.pack", "mv_two.pack"]);
  expect(result.left).toEqual(["mv_three.pack"]);
  expect(result.gone).toBe(true);
  expect(result.named).toBe(true);
});
