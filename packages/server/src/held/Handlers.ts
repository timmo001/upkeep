/**
 * The Held service's RPC handlers: each tag checks the caller's scope, then
 * calls the service. Answers must come from the surface the token belongs to
 * (the Inbox answers only through S11, in process), so an answer can't be
 * credited to a place it didn't come from; a worker's token is the machine's
 * CLI and answers as `cli`. An agent's answer is attributed to its session:
 * the plugin's on a permission or a wiki change, and a shell's that names one,
 * are the agent's own (`decidedBy`), and the plugin's on anything else records
 * what he said in chat (`recordedBy`). Withdrawing sets
 * `by` from the token: the dashboard is his Dismiss, of an item with nothing to
 * choose; every other caller is the system. An agent pulls an item back only
 * with a reason, from a live session of the item's own coordinator, and only a
 * coordinator's session takes back an item with choices; one already answered
 * or closed is refused with the answer that stood, never an ok for an item
 * left as it was. A permission is the worker's on its session's machine alone
 * to hold, replace or take back, once its prompt left the session. The
 * server's own withdrawals (supersede, refresh) call the service, not this.
 */
import {
  AlreadyAnswered,
  type Held,
  HeldClosed,
  InvalidAnswer,
  isLasting,
  type NewHeld,
  replyFor,
  scriptChoice,
  StoreFailed,
} from "@upkeep/api/held/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service } from "@upkeep/api/held/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import type { MachineId, SessionId } from "@upkeep/api/ids";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Layer, Stream, Struct } from "effect";
import { SqlError } from "effect/sql";
import { live, speaker } from "../sessions/speaker.ts";
import { UserGitHub } from "../github/UserGitHub.ts";
import { Repositories } from "../repositories/Repositories.ts";
import { requireMachine, requireScope } from "../tokens/scope.ts";
import { Asking } from "./Asking.ts";
import {
  agentAnswer,
  byTool,
  coordinatorOf,
  firstAsked,
  isCurrent,
  raiseOften,
} from "./first.ts";
import { place } from "./place.ts";
import { announce, handIn, sayDropped, threadFor, threadUrl } from "./pull.ts";
import { cardKey } from "./records.ts";
import { trustOf } from "./trust.ts";

const writers = ["worker", "plugin", "cli"] as const;

const answerSource = {
  dashboard: "dashboard",
  cli: "cli",
  worker: "cli",
  plugin: "session",
  light: undefined,
  "home-assistant": undefined,
} as const;

/** A database failure as a typed error: as a defect it would drop the caller's connection, with every other call on it. */
const stored = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.catchDefect((defect) =>
      SqlError.isSqlError(defect)
        ? Effect.logError("The database refused a call", defect).pipe(
            Effect.andThen(
              Effect.fail(
                new StoreFailed({
                  message:
                    "Upkeep's database refused that. The server's log says why",
                }),
              ),
            ),
          )
        : Effect.die(defect),
    ),
  );

const sessionOf = (sessions: Sessions["Service"], session: SessionId) =>
  sessions
    .get({ session })
    .pipe(
      Effect.catchTag("SessionNotFound", () =>
        Effect.fail(
          new Unauthorized({ message: `No session ${session} is known` }),
        ),
      ),
    );

/** Refuses a session this worker's machine doesn't have. */
const onItsMachine = Effect.fnUntraced(function* (
  sessions: Sessions["Service"],
  session: SessionId,
  machine: MachineId | undefined,
) {
  if ((yield* sessionOf(sessions, session)).machine !== machine)
    return yield* new Unauthorized({
      message: `Session ${session} isn't on this worker's machine`,
    });
});

