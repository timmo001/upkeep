/**
 * What an away machine is doing, in words, for the Log line the server writes
 * when its worker's link drops and for the chat's banner. The reason is what
 * the worker announced as it stopped (`Machine.restart`): a restart, a stop, or
 * the machine shutting down or rebooting; a link that dropped with none
 * announced was lost, which has no reason to give.
 */
import { DateTime, Duration } from "effect";
import type { Stopping } from "./Schema.ts";

interface Announced {
  readonly version: string;
  readonly restart?: {
    readonly installed?: string;
    readonly reason?: Stopping;
    readonly pausedFor?: string;
  };
}

/** What the machine is doing, or undefined for a link that was lost with no reason given. */
export const awayDoing = (machine: Announced): string | undefined => {
  if (machine.restart === undefined) return undefined;

  const { installed, reason, pausedFor } = machine.restart;

  switch (reason) {
    case "stopped":
      return pausedFor === undefined ? "stopped" : `paused for ${pausedFor}`;
    case "shutting-down":
      return "shutting down";
    case "rebooting":
      return "rebooting";
    default:
      return installed === undefined || installed === machine.version
        ? "restarting"
        : `restarting onto ${installed}`;
  }
};

/** Whether the machine is expected back: a stop by hand may be for good. */
export const awayComesBack = (machine: Announced) =>
  machine.restart?.reason !== "stopped";

/** The Log's line for a worker whose link has dropped. */
export const wentAway = (machine: string, state: Announced) =>
  `${machine} went away: ${awayDoing(state) ?? "the link was lost, with no reason given"}`;

/** The Log's line for a worker that says it's stopping while its link is still up. */
export const announced = (machine: string, state: Announced) => {
  const { installed, reason } = state.restart ?? {};

  switch (reason) {
    case "stopped":
      return `${machine} is being stopped`;
    case "shutting-down":
      return `${machine} is shutting down`;
    case "rebooting":
      return `${machine} is rebooting`;
    default:
      return `${machine} will restart from ${state.version}${installed === undefined || installed === state.version ? "" : ` to ${installed}`}`;
  }
};

/** How long a machine was away when it came back, to the second (`30s`, `2m 5s`), or nothing when it was under one. */
export const awayFor = (since: DateTime.Utc, until: DateTime.Utc) => {
  const seconds = Math.round(
    (DateTime.toEpochMillis(until) - DateTime.toEpochMillis(since)) / 1000,
  );

  return seconds < 1 ? undefined : Duration.format(Duration.seconds(seconds));
};
