/**
 * What Upkeep asks of Home Assistant for requests from home: its people and
 * satellites for Settings to pick from, whether someone is home, and an
 * announcement. There's none unless the host provides one, as the served
 * binary does with `layerBridge`, so a test or a harness never reaches a real
 * speaker by accident.
 */
import type { Home, Named } from "@upkeep/api/requests/Schema";
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export interface Bridge {
  readonly home: Effect.Effect<Home>;
  /** An entity's state, or none when Home Assistant can't be asked. */
  readonly state: (entity: string) => Effect.Effect<Option.Option<string>>;
  /** Whether the satellites took the message. */
  readonly announce: (
    message: string,
    satellites: ReadonlyArray<string>,
  ) => Effect.Effect<boolean>;
}

export class HomeAssistant extends Context.Reference<Bridge>(
  "@upkeep/server/requests/HomeAssistant",
  {
    defaultValue: () => ({
      home: Effect.succeed({ people: [], speakers: [] }),
      state: () => Effect.succeed(Option.none()),
      announce: () => Effect.succeed(false),
    }),
  },
) {}

const Found = Schema.fromJsonString(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String }),
    ),
  }),
);

const decodeFound = Schema.decodeUnknownEffect(Found);

class BridgeFailed extends Schema.TaggedError<BridgeFailed>()("BridgeFailed", {
  message: Schema.String,
}) {}

/** Home Assistant through the `ha-bridge` command, which holds the credentials itself. */
export const layerBridge = Layer.effect(
  HomeAssistant,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const run = (args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("ha-bridge", args),
          );

          const [stdout, stderr, code] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          );

          if (code !== 0)
            return yield* new BridgeFailed({ message: stderr.trim() });

          return stdout.trim();
        }),
      ).pipe(Effect.timeout("30 seconds"));

    const named = (domain: string) =>
      run(["search", "--domain", domain, "--kind", "entity", "--json"]).pipe(
        Effect.flatMap(decodeFound),
        Effect.map(({ results }) =>
          results
            .map(({ id, name }): Named => ({ entity: id, name }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Home Assistant couldn't be searched", cause).pipe(
            Effect.as([]),
          ),
        ),
      );

    return {
      home: Effect.all(
        { people: named("person"), speakers: named("assist_satellite") },
        { concurrency: "unbounded" },
      ),
      state: (entity) =>
        run(["get", entity, "--field", "state"]).pipe(
          Effect.map((state) =>
            state === "" ? Option.none() : Option.some(state),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Home Assistant couldn't be read", cause).pipe(
              Effect.as(Option.none()),
            ),
          ),
        ),
      announce: (message, satellites) =>
        run([
          "assist_satellite",
          "announce",
          // A message opening with a dash would be read as a flag
          message.replace(/^[\s-]+/, ""),
          ...satellites,
        ]).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Home Assistant didn't announce", cause).pipe(
              Effect.as(false),
            ),
          ),
        ),
    };
  }),
);