const hold = ServerRpcs.toLayerHandler(
  "held.hold",
  Effect.gen(function* () {
    const held = yield* Service;
    const asking = yield* Asking;
    const sessions = yield* Sessions;
    const placed = yield* place;
    const pull = yield* handIn;
    const waiting = yield* announce;
    const threadOf = yield* threadFor;

    // A permission is the worker's to hold, under its own key: anyone else's
    // card could stand in for the real one, or close it
    const permissions = Effect.fnUntraced(function* (
      input: NewHeld,
      caller: { readonly scope: string; readonly machine?: MachineId },
    ) {
      const refuse = new Unauthorized({
        message:
          "Only the worker on its session's machine holds or replaces a permission request",
      });

      const theirs = (kind: string, session: SessionId | undefined) =>
        caller.scope !== "worker" ||
        kind !== "permission" ||
        session === undefined
          ? Effect.fail(refuse)
          : onItsMachine(sessions, session, caller.machine);

      if (
        input.kind === "permission" ||
        input.key?.startsWith("permission:") === true
      ) {
        const { session } = input.about;

        yield* theirs(input.kind, session);

        if (
          session !== undefined &&
          input.key?.startsWith(cardKey(session, "")) === false
        )
          return yield* refuse;
      }

      for (const older of input.supersedes ?? []) {
        const item = yield* held
          .get({ held: older })
          .pipe(
            Effect.catchTag("HeldNotFound", () => Effect.succeed(undefined)),
          );

        if (item?.kind === "permission")
          yield* theirs(item.kind, item.about.session);
      }
    });

    return Effect.fn("Held.handlers.hold")(function* (input) {
      const caller = yield* requireScope(...writers);

      yield* permissions(input, caller);

      // A pull request on a permission is handed in by its prompt's worker,
      // which `permissions` has just checked; Upkeep writes any other itself,
      // from what it read
      const given = input.detail?.pull;

      const carried =
        input.kind === "permission" &&
        input.key !== undefined &&
        input.permission !== undefined &&
        input.choices.length === 0 &&
        input.pull === undefined &&
        input.detail?.handler === undefined
          ? given
          : undefined;

      if (
        (given !== undefined && carried === undefined) ||
        input.detail?.handler === "pull"
      )
        return yield* new Unauthorized({
          message:
            "Hand a pull request in as `pull`, not as a card of your own",
        });

      if (
        carried !== undefined &&
        !(yield* asking.asksFor(input.key ?? "", carried))
      )
        return yield* new Unauthorized({
          message: "The pull request isn't the one its permission asks for",
        });

      if (input.pull === undefined) {
        const item = yield* placed(input);

        const first = yield* firstAsked(
          sessions,
          item,
          yield* asking.parentOf(item.key ?? ""),
        );

        if (carried === undefined) return yield* asking.hold(item, first);

        const { session } = item.about;

        // The same prompt held again is said once
        const again = yield* asking.known(item.key ?? "");

        const thread =
          session === undefined
            ? undefined
            : yield* sessions.get({ session }).pipe(
                Effect.flatMap((found) => threadOf(item.about, found, carried)),
                // Holding the prompt matters more than where it's said
                Effect.orElseSucceed(() => undefined),
              );

        const made = yield* asking.hold(
          thread === undefined
            ? item
            : { ...item, about: { ...item.about, thread } },
          first,
        );

        if (!again) yield* waiting(made);

        return made;
      }

      // A worker's token is a script's: only an agent's session hands one in
      if (caller.scope === "worker")
        return yield* new Unauthorized({
          message: "An agent's session hands in a pull request",
        });

      const item = yield* held.hold(
        yield* placed(yield* pull(input, input.pull)),
      );

      yield* waiting(item);

      return item;
    });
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
    const asking = yield* Asking;
    const sessions = yield* Sessions;
    const coordinators = yield* Coordinators;
    const infra = yield* Infra.Service;

    return Effect.fn("Held.handlers.answer")(function* (input, { headers }) {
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

      const {
        session,
        recordedBy: _recorded,
        decidedBy: _decided,
        device: _device,
        ...given
      } = input;

      if (caller.scope === "dashboard") {
        // An agent can make a dashboard sign-in, so the user's list, and a
        // request with no record to say it's off it, take only one the user
        // has said is theirs, as approving a pull request does
        if (yield* asking.theirs(input.held)) {
          const me = yield* infra.whoami();

          if (me.approves !== true)
            return yield* new Unauthorized({
              message: `This sign-in (“${me.name}”) can't answer a request that's yours alone, or one Upkeep has no matching record of: it isn't one you've made or said is yours, so an agent could have made it. ${me.claims === true ? "Say which sign-ins are yours, once, from here" : "From a sign-in that can, such as your phone's, make this one count"}`,
            });
        }

        // A lasting answer is the user's alone, so it takes a sign-in that
        // counts as theirs; so do an older card's, which OpenCode keeps, and
        // one for the rest of a script
        if (
          isLasting(input.choice) ||
          input.choice === scriptChoice ||
          replyFor(input.choice) === "always"
        ) {
          const me = yield* infra.whoami();

          if (me.approves !== true)
            return yield* new Unauthorized({
              message: `This sign-in (“${me.name}”) can't ${input.choice === scriptChoice ? "allow a tool for the rest of a script" : "save a lasting answer"}: it isn't one you've made or said is yours, so an agent could have made it. ${me.claims === true ? "Say which sign-ins are yours, once, from here" : "From a sign-in that can, such as your phone's, make this one count"}`,
            });
        }

        // Approving opens something in the user's name: not from a sign-in an
        // agent could have made
        if (input.choice === "approve") {
          const card = yield* held.detail({ held: input.held });

          if (card?.pull !== undefined) {
            const me = yield* infra.whoami();

            if (me.approves !== true)
              return yield* new Unauthorized({
                message: `This sign-in (“${me.name}”) can't approve a pull request: it isn't one you've made or said is yours, so an agent could have made it. ${me.claims === true ? "Say which sign-ins are yours, once, from here" : "From a sign-in that can, such as your phone's, make this one count"}`,
              });
          }
        }

        const device = (yield* infra.tokens()).find(
          (token) => token.id === caller.token,
        )?.name;

        return yield* held.answer({
          ...given,
          ...(device !== undefined && { device }),
        });
      }

      // A shell's or an agent's answer to a permission, whatever it says it is.
      // One carrying a pull request is refused by `held.answer`, with its link
      const asked = yield* held.get({ held: input.held });

      if (
        asked.kind === "permission" &&
        asked.state === "open" &&
        asked.permission?.pull !== true
      )
        yield* agentAnswer(
          sessions,
          coordinators,
          asked,
          input,
          caller.scope,
          headers,
        ).pipe(Effect.provideService(Asking, asking));

      // A shell that names a session is an agent's. The plugin's answer to a
      // permission or a wiki change is its own too; to anything else it
      // records what he said in chat
      let own = session !== undefined;

      if (caller.scope === "plugin") {
        const { kind } = yield* held.get({ held: input.held });

        own = kind === "permission" || kind === "wiki-change";

        if (own && session === undefined)
          return yield* new Unauthorized({
            message:
              "Name the session that answers: an agent's answer is shown as its own",
          });
      }

      if (session === undefined) return yield* held.answer(given);

      const by = yield* speaker(sessions, session);

      return yield* held.answer(
        own ? { ...given, decidedBy: by } : { ...given, recordedBy: by },
      );
    });
  }),
);

