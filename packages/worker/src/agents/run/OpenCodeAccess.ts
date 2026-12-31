/**
 * What AgentRun and Ask use of the machine's OpenCode service: make a session,
 * prompt it, wait until it's idle, say whether it or a subagent under it
 * is asking for a permission, read its last answer, interrupt it,
 * archive it, and say whether the service answers at all. It's
 * `@upkeep/opencode-client`'s `OpenCode` (W2) narrowed to what an agent run
 * needs, with its three failures as one `OpenCodeProblem`; `layer` is that
 * narrowing over the real client, and the agent code's tests script it.
 */
import type { Json, RunId, SessionId } from "@upkeep/api/ids";
import { SessionId as SessionIdSchema } from "@upkeep/api/ids";
import { OpenCode } from "@upkeep/opencode-client/Client";
import type {
  OpenCodeRejected,
  OpenCodeUnavailable,
  SessionGone,
} from "@upkeep/opencode-client/Errors";
import { Context, Effect, Layer, Match, Schema } from "effect";
import * as LoadedFolders from "../LoadedFolders.ts";
import { isMachineCare } from "../runners/care.ts";
import { RunsServer } from "../runners/RunsServer.ts";

/** `unavailable`: no service or no answer. `gone`: the session isn't there. `rejected`: the service refused. */
export class OpenCodeProblem extends Schema.TaggedError<OpenCodeProblem>()(
  "OpenCodeProblem",
  {
    kind: Schema.Literals(["unavailable", "gone", "rejected"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface NewSession {
  readonly title: string;
  readonly directory: string;
  readonly model: { readonly providerID: string; readonly modelID: string };
  readonly variant?: string;
  readonly metadata: Json;
  readonly permission?: Json;
}

export interface Interface {
  readonly create: (
    input: NewSession,
  ) => Effect.Effect<{ readonly id: SessionId }, OpenCodeProblem>;
  /** Returns when queued, not when the turn ends. */
  readonly prompt: (
    session: SessionId,
    text: string,
  ) => Effect.Effect<void, OpenCodeProblem>;
  /** Until the session is idle. */
  readonly wait: (session: SessionId) => Effect.Effect<void, OpenCodeProblem>;
  /** Whether a permission is open on the session, or a subagent under it, waiting to be answered. */
  readonly asking: (
    session: SessionId,
  ) => Effect.Effect<boolean, OpenCodeProblem>;
  /** The text parts of the newest assistant message, joined with newlines, or "". */
  readonly lastAssistantText: (
    session: SessionId,
  ) => Effect.Effect<string, OpenCodeProblem>;
  /** The newest turn's reply, or its end when it failed with none: its id, and what failed it when it did. One someone stopped didn't. */
  readonly lastTurn: (
    session: SessionId,
  ) => Effect.Effect<
    { readonly id?: string; readonly failed?: string },
    OpenCodeProblem
  >;
  readonly interrupt: (
    session: SessionId,
  ) => Effect.Effect<void, OpenCodeProblem>;
  readonly archive: (
    session: SessionId,
  ) => Effect.Effect<void, OpenCodeProblem>;
  /** Whether the service's registration is readable and it answers. */
  readonly available: () => Effect.Effect<boolean>;
}

/**
 * The run `available` is asked for, with its session once it has one. Without
 * it, every server has to answer.
 */
export const Waiting = Context.Reference<
  { readonly run: RunId; readonly session?: SessionId | undefined } | undefined
>("@upkeep/worker/agents/run/Waiting", { defaultValue: () => undefined });

export class OpenCodeAccess extends Context.Service<
  OpenCodeAccess,
  Interface
>()("@upkeep/worker/agents/run/OpenCodeAccess") {}

const decodeSession = Schema.decodeUnknownEffect(SessionIdSchema);

const problemOf = (
  error: OpenCodeUnavailable | OpenCodeRejected | SessionGone,
): OpenCodeProblem =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      OpenCodeUnavailable: (cause) =>
        new OpenCodeProblem({
          kind: "unavailable",
          message: cause.message,
          cause,
        }),
      OpenCodeRejected: (cause) =>
        new OpenCodeProblem({
          kind: "rejected",
          message: cause.message,
          cause,
        }),
      SessionGone: (cause) =>
        new OpenCodeProblem({
          kind: "gone",
          message: `OpenCode has no session ${cause.session}`,
          cause,
        }),
    }),
  );

/** The port over this machine's real OpenCode client. */
export const layer = Layer.effect(
  OpenCodeAccess,
  Effect.gen(function* () {
    const oc = yield* OpenCode;
    const runsServer = yield* RunsServer;
    const scope = yield* Effect.scope;

    return OpenCodeAccess.of({
      create: (input) =>
        oc.create(input).pipe(
          Effect.mapError(problemOf),
          Effect.flatMap((info) =>
            decodeSession(info.id).pipe(
              Effect.mapError(
                (cause) =>
                  new OpenCodeProblem({
                    kind: "rejected",
                    message: `OpenCode made a session with an id Upkeep can't use: ${info.id}`,
                    cause,
                  }),
              ),
            ),
          ),
          Effect.map((id) => ({ id })),
        ),
      prompt: (session, text) =>
        oc.prompt(session, text).pipe(Effect.mapError(problemOf)),
      wait: (session) => oc.wait(session).pipe(Effect.mapError(problemOf)),
      // OpenCode lists a subagent's permission on the subagent, never on its
      // parent
      asking: (session) =>
        Effect.gen(function* () {
          // A set is read to its end with what's added on the way, each once
          const tree = new Set<string>([session]);
          const archived = new Set<string>();

          for (const id of tree) {
            if (!archived.has(id) && (yield* oc.permissions(id)).length > 0)
              return true;

            for (const child of yield* oc.children(id)) {
              tree.add(child.id);

              if (child.time.archived !== undefined) archived.add(child.id);
            }
          }

          return false;
        }).pipe(Effect.mapError(problemOf)),
      lastAssistantText: (session) =>
        oc.lastAssistantText(session).pipe(Effect.mapError(problemOf)),
      lastTurn: (session) =>
        oc.messages(session, { order: "desc", limit: 20 }).pipe(
          Effect.map((page) => {
            // A turn's end is an `idle` message. One that failed before any
            // reply has the error there and nowhere else
            const [last, before] = page.messages.filter(
              (message) =>
                message.type === "assistant" || message.type === "idle",
            );

            const unanswered =
              last?.type === "idle" &&
              last.error !== undefined &&
              last.error.type !== "aborted" &&
              (before?.type !== "assistant" || before.error === undefined);

            const newest = unanswered
              ? last
              : page.messages.find((message) => message.type === "assistant");

            return {
              ...(newest !== undefined && { id: newest.id }),
              ...(newest?.error !== undefined &&
                newest.error.type !== "aborted" && {
                  failed: newest.error.message,
                }),
            };
          }),
          Effect.mapError(problemOf),
        ),
      interrupt: (session) =>
        oc.interrupt(session).pipe(Effect.mapError(problemOf)),
      archive: (session) =>
        oc.update(session, { archived: true }).pipe(
          Effect.mapError(problemOf),
          // Behind the answer, so ending never waits on it
          Effect.tap(() =>
            Effect.forkIn(LoadedFolders.afterSession(oc, session), scope),
          ),
        ),
      // Outages waits on this. A session needs only the server it's on; a
      // start looks for its key on both, though machine care's only on the
      // user's
      available: () =>
        Effect.gen(function* () {
          const waiting = yield* Waiting;

          if (runsServer.configured && waiting?.session !== undefined) {
            yield* oc
              .get(waiting.session)
              .pipe(Effect.catchTag("SessionGone", () => Effect.void));
          } else {
            yield* oc.active();

            if (!isMachineCare(waiting?.run)) yield* runsServer.ready;
          }

          return true;
        }).pipe(Effect.orElseSucceed(() => false)),
    });
  }),
);
