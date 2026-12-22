/**
 * The right column's and the Commits sheet's plain HTTP calls: commits (a
 * coordinator's, every coordinator's, or one repository's, a page at a time),
 * one commit with its diff, and a coordinator's catch-up (read, and moved to
 * now). Plain HTTP beside the RPC, as the Pull requests sheet's are, so the
 * protocol doesn't change.
 */
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import {
  CatchUp,
  catchUpPath,
  CommitDetail,
  commitDetailPath,
  CommitList,
  commitsPath,
} from "@upkeep/api/sidebar";
import { Schema } from "effect";
import { send, type Server } from "../shell/plain-http.ts";

const queryOf = (coordinator: CoordinatorId) =>
  `?${new URLSearchParams({ coordinator })}`;

/** Which commits to read: of a coordinator's repositories (every coordinator's when it's left out), of one repository, the page after `before`, the `next` an earlier answer gave. */
export interface CommitsQuery {
  readonly coordinator?: CoordinatorId | undefined;
  readonly repo?: RepoSlug | undefined;
  readonly before?: string | undefined;
}

export const fetchCommits = async (
  server: Server,
  query: CommitsQuery,
  signal: AbortSignal,
) => {
  const asked = new URLSearchParams();

  for (const [key, value] of Object.entries(query))
    if (value !== undefined) asked.set(key, value);

  return Schema.decodeUnknownSync(CommitList)(
    await send(server, `${commitsPath}?${asked}`, {}, signal),
  );
};

export const fetchCommit = async (
  server: Server,
  commit: { readonly repo: RepoSlug; readonly sha: string },
  signal?: AbortSignal,
) =>
  Schema.decodeUnknownSync(CommitDetail)(
    await send(
      server,
      `${commitDetailPath}?${new URLSearchParams({ repo: commit.repo, sha: commit.sha })}`,
      {},
      signal,
    ),
  );

export const fetchCatchUp = async (
  server: Server,
  coordinator: CoordinatorId,
  signal: AbortSignal,
) =>
  Schema.decodeUnknownSync(CatchUp)(
    await send(server, `${catchUpPath}${queryOf(coordinator)}`, {}, signal),
  );

export const caughtUp = async (server: Server, coordinator: CoordinatorId) =>
  Schema.decodeUnknownSync(CatchUp)(
    await send(server, `${catchUpPath}${queryOf(coordinator)}`, {
      method: "PUT",
    }),
  );
