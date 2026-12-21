/**
 * Reads the models a machine's OpenCode offers, through the server, for the
 * model picker: the list, or in its place why there isn't one, in words the
 * picker can say. A machine whose worker is too old to list models says so as
 * the server does, in its own message.
 */
import { unauthorized } from "@upkeep/api/remote";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { ModelInfo, ModelSource } from "@upkeep/api/sessions/Schema";
import { Effect, Option } from "effect";
import type { Remote } from "../shell/remote.ts";

export type Loaded =
  { readonly models: ReadonlyArray<ModelInfo> } | { readonly problem: string };

export const loadModels = (
  remote: Remote,
  source: ModelSource,
): Promise<Loaded> =>
  remote.runPromise(
    SessionsService.Service.use((sessions) => sessions.models(source)).pipe(
      Effect.map((models): Loaded => ({ models })),
      Effect.catchTags({
        WorkerOutdated: (outdated) =>
          Effect.succeed<Loaded>({ problem: outdated.message }),
        NoRunner: () =>
          Effect.succeed<Loaded>({
            problem:
              "That machine isn't connected, so its models can't be listed.",
          }),
        SessionEnded: () =>
          Effect.succeed<Loaded>({ problem: "This session has ended." }),
        SessionNotFound: () =>
          Effect.succeed<Loaded>({ problem: "This session is gone." }),
      }),
      Effect.catchCause((cause) =>
        Effect.succeed<Loaded>({
          problem: Option.isSome(unauthorized(cause))
            ? "The server refused this page."
            : "The server didn't answer.",
        }),
      ),
    ),
  );
