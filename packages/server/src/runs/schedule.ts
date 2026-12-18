/**
 * The schedule, pure modules: which cron firings are due, with catch-up
 * after the server was down, and the work-time calendar the gate defers by.
 * Named here for the Runs part (S7) to implement and property-test.
 *
 * Catch-up fires a missed schedule once, however many firings it missed,
 * never once per missed firing.
 */
import type { When } from "@upkeep/api/automations/Schema";
import type { DateTime } from "effect";

export interface DueInput {
  readonly cron: string;
  /** When it last fired, or nothing for a schedule that never has. */
  readonly last: DateTime.Utc | undefined;
  readonly now: DateTime.Utc;
  readonly zone: DateTime.TimeZone;
}

/** The one firing due now, the latest missed, or nothing. */
export type Due = (input: DueInput) => DateTime.Utc | undefined;

/**
 * The work-time calendar: the hours from `Settings.workTime` and his leave
 * from the work-time command.
 */
export interface WorkTime {
  readonly allows: (when: When, at: DateTime.Utc) => boolean;
  /** The next time `when` allows, from `at`. */
  readonly next: (when: When, at: DateTime.Utc) => DateTime.Utc;
}
