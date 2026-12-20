/**
 * The Automations sheet's wording, a pure module: a trigger in words (a cron
 * line through `cronstrue`), the `when` line and how bursts coalesce. A cron
 * line `cronstrue` can't read comes back as written, so the sheet shows what
 * the definition says rather than nothing.
 */
import {
  type Coalesce,
  Trigger,
  type When,
} from "@upkeep/api/automations/Schema";
import cronstrue from "cronstrue";

export const cronWords = (cron: string) => {
  try {
    return cronstrue.toString(cron, { use24HourTimeFormat: true });
  } catch {
    return cron;
  }
};

const list = (label: string, values: ReadonlyArray<string> | undefined) =>
  values === undefined || values.length === 0
    ? []
    : [`${label} ${values.join(", ")}`];

export const triggerWords = (trigger: Trigger): string =>
  Trigger.match(trigger, {
    Schedule: (found) => cronWords(found.cron),
    GitHub: (found) =>
      [
        `GitHub ${found.event}`,
        ...list("actions", found.actions),
        ...list("on", found.repos),
        ...list("concluding", found.conclusions),
        ...list("by", found.actors),
        ...list("not by", found.ignoreActors),
        ...(found.workflow === undefined ? [] : [`workflow ${found.workflow}`]),
        ...(found.defaultBranch === true ? ["default branch only"] : []),
        ...(found.onlyIf === undefined ? [] : [`only with an ${found.onlyIf}`]),
      ].join(", "),
    Upkeep: (found) =>
      [`Upkeep ${found.event}`, ...list("on", found.repos)].join(", "),
    ByHand: () => "By hand",
  });

/** A trigger in a few words for a list's row: a schedule in words, an event by name, nothing of its filters. */
export const shortTriggerWords = (triggers: ReadonlyArray<Trigger>) =>
  [
    ...new Set(
      triggers.map((trigger) =>
        Trigger.match(trigger, {
          Schedule: (found) => cronWords(found.cron),
          GitHub: (found) => `GitHub ${found.event}`,
          Upkeep: (found) => `Upkeep ${found.event}`,
          ByHand: () => "By hand",
        }),
      ),
    ),
  ].join(" · ");

export const whenWords = (when: When) => {
  switch (when) {
    case "work-time":
      return "Work time only";
    case "any-time":
      return "Any time";
    case "overnight":
      return "Overnight";
  }
};

export const coalesceWords = (coalesce: Coalesce) => {
  switch (coalesce) {
    case "none":
      return "Every firing runs";
    case "head-sha":
      return "One run per commit";
    case "release-burst":
      return "A release burst is one run";
    case "repo":
      return "One run per repository";
  }
};
