/**
 * Reads what's installed, for the Version row, on the server's own machine:
 * the version a local server reports, a pacman package, or a Home Assistant
 * update entity. There's none unless the host provides one, as the served
 * binary does with `layerHost`, so a test or a harness never asks the machine
 * it runs on.
 */
import { Installed } from "@upkeep/api/coordinators/Schema";
import {
  Context,
  Effect,
  Layer,
  Option,
  type PlatformError,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientResponse,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { HomeAssistant } from "../requests/HomeAssistant.ts";
import type { Installation } from "./status-tiles.ts";

export interface Probe {
  /** What's installed, or none when it can't be read. */
  readonly installed: (
    what: Installed,
  ) => Effect.Effect<Option.Option<Installation>>;
}

export class Probes extends Context.Reference<Probe>(
  "@upkeep/server/coordinators/Probes",
  { defaultValue: () => ({ installed: () => Effect.succeedNone }) },
) {}

/** How long one reading may take before the row goes without it. */
const probeBudget = "5 seconds";

const Reported = Schema.Record(Schema.String, Schema.Unknown);

const version = Schema.decodeUnknownOption(Schema.NonEmptyString);

type ProbeError =
  | HttpClientError.HttpClientError
  | PlatformError.PlatformError
  | Schema.SchemaError;

export const layerHost = Layer.effect(
  Probes,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const http = yield* HttpClient.HttpClient;
    const home = yield* HomeAssistant;

    const fromJson = (url: string, field: string) =>
      http.get(url).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Reported)),
        Effect.map((body) =>
          Option.map(version(body[field]), (found): Installation => ({
            version: found,
          })),
        ),
      );

    // `pacman -Q` answers `name version`, and fails when it isn't installed
    const fromPacman = (name: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("pacman", ["-Q", name]),
          );

          const [stdout, code] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          );

          const found = stdout.trim().split(/\s+/)[1];

          return code === 0 && found !== undefined
            ? Option.some<Installation>({ version: found })
            : Option.none<Installation>();
        }),
      );

    const read = (
      what: Installed,
    ): Effect.Effect<Option.Option<Installation>, ProbeError> =>
      Installed.match(what, {
        HttpJson: ({ url, field }) => fromJson(url, field),
        Pacman: (found) => fromPacman(found.package),
        HaUpdate: ({ entity }) => home.update(entity),
        UpkeepMachines: () => Effect.succeedNone,
      });

    return {
      installed: (what) =>
        read(what).pipe(
          Effect.timeout(probeBudget),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't read what's installed (${what._tag})`,
              cause,
            ).pipe(Effect.as(Option.none<Installation>())),
          ),
        ),
    };
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
