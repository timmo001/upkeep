/**
 * What Upkeep asks of Home Assistant for requests from home: its people and
 * satellites for Settings to pick from, whether someone is home, and an
 * announcement. There's none unless the host provides one, as the served
 * binary does with `layerBridge`, so a test or a harness never reaches a real
 * speaker by accident.
 */
import type { Home, Named } from "@upkeep/api/requests/Schema";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export interface Bridge {
  readonly home: Effect.Effect<Home>;
  /** An entity's state, or none when Home Assistant can't be asked. */
  readonly state: (entity: string) => Effect.Effect<Option.Option<string>>;
  /** An update entity's installed and latest versions, or none when Home Assistant can't say. */
  readonly update: (entity: string) => Effect.Effect<
    Option.Option<{
      readonly version: string;
      readonly latest: string;
      /** Whether it says there's an update to take. */
      readonly behind: boolean;
    }>
  >;
  /** The names of the people at home, or none when Home Assistant can't say. */
  readonly atHome: Effect.Effect<Option.Option<ReadonlyArray<string>>>;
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
      update: () => Effect.succeedNone,
      atHome: Effect.succeed(Option.none()),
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

/** `ha-bridge get --json`: each entity's state and name, by its id. */
const States = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      state: Schema.Struct({ state: Schema.String }),
      name: Schema.String,
    }),
  ),
);

const decodeStates = Schema.decodeUnknownEffect(States);

const Updates = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      state: Schema.Struct({
        state: Schema.String,
        attributes: Schema.Struct({
          installed_version: Schema.NonEmptyString,
          latest_version: Schema.NonEmptyString,
        }),
      }),
    }),
  ),
);

const decodeUpdates = Schema.decodeUnknownEffect(Updates);

/** How long an announcement may take to say: longer for more words, but a reply waits on it. */
const mostSaying = 120;

const sayingSeconds = (message: string) => 30 + Math.ceil(message.length / 10);

class BridgeFailed extends Schema.TaggedError<BridgeFailed>()("BridgeFailed", {
  message: Schema.String,
}) {}

/** Home Assistant through the `ha-bridge` command, which holds the credentials itself. */
export const layerBridge = Layer.effect(
  HomeAssistant,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const run = (
      args: ReadonlyArray<string>,
      limit: Duration.Input = "30 seconds",
    ) =>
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
      ).pipe(Effect.timeout(limit));

    const search = (domain: string) =>
      run(["search", "--domain", domain, "--kind", "entity", "--json"]).pipe(
        Effect.flatMap(decodeFound),
      );

    const atHome = search("person").pipe(
      Effect.flatMap(({ results }) =>
        results.length === 0
          ? Effect.succeed(Option.none<ReadonlyArray<string>>())
          : run(["get", ...results.map(({ id }) => id), "--json"]).pipe(
              Effect.flatMap(decodeStates),
              Effect.map((found) =>
                Option.some<ReadonlyArray<string>>(
                  Object.values(found)
                    .filter(({ state }) => state.state === "home")
                    .map(({ name }) => name)
                    .toSorted((a, b) => a.localeCompare(b)),
                ),
              ),
            ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Home Assistant couldn't say who's home", cause).pipe(
          Effect.as(Option.none<ReadonlyArray<string>>()),
        ),
      ),
    );

    const named = (domain: string) =>
      search(domain).pipe(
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
      update: (entity) =>
        run(["get", entity, "--json"]).pipe(
          Effect.flatMap(decodeUpdates),
          Effect.map((found) =>
            Option.fromNullishOr(found[entity]).pipe(
              Option.map(({ state }) => ({
                version: state.attributes.installed_version,
                latest: state.attributes.latest_version,
                behind: state.state === "on",
              })),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Home Assistant couldn't be read", cause).pipe(
              Effect.as(Option.none()),
            ),
          ),
        ),
      atHome,
      announce: (message, satellites) => {
        const needed = sayingSeconds(message);

        return run(
          [
            "assist_satellite",
            "announce",
            // A message opening with a dash would be read as a flag
            message.replace(/^[\s-]+/, ""),
            ...satellites,
          ],
          Duration.seconds(Math.min(needed, mostSaying)),
        ).pipe(
          Effect.as(true),
          // The call ends once it's said, and the limit allows for the words,
          // so one still going there said nothing. Only words the cap cut the
          // limit short for are taken as still being said
          Effect.catchTag("TimeoutError", () =>
            Effect.logWarning(
              "Home Assistant was still announcing at the time limit",
            ).pipe(Effect.as(needed > mostSaying)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Home Assistant didn't announce", cause).pipe(
              Effect.as(false),
            ),
          ),
        );
      },
    };
  }),
);
