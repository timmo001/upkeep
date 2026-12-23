/**
 * The Held service's RPC handlers: each tag checks the caller's scope, then
 * calls the service. Answers must come from the surface the token belongs to
 * (the Inbox answers only through S11, in process), so an answer can't be
 * credited to a place it didn't come from; a worker's token is the machine's
 * CLI and answers as `cli`. A session's answer is attributed to
 * the session that recorded it, and never one of a permission. Withdrawing sets
 * `by` from the token: the dashboard is his Dismiss, of an item with nothing to
 * choose; every other caller is the system. An agent pulls an item back only
 * with a reason, from a live session of the item's own coordinator, and only a
 * coordinator's session takes back an item with choices; one already answered
 * or closed is refused with the answer that stood, never an ok for an item
 * left as it was. The worker takes back a permission whose prompt left a
 * session on its own machine. The server's own withdrawals (supersede,
 * refresh) call the service, not this.
 */
import {
  AlreadyAnswered,
  type Held,
  HeldClosed,
} from "@upkeep/api/held/Schema";
import { Service } from "@upkeep/api/held/Service";
import type { SessionId } from "@upkeep/api/ids";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import type { SessionState } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";
import { place } from "./place.ts";

const writers = ["worker", "plugin", "cli"] as const;

const live: ReadonlyArray<SessionState> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

const answerSource = {
  dashboard: "dashboard",
  cli: "cli",
  worker: "cli",
  plugin: "session",
  light: undefined,
  "home-assistant": undefined,
} as const;

const hold = ServerRpcs.toLayerHandler(
  "held.hold",
  Effect.gen(function* () {
    const held = yield* Service;
    const placed = yield* place;

    return (input) =>
      requireScope(...writers).pipe(
        Effect.andThen(placed(input)),
        Effect.flatMap(held.hold),
      );
  }),
);

const get = ServerRpcs.toLayerHandler(
  "held.get",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.get(input);
  }),
);

const list = ServerRpcs.toLayerHandler(
  "held.list",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.list(input);
  }),
);

const answer = ServerRpcs.toLayerHandler(
  "held.answer",
  Effect.gen(function* () {
    const held = yield* Service;
    const sessions = yield* Sessions;

    return Effect.fn("Held.handlers.answer")(function* (input) {
      const caller = yield* requireScope(
        "dashboard",
        "cli",
        "plugin",
        "worker",
      );

      if (answerSource[caller.scope] !== input.from)
        return yield* new Unauthorized({
          message: `A ${caller.scope} token can't answer as ${input.from}`,
        });

      const { session, recordedBy: _given, ...given } = input;

      if (caller.scope !== "plugin") return yield* held.answer(given);

      // A session only records an answer he gave in chat, and a permission
      // is his alone: in the session he answers its prompt, and the worker
      // takes the item back
      const item = yield* held.get({ held: input.held });

      if (item.kind === "permission")
        return yield* new Unauthorized({
          message: "A permission is the user's to answer; a session can't",
        });

      if (session === undefined) return yield* held.answer(given);

      // The session is the one the plugin stamped, or the CLI took from
      // OPENCODE_SESSION_ID: as for coordinators.send, an agent calling the
      // CLI from its shell can name another, so this attributes, it doesn't
      // authenticate
      const found = yield* sessions
        .get({ session })
        .pipe(
          Effect.catchTag("SessionNotFound", () =>
            Effect.fail(
              new Unauthorized({ message: `No session ${session} is known` }),
            ),
          ),
        );

      // Any running session may record his answer, General's included for
      // one given in its chat, but not one that has ended
      if (!live.includes(found.state))
        return yield* new Unauthorized({
          message: `Session ${found.id} isn't running`,
        });

      return yield* held.answer({
        ...given,
        recordedBy: {
          session: found.id,
          name:
            found.title.trim() === "" ? found.owner.coordinator : found.title,
        },
      });
    });
  }),
);

