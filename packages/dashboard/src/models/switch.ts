/**
 * The one path for switching a session's model, shared by the composer's
 * button and the session menu: a pick shows at once (`picked.ts`), goes to
 * OpenCode through the server, and is undone and said in a toast when it
 * fails.
 */
import type { ModelInfo, Session } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { unauthorized } from "@upkeep/api/remote";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { Effect, Option } from "effect";
import type { Remote } from "../shell/remote.ts";
import { loadModels } from "./load.ts";
import { parseProfile, labelOf } from "./pick.ts";
import { modelsChanged, picked, unpick } from "./picked.ts";

/** How long a pick the server took is still shown over a session nothing has updated. */
const settleWithin = 30_000;

/** What was read last for each machine, to show while it's read again. */
export const knownModels = new Map<string, ReadonlyArray<ModelInfo>>();

/** Keeps a machine's models, so every view names its profiles by them. */
export const rememberModels = (
  machine: string,
  models: ReadonlyArray<ModelInfo>,
) => {
  knownModels.set(machine, models);
  modelsChanged();
};

/** Reads a session's machine's models where none are kept yet, for a menu to name its model by. */
export const readModels = async (
  remote: Remote,
  session: Pick<Session, "id" | "machine">,
) => {
  if (knownModels.has(session.machine)) return;

  const loaded = await loadModels(remote, { session: session.id });

  if ("models" in loaded) rememberModels(session.machine, loaded.models);
};

/** A profile as its button says it, by what was last read of the machine's models; undefined until they're read, so a menu never says a raw id first. */
export const modelName = (
  profile: string,
  machine: string,
): string | undefined => {
  const models = knownModels.get(machine);

  return models === undefined ? undefined : labelOf(profile, models, profile);
};

/** Switches a session to a profile; the session as the server then has it, or undefined when it didn't. */
export const switchModel = async (
  remote: Remote,
  session: Pick<Session, "id" | "machine">,
  value: string,
): Promise<Session | undefined> => {
  const model = parseProfile(value);

  if (model === undefined) return undefined;

  const label = modelName(value, session.machine) ?? value;

  picked(session.id, value);

  const outcome = await remote.runPromise(
    SessionsService.Service.use((sessions) =>
      sessions.setModel({ session: session.id, model }),
    ).pipe(
      Effect.map((updated) => ({ updated })),
      Effect.catchTags({
        WorkerOutdated: (outdated) =>
          Effect.succeed({ reason: outdated.message }),
        SessionNotFound: () =>
          Effect.succeed({ reason: "the session is gone" }),
        SessionEnded: () => Effect.succeed({ reason: "the session has ended" }),
        NoRunner: () =>
          Effect.succeed({ reason: "its machine isn't connected" }),
      }),
      Effect.catchCause((cause) =>
        Effect.succeed({
          reason: Option.isSome(unauthorized(cause))
            ? "the server refused this page"
            : "the server didn't answer",
        }),
      ),
    ),
  );

  // The new model already shows, so only a failure needs saying
  if ("reason" in outcome) {
    unpick(session.id, value);
    toast(`Couldn't switch to ${label}: ${outcome.reason}`, {
      tone: "danger",
      key: "model",
    });

    return undefined;
  }

  window.setTimeout(() => unpick(session.id, value), settleWithin);

  return outcome.updated;
};
