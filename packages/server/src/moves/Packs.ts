/**
 * The packs of moves that haven't ended: one file each under the state
 * folder's `moves`, readable by the server's user alone (0600 in a 0700
 * folder). A pack holds sessions' transcripts and checkouts' changes, so it
 * never goes in the store or in a message: the old machine's upload is
 * written to a part file and renamed once it's whole, the new machine reads
 * it back, and it's deleted as soon as its move is done, failed or cancelled.
 * At start, the packs of moves that aren't going on are swept away. Session
 * copies (`Snapshots.ts`) are the same kind of file in a folder of their own.
 */
import { Context, Effect, FileSystem, Layer, Option, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ServerConfig } from "../store/Config.ts";

/** Ids as the store makes them; anything else never names a file. */
export const isMoveId = (move: string) => /^[A-Za-z0-9_-]+$/.test(move);

/** One folder of pack files, each named after its move or session. */
export interface PackFiles {
  /** Keeps `body` as the pack, replacing any, and answers its size in bytes. A body that fails leaves nothing. */
  readonly write: <E>(
    id: string,
    body: Stream.Stream<Uint8Array, E>,
  ) => Effect.Effect<number, E | PlatformError>;
  /** The pack's bytes, or none when there's no pack. */
  readonly read: (
    id: string,
  ) => Effect.Effect<Option.Option<Stream.Stream<Uint8Array>>>;
  readonly remove: (id: string) => Effect.Effect<void>;
  /** Deletes every pack but the ones of `going` ids. */
  readonly sweep: (going: ReadonlySet<string>) => Effect.Effect<void>;
}

/** The packs of moves. */
export class Packs extends Context.Service<Packs, PackFiles>()(
  "@upkeep/server/moves/Packs",
) {}

const suffix = ".pack";

/** Kept in memory, for the stand-in workers of the service tests, which settle on a test clock a real disk wouldn't keep up with. */
export const inMemory = (): PackFiles => {
  const kept = new Map<string, Uint8Array>();

  return {
    write: (move, body) =>
      Stream.runCollect(body).pipe(
        Effect.map((chunks) => {
          const bytes = new Uint8Array(
            chunks.reduce((total, chunk) => total + chunk.length, 0),
          );

          let at = 0;

          for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.length;
          }

          kept.set(move, bytes);

          return bytes.length;
        }),
      ),
    read: (move) => {
      const bytes = kept.get(move);

      return Effect.succeed(
        bytes === undefined
          ? Option.none<Stream.Stream<Uint8Array>>()
          : Option.some(Stream.make(bytes)),
      );
    },
    remove: (move) =>
      Effect.sync(() => {
        kept.delete(move);
      }),
    sweep: (going) =>
      Effect.sync(() => {
        for (const move of kept.keys()) if (!going.has(move)) kept.delete(move);
      }),
  };
};

export const layerMemory = Layer.sync(Packs, inMemory);

/** The pack files in `name` under the state folder. */
export const filesIn = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig;

    const folder = `${stateDir}/${name}`;

    const fileOf = (move: string) => `${folder}/${move}${suffix}`;

    const ensure = fs
      .makeDirectory(folder, { recursive: true, mode: 0o700 })
      .pipe(Effect.andThen(fs.chmod(folder, 0o700)), Effect.orDie);

    const remove = (move: string) =>
      isMoveId(move)
        ? fs.remove(fileOf(move), { force: true }).pipe(Effect.ignore)
        : Effect.void;

    const write = <E>(
      move: string,
      body: Stream.Stream<Uint8Array, E>,
    ): Effect.Effect<number, E | PlatformError> =>
      Effect.gen(function* () {
        if (!isMoveId(move)) return yield* Effect.die(`${move} isn't a move`);

        yield* ensure;

        const file = fileOf(move);
        const part = `${file}.part`;

        yield* Stream.run(body, fs.sink(part, { mode: 0o600 })).pipe(
          Effect.andThen(fs.chmod(part, 0o600)),
          Effect.andThen(fs.rename(part, file)),
          Effect.onError(() =>
            fs.remove(part, { force: true }).pipe(Effect.ignore),
          ),
        );

        return Number((yield* fs.stat(file)).size);
      });

    const read = (move: string) =>
      Effect.gen(function* () {
        const file = fileOf(move);

        if (!isMoveId(move) || !(yield* fs.exists(file).pipe(Effect.orDie)))
          return Option.none<Stream.Stream<Uint8Array>>();

        return Option.some(fs.stream(file).pipe(Stream.orDie));
      });

    const sweep = (going: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const names = yield* fs
          .readDirectory(folder)
          .pipe(Effect.orElseSucceed(() => []));

        for (const name of names) {
          const move = name.endsWith(suffix)
            ? name.slice(0, -suffix.length)
            : name.endsWith(`${suffix}.part`)
              ? name.slice(0, -`${suffix}.part`.length)
              : undefined;

          if (move !== undefined && !going.has(move))
            yield* fs
              .remove(`${folder}/${name}`, { force: true })
              .pipe(Effect.ignore);
        }
      });

    return { write, read, remove, sweep } satisfies PackFiles;
  });

export const layer = Layer.effect(Packs, filesIn("moves"));
