/**
 * Who's asked about a permission: a coordinator first, then the user. Which
 * coordinator that is, what an agent may say, and the third of a kind going to
 * whoever looks after the rules.
 */
import {
  generalCoordinator,
  machinesCoordinator,
} from "@upkeep/api/coordinators/Schema";
import type { Interface as Coordinators } from "@upkeep/api/coordinators/Service";
import {
  type AnswerHeld,
  type Held,
  InvalidAnswer,
  type NewHeld,
} from "@upkeep/api/held/Schema";
import type { SessionId } from "@upkeep/api/ids";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import type { Interface as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Option } from "effect";
import { speaker } from "../sessions/speaker.ts";
import { Asking } from "./Asking.ts";

const found = (sessions: Sessions, session: SessionId) =>
  sessions.get({ session }).pipe(Effect.option);

/**
 * The coordinator a permission is asked of before the user: the one its
 * session belongs to, or General for a coordinator's own. Nothing for
 * General's own, or for a session Upkeep doesn't know.
 */
export const firstAsked = Effect.fnUntraced(function* (
  sessions: Sessions,
  input: NewHeld,
) {
  if (input.kind !== "permission" || input.about.session === undefined)
    return undefined;

  const session = yield* found(sessions, input.about.session);

  if (Option.isNone(session)) return undefined;

  if (session.value.role !== "coordinator") return input.coordinator;

  return session.value.owner.coordinator === generalCoordinator
    ? undefined
    : generalCoordinator;
});

/** An agent speaks for a permission only from the coordinator that has it, or General's, and never about its own. */
export const coordinatorOf = Effect.fnUntraced(function* (
  sessions: Sessions,
  item: Held,
  session: SessionId,
) {
  const by = yield* speaker(sessions, session);
  const from = yield* found(sessions, session);
  const has = item.withCoordinator?.coordinator ?? item.coordinator;

  if (session === item.about.session)
    return yield* new Unauthorized({
      message: "This is your own request, so you can't answer it",
    });

  if (
    Option.isNone(from) ||
    from.value.role !== "coordinator" ||
    (from.value.owner.coordinator !== has &&
      from.value.owner.coordinator !== generalCoordinator)
  )
    return yield* new Unauthorized({
      message: `Only ${has}'s coordinator answers this one, or passes it on`,
    });

  return by;
});

/** What a shell or an agent may answer a permission with: once or not at all, only from the session that answers, and never one that's the user's alone. */
export const agentAnswer = Effect.fnUntraced(function* (
  sessions: Sessions,
  item: Held,
  input: AnswerHeld,
) {
  const asking = yield* Asking;

  if (yield* asking.theirs(item.id))
    return yield* new Unauthorized({
      message:
        "This is on the user's list, or its record can't vouch for its card, so only they answer it, on the dashboard or in the Inbox",
    });

  // With no session it would show as the user's, and an agent's shell can leave it out
  if (input.session === undefined)
    return yield* new Unauthorized({
      message:
        "Answer this one on the dashboard, in the Inbox or in OpenCode. From a shell, only the coordinator session that has it can answer",
    });

  if (input.choice !== "allow-once" && input.choice !== "deny")
    return yield* new InvalidAnswer({
      held: item.id,
      message:
        "An agent answers a permission once at a time: allow-once or deny, or pass it on with held.escalate",
    });

  yield* coordinatorOf(sessions, item, input.session);

  if (input.note === undefined)
    return yield* new InvalidAnswer({
      held: item.id,
      message:
        "Say what you think of a lasting rule for it, in note: { verdict: none | fix-rule | use-tool | new-allow, rule?, why }",
    });
});

/** Sends a kind that has come up three times in a week to the Machines coordinator, once. */
export const raiseOften = Effect.fnUntraced(
  function* (
    asking: Asking["Service"],
    coordinators: Coordinators,
    sessions: Sessions,
    session: SessionId,
    request: string,
  ) {
    const often = yield* asking.often(session, request);

    if (often === undefined) return;

    const owner = Option.getOrUndefined(yield* found(sessions, session))?.owner
      .coordinator;

    const lines = often.requests.map((each) => {
      const note = each.ending?.note;

      return [
        `- ${each.at}${each.repository === undefined ? "" : ` ${each.repository}`}: \`${each.resources.join(" ; ").slice(0, 200)}\``,
        `  ${each.ending === undefined ? "waiting" : (each.ending.answer ?? "ended unanswered")}${
          note === undefined
            ? ""
            : `; note: ${note.verdict}${note.rule === undefined ? "" : `, \`${note.rule}\``}, ${note.why}`
        }`,
      ].join("\n");
    });

    yield* coordinators.send({
      kind: "ask",
      from:
        owner === undefined || owner === machinesCoordinator
          ? generalCoordinator
          : owner,
      to: machinesCoordinator,
      body: [
        `The same kind of permission has been asked ${often.requests.length} times in 7 days: \`${often.kind}\`. Would a rule, a tool or a fix settle it? This is sent once a week for each kind.`,
        "",
        ...lines,
      ].join("\n"),
    });
  },
  Effect.catchCause((cause) =>
    Effect.logError("Raising a permission that keeps coming up failed", cause),
  ),
);
