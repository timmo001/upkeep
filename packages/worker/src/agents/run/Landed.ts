/**
 * The line that says a change landed, in the standing Inbox thread its items
 * name, after a direct push or an approved review.
 */
import type { Service as Inbox } from "@upkeep/api/inbox/Service";
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Effect } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";

interface Said {
  readonly inbox: Inbox["Service"];
  readonly thread: string;
  readonly coordinator: CoordinatorId;
  readonly repo: RepoSlug;
  readonly branch: string;
}

/** An Inbox that can't be reached never fails a push that landed. */
const say = Effect.fnUntraced(
  function* (input: Said, body: string) {
    yield* input.inbox.send({
      subject: input.thread,
      standing: true,
      coordinator: input.coordinator,
      body,
    });
  },
  Effect.catchCause((cause) =>
    Effect.flatMap(RunLog, (runLog) =>
      runLog.warn(`Couldn't say so in the Inbox thread: ${String(cause)}`),
    ),
  ),
);

const commit = (repo: RepoSlug, sha: string) =>
  `[${sha.slice(0, 8)}](https://github.com/${repo}/commit/${sha})`;

export const tellLanded = (input: Said & { readonly sha: string }) =>
  say(
    input,
    `The change is now on \`${input.branch}\` in ${input.repo}: [see the commit](https://github.com/${input.repo}/commit/${input.sha}).`,
  );

/** A change people will notice, said by Upkeep when no coordinator can show it. */
export const tellNoticeable = (
  input: Said & {
    readonly line: string;
    readonly first: string;
    readonly last: string;
  },
) =>
  say(
    input,
    `${input.line}\n\nNow on \`${input.branch}\` in ${input.repo}, ${input.first === input.last ? commit(input.repo, input.last) : `${commit(input.repo, input.first)} to ${commit(input.repo, input.last)}`}.`,
  );
