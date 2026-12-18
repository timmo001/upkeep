/**
 * Reading and prompting non-OpenCode agents (Claude Code, Pi, Codex) running
 * in hc terminals on any machine. On the server's own machine it asks local
 * `hc` directly; on other machines it sends requests under
 * `Channel.panesPrefix` down the machine's existing worker channel.
 */
import { Api, Channel, Hc } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { OpenCodes } from "./OpenCodes";

const unavailable =
  (machine: string, what: string) => (error: { readonly message: string }) =>
    new Api.ChatUnavailable({
      message: `${what} on ${machine}: ${error.message}`,
    });

/**
 * List Claude Code, Pi and Codex agents running in hc terminals on `machine`.
 * Returns an empty list if hc isn't there or the worker hasn't upgraded to
 * pane relay yet, so OpenCode sessions on the machine still show.
 */
export const listPaneAgents = (
  machine: string,
): Effect.Effect<
  ReadonlyArray<Channel.PaneAgent>,
  never,
  OpenCodes | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local) return yield* Hc.paneAgents;

    return yield* opencodes.client(machine).pipe(
      Effect.flatMap((client) => client.get(Channel.panesPrefix)),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Array(Channel.PaneAgent)),
      ),
      Effect.orElseSucceed((): ReadonlyArray<Channel.PaneAgent> => []),
    );
  });

/** Read recent terminal output and live agent metadata for one pane agent on `machine`. */
export const readPaneAgent = (
  machine: string,
  pane: string,
  lines = 120,
): Effect.Effect<
  Channel.PaneRead,
  Api.ChatUnavailable,
  OpenCodes | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local)
      return yield* Hc.readPane(pane, lines).pipe(
        Effect.mapError(unavailable(machine, `Couldn't read pane ${pane}`)),
      );

    const client = yield* opencodes.client(machine);

    return yield* client
      .get(`${Channel.panesPrefix}/${encodeURIComponent(pane)}/read`, {
        urlParams: [["lines", `${lines}`]],
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Channel.PaneRead)),
        Effect.mapError(unavailable(machine, `Couldn't read pane ${pane}`)),
      );
  });

/** Type a prompt into a pane agent on `machine` and submit it. */
export const promptPaneAgent = (
  machine: string,
  pane: string,
  text: string,
): Effect.Effect<
  void,
  Api.ChatUnavailable,
  OpenCodes | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local)
      return yield* Hc.send(pane, text).pipe(
        Effect.mapError(unavailable(machine, `Couldn't prompt pane ${pane}`)),
      );

    const client = yield* opencodes.client(machine);

    yield* client
      .execute(
        HttpClientRequest.post(
          `${Channel.panesPrefix}/${encodeURIComponent(pane)}/prompt`,
        ).pipe(HttpClientRequest.bodyJsonUnsafe({ text })),
      )
      .pipe(
        Effect.asVoid,
        Effect.mapError(unavailable(machine, `Couldn't prompt pane ${pane}`)),
      );
  });
