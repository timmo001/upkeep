/**
 * How long an agent may take, a pure module. A role has a default, a step or
 * request may override it, and at expiry the agent gets exactly one warning
 * turn and two more minutes before it is interrupted.
 */
import type { Role } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";

export const defaultMinutes: Readonly<Record<Role, number>> = {
  researcher: 45,
  investigator: 30,
  builder: 30,
  reviewer: 15,
  quick: 10,
  coordinator: 30,
};

/** The minutes after the warning, before the interrupt. */
export const graceMinutes = 2;

export const warning = "Time's up. Stop now and end with your outcome block.";

/** The step's override when it has one, else the role's default. */
export const minutesFor = (role: Role, override?: number) =>
  override !== undefined && override > 0 ? override : defaultMinutes[role];

export const Phase = Schema.TaggedUnion({
  Wait: { minutes: Schema.Number },
  Warn: { text: Schema.String },
  Interrupt: {},
});

export type Phase = typeof Phase.Type;

/** What happens while the agent is still working: wait, one warning, wait again, interrupt. */
export const expiry = (minutes: number): ReadonlyArray<Phase> => [
  Phase.cases.Wait.make({ minutes }),
  Phase.cases.Warn.make({ text: warning }),
  Phase.cases.Wait.make({ minutes: graceMinutes }),
  Phase.cases.Interrupt.make({}),
];
