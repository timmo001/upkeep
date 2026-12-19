/**
 * What `skill-maintenance updates --json` and `skill-reviews --json` report,
 * and the pure rules that turn them into what the `skills` step finds. An
 * import whose upstream moved, with no local edits to keep, is clean and
 * lands by itself; one with edits to merge, a tool release a skill must be
 * reviewed against, or a release that moves imports and reviews together
 * needs an agent. Lifted from the old skill-changes job.
 */
import { Schema } from "effect";

/** The fields of `updates --json` the step reads. */
export const UpdateReport = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.String,
      origin: Schema.String,
      storedSha: Schema.NullOr(Schema.String),
      upstreamSha: Schema.NullOr(Schema.String),
      localEdits: Schema.Array(Schema.String),
      release: Schema.optionalKey(Schema.String),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
  error: Schema.optionalKey(Schema.String),
});

export type UpdateItem = (typeof UpdateReport.Type)["skills"][number];

/** The fields of `skill-reviews --json` the step reads. */
export const ReviewReport = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      skill: Schema.String,
      repo: Schema.String,
      state: Schema.String,
      reviewed: Schema.String,
      latest: Schema.NullOr(Schema.String),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
});

export type ReviewItem = (typeof ReviewReport.Type)["items"][number];

/** An import whose upstream moved and that has no local edits to keep. */
export const clean = (item: UpdateItem) =>
  item.state === "update-available" ||
  (item.state === "up-to-date" &&
    item.localEdits.length === 0 &&
    item.upstreamSha !== null &&
    item.upstreamSha !== item.storedSha);

/** Only the pinned SHA moves, with nothing in the skill itself changing. */
export const shaOnly = (item: UpdateItem) => item.state === "up-to-date";

/** `owner/name` of a GitHub origin URL. */
export const originRepo = (origin: string) =>
  /^https:\/\/github\.com\/(?<repo>[^/]+\/[^/]+)\//.exec(origin)?.groups?.[
    "repo"
  ];

/** One tool release: the imports it moves and the skills reviewed against it. */
interface ReleaseGroup {
  readonly repo: string;
  readonly tag: string;
  readonly imports: Array<UpdateItem>;
  readonly reviews: Array<ReviewItem>;
}

/**
 * The imports that follow a repository's releases with the skills reviewed
 * against that repository, by release, so a release moves together.
 */
export const releaseGroups = (
  imports: ReadonlyArray<UpdateItem>,
  reviews: ReadonlyArray<ReviewItem>,
) => {
  const groups = new Map<string, ReleaseGroup>();

  const group = (repo: string, tag: string) => {
    const key = `${repo.toLowerCase()}@${tag}`;
    const found = groups.get(key) ?? { repo, tag, imports: [], reviews: [] };

    groups.set(key, found);

    return found;
  };

  for (const item of imports) {
    const repo = originRepo(item.origin);

    if (item.release !== undefined && repo !== undefined)
      group(repo, item.release).imports.push(item);
  }

  for (const item of reviews)
    groups.get(`${item.repo.toLowerCase()}@${item.latest}`)?.reviews.push(item);

  return [...groups.values()];
};

/** What a finding of the `changes` mode carries. */
export const ChangeData = Schema.Struct({
  kind: Schema.Literals(["import", "review"]),
  skills: Schema.Array(Schema.String),
  /** What an agent is asked to do, for a review. */
  work: Schema.optionalKey(Schema.Literals(["merge", "review", "release"])),
  reason: Schema.String,
  shaOnly: Schema.optionalKey(Schema.Boolean),
  /** Why applying a clean import failed, once it has. */
  failed: Schema.optionalKey(Schema.String),
});

export type ChangeData = typeof ChangeData.Type;

export const decodeChange = Schema.decodeUnknownOption(ChangeData);

export const encodeChange = Schema.encodeSync(ChangeData);

export interface Planned {
  readonly key: string;
  readonly summary: string;
  readonly data: ChangeData;
}

const moved = (item: UpdateItem) =>
  `${item.name} ${item.storedSha?.slice(0, 7) ?? "unpinned"} to ${item.upstreamSha?.slice(0, 7) ?? "unknown"} from ${item.origin}${item.localEdits.length === 0 ? "" : `, with local edits to ${item.localEdits.join(", ")}`}`;

const reviewed = (item: ReviewItem) =>
  `${item.skill} reviewed against ${item.repo} ${item.reviewed}, now ${item.latest ?? "unknown"}`;

/**
 * What the skills need: each clean import (landed by the step), and each
 * skill an agent must look at. A release with a review, or an import that
 * isn't clean, goes to an agent whole; anything else unknown to the step is
 * a review, never dropped.
 */
export const plan = (
  updates: ReadonlyArray<UpdateItem>,
  checked: ReadonlyArray<ReviewItem>,
): ReadonlyArray<Planned> => {
  const reviews = checked.filter((item) => item.state !== "up-to-date");

  const imports = updates.filter(
    (item) => item.state !== "up-to-date" || clean(item),
  );

  const planned: Array<Planned> = [];
  const grouped = new Set<object>();

  const importOf = (item: UpdateItem): Planned => ({
    key: `skills:import:${item.name}`,
    summary: `Import ${moved(item)}`,
    data: {
      kind: "import",
      skills: [item.name],
      reason: moved(item),
      shaOnly: shaOnly(item),
    },
  });

  for (const group of releaseGroups(imports, reviews)) {
    for (const item of [...group.imports, ...group.reviews]) grouped.add(item);

    if (group.reviews.length === 0 && group.imports.every(clean)) {
      planned.push(...group.imports.map(importOf));
      continue;
    }

    const skills = [
      ...group.imports.map((item) => item.name),
      ...group.reviews.map((item) => item.skill),
    ];

    const reason = [
      ...group.imports.map(moved),
      ...group.reviews.map(reviewed),
    ].join("; ");

    planned.push({
      key: `skills:review:${group.repo} ${group.tag}`,
      summary: `${group.repo} ${group.tag} moves ${skills.join(", ")}`,
      data: { kind: "review", skills, work: "release", reason },
    });
  }

  for (const item of imports) {
    if (grouped.has(item)) continue;

    if (clean(item)) {
      planned.push(importOf(item));
      continue;
    }

    const reason =
      item.state === "manual-review"
        ? moved(item)
        : `${item.name}: ${item.state}${item.reason === undefined ? "" : `, ${item.reason}`}`;

    planned.push({
      key: `skills:review:${item.name}`,
      summary: `${item.name} needs a look: ${item.state}`,
      data: {
        kind: "review",
        skills: [item.name],
        work: item.state === "manual-review" ? "merge" : "review",
        reason,
      },
    });
  }

  for (const item of reviews) {
    if (grouped.has(item)) continue;

    planned.push({
      key: `skills:review:${item.skill}`,
      summary: `${item.skill} needs a review against ${item.repo}`,
      data: {
        kind: "review",
        skills: [item.skill],
        work: "review",
        reason:
          item.state === "error"
            ? `couldn't read ${item.repo}'s releases${item.reason === undefined ? "" : `, ${item.reason}`}`
            : reviewed(item),
      },
    });
  }

  return planned;
};

/** A commit subject naming the imports landed, or counting them when the names are too long. */
export const subjectOf = (
  names: ReadonlyArray<string>,
  allShaOnly: boolean,
) => {
  const [only] = names;

  if (names.length === 1 && only !== undefined)
    return allShaOnly ? `[SHA-only] Update ${only}` : `Update skill: ${only}`;

  const full = `Update skills: ${names.join(", ")}`;

  return full.length <= 72 ? full : `Update ${names.length} skills`;
};
