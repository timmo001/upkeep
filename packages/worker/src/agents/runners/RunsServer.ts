/**
 * A second OpenCode server for the agents that automations' runs start, named
 * by `runners.runsServer`. Each server has its own database, so a session is
 * on whichever one knows it. A server that can't be asked may be the one that
 * has it, so only both saying no means it's gone: a run called gone would be
 * started again.
 */
import { OpenCode, type SessionError } from "@upkeep/opencode-client/Client";
import { OpenCodeUnavailable } from "@upkeep/opencode-client/Errors";
import * as Registration from "@upkeep/opencode-client/Registration";
import {
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";

import { RunId, type Json } from "@upkeep/api/ids";

import { covering } from "../run/RunSettings.ts";
import { isMachineCare } from "./care.ts";
import { onRuns } from "./meta.ts";

/** The runs server, for what needs it beside a call about one session. */
export const RunsServer = Context.Reference<{
  readonly configured: boolean;
  /** Fails while it doesn't answer. */
  readonly ready: Effect.Effect<void, OpenCodeUnavailable>;
  /** Its sessions, which the user's server doesn't list. */
  readonly list: OpenCode["Service"]["list"];
  /** Its busy ones, failing while it can't be asked. */
  readonly active: OpenCode["Service"]["active"];
  /** Whether it may have the session: it does, or it can't be asked. */
  readonly mayHave: (session: string) => Effect.Effect<boolean>;
}>("@upkeep/worker/agents/runners/RunsServer", {
  defaultValue: () => ({
    configured: false,
    ready: Effect.void,
    list: () => Effect.succeed([]),
    active: () => Effect.succeed([]),
    mayHave: () => Effect.succeed(false),
  }),
});

const RunMarking = Schema.Struct({
  upkeep: Schema.Struct({
    run: RunId,
    machineCare: Schema.optionalKey(Schema.Boolean),
  }),
});

const runMarking = Schema.decodeUnknownOption(RunMarking);

/** Whether a new session is a run's agent, other than machine care's. */
const movesToRuns = (metadata: Json) =>
  Option.exists(
    runMarking(metadata),
    ({ upkeep }) => upkeep.machineCare !== true && !isMachineCare(upkeep.run),
  );

const clientOf = (registration: string) =>
  Layer.build(
    OpenCode.layerReading(
      Registration.readFrom(
        registration,
        "OpenCode's runs server isn't running here",
      ),
    ),
  ).pipe(Effect.map(Context.get(OpenCode)));

export const layerRunsServer = (registration: string) =>
  Layer.effect(
    RunsServer,
    Effect.gen(function* () {
      const runs = yield* clientOf(registration);

      return {
        configured: true,
        ready: runs.active().pipe(
          Effect.asVoid,
          Effect.catchTag("OpenCodeRejected", (error) =>
            Effect.fail(new OpenCodeUnavailable({ message: error.message })),
          ),
        ),
        list: runs.list,
        active: runs.active,
        mayHave: (session) =>
          runs.get(session).pipe(
            Effect.as(true),
            Effect.catchTags({
              SessionGone: () => Effect.succeed(false),
              OpenCodeUnavailable: () => Effect.succeed(true),
              OpenCodeRejected: () => Effect.succeed(true),
            }),
          ),
      };
    }),
  );

/**
 * The routed client with every run's folder covered, as `RunSettings.layer` is
 * over the user's server alone. `fresh`, or the two would share whichever of
 * them was built first.
 */
export const layerCovered = (registration: string) =>
  Layer.fresh(covering).pipe(
    Layer.provide(
      layerClient(registration).pipe(Layer.provide(OpenCode.layer)),
    ),
  );

/**
 * The user's server's client, with each call about a session sent to the server
 * that has it, and a run's agent started on the runs server.
 */
export const layerClient = (registration: string) =>
  Layer.effect(
    OpenCode,
    Effect.gen(function* () {
      const user = yield* OpenCode;
      const runs = yield* clientOf(registration);
      // Only where a session was found: it never changes server, so a server
      // that's restarting isn't asked about the other's
      const found = new Map<string, OpenCode["Service"]>();

      const serverOf = (
        session: string,
      ): Effect.Effect<OpenCode["Service"], SessionError> =>
        Effect.suspend(() => {
          const known = found.get(session);

          if (known !== undefined) return Effect.succeed(known);

          const ask = (server: OpenCode["Service"]) =>
            server.get(session).pipe(
              Effect.map(() => {
                found.set(session, server);

                return server;
              }),
            );

          return ask(user).pipe(
            Effect.catch((mine) =>
              ask(runs).pipe(
                // Unless the user's server said it has none, its own failure
                // stands: the session may still be there
                Effect.mapError((theirs) =>
                  Predicate.isTagged(mine, "SessionGone") ? theirs : mine,
                ),
              ),
            ),
          );
        });

      const at = <A, E>(
        session: string,
        call: (server: OpenCode["Service"]) => Effect.Effect<A, E>,
      ) => serverOf(session).pipe(Effect.flatMap(call));

      return OpenCode.of({
        ...user,
        create: (input) =>
          movesToRuns(input.metadata)
            ? runs
                .create({ ...input, metadata: onRuns(input.metadata) })
                .pipe(
                  Effect.tap((info) =>
                    Effect.sync(() => found.set(info.id, runs)),
                  ),
                )
            : user.create(input),
        // Both servers', for whoever asks which sessions are busy; a runs
        // server that's away leaves the user's sessions as they are
        active: () =>
          Effect.all(
            [
              user.active(),
              runs
                .active()
                .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
            ],
            { concurrency: 2 },
          ).pipe(Effect.map((both) => both.flat())),
        get: (session) => at(session, (server) => server.get(session)),
        prompt: (session, ...rest) =>
          at(session, (server) => server.prompt(session, ...rest)),
        command: (session, input) =>
          at(session, (server) => server.command(session, input)),
        inbox: (session) => at(session, (server) => server.inbox(session)),
        wait: (session) => at(session, (server) => server.wait(session)),
        messages: (session, input) =>
          at(session, (server) => server.messages(session, input)),
        message: (session, message) =>
          at(session, (server) => server.message(session, message)),
        lastAssistantText: (session) =>
          at(session, (server) => server.lastAssistantText(session)),
        permissions: (session) =>
          at(session, (server) => server.permissions(session)),
        forms: (session) => at(session, (server) => server.forms(session)),
        replyPermission: (session, permission, reply) =>
          at(session, (server) =>
            server.replyPermission(session, permission, reply),
          ),
        contextPct: (session) =>
          at(session, (server) => server.contextPct(session)),
        interrupt: (session) =>
          at(session, (server) => server.interrupt(session)),
        update: (session, input) =>
          at(session, (server) =>
            server.update(session, {
              ...input,
              // Metadata is replaced whole, and the mark must outlast it
              ...(server === runs &&
                input.metadata !== undefined && {
                  metadata: onRuns(input.metadata),
                }),
            }),
          ),
        compact: (session) => at(session, (server) => server.compact(session)),
        children: (session) =>
          at(session, (server) => server.children(session)).pipe(
            Effect.catchTag("SessionGone", () => Effect.succeed([])),
          ),
        exportSession: (session) =>
          at(session, (server) => server.exportSession(session)),
        handoff: (session, text, resume) =>
          at(session, (server) => server.handoff(session, text, resume)),
        notice: (session, text, resume) =>
          at(session, (server) => server.notice(session, text, resume)),
        remove: (session) => at(session, (server) => server.remove(session)),
        setModel: (session, model) =>
          at(session, (server) => server.setModel(session, model)),
        events: (session, types) =>
          session === undefined
            ? user.events(session, types)
            : Stream.unwrap(
                serverOf(session).pipe(
                  Effect.catchTag("SessionGone", () => Effect.succeed(user)),
                  Effect.map((server) => server.events(session, types)),
                ),
              ),
      });
    }),
  );
