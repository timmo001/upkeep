/**
 * The Log's filter, as property tests: whatever the view and the jump, a jump
 * to an automation, a run or an entry never narrows to the selected
 * coordinator, a run or an entry is never narrowed to notable rows, and a
 * plain view of a coordinator is that coordinator's own rows.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  AutomationId,
  CoordinatorId,
  LogEntryId,
  RunId,
} from "@upkeep/api/ids";
import { readOf } from "./filter.ts";

const coordinator = CoordinatorId.make("upkeep");

const jumps = [
  undefined,
  {},
  { automation: AutomationId.make("pins") },
  { run: RunId.make("run_1") },
  { entry: LogEntryId.make("log_001") },
];

const scope = gen.tuple(
  gen.int({ min: 0, max: jumps.length - 1 }),
  gen.bool(),
  gen.bool(),
);

propTest(
  "a jump to an automation, a run or an entry shows its rows from every coordinator",
  property(scope, ([which, everyone, notableOnly]) => {
    const jump = jumps[which];
    const read = readOf({ coordinator, everyone, notableOnly, jump });
    const about = jump !== undefined && Object.keys(jump).length > 0;
    const exact = jump?.run !== undefined || jump?.entry !== undefined;

    expect(read.coordinator === undefined).toEqual(everyone || about);
    expect(read.notableOnly === undefined).toEqual(exact);
    expect(read.notableOnly === undefined || read.notableOnly).toEqual(
      exact || notableOnly,
    );
  }),
);

propTest(
  "a page older than a cursor carries it",
  property(gen.bool(), (older) => {
    const before = LogEntryId.make("log_007");

    expect(
      readOf({
        coordinator,
        everyone: false,
        notableOnly: true,
        jump: undefined,
        ...(older && { before }),
      }).before,
    ).toEqual(older ? before : undefined);
  }),
);
