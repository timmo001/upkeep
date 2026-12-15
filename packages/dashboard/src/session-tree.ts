/**
 * Build nested Groundwork `OptionItem` trees for the chat's "Sessions &
 * subagents" switcher, attaching child subagents under their `parentID` and
 * coordinator-started workers under their `workerOf` coordinator session.
 */
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api } from "@upkeep/api";
import {
  formatContextPercent,
  formatModelLabel,
} from "./session-meta-format.ts";
import { phArchive, phGauge, phWarningCircle } from "./icons.ts";

/**
 * Build nested Groundwork `OptionItem` trees from flat session summaries,
 * attaching child subagents under their `parentID` and coordinator-started
 * workers under their `workerOf` coordinator session. Coordinator roots appear
 * under `"Coordinator"` first, then other roots under `"Sessions"`. Orphaned
 * child sessions whose parent isn't in `sessions` appear cleanly at root.
 */
export const buildSessionTreeOptions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  formatAgo: (ms: number) => string,
): ReadonlyArray<OptionItem> => {
  const byId = new Map(sessions.map((item) => [item.id, item]));
  const childrenByParent = new Map<string, Array<Api.ChatSessionSummary>>();
  const roots: Array<Api.ChatSessionSummary> = [];

  for (const item of sessions) {
    const parent = item.parentID ?? item.workerOf;

    if (parent !== null && parent !== item.id && byId.has(parent)) {
      const siblings = childrenByParent.get(parent);

      if (siblings === undefined) childrenByParent.set(parent, [item]);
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
    visited.add(item.id);

    const isWorker = item.workerOf !== null;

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

    const description = [
      ...(role !== null && role !== "" ? [role] : []),
      ...(modelLabel !== null ? [modelLabel] : []),
      ...(context !== null ? [context] : []),
      ...(item.updatedAt > 0 ? [formatAgo(item.updatedAt)] : []),
    ].join(" · ");

    const rawChildren = (childrenByParent.get(item.id) ?? [])
      .filter((child) => !visited.has(child.id))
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
      value: item.id,
      label: item.title,
      ...(description !== "" && { description }),
      ...(isRoot && { group: item.isCoordinator ? "Coordinator" : "Sessions" }),
      keywords: [
        item.id,
        ...(isWorker ? ["worker"] : []),
        ...(item.agent !== null ? [item.agent] : []),
        ...(modelLabel !== null ? [modelLabel] : []),
        ...(item.project !== null ? [item.project] : []),
        ...(item.branch !== null ? [item.branch] : []),
        ...(item.taskTitle !== null ? [item.taskTitle] : []),
        ...(item.directory !== null ? [item.directory] : []),
      ],
      ...chip,
      ...(children.length > 0 && { children }),
    };
  };

  return orderedRoots
    .values()
    .filter((root) => !visited.has(root.id))
    .map((root) => toOption(root, true))
    .toArray();
};