const withdraw = ServerRpcs.toLayerHandler(
  "held.withdraw",
  Effect.gen(function* () {
    const held = yield* Service;
    const sessions = yield* Sessions;
    const coordinators = yield* Coordinators;
    const dropped = yield* sayDropped;

    const refuse = (message: string) => new Unauthorized({ message });

    const closed = (item: Held) =>
      Effect.fail(
        item.state === "answered" && item.answer !== undefined
          ? new AlreadyAnswered({ held: item.id, answer: item.answer })
          : new HeldClosed({ held: item.id, state: item.state }),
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

      // A permission's prompt is in its session, so only the worker there takes
      // it back, once it's gone: answered there, or the session ended. Anyone
      // else would make a request still waiting look ended
      if (item.kind === "permission") {
        if (
          caller.scope !== "worker" ||
          input.reason !== undefined ||
          item.about.session === undefined
        )
          return yield* refuse(
            "Only the worker on its session's machine takes a permission back: answer it, or pass it on with held.escalate",
          );

        yield* onItsMachine(sessions, item.about.session, caller.machine);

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
      const session = yield* sessionOf(sessions, input.session);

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

      if (
        item.choices.length > 0 &&
        !(yield* isCurrent(sessions, coordinators, session))
      )
        return yield* refuse(
          "Only a coordinator pulls back an item with choices, from its current session; ask it to",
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

      yield* dropped({ held: input.held });

      return pulled;
    });
  }),
);

const detail = ServerRpcs.toLayerHandler(
  "held.detail",
  Effect.gen(function* () {
    const held = yield* Service;
    const addressOf = yield* threadUrl;

    return Effect.fn("Held.handlers.detail")(function* (input) {
      const kept = yield* held.detail(input);

      if (kept?.pull === undefined) return kept;

      const { about } = yield* held.get(input);

      const url =
        about.thread === undefined ? undefined : yield* addressOf(about.thread);

      return url === undefined ? kept : Struct.assign(kept, { threadUrl: url });
    });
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

// Only the machine that has the folder says how its pull request ended
const settlePull = ServerRpcs.toLayerHandler(
  "held.settlePull",
  Effect.gen(function* () {
    const held = yield* Service;
    const waiting = yield* announce;

    return Effect.fn("Held.handlers.settlePull")(function* (input) {
      yield* requireScope("worker");

      const kept = yield* held.detail({ held: input.held });

      // Another machine's card may name this one's: its blanks are filled from
      // here, with a number the server checks
      const outcome =
        input.step !== undefined ||
        input.done !== undefined ||
        input.again !== undefined;

      if (
        kept?.machine !== undefined &&
        (outcome || input.filled === undefined)
      )
        yield* requireMachine(kept.machine);

      const item = yield* held.settlePull(input);

      // Asked again, on a card of its own
      if (item.id !== input.held) yield* waiting(item);

      return item;
    });
  }),
);

const pullFills = ServerRpcs.toLayerHandler(
  "held.pullFills",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope("worker").pipe(Effect.andThen(held.pullFills(input)));
  }),
);

const asked = ServerRpcs.toLayerHandler(
  "held.asked",
  Effect.gen(function* () {
    const held = yield* Service;
    const sessions = yield* Sessions;
    const asking = yield* Asking;
    const coordinators = yield* Coordinators;
    const work = yield* Work;
    const repositories = yield* Repositories;
    const user = yield* UserGitHub;

    return Effect.fn("Held.handlers.asked")(function* (input) {
      const caller = yield* requireScope("worker");

      // Unknown for a session Upkeep doesn't own, which is recorded all the same
      const session = yield* sessions
        .get({ session: input.session })
        .pipe(
          Effect.catchTag("SessionNotFound", () => Effect.succeed(undefined)),
        );

      if (session !== undefined && session.machine !== caller.machine)
        return yield* new Unauthorized({
          message: `Session ${session.id} isn't on this worker's machine`,
        });

      if (caller.machine === undefined)
        return yield* new Unauthorized({
          message: "A worker token names its machine",
        });

      // A work gone since only means there's no answer for its repositories
      const owned =
        session?.owner.work === undefined
          ? undefined
          : yield* work.get({ work: session.owner.work }).pipe(
              Effect.map((found) => found.repos),
              Effect.catchCause(() => Effect.succeed(undefined)),
            );

      const trust = yield* trustOf(input, owned).pipe(
        Effect.provideService(Repositories, repositories),
        Effect.provideService(UserGitHub, user),
      );

      const kept = yield* held.asked({
        ...input,
        ...(owned !== undefined && { workRepos: owned }),
        ...trust,
        machine: caller.machine,
        ...(session !== undefined && {
          role: session.role,
          ...(session.owner.work !== undefined && { work: session.owner.work }),
          ...(session.owner.run !== undefined && { run: session.owner.run }),
        }),
      });

      // One already settled by a lasting answer needs no rule asking for
      if (kept.standing === undefined)
        yield* raiseOften(
          asking,
          coordinators,
          sessions,
          input.session,
          input.request,
        );

      return kept;
    }, stored);
  }),
);

const standing = ServerRpcs.toLayerHandler(
  "held.standing",
  Effect.gen(function* () {
    const held = yield* Service;

    return () =>
      requireScope("dashboard", "plugin", "cli").pipe(
        Effect.andThen(held.standing()),
        stored,
      );
  }),
);

const removeStanding = ServerRpcs.toLayerHandler(
  "held.removeStanding",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope("dashboard").pipe(
        Effect.andThen(held.removeStanding(input)),
        stored,
      );
  }),
);

