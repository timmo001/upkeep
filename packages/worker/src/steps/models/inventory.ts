/**
 * Reading the models a repository's files name, for the model check: an
 * OpenCode config (`model`, `small_model`, each agent's `model`, and the
 * models its providers list), an agent file's front matter, or any settings
 * file with `model` keys. Each becomes a `Place`. A file that doesn't parse
 * or doesn't have the shape it should is the caller's to report; nothing
 * here guesses.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Role } from "@upkeep/api/sessions/Schema";
import { Option, Result, Schema } from "effect";
import * as YAML from "yaml";
import type { Place } from "./flags.ts";

export const Kind = Schema.Literals(["opencode", "agent", "settings"]);

export type Kind = typeof Kind.Type;

const isRole = Schema.is(Role);

const isModel = Schema.is(
  Schema.String.check(Schema.isPattern(/^[^/#\s]+\/[^#\s]+(#[^#\s]+)?$/)),
);

/** A value that reads as `provider/id` with an optional `#variant`. */
const modelString = (value: string | undefined) =>
  value !== undefined && isModel(value)
    ? Option.some(value)
    : Option.none<string>();

const firstLine = (text: string) => text.split("\n")[0] ?? text;

const message = (cause: Error | string) =>
  firstLine(cause instanceof Error ? cause.message : cause);

/** JSON that may carry comments and trailing commas, as OpenCode's config does. */
const parseJsonc = (text: string) =>
  Result.try({
    try: () => Schema.decodeUnknownSync(Schema.Json)(Bun.JSONC.parse(text)),
    catch: (cause) => message(cause instanceof Error ? cause : String(cause)),
  });

const parseYaml = (text: string) =>
  Result.try({
    try: () =>
      Schema.decodeUnknownSync(Schema.Json)(
        YAML.parse(text, { logLevel: "error" }),
      ),
    catch: (cause) => message(cause instanceof Error ? cause : String(cause)),
  });

/** The front matter of a Markdown file, or none when it has none. */
const frontMatter = (text: string) => {
  const found = /^---\r?\n(?<matter>[\s\S]*?)\r?\n---/.exec(text)?.groups?.[
    "matter"
  ];

  return found === undefined ? Result.succeed({}) : parseYaml(found);
};

const OpencodeConfig = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  small_model: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ model: Schema.optionalKey(Schema.String) }),
    ),
  ),
  provider: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        models: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      }),
    ),
  ),
});

const AgentFields = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
});

interface Where {
  readonly repo: RepoSlug;
  readonly path: string;
  /** The role the entry says, for every place in the file. */
  readonly role?: Role | undefined;
}

const placeName = (where: Where, key: string) =>
  `${where.repo}:${where.path}${key === "" ? "" : `#${key}`}`;

const named = (value: string | undefined, fallback: Role | undefined) =>
  value !== undefined && isRole(value) ? value : fallback;

const opencodePlaces = (config: typeof OpencodeConfig.Type, where: Where) => {
  const places: Array<Place> = [];

  for (const [key, value] of [
    ["model", config.model],
    ["small_model", config.small_model],
  ] as const) {
    const model = modelString(value);

    if (Option.isSome(model))
      places.push({
        place: placeName(where, key),
        model: model.value,
        role: where.role,
      });
  }

  for (const [name, agent] of Object.entries(config.agent ?? {})) {
    const model = modelString(agent.model);

    if (Option.isSome(model))
      places.push({
        place: placeName(where, `agent.${name}`),
        model: model.value,
        role: named(name, where.role),
      });
  }

  for (const [provider, entry] of Object.entries(config.provider ?? {}))
    for (const id of Object.keys(entry.models ?? {}))
      places.push({
        place: placeName(where, `provider.${provider}.models.${id}`),
        model: `${provider}/${id}`,
        catalogue: true,
      });

  return places;
};

const agentPlaces = (fields: typeof AgentFields.Type, where: Where) => {
  const model = modelString(fields.model);

  if (Option.isNone(model)) return [];

  const stem = where.path
    .split("/")
    .pop()
    ?.replace(/\.[^.]*$/, "");

  return [
    {
      place: placeName(where, ""),
      model: model.value,
      role: named(fields.role, named(stem, where.role)),
    } satisfies Place,
  ];
};

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Json));
const isList = Schema.is(Schema.Array(Schema.Json));
const isText = Schema.is(Schema.String);

/** Every `model` or `small_model` string at any depth, named by its path. */
const settingsPlaces = (
  value: typeof Schema.Json.Type,
  where: Where,
  trail = "",
): Array<Place> => {
  if (isList(value))
    return value.flatMap((item, index) =>
      settingsPlaces(item, where, `${trail}.${index}`),
    );

  if (!isRecord(value)) return [];

  return Object.entries(value).flatMap(([key, child]): Array<Place> => {
    const here = trail === "" ? key : `${trail}.${key}`;

    const model =
      (key === "model" || key === "small_model") && isText(child)
        ? modelString(child)
        : Option.none<string>();

    return Option.isSome(model)
      ? [
          {
            place: placeName(where, here),
            model: model.value,
            role: where.role,
          },
        ]
      : settingsPlaces(child, where, here);
  });
};

const decoderFor = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownResult(schema);

  return (value: typeof Schema.Json.Type) =>
    Result.mapError(
      decode(value),
      (error) =>
        `doesn't match the expected shape: ${firstLine(error.message)}`,
    );
};

const withRepo = (places: ReadonlyArray<Place>, where: Where) =>
  places.map((place): Place => ({ ...place, repo: where.repo }));

/** The places one inventory file names, or what's wrong with it. */
export const placesOf = (
  kind: Kind,
  text: string,
  where: Where,
): Result.Result<ReadonlyArray<Place>, string> => {
  if (kind === "agent")
    return frontMatter(text).pipe(
      Result.flatMap(decoderFor(AgentFields)),
      Result.map((fields) => withRepo(agentPlaces(fields, where), where)),
    );

  const parsed = /\.ya?ml$/i.test(where.path)
    ? parseYaml(text)
    : parseJsonc(text);

  if (kind === "settings")
    return Result.map(parsed, (value) =>
      withRepo(settingsPlaces(value, where), where),
    );

  return parsed.pipe(
    Result.flatMap(decoderFor(OpencodeConfig)),
    Result.map((config) => withRepo(opencodePlaces(config, where), where)),
  );
};