const withdraw = ServerRpcs.toLayerHandler(
  "held.withdraw",
  Effect.gen(function* () {
    const held = yield* Service;
    const sessions = yield* Sessions;

    const refuse = (message: string) => new Unauthorized({ message });

    const closed = (item: Held) =>
      Effect.fail(
        item.state === "answered" && item.answer !== undefined
          ? new AlreadyAnswered({ held: item.id, answer: item.answer })
          : new HeldClosed({ held: item.id, state: item.state }),
      );

    const sessionOf = (session: SessionId) =>
      sessions
        .get({ session })
        .pipe(
          Effect.catchTag("SessionNotFound", () =>
            Effect.fail(refuse(`No session ${session} is known`)),
          ),
        );

    return Effect.fn("Held.handlers.withdraw")(function* (input) {
      const caller = yield* requireScope("dashboard", ...writers);
      const item = yield* held.get({ held: input.held });

      // His Dismiss is only for an item with nothing to choose; one with
      // choices is answered, so it can't be waved away
      if (caller.scope === "dashboard") {
        if (item.choices.length > 0)
          return yield* refuse(
            "An item with choices is answered, not dismissed",
          );

        return yield* held.withdraw({ held: input.held, by: "him" });
      }

      // The worker's watcher takes back a permission whose prompt left a
      // session on its own machine: answered there, or the session ended
      if (
        caller.scope === "worker" &&
        input.reason === undefined &&
        item.kind === "permission" &&
        item.about.session !== undefined
      ) {
        const session = yield* sessionOf(item.about.session);

        if (session.machine !== caller.machine)
          return yield* refuse(
            `Session ${session.id} isn't on this worker's machine`,
          );

        return yield* held.withdraw({ held: input.held, by: "system" });
      }

      // Anything else is an agent pulling it back: never his answer, always
      // said why, and only by a session of the item's own coordinator
      if (input.reason === undefined || input.reason.trim() === "")
        return yield* refuse("Say why it's pulled back: give a reason");

      if (input.session === undefined)
        return yield* refuse("A pull-back names the session it comes from");

      // The session is the one the plugin stamped, or the CLI took from
      // OPENCODE_SESSION_ID, at the same trust as coordinators.send: a tool
      // call can't change it, but an agent calling the CLI from its shell
      // with the plugin token can name another session, a coordinator's
      // included. Session-bound tokens would close that; until then the
      // pull-back is always shown with who and why
      const session = yield* sessionOf(input.session);

      if (!live.includes(session.state))
        return yield* refuse(`Session ${session.id} isn't running`);

      if (caller.scope === "worker" && session.machine !== caller.machine)
        return yield* refuse(
          `Session ${session.id} isn't on this worker's machine`,
        );

      if (session.owner.coordinator !== item.coordinator)
        return yield* refuse(
          `Session ${session.id} belongs to ${session.owner.coordinator}, and this item to ${item.coordinator}`,
        );

      if (item.choices.length > 0 && session.role !== "coordinator")
        return yield* refuse(
          "Only a coordinator pulls back an item with choices; ask it to",
        );

      // A pull-back of an item already answered or closed doesn't take: the
      // agent is told so, with the answer that stood, rather than an ok for
      // an item left as it was. Checked again after, for an answer that lands
      // in between, and for one withdrawn by someone else in between, which
      // leaves the item withdrawn but not by this pull-back
      if (item.state !== "open") return yield* closed(item);

      const reason = input.reason.trim();

      const pulled = yield* held.withdraw({
        held: input.held,
        by: "system",
        reason,
        session: session.id,
      });

      if (
        pulled.state !== "withdrawn" ||
        pulled.pulledBack?.session !== session.id ||
        pulled.pulledBack.reason !== reason
      )
        return yield* closed(pulled);

      return pulled;
    });
  }),
);

const detail = ServerRpcs.toLayerHandler(
  "held.detail",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.detail(input);
  }),
);

const inboxPayload = ServerRpcs.toLayerHandler(
  "held.inboxPayload",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.inboxPayload(input);
  }),
);

const markSent = ServerRpcs.toLayerHandler(
  "held.markSent",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope(...writers).pipe(Effect.andThen(held.markSent(input)));
  }),
);

const changes = ServerRpcs.toLayerHandler(
  "held.changes",
  Effect.gen(function* () {
    const held = yield* Service;

    return () => held.changes();
  }),
);

export const layer = Layer.mergeAll(
  hold,
  get,
  list,
  answer,
  withdraw,
  detail,
  inboxPayload,
  markSent,
  changes,
);
