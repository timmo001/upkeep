/**
 * The updates an installed package's peer range rules out: the new version is
 * outside what it asks for, where the current one is inside. Only a package
 * declared beside the dependency, or at the root, is asked, and not one the
 * same group moves, as its new version may allow it.
 */
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import type * as Planner from "./engine/Planner.ts";

const Names = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.optionalKey(Schema.String),
      dependencies: Names,
      devDependencies: Names,
      peerDependencies: Names,
    }),
  ),
);

/** What of an update says whether a range rules it out. */
type Asked = Pick<Planner.Update, "to"> & {
  readonly dependency: Pick<
    Planner.Update["dependency"],
    "datasource" | "depName" | "file"
  >;
};

export interface RuledOut<U> {
  readonly update: U;
  /** The package whose range it is, and the range. */
  readonly by: string;
  readonly range: string;
}

export const ruledOut = Effect.fnUntraced(function* <U extends Asked>(
  root: string,
  updates: ReadonlyArray<U>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const manifest = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(decodeManifest),
      Effect.orElseSucceed(() => Option.none()),
      Effect.map(Option.getOrUndefined),
    );

  // As a package in `from` would find it
  const installed = Effect.fnUntraced(function* (from: string, name: string) {
    for (let at = from; ; at = path.dirname(at)) {
      const found = yield* manifest(
        path.join(at, "node_modules", name, "package.json"),
      );

      if (found !== undefined || at === root || at === path.dirname(at))
        return found;
    }
  });

  const moving = new Set(updates.map((update) => update.dependency.depName));
  const ruled: Array<RuledOut<U>> = [];

  for (const update of updates) {
    const { datasource, depName, file } = update.dependency;

    if (datasource !== "npm" || path.basename(file) !== "package.json")
      continue;

    const directory = path.dirname(path.join(root, file));
    const current = (yield* installed(directory, depName))?.version;

    if (current === undefined) continue;

    for (const from of new Set([directory, root])) {
      const declared = yield* manifest(path.join(from, "package.json"));

      const names = Object.keys({
        ...declared?.dependencies,
        ...declared?.devDependencies,
      }).filter((name) => name !== depName && !moving.has(name));

      let found: RuledOut<U> | undefined;

      for (const by of names) {
        const range = (yield* installed(from, by))?.peerDependencies?.[depName];

        if (
          range !== undefined &&
          Bun.semver.satisfies(current, range) &&
          !Bun.semver.satisfies(update.to, range)
        ) {
          found = { update, by, range };

          break;
        }
      }

      if (found === undefined) continue;

      ruled.push(found);

      break;
    }
  }

  return ruled;
});
