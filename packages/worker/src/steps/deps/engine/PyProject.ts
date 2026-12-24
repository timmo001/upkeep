/** What Upkeep reads of a pyproject.toml. */
import { Option, Predicate, Schema } from "effect";

// A dependency group also holds `{ include-group }` tables
const List = Schema.Array(Schema.Unknown);
const Requirements = Schema.optional(List);

const PyProject = Schema.Struct({
  project: Schema.optional(
    Schema.Struct({
      "requires-python": Schema.optional(Schema.String),
      dependencies: Requirements,
      "optional-dependencies": Schema.optional(
        Schema.Record(Schema.String, List),
      ),
    }),
  ),
  "dependency-groups": Schema.optional(Schema.Record(Schema.String, List)),
  "build-system": Schema.optional(Schema.Struct({ requires: Requirements })),
  tool: Schema.optional(
    Schema.Struct({
      uv: Schema.optional(
        Schema.Struct({
          "dev-dependencies": Requirements,
          sources: Schema.optional(
            Schema.Record(Schema.String, Schema.Unknown),
          ),
          index: Schema.optional(
            Schema.Array(
              Schema.Struct({
                name: Schema.optional(Schema.String),
                url: Schema.optional(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
});

export const decodePyProject = Schema.decodeUnknownOption(PyProject);

/** Each table of requirements a pyproject.toml holds, by Renovate's `depType`. */
export const requirementTables = ({
  project,
  tool,
  ...manifest
}: typeof PyProject.Type): ReadonlyArray<
  readonly [string, ReadonlyArray<string>]
> =>
  (
    [
      ["project.dependencies", [project?.dependencies]],
      [
        "project.optional-dependencies",
        Object.values(project?.["optional-dependencies"] ?? {}),
      ],
      ["dependency-groups", Object.values(manifest["dependency-groups"] ?? {})],
      ["build-system.requires", [manifest["build-system"]?.requires]],
      ["tool.uv.dev-dependencies", [tool?.uv?.["dev-dependencies"]]],
    ] as const
  ).map(([depType, lists]) => [
    depType,
    // A dependency group's `{ include-group }` entry names no package
    lists.flatMap((list) => list ?? []).filter(Predicate.isString),
  ]);

/** A pyproject.toml's requirements as written, each with its table's `depType`. */
export const pythonRequirements = (text: string) =>
  Option.match(decodePyProject(Bun.TOML.parse(text)), {
    onNone: () => [],
    onSome: (manifest) =>
      requirementTables(manifest).flatMap(([depType, values]) =>
        values.map((value) => ({ depType, value })),
      ),
  });

const PathSource = Schema.Struct({ path: Schema.optional(Schema.String) });

const decodePathSources = Schema.decodeUnknownOption(
  Schema.Union([PathSource, Schema.Array(PathSource)]),
);

/** The paths `[tool.uv.sources]` takes other projects from, as written. */
export const pythonPathSources = (text: string) =>
  Option.match(decodePyProject(Bun.TOML.parse(text)), {
    onNone: () => [],
    onSome: ({ tool }) =>
      Object.values(tool?.uv?.sources ?? {}).flatMap((declared) =>
        [Option.getOrElse(decodePathSources(declared), () => [])]
          .flat()
          .flatMap(({ path }) => (path === undefined ? [] : [path])),
      ),
  });
