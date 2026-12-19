/**
 * The upkeep OpenCode plugin: Upkeep's agent tools (`upkeep_<service>_<op>`,
 * read from `upkeep ops --json` at load), the session link when OpenCode
 * starts a session, and the coordinator's brief rebuilt after a compaction.
 * It calls the `upkeep` binary for everything, so it imports nothing of
 * Upkeep's and stays on the `effect` OpenCode pins.
 *
 * A binary on another protocol gets no tools and a notice in every session,
 * so the mismatch is seen rather than guessed at. A `LinkFailed` reaches the
 * session as a notice on its first step; nothing falls back to a coordinator.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- the manifest and the host's events are JSON the plugin reads at its edge, with no shared types */
import { Plugin } from "@opencode/plugin/effect";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { hostname } from "node:os";
import { briefMessage, coordinatorSession, linkInput } from "./link";
import { call, loadManifest, mismatch } from "./upkeep";

/** What the server answers a link with, as much as the plugin reads of it. */
const Linked = Schema.Struct({
  role: Schema.String,
  owner: Schema.Struct({ coordinator: Schema.String }),
});

const decodeLinked = Schema.decodeUnknownOption(Linked);

export default Plugin.define({
  id: "upkeep",
  effect: (context) =>
    Effect.gen(function* () {
      const loaded = yield* loadManifest.pipe(Effect.result);

      // Notices for a session's next step: a failed link, a brief, a mismatch
      const pending = new Map<string, Array<string>>();
      const everywhere: Array<string> = [];

      const notify = (sessionID: string, text: string) => {
        pending.set(sessionID, [...(pending.get(sessionID) ?? []), text]);
      };

      if (Result.isFailure(loaded)) {
        yield* Effect.logWarning(
          `upkeep: no agent tools: ${loaded.failure.message}`,
        );

        everywhere.push(
          `Upkeep's tools aren't available in this session: ${loaded.failure.message}`,
        );
      } else {
        const manifest = loaded.success;
        const wrong = mismatch(manifest);

        if (Option.isSome(wrong)) {
          yield* Effect.logError(`upkeep: ${wrong.value}`);
          everywhere.push(`Upkeep's tools are off: ${wrong.value}`);
        } else {
          yield* context.tool.transform((draft) => {
            for (const tool of manifest.tools)
              draft.add({
                name: tool.name,
                description: tool.description,
                input: tool.input,
                output: Schema.Unknown,
                execute: (input: unknown) =>
                  call(
                    tool.service,
                    tool.op,
                    tool.empty
                      ? null
                      : {
                          ...(typeof input === "object" && input !== null
                            ? input
                            : {}),
                          ...tool.fixed,
                        },
                  ).pipe(Effect.map((output) => ({ output }))),
              });
          });
        }
      }

      const where = {
        machine: process.env.UPKEEP_MACHINE ?? hostname(),
        runner: process.env.HERDR_ENV === "1" ? "herdr" : "headless",
      } as const;

      // The coordinator's sessions, by the coordinator they were linked to
      const coordinators = new Map<string, string>();

      const onCreated = (created: Parameters<typeof linkInput>[0]) =>
        Effect.gen(function* () {
          const result = yield* call(
            "sessions",
            "link",
            linkInput(created, where),
          ).pipe(Effect.result);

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

          if (Option.isSome(linked) && linked.value.role === "coordinator")
            coordinators.set(created.sessionID, linked.value.owner.coordinator);
          else
            Option.map(coordinatorSession(created), (coordinator) =>
              coordinators.set(created.sessionID, coordinator),
            );
        });

      const onCompacted = (sessionID: string) =>
        Effect.gen(function* () {
          const coordinator = coordinators.get(sessionID);

          // Worker sessions get no brief
          if (coordinator === undefined) return;

          const brief = yield* call("coordinators", "brief", {
            coordinator,
          }).pipe(Effect.result);

          notify(
            sessionID,
            Result.isSuccess(brief)
              ? briefMessage(brief.success)
              : `Upkeep couldn't rebuild your brief after the compaction: ${brief.failure.message}`,
          );
        });

      yield* context.event
        .subscribe({ types: ["session.created", "session.compaction.ended"] })
        .pipe(
          Stream.runForEach((event) =>
            event.type === "session.created"
              ? onCreated({
                  sessionID: event.data.sessionID,
                  directory: event.data.location.directory,
                  parentID: event.data.parentID,
                  title: event.data.title,
                  metadata: event.data.metadata,
                })
              : onCompacted(event.data.sessionID),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("upkeep: the session events stopped", cause),
          ),
          Effect.forkScoped,
        );

      yield* context.session.hook("experimental.step", (step) =>
        Effect.sync(() => {
          const notices = [
            ...(step.first ? everywhere : []),
            ...(pending.get(step.sessionID) ?? []),
          ];

          pending.delete(step.sessionID);

          for (const text of notices)
            step.messages.push({ text, description: "Upkeep" });
        }),
      );
    }),
});
