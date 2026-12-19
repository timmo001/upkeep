/**
 * Whether an npm package's version can be installed: the registry's version
 * list has it and its tarball downloads. The version's own address answers
 * before either, which sends the installers away with "No version matching"
 * or a 404, so it isn't what's asked.
 */
import { Effect, Option, Schema } from "effect";
import { HttpClient } from "effect/http";

const Packument = Schema.Struct({
  versions: Schema.Record(
    Schema.String,
    Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String }) }),
  ),
});

/** Where a version's tarball is, once npm's version list has the version. */
export const tarballOf = (packument: typeof Packument.Type, version: string) =>
  packument.versions[version]?.dist.tarball;

/** Whether a version is served: listed, with a tarball that downloads. */
export const servedByNpm = Effect.fnUntraced(function* (
  name: string,
  version: string,
) {
  const http = yield* HttpClient.HttpClient;

  const listed = yield* http.get(
    `https://registry.npmjs.org/${name.replace("/", "%2F")}`,
    { headers: { accept: "application/vnd.npm.install-v1+json" } },
  );

  if (listed.status !== 200) return false;

  const packument = Schema.decodeUnknownOption(Packument)(yield* listed.json);

  if (Option.isNone(packument)) return false;

  const tarball = tarballOf(packument.value, version);

  if (tarball === undefined) return false;

  return (yield* http.head(tarball)).status === 200;
});
