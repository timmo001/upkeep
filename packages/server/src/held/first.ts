/**
 * Who's asked about a permission: a coordinator, never the user unless it
 * passes on what no coordinator can allow. Which coordinator that is, what an
 * agent may say, and the third of a kind going to whoever looks after the
 * rules.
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
import { type TokenScope, Unauthorized } from "@upkeep/api/infra/Schema";
import { toolCallHeader } from "@upkeep/api/protocol";
import type { Session } from "@upkeep/api/sessions/Schema";
import type { Interface as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Option } from "effect";
import { Headers } from "effect/http";
import { speaker } from "../sessions/speaker.ts";
import { Asking } from "./Asking.ts";

const found = (sessions: Sessions, session: SessionId) =>
  sessions.get({ session }).pipe(Effect.option);

/**
 * The coordinator a permission is asked of first: the one its session belongs
 * to, General for a coordinator's own, Machines for General's own, and General
 * for a session Upkeep doesn't know. A subagent's counts as its `parent`'s
 * own, which may be waiting for it and so can't answer.
 */
export const firstAsked = Effect.fnUntraced(function* (
  sessions: Sessions,
  input: NewHeld,
  parent?: SessionId,
) {
  if (input.kind !== "permission") return undefined;

  const asking = parent ?? input.about.session;

  if (asking === undefined) return generalCoordinator;

  const session = yield* found(sessions, asking);

  if (Option.isNone(session)) return generalCoordinator;

  if (session.value.role !== "coordinator") return input.coordinator;

  return session.value.owner.coordinator === generalCoordinator
    ? machinesCoordinator
    : generalCoordinator;
});

/**
 * Whether Upkeep holds this as its coordinator's current session, read as what
 * a start that was waiting became. A row's role says only what it was linked
 * as, which any token can say.
 */
export const isCurrent = Effect.fnUntraced(function* (
  sessions: Sessions,
  coordinators: Coordinators,
  session: Session,
) {
  if (session.role !== "coordinator") return false;

  const held = yield* coordinators
    .get({ coordinator: session.owner.coordinator })
    .pipe(Effect.option);

  if (Option.isNone(held) || held.value.session === undefined) return false;

  const current = yield* found(sessions, held.value.session);

  return Option.isSome(current) && current.value.id === session.id;
});

/**
 * The plugin stamps the session a tool was called from, and a shell can name
 * any it likes, so only those tools speak for a permission: the plugin's token
 * with their mark, as every agent's shell may hold the token. The mark stops a
 * shortcut, not an agent that forges it; a token for each session would.
 */
export const byTool = (scope: TokenScope, headers: Headers.Headers) =>
  scope === "plugin" && Option.isSome(Headers.get(headers, toolCallHeader))
    ? Effect.void
    : Effect.fail(
        new Unauthorized({
          message:
            "Use the upkeep_held_answer tool, or upkeep_held_escalate to pass it on: a shell can name any session, so only those speak for a permission. You answer it on the dashboard, in the Inbox or in OpenCode",
        }),
      );

/** An agent speaks for a permission only from the current session of the coordinator that has it, or General's, and never about its own. */
export const coordinatorOf = Effect.fnUntraced(function* (
  sessions: Sessions,
  coordinators: Coordinators,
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
    (from.value.owner.coordinator !== has &&
      from.value.owner.coordinator !== generalCoordinator) ||
    !(yield* isCurrent(sessions, coordinators, from.value))
  )
    return yield* new Unauthorized({
      message: `Only ${has}'s coordinator answers this one, or passes it on, from its current session`,
    });

  return by;
});

/** What a shell or an agent may answer a permission with: once or not at all, only from the session that answers, and never an allow that's barred to coordinators. */
export const agentAnswer = Effect.fnUntraced(function* (
  sessions: Sessions,
  coordinators: Coordinators,
  item: Held,
  input: AnswerHeld,
  scope: TokenScope,
  headers: Headers.Headers,
) {
  const asking = yield* Asking;

  // One the user already has that only they may answer stays theirs
  if (item.withCoordinator === undefined && (yield* asking.theirs(item.id)))
    return yield* new Unauthorized({
      message:
        "This one is the user's alone, or its record can't vouch for its card, so only they answer it, on the dashboard or in the Inbox",
    });

  yield* byTool(scope, headers);

  // With no session it would show as the user's
  if (input.session === undefined)
    return yield* new Unauthorized({
      message:
        "Answer this one on the dashboard, in the Inbox or in OpenCode. An agent's answer is a coordinator's, with the upkeep_held_answer tool",
    });

  if (input.choice !== "allow-once" && input.choice !== "deny")
    return yield* new InvalidAnswer({
      held: item.id,
      message:
        "An agent answers a permission once at a time: allow-once or deny",
    });

  yield* coordinatorOf(sessions, coordinators, item, input.session);

  if (input.session === (yield* asking.parentOf(yield* asking.keyOf(item.id))))
    return yield* new Unauthorized({
      message: "This is your own subagent's request, so you can't answer it",
    });

  if (input.choice === "allow-once" && (yield* asking.barred(item.id)))
    return yield* new Unauthorized({
      message:
        "No coordinator can allow this one: it could bring Home Assistant down, restart or power off a machine, or post in the user's name. Deny it, saying in text what to do instead, or pass it on with held.escalate if the user asked for that very thing",
    });

  if (input.choice === "deny" && (input.text ?? "").trim() === "")
    return yield* new InvalidAnswer({
      held: item.id,
      message: "Say in text what the agent should do instead",
    });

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
