/**
 * Who may send a message as whom. A session reaching `coordinators.send` with
 * its machine's worker token (the one a builder has when no plugin token is
 * set) may only tell its own owning coordinator something: an `fyi` or an
 * `ask`, from that coordinator to itself, and only while a session of that
 * coordinator is live on the caller's machine. A worker token names a machine,
 * not a session, so the machine's live sessions are what the owner is read
 * from, never the body's `from` alone. Handovers, and anything between two
 * coordinators, stay refused.
 */
import type { Caller } from "@upkeep/api/infra/Schema";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import type { Send } from "@upkeep/api/coordinators/Schema";
import type { Interface as Sessions } from "@upkeep/api/sessions/Service";
import { Effect } from "effect";

/** Why a worker's message is refused, or nothing when it may go. */
export const workerRefusal = (
  input: Pick<Send, "kind" | "from" | "to">,
  owned: boolean,
): string | undefined => {
  if (input.kind === "handover")
    return "A worker can't hand work over, only tell its own coordinator something";

  if (input.from !== input.to)
    return "A worker's message is from its own coordinator, to its own coordinator, and between two coordinators it is refused";

  return owned
    ? undefined
    : `No session of ${input.to} is running on this worker's machine`;
};

const live = ["starting", "running", "waiting", "idle", "compacting"] as const;

/** Lets a plugin, CLI or dashboard caller through, and a worker only by `workerRefusal`. */
export const guardSend = (
  caller: Caller,
  input: Send,
  sessions: Pick<Sessions, "list">,
) =>
  Effect.gen(function* () {
    if (caller.scope !== "worker") return;

    const owned =
      caller.machine === undefined
        ? false
        : (yield* sessions.list({
            coordinator: input.to,
            machine: caller.machine,
            states: live,
          })).length > 0;

    const refusal = workerRefusal(input, owned);

    if (refusal !== undefined)
      return yield* new Unauthorized({ message: refusal });
  });
