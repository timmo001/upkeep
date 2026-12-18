/**
 * The notification decider, a pure module: whether and where a notification
 * goes. Named here for the Notifier part (S12) to implement and
 * property-test.
 */
import type { DateTime } from "effect";
import type { Decision, Notification, Target } from "./Schema.ts";

export interface DecideInput {
  readonly notification: Notification;
  readonly now: DateTime.Zoned;
  /** From `dot work-time`: whether now is work time, and whether he's away. */
  readonly workTime: boolean;
  readonly away: boolean;
  readonly targets: ReadonlyArray<Target>;
  /** Keys sent recently, for de-duplication. */
  readonly recentKeys: ReadonlyArray<string>;
}

export type Decide = (input: DecideInput) => Decision;
