/**
 * The right column's plain HTTP calls: the coordinator's commits, and its
 * catch-up (read, and moved to now). Plain HTTP beside the RPC, as the Pull
 * requests sheet's are, so the protocol doesn't change.
 */
import type { CoordinatorId } from "@upkeep/api/ids";
import {
  CatchUp,
  catchUpPath,
  CommitList,
  commitsPath,
} from "@upkeep/api/sidebar";
import { Schema } from "effect";
import { send, type Server } from "../shell/plain-http.ts";

const queryOf = (coordinator: CoordinatorId) =>
  `?${new URLSearchParams({ coordinator })}`;

export const fetchCommits = async (
  server: Server,
  coordinator: CoordinatorId,
  signal: AbortSignal,
) =>
  Schema.decodeUnknownSync(CommitList)(
    await send(server, `${commitsPath}${queryOf(coordinator)}`, {}, signal),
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
