/**
 * The notification decider, a pure module: whether and where a notification
 * goes. A duplicate or untargeted one is quiet; an urgent or active one is
 * sent at any hour; the rest are quiet while he's away, at night and at
 * weekends.
 */
import { DateTime } from "effect";
import { Decision, type Notification, type Target } from "./Schema.ts";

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

const sent = (targets: ReadonlyArray<Target>) =>
  Decision.cases.Sent.make({ targets });

const quiet = (reason: Extract<Decision, { _tag: "Quiet" }>["reason"]) =>
  Decision.cases.Quiet.make({ reason });

const isWeekend = (now: DateTime.Zoned) => {
  const day = DateTime.toParts(now).weekDay;

  return day === 0 || day === 6;
};

export const decide: Decide = ({
  notification,
  now,
  workTime,
  away,
  targets,
  recentKeys,
}) => {
  if (recentKeys.includes(notification.key)) return quiet("duplicate");

  if (targets.length === 0) return quiet("muted");

  if (notification.urgent || notification.active) return sent(targets);

  if (away) return quiet("away");

  if (!workTime) return quiet(isWeekend(now) ? "weekend" : "night");

  return sent(targets);
};
