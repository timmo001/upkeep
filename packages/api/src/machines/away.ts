/**
 * What an away machine is doing, in words, for the Log line the server writes
 * when its worker's link drops and for the chat's banner. The reason is the
 * restart the worker announced while it drained (`Machine.restart`); a link
 * that dropped with none announced was lost, which has no reason to give.
 */
import { DateTime, Duration } from "effect";
import type { Machine } from "./Schema.ts";

/** What the machine is doing, or undefined for a link that was lost with no reason given. */
export const awayDoing = (
  machine: Pick<Machine, "version" | "restart">,
): string | undefined => {
  if (machine.restart === undefined) return undefined;

  const { installed } = machine.restart;

  return installed === undefined || installed === machine.version
    ? "restarting"
    : `restarting onto ${installed}`;
};

/** The Log's line for a worker whose link has dropped. */
export const wentAway = (
  machine: string,
  state: Pick<Machine, "version" | "restart">,
) =>
  `${machine} went away: ${awayDoing(state) ?? "the link was lost, with no reason given"}`;

/** How long a machine was away when it came back, to the second (`30s`, `2m 5s`), or nothing when it was under one. */
export const awayFor = (since: DateTime.Utc, until: DateTime.Utc) => {
  const seconds = Math.round(
    (DateTime.toEpochMillis(until) - DateTime.toEpochMillis(since)) / 1000,
  );

  return seconds < 1 ? undefined : Duration.format(Duration.seconds(seconds));
};
