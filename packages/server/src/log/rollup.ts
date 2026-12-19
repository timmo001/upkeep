/**
 * The roll-up's rule, as a pure function: a finished day's non-notable entries
 * become one row per coordinator (and one for entries with none), each with
 * counts keyed `run:<automation>` for runs and `<kind>` for the rest, and a
 * line listing them largest first, such as "97 runs of ci, 3 of labels, 2
 * check results". Every entry lands in exactly one row, so the counts add up
 * to the entries rolled up.
 */
import { EntryKind } from "@upkeep/api/log/Schema";
import { Schema } from "effect";

/** The entries of one coordinator, kind and automation on a day. */
export interface Group {
  readonly coordinator?: string | undefined;
  readonly kind: EntryKind;
  readonly automation?: string | undefined;
  readonly count: number;
}

export interface Summary {
  readonly coordinator?: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly text: string;
}

const nouns: Readonly<Record<EntryKind, readonly [string, string]>> = {
  run: ["run", "runs"],
  talk: ["message", "messages"],
  wiki: ["wiki change", "wiki changes"],
  check: ["check result", "check results"],
  work: ["work change", "work changes"],
  session: ["session event", "session events"],
  system: ["system event", "system events"],
};

const isKind = Schema.is(EntryKind);

const runPrefix = "run:";

const describe = (counts: Readonly<Record<string, number>>) => {
  const parts: Array<string> = [];
  let mentionedRuns = false;

  const ordered = Object.entries(counts).toSorted(
    ([keyA, a], [keyB, b]) => b - a || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0),
  );

  for (const [key, count] of ordered) {
    if (key.startsWith(runPrefix)) {
      const automation = key.slice(runPrefix.length);

      parts.push(
        mentionedRuns
          ? `${count} of ${automation}`
          : `${count} ${count === 1 ? "run" : "runs"} of ${automation}`,
      );
      mentionedRuns = true;
      continue;
    }

    const [one, many] = isKind(key) ? nouns[key] : [key, key];

    parts.push(`${count} ${count === 1 ? one : many}`);
  }

  return parts.join(", ");
};

export const summarise = (
  groups: ReadonlyArray<Group>,
): ReadonlyArray<Summary> => {
  const byCoordinator = new Map<string, Record<string, number>>();

  for (const group of groups) {
    const key =
      group.kind === "run" && group.automation
        ? `${runPrefix}${group.automation}`
        : group.kind;

    const counts = byCoordinator.get(group.coordinator ?? "") ?? {};

    counts[key] = (counts[key] ?? 0) + group.count;
    byCoordinator.set(group.coordinator ?? "", counts);
  }

  return [...byCoordinator.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([coordinator, counts]): Summary => {
      const text = describe(counts);

      return coordinator === ""
        ? { counts, text }
        : { coordinator, counts, text };
    });
};
