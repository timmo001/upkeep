/**
 * What the plugin does with OpenCode's session events, kept apart from the
 * host so it can be tested with a stand-in for the binary: link a session
 * that is new to Upkeep, find the coordinator of one that was running before
 * this process, rebuild a coordinator's brief after a compaction, and hold the
 * notices each session gets on its next step until work still under way for it
 * has finished.
 */
/* oxlint-disable anti-slop/no-object-parameters -- tool input reaches the binary as JSON, so a call takes any object */
import { Deferred, Effect, Option, Result, Schema } from "effect";
import {
  briefMessage,
  type Created,
  coordinatorSession,
  fromHomeAssistant,
  type LinkInput,
  linkInput,
  placedByFolder,
  startedByUpkeep,
  type Where,
} from "./link";
import { originRepo } from "./repo";

/** One call of the binary, as `upkeep <service> <op> --json -` with the input on standard input. */
export type Call = (
  service: string,
  op: string,
  input: object | null,
) => Effect.Effect<unknown, { readonly message: string }>;

/** What the server answers a link or a get with, as much as the plugin reads of it. */
const Linked = Schema.Struct({
  role: Schema.String,
  owner: Schema.Struct({ coordinator: Schema.String }),
});

const decodeLinked = Schema.decodeUnknownOption(Linked);

export const make = <ID extends string = string>(
  call: Call,
  where: Where,
  own: Effect.Effect<boolean>,
  here: (sessionID: ID) => Effect.Effect<boolean>,
  repoOf = originRepo,
  wasNamed: (created: Created) => boolean = () => false,
) => {
  // The coordinator's sessions, by the coordinator they belong to
  const coordinators = new Map<string, string>();
  const pending = new Map<string, Array<string>>();
  const inflight = new Map<string, Array<Deferred.Deferred<void>>>();
  const children = new Set<string>();

  const notify = (sessionID: string, text: string) => {
    pending.set(sessionID, [...(pending.get(sessionID) ?? []), text]);
  };

  const track = (sessionID: string, work: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();

      inflight.set(sessionID, [...(inflight.get(sessionID) ?? []), done]);

      yield* work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const rest = (inflight.get(sessionID) ?? []).filter(
              (each) => each !== done,
            );

            if (rest.length === 0) inflight.delete(sessionID);
            else inflight.set(sessionID, rest);
          }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        ),
      );
    });

  const remember = (created: Created) => {
    const coordinator = Option.getOrUndefined(coordinatorSession(created));

    if (coordinator !== undefined)
      coordinators.set(created.sessionID, coordinator);
  };

  const link = (created: Created) =>
    Effect.gen(function* () {
      // The worker registered a session it started, with its run
      if (startedByUpkeep(created)) {
        remember(created);

        return;
      }

      if (fromHomeAssistant(created)) return;

      if (!(yield* own)) {
        yield* Effect.logWarning(
          `upkeep: not linking ${created.sessionID}: this process (pid ${process.pid}) isn't this machine's OpenCode service, as opencode/service.json under XDG_STATE_HOME names another pid or can't be read`,
        );

        return;
      }

      const input: LinkInput = {
        ...linkInput(created, where),
        ...(wasNamed(created) && { named: true }),
      };

      const repo = placedByFolder(input)
        ? yield* repoOf(input.directory)
        : undefined;

      const send = (sent: object) =>
        call("sessions", "link", sent).pipe(Effect.result);

      let sent: LinkInput = repo === undefined ? input : { ...input, repo };
      let result = yield* send(sent);

      // An installed binary older than a field refuses the whole link, and the
      // plugin's checkout can be ahead of it
      while (Result.isFailure(result)) {
        const { message } = result.failure;

        const refused = (["repo", "profile", "named"] as const).find(
          (field) =>
            sent[field] !== undefined &&
            message.includes(`takes no field "${field}"`),
        );

        if (refused === undefined) break;

        const { [refused]: _, ...rest } = sent;

        sent = rest;
        result = yield* send(sent);
      }

      if (Result.isFailure(result)) {
        yield* Effect.logWarning(
          `upkeep: couldn't link ${created.sessionID}: ${result.failure.message}`,
        );

        notify(
          created.sessionID,
          `Upkeep couldn't link this session, so it has no owner: ${result.failure.message}`,
        );

        return;
      }

      const linked = decodeLinked(result.success);

      // The server's answer wins; the metadata is only for an answer that can't be read
      if (Option.isSome(linked)) {
        if (linked.value.role === "coordinator")
          coordinators.set(created.sessionID, linked.value.owner.coordinator);

        return;
      }

      remember(created);
    });

  /** The coordinator of a session this process didn't see created, from the server. */
  const lookUp = (sessionID: string) =>
    Effect.gen(function* () {
      const found = yield* call("sessions", "get", {
        session: sessionID,
      }).pipe(Effect.result);

      if (Result.isFailure(found)) {
        yield* Effect.logWarning(
          `upkeep: couldn't look up ${sessionID}: ${found.failure.message}`,
        );

        return undefined;
      }

      const linked = decodeLinked(found.success);

      if (Option.isNone(linked) || linked.value.role !== "coordinator")
        return undefined;

      coordinators.set(sessionID, linked.value.owner.coordinator);

      return linked.value.owner.coordinator;
    });

  const rebuild = (sessionID: ID) =>
    Effect.gen(function* () {
      // Every open folder has its own copy of this plugin, and each hears every
      // session's events. Only the session's own copy runs its next step.
      if (!(yield* here(sessionID))) return;

      const coordinator =
        coordinators.get(sessionID) ?? (yield* lookUp(sessionID));

      // Worker sessions get no brief
      if (coordinator === undefined) return;

      const brief = yield* call("coordinators", "brief", { coordinator }).pipe(
        Effect.result,
      );

      notify(
        sessionID,
        Result.isSuccess(brief)
          ? briefMessage(brief.success)
          : `Upkeep couldn't rebuild your brief after the compaction: ${brief.failure.message}`,
      );
    });

  return {
    onCreated: (created: Created) => {
      if (created.parentID !== undefined) children.add(created.sessionID);

      return track(created.sessionID, link(created));
    },
    onCompacted: (sessionID: ID) => track(sessionID, rebuild(sessionID)),
    /** Waits for the work still under way for a session, so its notices are all in. */
    settled: (sessionID: string) => {
      const done = Effect.forEach(
        inflight.get(sessionID) ?? [],
        (done) => Deferred.await(done),
        { discard: true },
      );

      // A subagent isn't held up by an Upkeep that doesn't answer: its link
      // carries on, and a notice it leaves goes with a later step
      return children.has(sessionID)
        ? done.pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid)
        : done;
    },
    /** The session's notices so far, which it then no longer has pending. */
    drain: (sessionID: string) => {
      const notices = pending.get(sessionID) ?? [];

      pending.delete(sessionID);

      return notices;
    },
  };
};
