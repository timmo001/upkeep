/**
 * Reading and prompting non-OpenCode agents (Claude Code, Pi, Codex) running
 * in Herdr panes on any machine. On the server's own machine it talks to local
 * Herdr directly through effect-herdr; on other machines it sends requests
 * under `Channel.panesPrefix` down the machine's existing worker channel.
 */
import {
  type Agent,
  HerdrSdk,
  herdrSdkLayerFromOptions,
  type IHerdrSdk,
} from "@timmo001/effect-herdr";
import { Api, Channel } from "@upkeep/api";
import { Duration, Effect, Option, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { OpenCodes } from "./OpenCodes";

const herdrLayer = herdrSdkLayerFromOptions({
  requestTimeout: Duration.seconds(5),
});

const isPaneKind = Schema.is(Channel.PaneAgentKind);

const toPaneAgent = (agent: Agent): Channel.PaneAgent | null => {
  const kind = Option.getOrNull(agent.agent);

  if (!isPaneKind(kind)) return null;

  return {
    pane: agent.paneId,
    name: Option.getOrNull(agent.name),
    kind,
    directory: Option.getOrNull(agent.cwd),
    title:
      Option.getOrNull(agent.title) ??
      Option.getOrNull(agent.terminalTitleStripped),
    state: agent.status,
  };
};

const squeezeLines = (text: string, lines: number) =>
  text
    .split("\n")
    .filter(
      (line, index, all) => line.trim() !== "" || all[index - 1]?.trim() !== "",
    )
    .slice(-lines)
    .join("\n")
    .trim();

const useHerdr = <A>(
  use: (
    herdr: IHerdrSdk,
  ) => Effect.Effect<A, { readonly _tag: string; readonly message: string }>,
) => HerdrSdk.use(use).pipe(Effect.provide(herdrLayer));

const unavailable =
  (machine: string, what: string) => (error: { readonly message: string }) =>
    new Api.ChatUnavailable({
      message: `${what} on ${machine}: ${error.message}`,
    });

/**
 * List Claude Code, Pi and Codex agents running in Herdr panes on `machine`.
 * Returns an empty list if Herdr isn't running or the worker hasn't upgraded
 * to pane relay yet, so OpenCode sessions on the machine still show.
 */
export const listPaneAgents = (
  machine: string,
): Effect.Effect<ReadonlyArray<Channel.PaneAgent>, never, OpenCodes> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local) {
      return yield* useHerdr((herdr) => herdr.agents.list()).pipe(
        Effect.map((list) =>
          list.map(toPaneAgent).filter((each) => each !== null),
        ),
        Effect.orElseSucceed((): ReadonlyArray<Channel.PaneAgent> => []),
      );
    }

    return yield* opencodes.client(machine).pipe(
      Effect.flatMap((client) => client.get(Channel.panesPrefix)),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Array(Channel.PaneAgent)),
      ),
      Effect.orElseSucceed((): ReadonlyArray<Channel.PaneAgent> => []),
    );
  });

/** Read recent terminal output and live agent metadata for one Herdr pane on `machine`. */
export const readPaneAgent = (
  machine: string,
  pane: string,
  lines = 120,
): Effect.Effect<Channel.PaneRead, Api.ChatUnavailable, OpenCodes> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local) {
      const [agent, text] = yield* Effect.all(
        [
          useHerdr((herdr) => herdr.agents.get({ paneId: pane })).pipe(
            Effect.map(toPaneAgent),
            Effect.orElseSucceed(() => null),
          ),
          useHerdr((herdr) =>
            herdr.agents.read(
              { paneId: pane },
              { source: "recent", lines: Math.min(lines * 4, 1000) },
            ),
          ).pipe(
            Effect.map((each) => squeezeLines(each.text, lines)),
            Effect.mapError(unavailable(machine, `Couldn't read pane ${pane}`)),
          ),
        ],
        { concurrency: 2 },
      );

      return { agent, text };
    }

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

/** Type a prompt into a Herdr pane agent on `machine` and submit it. */
export const promptPaneAgent = (
  machine: string,
  pane: string,
  text: string,
): Effect.Effect<void, Api.ChatUnavailable, OpenCodes> =>
  Effect.gen(function* () {
    const opencodes = yield* OpenCodes;

    if (machine === opencodes.local) {
      yield* useHerdr((herdr) =>
        herdr.agents.prompt({ paneId: pane }, { text }),
      ).pipe(
        Effect.mapError(unavailable(machine, `Couldn't prompt pane ${pane}`)),
      );

      return;
    }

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
