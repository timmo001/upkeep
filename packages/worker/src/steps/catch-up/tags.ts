/**
 * How the `catch-up` step tells what an item in his areas is, a pure module:
 * `tagOf` gives each merged pull request, issue or discussion one tag from its
 * labels, body and author, and `plan` decides from the tagged items whether
 * the window is worth an edition at all. There's nothing to catch up on
 * unless a `behaviour` or `assigned` item fell in the window; fixes then ride
 * along folded and what's skipped is only counted.
 */
import { Data } from "effect";

export type Tag = "assigned" | "behaviour" | "fix" | "skip" | "unknown";

/** What the rules read of an item. */
export interface Item {
  readonly labels: ReadonlyArray<string>;
  readonly body: string;
  readonly author: string;
  readonly bot: boolean;
  /** Assigned or review-requested to him, or a state change on one. */
  readonly assigned: boolean;
}

const behaviourLabels = new Set([
  "new-feature",
  "new-integration",
  "breaking-change",
  "deprecation",
]);

const fixLabels = new Set(["bugfix", "cherry-picked"]);

/** More labels than this naming an area means a sweep across many, nothing for one. */
export const maxAreaLabels = 8;

const ticked = (body: string, what: string) =>
  new RegExp(`^\\s*[-*]\\s*\\[x\\]\\s*${what}`, "im").test(body);

/** The text under a `## Heading`, up to the next heading, without comments. */
export const section = (body: string, heading: string) => {
  const lines = body.replaceAll("\r\n", "\n").split("\n");

  const start = lines.findIndex((line) =>
    new RegExp(`^#{1,6}\\s*${heading}\\s*$`, "i").test(line.trim()),
  );

  if (start < 0) return "";

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));

  return (end < 0 ? rest : rest.slice(0, end))
    .join("\n")
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .trim();
};

/** Whether the body names a breaking change, ticked or written up. */
export const breaking = (body: string) =>
  ticked(body, "breaking change") || section(body, "breaking change") !== "";

const behaviouralBody = (body: string) =>
  ticked(body, "new feature") || breaking(body);

/** The image URLs of a `## Screenshots` section, in order. */
export const pictures = (body: string): ReadonlyArray<string> => {
  const text = section(body, "screenshots");

  return [
    ...text.matchAll(
      /!\[[^\]]*\]\((\S+?)(?:\s+"[^"]*")?\)|<img[^>]+src="([^"]+)"/g,
    ),
  ].flatMap((match) => {
    const url = match[1] ?? match[2];

    return url === undefined ? [] : [url];
  });
};

/** How many labels name an area, such as Home Assistant's `integration: hue`. */
export const areaLabels = (labels: ReadonlyArray<string>) =>
  labels.filter((label) => /^integration:/i.test(label)).length;

/**
 * The tag of an item: assigned to him first, then behaviour, then what to
 * skip (dependency updates, code-quality work with nothing visible, bots, a
 * sweep over many areas), then fixes. Anything else is `unknown`, which counts
 * as a fix and never ranks above one.
 */
export const tagOf = (item: Item): Tag => {
  const labels = new Set(item.labels.map((label) => label.toLowerCase()));

  const has = (names: ReadonlySet<string>) =>
    [...names].some((name) => labels.has(name));

  if (item.assigned) return "assigned";

  if (has(behaviourLabels) || behaviouralBody(item.body)) return "behaviour";

  if (
    labels.has("dependency") ||
    labels.has("code-quality") ||
    item.bot ||
    areaLabels(item.labels) > maxAreaLabels
  )
    return "skip";

  if (has(fixLabels) || ticked(item.body, "bugfix")) return "fix";

  return "unknown";
};

/** What a tag counts as for the edition: `unknown` is a fix. */
export const counted = (tag: Tag): Exclude<Tag, "unknown"> =>
  tag === "unknown" ? "fix" : tag;

const rank: Record<Exclude<Tag, "unknown">, number> = {
  assigned: 0,
  behaviour: 1,
  fix: 2,
  skip: 3,
};

/** Items in the order the report reads them: assigned, behaviour, fixes, skipped. */
export const sorted = <T extends { readonly tag: Tag }>(
  items: ReadonlyArray<T>,
) => items.toSorted((a, b) => rank[counted(a.tag)] - rank[counted(b.tag)]);

export type Plan = Data.TaggedEnum<{
  Quiet: { readonly why: string };
  Edition: { readonly keep: ReadonlyArray<Tag> };
}>;

export const Plan = Data.taggedEnum<Plan>();

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** The window's worth: nothing unless a behaviour or assigned item fell in it. */
export const plan = (tags: ReadonlyArray<Tag>): Plan => {
  const counts = { fix: 0, skip: 0 };

  for (const tag of tags) {
    const each = counted(tag);

    if (each === "fix" || each === "skip") counts[each] += 1;
  }

  return tags.some((tag) => tag === "behaviour" || tag === "assigned")
    ? Plan.Edition({ keep: ["assigned", "behaviour", "fix", "unknown"] })
    : Plan.Quiet({
        why: `quiet: ${plural(counts.fix, "fix", "fixes")}, ${counts.skip} skipped`,
      });
};
