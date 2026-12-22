/**
 * The Repeats section of the Daily summary and the Decision check: held
 * failures and error log rows from the last seven days, grouped by automation
 * and repository, so a problem that keeps coming back reads as one line with a
 * count rather than as separate failures. `repeatsOf` is the pure part, over
 * plain rows with times in epoch milliseconds; `weekTo` and `lastWeek` read
 * them from Held and the Log.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { type Json, RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Finding } from "@upkeep/api/steps";
import { Clock, DateTime, Effect, Option, Schema } from "effect";

const day = 24 * 60 * 60 * 1000;

/** How far back a repeat looks. */
export const window = 7 * day;

/** The fewest failures of one automation and repository that make a repeat. */
export const repeatAt = 2;

/** A held failure or an error log row. */
export interface Failure {
  readonly source: "held" | "log";
  readonly at: number;
  readonly text: string;
  /** The automation it came from, when known: a log row's, or the one behind a held item's run. Without it the text stands in. */
  readonly automation?: string | undefined;
  readonly repo?: string | undefined;
}

export interface Repeat {
  readonly label: string;
  readonly repo?: string | undefined;
  readonly held: number;
  readonly errors: number;
  readonly last: number;
  /** The text of the latest one. */
  readonly sample: string;
}

/** Text without what differs each time: timestamps, ids, hashes and numbers. */
export const normalise = (text: string) =>
  text
    .replace(
      /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g,
      "",
    )
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "",
    )
    .replace(/\b[a-z]{2,}_[0-9A-Za-z]{8,}\b/g, "")
    .replace(/\b[0-9a-f]{7,}\b/gi, "")
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The failures inside the window, grouped by automation (or, without one,
 * their text with ids, times and numbers taken out) and repository, keeping
 * groups with at least `repeatAt` of either source, most frequent first. A
 * failure that shows as both a held item and a log row counts once: a
 * group's size is its larger source.
 */
export const repeatsOf = (
  now: number,
  failures: ReadonlyArray<Failure>,
): ReadonlyArray<Repeat> => {
  const groups = new Map<string, Array<Failure>>();

  for (const failure of failures) {
    if (failure.at > now || failure.at < now - window) continue;

    const key = `${failure.automation ?? normalise(failure.text)}\u0000${failure.repo ?? ""}`;

    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }

  return [...groups.values()]
    .flatMap((group): Array<Repeat> => {
      const latest = group.toSorted((a, b) => b.at - a.at)[0] ?? group[0];

      const repeat: Repeat = {
        label:
          latest?.automation ??
          (normalise(latest?.text ?? "") || (latest?.text ?? "")),
        repo: latest?.repo,
        held: group.filter((each) => each.source === "held").length,
        errors: group.filter((each) => each.source === "log").length,
        last: latest?.at ?? 0,
        sample: latest?.text ?? "",
      };

      return Math.max(repeat.held, repeat.errors) >= repeatAt ? [repeat] : [];
    })
    .toSorted(
      (a, b) =>
        Math.max(b.held, b.errors) - Math.max(a.held, a.errors) ||
        b.last - a.last,
    );
};

const isRepo = Schema.is(RepoSlug);

/** A repeat as the finding the agent after the step reads. */
export const repeatFinding = (
  repeat: Repeat,
  data: Readonly<Record<string, string>>,
): Finding => {
  const count = Math.max(repeat.held, repeat.errors);

  const found: Finding = {
    key: `repeat:${repeat.label}:${repeat.repo ?? ""}`,
    kind: "repeat",
    summary: `${repeat.label}${repeat.repo === undefined ? "" : ` on ${repeat.repo}`} failed ${count} times in the last 7 days; the latest was ${DateTime.formatIso(DateTime.makeUnsafe(repeat.last))}: ${repeat.sample}`,
    data: {
      section: "repeats",
      automation: repeat.label,
      held: String(repeat.held),
      errors: String(repeat.errors),
      ...data,
    },
  };

  return repeat.repo !== undefined && isRepo(repeat.repo)
    ? Object.assign(found, { repo: repeat.repo })
    : found;
};

const days = (now: number) =>
  Array.from({ length: 8 }, (_, back) =>
    new Date(now - back * day).toISOString().slice(0, 10),
  );

const decodeRepo = Schema.decodeUnknownOption(
  Schema.Struct({ repo: Schema.String }),
);

const repoOf = (data: Json | undefined) =>
  Option.getOrUndefined(Option.map(decodeRepo(data), (found) => found.repo));

/** The repeats of the seven days up to `now`, from Held's failures and the Log's error rows. */
export const weekTo = Effect.fnUntraced(function* (now: number) {
  const held = yield* Held;
  const log = yield* Log;

  const items = yield* held.list({
    kinds: ["failure"],
    states: ["open", "answered", "superseded", "withdrawn"],
    area: "all",
  });

  const feeds = yield* Effect.forEach(days(now), (each) =>
    log.day({ day: each }),
  );

  // A held item names its run; the Log's rows for that run name the automation
  const automations = new Map(
    feeds
      .flatMap((feed) => feed.notable)
      .flatMap((entry) =>
        entry.run === undefined || entry.automation === undefined
          ? []
          : [[entry.run, entry.automation] as const],
      ),
  );

  const rows = new Map(
    feeds
      .flatMap((feed) => feed.notable)
      .filter((entry) => entry.level === "error")
      .map((entry) => [entry.id, entry] as const),
  );

  return repeatsOf(now, [
    ...items.map((item): Failure => ({
      source: "held",
      at: DateTime.toEpochMillis(item.createdAt),
      text: item.title,
      automation:
        item.about.run === undefined
          ? undefined
          : automations.get(item.about.run),
      repo: item.about.repo,
    })),
    ...[...rows.values()].map((entry): Failure => ({
      source: "log",
      at: DateTime.toEpochMillis(entry.at),
      text: entry.text,
      automation: entry.automation,
      repo: repoOf(entry.data),
    })),
  ]);
});

/** The repeats of the last seven days. */
export const lastWeek = Effect.flatMap(Clock.currentTimeMillis, weekTo);
