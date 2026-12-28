/** Reading Dependabot alerts, shared by `deps` and `alerts`. */
import { Api } from "@timmo001/effect-gh";
import { Schema } from "effect";

/** The part of an alert every reader of one needs. */
export const Vulnerability = Schema.Struct({
  package: Schema.Struct({ ecosystem: Schema.String, name: Schema.String }),
  first_patched_version: Schema.NullOr(
    Schema.Struct({ identifier: Schema.String }),
  ),
});

/** Every page of a repository's open alerts, each read as `alert`. */
export const openDependabotAlerts = <S extends Schema.Constraint>(
  repo: string,
  alert: S,
) =>
  Api.pages(
    {
      endpoint: `repos/${repo}/dependabot/alerts`,
      method: "GET",
      query: { state: "open", per_page: 100 },
    },
    Schema.Array(alert),
  );
