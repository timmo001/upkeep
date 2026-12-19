/**
 * The `import` command, mounted on the CLI's root at the switch as
 * `upkeep import` and removed with this package on day 14. It runs against
 * the new store the server config names (the legacy one, renamed
 * `server.db.legacy`, is opened read-only), lands the wiki's files into the
 * checkout uncommitted, moves every table through its service, marks the old
 * watcher's handled Inbox replies handled, and writes the ledger, both
 * manifests and the export beside the new store. The seven coordinators are
 * started by the runbook, through the running server.
 */
import { BunServices } from "@effect/platform-bun";
import * as GitHubConfig from "@upkeep/server/github/config";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { Console, Effect, FileSystem, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { SqlClient } from "effect/sql";
import { grepExport, readSecrets } from "./export.ts";
import { decodeWikiSort, type Extra } from "./landing.ts";
import { render } from "./ledger.ts";
import { openLegacy } from "./legacy.ts";
import { manifest } from "./manifest.ts";
import { decodeOverlay, type Overlay } from "./overlay.ts";
import { run } from "./Import.ts";

/** What the new store is allowed to weigh before the import says so; over it is reported, not failed. */
const reportAbove = 60 * 1024 * 1024;

const stack = Services.layer.pipe(
  Layer.provideMerge(GitHubConfig.layer),
  Layer.provide(Secrets.layer),
  Layer.provideMerge(Store.layer),
  Layer.provideMerge(Config.layer),
  Layer.provide(BunServices.layer),
);

const readOverlay = (file: Option.Option<string>) =>
  Option.match(file, {
    onNone: () => Effect.succeed<Overlay>({}),
    onSome: (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(path),
      ).pipe(Effect.flatMap(decodeOverlay), Effect.orDie),
  });

/** The automation files in a folder, such as Grok Build's imports, to land beside the built-ins. */
const readDefinitions = (dir: Option.Option<string>) =>
  Option.match(dir, {
    onNone: () => Effect.succeed<ReadonlyArray<Extra>>([]),
    onSome: (path) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const names = yield* fs.readDirectory(path);

        return yield* Effect.forEach(
          names.filter((name) => name.endsWith(".md")).toSorted(),
          (name) =>
            fs.readFileString(`${path}/${name}`).pipe(
              Effect.map((text): Extra => ({
                path: `automations/${name}`,
                text,
              })),
            ),
        );
      }).pipe(Effect.orDie),
  });

const readSort = (file: Option.Option<string>) =>
  Option.match(file, {
    onNone: () => Effect.succeed(undefined),
    onSome: (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(path),
      ).pipe(Effect.flatMap(decodeWikiSort), Effect.orDie),
  });

const refuse = (failure: { readonly message: string }) =>
  Console.error(failure.message).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      }),
    ),
  );

export const importCommand = Command.make(
  "import",
  {
    legacy: Flag.String("legacy").pipe(
      Flag.withDescription("The legacy store, renamed server.db.legacy"),
    ),
    exportDir: Flag.String("export").pipe(
      Flag.withDescription("Where the export of what's dropped is written"),
    ),
    overlay: Flag.String("overlay").pipe(
      Flag.withDescription(
        "The private overlay's JSON: remits, stage machines and handled replies",
      ),
      Flag.optional,
    ),
    definitions: Flag.String("definitions").pipe(
      Flag.withDescription(
        "A folder of automation files to land switched off, such as Grok Build's imports",
      ),
      Flag.optional,
    ),
    wikiSort: Flag.String("wiki-sort").pipe(
      Flag.withDescription(
        "The wiki-sort manifest's JSON: the decision sort, trims, interests and coordinator pages",
      ),
      Flag.optional,
    ),
  },
  (options) =>
    Effect.gen(function* () {
      const overlay = yield* readOverlay(options.overlay);
      const extras = yield* readDefinitions(options.definitions);
      const sort = yield* readSort(options.wikiSort);
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      const sql = yield* SqlClient.SqlClient;

      yield* Console.log(`Reading ${options.legacy} read-only`);

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const legacy = yield* openLegacy(options.legacy).pipe(Effect.orDie);

          return yield* run({
            legacy,
            legacyFile: options.legacy,
            exportDir: options.exportDir,
            overlay,
            extras,
            sort,
          });
        }),
      );

      yield* sql.unsafe("VACUUM").pipe(Effect.orDie);

      const after = yield* manifest(sql, `${stateDir}/server.db`);

      const written = (name: string, text: string) =>
        fs
          .writeFileString(`${stateDir}/${name}`, `${text}\n`)
          .pipe(Effect.orDie);

      const pretty = JSON.stringify;

      yield* written("ledger.json", pretty(result.ledger, null, 2));
      yield* written("manifest-pre.json", pretty(result.before, null, 2));
      yield* written("manifest-post.json", pretty(after, null, 2));

      const secrets = yield* Effect.scoped(
        Effect.gen(function* () {
          const legacy = yield* openLegacy(options.legacy).pipe(Effect.orDie);

          return yield* readSecrets(legacy);
        }),
      );

      const leaked = yield* grepExport(options.exportDir, secrets);

      if (leaked.length > 0)
        return yield* Effect.die(
          new Error(`A secret is in the export: ${leaked.join(", ")}`),
        );

      yield* Console.log(render(result.ledger));
      yield* Console.log(
        `Rolled up ${result.rolled.length} days and pruned ${result.pruned} routine Log rows, and marked ${result.handled} Inbox replies handled. The new store is ${(after.bytes / 1024 / 1024).toFixed(1)} MB (hash ${after.hash.slice(0, 12)}).`,
      );

      if (after.bytes > reportAbove)
        yield* Console.log(
          "The new store is over 60 MB: that's reported, not a failure",
        );
    }).pipe(
      Effect.catchTags({
        Unbalanced: refuse,
        LeakedSecret: refuse,
        LandingInvalid: refuse,
        StateMissing: refuse,
        LegacyDamaged: refuse,
      }),
      Effect.provide(stack),
    ),
).pipe(
  Command.withDescription(
    "Move the legacy store into the new one at the switch: land the wiki's files, import every table through its service, and write the ledger and the export",
  ),
);
