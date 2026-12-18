/**
 * The `labels` step's calls to GitHub, through `@timmo001/effect-gh`: a
 * repository's labels, how many issues and pull requests carry one, and the
 * three changes. Each needs the `GitHub` service; the step provides the
 * client its host made for the use.
 */
import { Graphql, Label as GhLabel } from "@timmo001/effect-gh";
import { Effect, Schema } from "effect";
import type { Label } from "./plan.ts";

export const list = (repo: string) => GhLabel.list({ repo });

const usageDocument = `
  query ($owner: String!, $name: String!, $label: String!) {
    repository(owner: $owner, name: $name) {
      label(name: $label) {
        issues { totalCount }
        pullRequests { totalCount }
      }
    }
  }
`;

const Usage = Schema.Struct({
  repository: Schema.Struct({
    label: Schema.NullOr(
      Schema.Struct({
        issues: Schema.Struct({ totalCount: Schema.Number }),
        pullRequests: Schema.Struct({ totalCount: Schema.Number }),
      }),
    ),
  }),
});

/** How many issues and pull requests carry a label; none for one that's gone. */
export const usage = Effect.fn("labels.Github.usage")(function* (
  repo: string,
  label: string,
) {
  const [owner = "", name = ""] = repo.split("/");

  const result = yield* Graphql.query(
    usageDocument,
    { owner, name, label },
    Usage,
  );

  const found = result.repository.label;

  return found === null
    ? 0
    : found.issues.totalCount + found.pullRequests.totalCount;
});

/** Creates a label, or updates it in place when someone made it since the check. */
export const create = (repo: string, label: Label) =>
  GhLabel.create({
    repo,
    name: label.name,
    color: label.color,
    description: label.description,
    force: true,
  });

/** Renames and recolours a label in place, so its issues and pull requests keep it. */
export const update = (repo: string, from: string, label: Label) =>
  GhLabel.edit({
    repo,
    name: from,
    newName: label.name,
    color: label.color,
    description: label.description,
  });

export const remove = (repo: string, name: string) =>
  GhLabel.remove({ repo, name });