const escalate = ServerRpcs.toLayerHandler(
  "held.escalate",
  Effect.gen(function* () {
    const held = yield* Service;
    const asking = yield* Asking;
    const sessions = yield* Sessions;
    const coordinators = yield* Coordinators;

    return Effect.fn("Held.handlers.escalate")(function* (input, { headers }) {
      const caller = yield* requireScope(...writers);

      if (input.session === undefined)
        return yield* new Unauthorized({
          message: "Name the session that passes it on",
        });

      const item = yield* held.get({ held: input.held });

      if (item.kind !== "permission")
        return yield* new InvalidAnswer({
          held: item.id,
          message: "Only a permission is passed on",
        });

      yield* byTool(caller.scope, headers);

      const by = yield* coordinatorOf(
        sessions,
        coordinators,
        item,
        input.session,
      );

      // Nothing changes for one that's answered, or the user already has
      if (item.state !== "open" || item.withCoordinator === undefined)
        return item;

      if (!(yield* asking.barred(item.id)))
        return yield* new InvalidAnswer({
          held: item.id,
          message:
            "Only what no coordinator can allow is passed on, so deny it instead with held.answer, saying in text what to do",
        });

      // Named as the card names a coordinator, not by its session's title
      const name = yield* sessions.get({ session: input.session }).pipe(
        Effect.flatMap((from) =>
          coordinators.get({ coordinator: from.owner.coordinator }),
        ),
        Effect.map((found) => found.name),
        Effect.orElseSucceed(() => by.name),
      );

      return (
        (yield* asking.passOn(
          item.id,
          `${name} passed it on: ${input.reason}`,
          by,
        )) ?? (yield* held.get({ held: item.id }))
      );
    }, stored);
  }),
);

