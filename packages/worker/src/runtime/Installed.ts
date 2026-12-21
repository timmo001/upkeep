/**
 * The version the worker would restart into: what the binary it was started
 * from says on `--version`, read from the path it started under, so an upgrade
 * that replaced the file on disk shows even though this process still runs the
 * old one. A worker started from source runs `bun`, which isn't an `upkeep`, so
 * it has nothing to say.
 */
import { Duration, Effect, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** `upkeep <version>` as `upkeep --version` prints it, with an optional `v`. */
const printed = /^upkeep v?(\S+)/;

export const versionOf = (output: string): string | undefined =>
  printed.exec(output.trim())?.[1];

/** Linux names a replaced binary's path with this after it, which isn't a path to run. */
export const livePath = (path: string) => path.replace(/ \(deleted\)$/, "");

/** The installed version, when the binary says one within a few seconds. */
export const installed = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(livePath(process.execPath), ["--version"], {
          stdin: "ignore",
        }),
      );

      const [stdout] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return stdout;
    }),
  ).pipe(
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  return Option.flatMapNullishOr(output, versionOf);
});
