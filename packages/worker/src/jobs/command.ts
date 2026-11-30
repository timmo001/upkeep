/**
 * The command job: do one thing the server asked for on demand, such as mark
 * a GitHub notification read from the Attention page, start an agent on
 * an item there, on a Catch up section or to prepare a release, open an
 * agent's session, have a
 * session ask you in the Plannotator Inbox, or change the schedules on an
 * agent's session. Each run carries its
 * command; a run without one, such as from the run button, has nothing to do.
 */
import { Api } from "@timmo001/effect-gh";
import type { Domain } from "@upkeep/api";
import { Effect } from "effect";
import { summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Schedules from "../Schedules";
import { skipped } from "../Worker";
import { askInbox, catchUpAgent, launch, releaseAgent, resume } from "./launch";

export const command = Effect.fnUntraced(function* (
  command: Domain.Command | null,
) {
  if (command === null) {
    yield* RunLog.info("No command to run");

    return skipped;
  }

  switch (command.kind) {
    case "mark-read": {
      yield* Api.empty({
        endpoint: `notifications/threads/${command.thread}`,
        method: "PATCH",
      });
      yield* summary(`Marked notification ${command.thread} read`);

      return;
    }

    case "start-agent":
      return yield* launch(command);

    case "open-session":
      return yield* resume(command);

    case "ask-inbox":
      return yield* askInbox(command);

    case "release-agent":
      return yield* releaseAgent(command);

    case "catch-up-agent":
      return yield* catchUpAgent(command);

    case "schedule-pause":
    case "schedule-resume":
    case "schedule-delete":
    case "schedule-add":
      return yield* Schedules.change(command);
  }
});
