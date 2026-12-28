/**
 * The line that says a change landed, in the standing Inbox thread its items
 * name, after a direct push or an approved review.
 */
import type { Service as Inbox } from "@upkeep/api/inbox/Service";
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Effect } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";

/** An Inbox that can't be reached never fails a push that landed. */
export const tellLanded = Effect.fnUntraced(
  function* (input: {
    readonly inbox: Inbox["Service"];
    readonly thread: string;
    readonly coordinator: CoordinatorId;
    readonly repo: RepoSlug;
    readonly branch: string;
    readonly sha: string;
  }) {
    yield* input.inbox.send({
      subject: input.thread,
      standing: true,
      coordinator: input.coordinator,
      body: `The change is now on \`${input.branch}\` in ${input.repo}: [see the commit](https://github.com/${input.repo}/commit/${input.sha}).`,
    });
  },
  Effect.catchCause((cause) =>
    Effect.flatMap(RunLog, (runLog) =>
      runLog.warn(`Couldn't say so in the Inbox thread: ${String(cause)}`),
    ),
  ),
);