const settled = ServerRpcs.toLayerHandler(
  "held.settled",
  Effect.gen(function* () {
    const held = yield* Service;
    const sessions = yield* Sessions;

    return Effect.fn("Held.handlers.settled")(function* (input) {
      const caller = yield* requireScope("worker");

      const session = yield* sessions
        .get({ session: input.session })
        .pipe(
          Effect.catchTag("SessionNotFound", () => Effect.succeed(undefined)),
        );

      if (session !== undefined && session.machine !== caller.machine)
        return yield* new Unauthorized({
          message: `Session ${session.id} isn't on this worker's machine`,
        });

      // Only the session says who ended it
      const { sessionEnded: _given, ...told } = input;

      yield* held.settled({
        ...told,
        ...(session?.state === "ended" &&
          session.ended !== undefined && { sessionEnded: session.ended }),
      });
    }, stored);
  }),
);

const records = ServerRpcs.toLayerHandler(
  "held.records",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope("dashboard", ...writers).pipe(
        Effect.andThen(held.records(input)),
        stored,
      );
  }),
);

/** Nothing is left running in a session that ended, so its scripts' answers go. */
const ending = Layer.effectDiscard(
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const asking = yield* Asking;

    yield* sessions.changes().pipe(
      Stream.runForEach((session) =>
        session.ended === undefined
          ? Effect.void
          : asking.endScripts(session.id),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
);

export const layer = Layer.mergeAll(
  ending,
  asked,
  standing,
  removeStanding,
  escalate,
  settled,
  records,
  hold,
  settlePull,
  pullFills,
  get,
  list,
  answer,
  withdraw,
  detail,
  inboxPayload,
  markSent,
  changes,
);
