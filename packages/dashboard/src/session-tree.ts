/**
 * Build nested Groundwork `OptionItem` trees for the chat's "Sessions &
 * subagents" switcher, attaching child subagents under their `parentID` and
 * coordinator-started workers under their `workerOf` coordinator session.
 * Every session is labelled by its machine, option values encode
 * `(machine, id)` so IDs never collide across machines, and offline machines
 * appear as disabled rows under `"Offline"`. A long turn's latest check-in
 * takes a session's second line, with a warning chip when it looks stuck.
 */
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api } from "@upkeep/api";
import { phArchive, phGauge, phWarningCircle } from "./icons.ts";
import {
  formatContextPercent,
  formatModelLabel,
} from "./session-meta-format.ts";

const capitalise = (word: string) =>
  word === "" ? "" : `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`;

/** Encode a `(machine, id)` pair as a unique option value. */
export const encodeSessionOption = (machine: string, id: string) =>
  machine === "" ? id : `${machine}\0${id}`;

/** Decode an option value back into `{ machine, id }`. */
export const decodeSessionOption = (
  value: string,
): { readonly machine: string; readonly id: string } => {
  const split = value.indexOf("\0");

  return split === -1
    ? { machine: "", id: value }
    : { machine: value.slice(0, split), id: value.slice(split + 1) };
};

/**
 * Build nested Groundwork `OptionItem` trees from flat session summaries
 * across every machine, attaching child subagents under their `parentID` and
 * coordinator-started workers under their `workerOf` coordinator session.
 * Coordinator roots appear under `"Coordinator"` first, other roots under
 * `"Sessions"`, and offline machines under `"Offline"`.
 */
