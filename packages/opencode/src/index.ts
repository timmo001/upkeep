/**
 * The upkeep OpenCode plugin: Upkeep's agent tools (`upkeep_<service>_<op>`,
 * read from `upkeep ops --json` at load), the session link when OpenCode
 * starts a session, and the coordinator's brief rebuilt after a compaction.
 * It calls the `upkeep` binary for everything, so it imports nothing of
 * Upkeep's and stays on the `effect` OpenCode pins.
 *
 * A binary on another protocol, or none, gets no tools, no session calls and a
 * notice in every session, so the mismatch is seen rather than guessed at. A
 * `LinkFailed` reaches the session as a notice on its first step; nothing
 * falls back to a coordinator.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- the manifest and the host's events are JSON the plugin reads at its edge, with no shared types */
import { Plugin } from "@opencode/plugin/effect";
import { Effect, Result, Schema, Stream } from "effect";
import { hostname } from "node:os";
import { make } from "./sessions";
import { call, loadManifest, usable } from "./upkeep";

export default Plugin.define({
  id: "upkeep",
  effect: (context) =>
    Effect.gen(function* () {
      const loaded = yield* loadManifest.pipe(Effect.result);
      const ready = usable(loaded);

      // Notices for every session's first step: a missing binary, a mismatch
      const everywhere: Array<string> = [];

      if (Result.isFailure(ready)) {
        yield* Effect.logWarning(`upkeep: ${ready.failure}`);
        everywhere.push(ready.failure);
      } else {
        yield* context.tool.transform((draft) => {
          for (const tool of ready.success.tools)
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

      const sessions = make(call, {
        machine: process.env.UPKEEP_MACHINE ?? hostname(),
        runner: process.env.HERDR_ENV === "1" ? "herdr" : "headless",
      });

      // Without a binary that speaks this protocol, a session event has nothing to call
      if (Result.isSuccess(ready))
        yield* context.event
          .subscribe({ types: ["session.created", "session.compaction.ended"] })
          .pipe(
            Stream.runForEach((event) =>
              event.type === "session.created"
                ? sessions.onCreated({
                    sessionID: event.data.sessionID,
                    directory: event.data.location.directory,
                    parentID: event.data.parentID,
                    title: event.data.title,
                    metadata: event.data.metadata,
                  })
                : sessions.onCompacted(event.data.sessionID),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("upkeep: the session events stopped", cause),
            ),
            Effect.forkScoped,
          );

      yield* context.session.hook("experimental.step", (step) =>
        Effect.gen(function* () {
          // A link or a brief still under way for this session lands in this step
          yield* sessions.settled(step.sessionID);

          const notices = [
            ...(step.first ? everywhere : []),
            ...sessions.drain(step.sessionID),
          ];

          for (const text of notices)
            step.messages.push({ text, description: "Upkeep" });
        }),
      );
    }),
});
