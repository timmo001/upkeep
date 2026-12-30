/**
 * What the Shepherd view shows of each pull request Shepherd looks after,
 * kept apart from the element so it can be property-tested: the setting and
 * state in a person's words, what it last noticed, how many things wait for a
 * fix, and the open held fix a PR has.
 */
import type {
  ShepherdEvent,
  ShepherdHours,
  ShepherdPr,
  ShepherdSetting,
} from "@upkeep/api/github/Schema";
import type { Held } from "@upkeep/api/held/Schema";
import type { PullRequestItem } from "@upkeep/api/pull-requests";
import { DateTime, Option, Schema } from "effect";

export const settingWords: Readonly<Record<ShepherdSetting, string>> = {
  "hands-off": "Hands-off",
  light: "Light",
  standard: "Standard",
  strict: "Strict",
};

export const settingHelp: Readonly<Record<ShepherdSetting, string>> = {
  "hands-off": "Reads and tells you, fixes nothing",
  light: "Fixes what's clear and asks about the rest",
  standard: "Fixes most things and asks about the risky ones",
  strict: "Shows or asks about every fix before it lands",
};

export const hoursWords: Readonly<Record<ShepherdHours, string>> = {
  work: "Working hours only",
  any: "Any time",
};

export const stateWords: Readonly<Record<ShepherdPr["state"], string>> = {
  pending: "Waiting for its PR",
  watching: "Watching",
  fixing: "Fixing",
  "off-hours": "Outside working hours",
  stopped: "Stopped",
};

export const stateTones: Readonly<Record<ShepherdPr["state"], string>> = {
  pending: "neutral",
  watching: "info",
  fixing: "accent",
  "off-hours": "neutral",
  stopped: "warning",
};

const TakenUp = Schema.Struct({
  takenUp: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** The event keys a fix has taken up, from the record's `seen`. */
export const takenUpOf = (seen: ShepherdPr["seen"]): ReadonlySet<string> =>
  new Set(
    Option.match(Schema.decodeUnknownOption(TakenUp)(seen), {
      onNone: () => [],
      onSome: (found) => found.takenUp ?? [],
    }),
  );

/** The trusted things Shepherd noticed that no fix has taken up yet. */
export const toFixOf = (
  events: ReadonlyArray<ShepherdEvent>,
  seen: ShepherdPr["seen"],
) => {
  const taken = takenUpOf(seen);

  return events.filter(
    (event) =>
      event.kind === "noticed" &&
      event.trusted === true &&
      !taken.has(event.key),
  ).length;
};

/** What it noticed last, the newest event first as the server lists them. */
export const lastNoticed = (events: ReadonlyArray<ShepherdEvent>) =>
  events.find((event) => event.kind === "noticed") ?? events[0];

export interface Watched {
  readonly pr: ShepherdPr;
  /** Its row on the sheet, when it involves the user. */
  readonly item: PullRequestItem | undefined;
  readonly last: ShepherdEvent | undefined;
  readonly toFix: number;
  readonly url: string;
}

export const urlOf = (pr: Pick<ShepherdPr, "repo" | "number">) =>
  `https://github.com/${pr.repo}/pull/${pr.number}`;

const sameRef = (
  item: Pick<PullRequestItem, "repo" | "number">,
  pr: Pick<ShepherdPr, "repo" | "number">,
) =>
  item.number === pr.number &&
  item.repo.toLowerCase() === pr.repo.toLowerCase();

/** Every PR Shepherd has, the live ones first and the most recently touched first within each. */
export const watchedOf = (
  prs: ReadonlyArray<ShepherdPr>,
  items: ReadonlyArray<PullRequestItem>,
  events: ReadonlyMap<string, ReadonlyArray<ShepherdEvent>>,
): ReadonlyArray<Watched> =>
  prs
    .map((pr): Watched => {
      const item = items.find(
        (each) => each.kind === "pull" && sameRef(each, pr),
      );

      const found = events.get(urlOf(pr)) ?? [];

      return {
        pr,
        item,
        last: lastNoticed(found),
        toFix: toFixOf(found, pr.seen),
        url: item?.url ?? urlOf(pr),
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.pr.state === "stopped") - Number(b.pr.state === "stopped") ||
        DateTime.toEpochMillis(b.last?.at ?? b.pr.updatedAt) -
          DateTime.toEpochMillis(a.last?.at ?? a.pr.updatedAt),
    );

/** The repositories of the pull requests Shepherd has, most first, for its view's repository filter. */
export const watchedRepos = (prs: ReadonlyArray<Pick<ShepherdPr, "repo">>) =>
  [...Map.groupBy(prs, (pr) => pr.repo)]
    .map(([value, found]) => ({ value, count: found.length }))
    .toSorted((a, b) => b.count - a.count || a.value.localeCompare(b.value));

/** The open held fix a pull request has: a held item about its number, whether or not it's on the sheet. */
export const heldFixOf = (
  held: ReadonlyArray<Held>,
  ref: { readonly repo: string; readonly number: number | null },
) =>
  ref.number === null
    ? undefined
    : held.find(
        (each) =>
          (each.kind === "review" || each.kind === "decision") &&
          each.state === "open" &&
          each.about.number === ref.number &&
          each.about.repo?.toLowerCase() === ref.repo.toLowerCase(),
      );
