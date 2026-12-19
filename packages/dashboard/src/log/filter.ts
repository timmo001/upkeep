/**
 * What the Log asks the server for: the page's one pure rule on filters. A
 * view of a coordinator's own notable rows is the default; a jump to an
 * automation, a run or an entry is about those rows, whoever they belong to,
 * so it drops the coordinator, and a run or an entry is shown whether or not
 * it is notable.
 */
import type { CoordinatorId, LogEntryId } from "@upkeep/api/ids";
import type { Read } from "@upkeep/api/log/Schema";
import type { Params } from "../shell/contexts.ts";

export interface Scope {
  readonly coordinator: CoordinatorId | undefined;
  readonly everyone: boolean;
  readonly notableOnly: boolean;
  readonly jump: Params["log"] | undefined;
  readonly before?: LogEntryId | undefined;
}

const runKinds: NonNullable<Read["kinds"]> = ["run"];

export const pageSize = 50;

export const readOf = (scope: Scope): Read => {
  const { jump, before } = scope;

  const jumped =
    jump?.automation !== undefined ||
    jump?.run !== undefined ||
    jump?.entry !== undefined;

  const exact = jump?.run !== undefined || jump?.entry !== undefined;

  return {
    limit: pageSize,
    ...(!exact && { notableOnly: scope.notableOnly }),
    ...(!scope.everyone &&
      !jumped &&
      scope.coordinator !== undefined && { coordinator: scope.coordinator }),
    ...(jump?.run !== undefined && { run: jump.run }),
    ...(jump?.automation !== undefined && { kinds: runKinds }),
    ...(before !== undefined && { before }),
  };
};
