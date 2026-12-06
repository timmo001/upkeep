/**
 * The command job: do one thing the server asked for on demand, such as mark
 * a GitHub notification read from the Attention page, read an item's page
 * for it, start an agent on
 * an item there, on a Catch up section or to prepare a release, open an
 * agent's session, have a
 * session ask you in the Plannotator Inbox, change the schedules on an
 * agent's session, or merge one of Shepherd's pull requests. Each run carries its
 * command; a run without one, such as from the run button, has nothing to do.
 */
import { Api, PullRequest } from "@timmo001/effect-gh";
import type { Domain } from "@upkeep/api";
import { Effect } from "effect";
import { summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Schedules from "../Schedules";
import * as PullRequests from "../shepherd/PullRequests";
import { skipped } from "../Worker";
import { attentionDetail } from "./attention-detail";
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

    case "attention-detail":
      return yield* attentionDetail(command);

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

    case "shepherd-merge":
      return yield* shepherdMerge(command);
  }
});

/** What GitHub says of a pull request that can be merged now. */
const mergeableNow = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

/**
 * Squash-merge a pull request when it's ready, else turn on auto-merge so it
 * merges once its checks and reviews allow.
 */
const shepherdMerge = Effect.fnUntraced(function* (
  command: Extract<Domain.Command, { readonly kind: "shepherd-merge" }>,
) {
  const name = `${command.repo}#${command.number}`;
  const glance = yield* PullRequests.glance(command.repo, command.number);

  if (glance.state !== "OPEN") {
    yield* summary(`${name} is already ${glance.state.toLowerCase()}`);

    return;
  }

  const now = mergeableNow.has(glance.mergeState);

  yield* RunLog.info(
    `${name} is ${glance.mergeState.toLowerCase()}, so it's ${now ? "merged now" : "set to merge once it's ready"}`,
  );
  yield* PullRequest.merge(command.number, {
    repository: command.repo,
    method: "squash",
    auto: !now,
  });
  yield* summary(now ? `Merged ${name}` : `Turned on auto-merge for ${name}`);
});
