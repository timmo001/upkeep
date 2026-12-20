/**
 * What `dot repo list --json` printed, as the repositories the dashboard
 * needs: a pure parse, so a malformed answer, or one entry the shape doesn't
 * fit, loses only itself and never throws.
 */
import type { Repository } from "@upkeep/api/repositories";
import { Option, Schema } from "effect";

const Listed = Schema.Struct({
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  github: Schema.optionalKey(Schema.NullOr(Schema.String)),
  aliases: Schema.optionalKey(Schema.Array(Schema.String)),
});

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

const decodeEntry = Schema.decodeUnknownOption(Listed);

export const parse = (output: string): ReadonlyArray<Repository> =>
  Option.getOrElse(decodeList(output), () => []).flatMap((entry) => {
    const listed = decodeEntry(entry);

    if (Option.isNone(listed)) return [];

    const { name, path, github, aliases = [] } = listed.value;

    return [
      {
        name,
        path,
        slug: github === undefined || github === "" ? null : github,
        aliases: aliases.filter((alias) => alias !== ""),
      },
    ];
  });
