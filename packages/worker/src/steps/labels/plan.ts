/**
 * Pure: the changes that bring a repository's labels in line with the
 * manifest's. A label is found by its name first, then by an alias, ignoring
 * case and `-` or `_` for spaces, and is updated in place either way, so
 * issues and pull requests keep it. One current label is claimed at most
 * once. Labels nothing claims are `Unknown`, unless `keep` lists them; the
 * step deletes only the unknown ones nothing uses.
 */
import { Schema } from "effect";

/** A label as GitHub holds it. */
export const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export interface Label extends Schema.Schema.Type<typeof Label> {}

/** A label the manifest wants, with the older names it renames from. */
export const Wanted = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
  aliases: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface Wanted extends Schema.Schema.Type<typeof Wanted> {}

export const Change = Schema.TaggedUnion({
  Create: { label: Label },
  Update: { from: Schema.String, label: Label },
  Unknown: { name: Schema.String },
});

export type Change = typeof Change.Type;

/** A name as the plan compares it: ignoring case, and `-` or `_` for spaces. */
export const key = (name: string) =>
  name.toLowerCase().replaceAll(/[-_]/g, " ");

const toLabel = (wanted: Wanted): Label => ({
  name: wanted.name,
  color: wanted.color,
  description: wanted.description,
});

const inLine = (current: Label, wanted: Wanted) =>
  current.name === wanted.name &&
  current.color.toLowerCase() === wanted.color.toLowerCase() &&
  current.description === wanted.description;

export const plan = (
  wanted: ReadonlyArray<Wanted>,
  current: ReadonlyArray<Label>,
  keep: ReadonlyArray<string> = [],
): ReadonlyArray<Change> => {
  const claimed = new Set<number>();

  const claim = (name: string): number | undefined => {
    const wantedKey = key(name);
    let found: number | undefined;

    for (const [index, label] of current.entries()) {
      if (claimed.has(index) || key(label.name) !== wantedKey) continue;

      if (label.name === name) {
        found = index;
        break;
      }

      found ??= index;
    }

    if (found !== undefined) claimed.add(found);

    return found;
  };

  const byName = wanted.map((label) => claim(label.name));

  const matches = wanted.map((label, index) => {
    const named = byName[index];

    if (named !== undefined) return named;

    for (const alias of label.aliases ?? []) {
      const found = claim(alias);

      if (found !== undefined) return found;
    }

    return undefined;
  });

  const changes: Array<Change> = [];

  for (const [index, label] of wanted.entries()) {
    const found = matches[index];
    const existing = found === undefined ? undefined : current[found];

    if (existing === undefined) {
      changes.push(Change.cases.Create.make({ label: toLabel(label) }));
    } else if (!inLine(existing, label)) {
      changes.push(
        Change.cases.Update.make({
          from: existing.name,
          label: toLabel(label),
        }),
      );
    }
  }

  const kept = new Set(keep.map(key));

  for (const [index, label] of current.entries()) {
    if (!claimed.has(index) && !kept.has(key(label.name))) {
      changes.push(Change.cases.Unknown.make({ name: label.name }));
    }
  }

  return changes;
};
