/**
 * What a machine's chip in Settings says about its restart: the version a
 * pending one goes to against the one running, or, once the machine is offline
 * or its worker says it's stopping, shutting down or rebooting, what it is
 * doing, in the Log's words.
 */
import { awayDoing } from "@upkeep/api/machines/away";
import type { Machine } from "@upkeep/api/machines/Schema";

export const restartText = (
  restart: NonNullable<Machine["restart"]>,
  running: string,
  connected: boolean,
) => {
  const doing =
    connected &&
    (restart.reason === undefined || restart.reason === "restarting")
      ? undefined
      : awayDoing({ version: running, restart });

  if (doing !== undefined) return `${doing[0]?.toUpperCase()}${doing.slice(1)}`;

  return restart.installed === undefined
    ? `Restart pending, running ${running}`
    : `Restart pending: installed ${restart.installed}, running ${running}`;
};
