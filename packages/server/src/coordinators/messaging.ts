/**
 * Who may send a message as whom. A session reaching `coordinators.send` with
 * its machine's worker token (the one a builder has when no plugin token is
 * set) may only tell its own owning coordinator something: an `fyi` or an
 * `ask`, from that coordinator to itself. A worker token names a machine, not
 * a session, so the message carries the session it comes from (stamped by the
 * plugin from the tool call, and by the CLI from `OPENCODE_SESSION_ID`), and
 * that session must be live on the caller's machine and owned by the
 * coordinator it speaks for, read from the session's owner chain, never the
 * body's `from` alone. A session nothing owned (flagged unowned) is General's,
 * and may only tell General. Handovers, and anything between two
 * coordinators, stay refused.
 */
import type { Caller } from "@upkeep/api/infra/Schema";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import type { Send } from "@upkeep/api/coordinators/Schema";
import type { Owner, Session } from "@upkeep/api/sessions/Schema";
import type { Interface as Sessions } from "@upkeep/api/sessions/Service";
import { Effect } from "effect";

/** What the server knows of the session a worker's message names: whether it is live on the caller's machine, and who owns it. */
export interface Named {
  readonly live: boolean;
  readonly here: boolean;
  readonly owner: Owner;
}

/** Why a worker's message is refused, or nothing when it may go. `named` is nothing when the message names no session, or one the server doesn't have. */
export const workerRefusal = (
  input: Pick<Send, "kind" | "from" | "to" | "session">,
  named: Named | undefined,
): string | undefined => {
  if (input.kind === "handover")
    return "A worker can't hand work over, only tell its own coordinator something";

  if (input.from !== input.to)
    return "A worker's message is from its own coordinator, to its own coordinator, and between two coordinators it is refused";

  if (input.session === undefined)
    return "A worker's message names the session it comes from";

  if (named === undefined) return `No session ${input.session} is known`;

  if (!named.live) return `Session ${input.session} isn't running`;

  if (!named.here)
    return `Session ${input.session} isn't on this worker's machine`;

  if (named.owner.flagged === "unowned")
    return input.to === "general"
      ? undefined
      : `Session ${input.session} has no owner, so it may only tell general something`;

  return named.owner.coordinator === input.to
    ? undefined
    : `Session ${input.session} belongs to ${named.owner.coordinator}, not ${input.to}`;
};

const live: ReadonlyArray<Session["state"]> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

/** Lets a plugin, CLI or dashboard caller through, and a worker only by `workerRefusal`. */
export const guardSend = (
  caller: Caller,
  input: Send,
  sessions: Pick<Sessions, "get" | "ownerOf">,
) =>
  Effect.gen(function* () {
    if (caller.scope !== "worker") return;

    const session = input.session;

    const named: Named | undefined =
      session === undefined
        ? undefined
        : yield* Effect.all({
            found: sessions.get({ session }),
            owner: sessions.ownerOf({ session }),
          }).pipe(
            Effect.map(({ found, owner }): Named => ({
              live: live.includes(found.state),
              here: found.machine === caller.machine,
              owner,
            })),
            Effect.catchTag("SessionNotFound", () => Effect.succeed(undefined)),
          );

    const refusal = workerRefusal(input, named);

    if (refusal !== undefined)
      return yield* new Unauthorized({ message: refusal });
  });