export const buildSessionTreeOptions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  formatAgo: (ms: number) => string,
  machines: ReadonlyArray<Api.ChatMachineState> = [],
): ReadonlyArray<OptionItem> => {
  const byKey = new Map(
    sessions.map((item) => [encodeSessionOption(item.machine, item.id), item]),
  );

  // Fallback by bare session ID so a worker on another machine still nests under its coordinator
  const byId = new Map<string, string>();

  for (const item of sessions) {
    if (!byId.has(item.id))
      byId.set(item.id, encodeSessionOption(item.machine, item.id));
  }

  const childrenByParent = new Map<string, Array<Api.ChatSessionSummary>>();
  const roots: Array<Api.ChatSessionSummary> = [];

  for (const item of sessions) {
    const key = encodeSessionOption(item.machine, item.id);
    const parentId = item.parentID ?? item.workerOf;

    const parentKey =
      parentId === null
        ? undefined
        : byKey.has(encodeSessionOption(item.machine, parentId))
          ? encodeSessionOption(item.machine, parentId)
          : byId.get(parentId);

    if (parentKey !== undefined && parentKey !== key) {
      const siblings = childrenByParent.get(parentKey);

      if (siblings === undefined) childrenByParent.set(parentKey, [item]);
      else siblings.push(item);
    } else {
      roots.push(item);
    }
  }

  const orderedRoots = roots.toSorted(
    (a, b) =>
      Number(b.isCoordinator && !b.archived) -
        Number(a.isCoordinator && !a.archived) || b.updatedAt - a.updatedAt,
  );

  const visited = new Set<string>();

  const toOption = (
    item: Api.ChatSessionSummary,
    isRoot: boolean,
  ): OptionItem => {
    const key = encodeSessionOption(item.machine, item.id);

    visited.add(key);

    const machineLabel = capitalise(item.machine);
    const isWorker = item.workerOf !== null;
    const isPane = item.pane !== undefined;

    const role = item.isCoordinator
      ? "Coordinator"
      : isWorker
        ? "Worker"
        : item.agent;

    const context =
      item.project !== null && item.project !== ""
        ? item.project
        : item.taskTitle !== null && item.taskTitle !== ""
          ? item.taskTitle
          : null;

    const modelLabel = formatModelLabel(item.modelName, item.model);
    const pct = formatContextPercent(item.context);
    const checkIn = item.checkIn ?? null;

    // While a long turn runs, its latest check-in says more than the metadata
    const description = (
      checkIn !== null
        ? [machineLabel, `Check-in: ${checkIn.status}`]
        : [
            machineLabel,
            ...(role !== null && role !== "" ? [role] : []),
            ...(modelLabel !== null ? [modelLabel] : []),
            ...(context !== null ? [context] : []),
            ...(isPane ? [`pane ${item.pane}`] : []),
            ...(!isPane && item.updatedAt > 0
              ? [formatAgo(item.updatedAt)]
              : []),
          ]
    ).join(" · ");

    const rawChildren = (childrenByParent.get(key) ?? [])
      .filter(
        (child) => !visited.has(encodeSessionOption(child.machine, child.id)),
      )
      .toSorted((a, b) => b.updatedAt - a.updatedAt);

    const children = rawChildren.map((child) => toOption(child, false));

    const chip: Pick<
      OptionItem,
      "chip" | "chipTone" | "chipIcons" | "chipBusy" | "chipLabel"
    > = (() => {
      const gauge = pct === null ? [] : [phGauge];
      const number = pct === null ? {} : { chip: pct };
      const used = pct === null ? "" : ` · ${pct} context used`;

      if (item.state === "blocked") {
        return {
          chipIcons: [phWarningCircle, ...gauge],
          ...number,
          chipTone: "danger",
          chipLabel: `Blocked${used}`,
        };
      }

      if (checkIn?.stuck === true) {
        return {
          chipIcons: [phWarningCircle, ...gauge],
          ...number,
          chipTone: "warning",
          chipLabel: `Looks stuck${used}`,
        };
      }

      const pressureTone =
        pct === null
          ? null
          : item.context.pressure === "at-limit"
            ? ("danger" as const)
            : item.context.pressure === "review"
              ? ("warning" as const)
              : null;

      if (item.working) {
        return {
          chipBusy: true,
          chipIcons: gauge,
          ...number,
          chipTone: pressureTone ?? "info",
          chipLabel: `Working${used}`,
        };
      }

      if (pressureTone === null && item.archived) {
        return {
          chipIcons: [phArchive],
          chipTone: "neutral",
          chipLabel: "Archived",
        };
      }

      if (pct === null) return {};

      return {
        chipIcons: gauge,
        chip: pct,
        chipTone: pressureTone ?? "neutral",
        chipLabel: `${pct} context used`,
      };
    })();

    return {
      value: key,
      label: item.title,
      ...(description !== "" && { description }),
      ...(isRoot && { group: item.isCoordinator ? "Coordinator" : "Sessions" }),
      keywords: [
        item.id,
        item.machine,
        machineLabel,
        ...(isWorker ? ["worker"] : []),
        ...(item.kind !== undefined ? [item.kind] : []),
        ...(item.pane !== undefined ? [item.pane, "pane"] : []),
        ...(item.agent !== null ? [item.agent] : []),
        ...(modelLabel !== null ? [modelLabel] : []),
        ...(item.project !== null ? [item.project] : []),
        ...(item.branch !== null ? [item.branch] : []),
        ...(item.taskTitle !== null ? [item.taskTitle] : []),
        ...(item.directory !== null ? [item.directory] : []),
        ...(checkIn?.stuck === true ? ["stuck"] : []),
      ],
      ...chip,
      ...(children.length > 0 && { children }),
    };
  };

  const sessionOptions = orderedRoots
    .values()
    .filter((root) => !visited.has(encodeSessionOption(root.machine, root.id)))
    .map((root) => toOption(root, true))
    .toArray();

  const offlineOptions: ReadonlyArray<OptionItem> = machines
    .values()
    .filter((each) => !each.online)
    .map((each) => {
      const label = capitalise(each.machine);

      return {
        value: `offline:${each.machine}`,
        label,
        description: each.error ?? "Offline",
        group: "Offline",
        chip: "Offline",
        chipTone: "neutral" as const,
        disabled: true,
        keywords: [each.machine, label, "offline"],
      };
    })
    .toArray();

  return [...sessionOptions, ...offlineOptions];
};
