/**
 * The upkeep OpenCode plugin: Upkeep's agent tools (`upkeep_<service>_<op>`,
 * read from `upkeep ops --json` at load), the session link when the machine's
 * own OpenCode starts a session (`service.ts`), the coordinator's brief rebuilt
 * after a compaction, and for the Inbox: where a session is at the end of each
 * thread it starts (`inbox.ts`), and a review link's public twin beside it
 * (`reviews.ts`). An Inbox reply to a coordinator's replaced session is passed
 * on to its current one (`replies.ts`). On a machine cut off from the server
 * it holds back the sessions that could be handed over (`cutoff.ts`).
 * It calls the `upkeep` binary for everything, so it imports nothing of
 * Upkeep's and stays on the `effect` OpenCode pins.
 *
 * A binary on another protocol, or none, gets no tools, no session calls and a
 * notice in every session, so the mismatch is seen rather than guessed at. A
 * plugin with no plugin token gets a notice in every session too, as its calls
 * fall back to the machine's worker pairing. A
 * `LinkFailed` reaches the session as a notice on its first step; nothing
 * falls back to a coordinator.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- the manifest and the host's events are JSON the plugin reads at its edge, with no shared types */
import { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Effect, Option, Result, Schema, Stream } from "effect";
// oxlint-disable-next-line timmo-effect/prefer-platform-services -- the plugin carries no platform layer, so it reads with plain Node
import { realpath } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import * as Cutoff from "./cutoff";
import * as Inbox from "./inbox";
import * as Login from "./login";
import * as Replies from "./replies";
import * as Reviews from "./reviews";
import { isOwnService } from "./service";
import { make } from "./sessions";
import * as Subagents from "./subagents";
import { missingNotice, pluginToken } from "./token";
import { call, callTool, inputOf, loadManifest, usable } from "./upkeep";

/** Tool input as JSON, read for the Inbox calls it adds to. */
const decodeInput = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

/** A tool result's content with a note for the agent added at the end. */
const withNote = (content: Tool.Result["content"], note: string) =>
  Array.isArray(content)
    ? [...content, { type: "text" as const, text: note }]
    : Schema.is(Schema.String)(content)
      ? `${content}\n\n${note}`
      : note;

export default Plugin.define({
  id: "upkeep",
  effect: (context) =>
    Effect.gen(function* () {
      // First, so it holds back a cut-off machine's session before anything else
      const hold = yield* Cutoff.make<Session.ID>({
        parentOf: (sessionID) =>
          context.session
            .get({ sessionID })
            .pipe(Effect.map((session) => session.parentID)),
        interrupt: (sessionID) => context.session.interrupt({ sessionID }),
        ended: context.event
          .subscribe({
            types: [
              "session.execution.succeeded",
              "session.execution.failed",
              "session.execution.interrupted",
            ],
          })
          .pipe(Stream.map((event) => event.data.sessionID)),
      });

      yield* context.session.hook("experimental.step", (step) =>
        hold(step.sessionID),
      );
      yield* context.tool.hook("execute.before", (event) =>
        hold(event.sessionID),
      );

      // A run's shell gets no GitHub login, and a run uses only what's listed,
      // whatever else here fails to load
      const login = Login.make<Session.ID, unknown>(
        {
          get: (sessionID) => context.session.get({ sessionID }),
          allow: (sessionID, permissions) =>
            context.session.update({ sessionID, permissions }),
        },
        `${process.env.XDG_CACHE_HOME ?? `${homedir()}/.cache`}/upkeep/no-github-login`,
      );

      yield* context.tool.hook("execute.before", (event) =>
        login.beforeTool(event),
      );
      yield* context.tool.hook("execute.before", (event) =>
        login.onlyListed(event),
      );
      yield* context.permission.hook("evaluate", (event) => login.judge(event));
      yield* context.session.hook("prompt", (event) =>
        login.onPrompt(event.sessionID),
      );

      const loaded = yield* loadManifest.pipe(Effect.result);
      const ready = usable(loaded);
      const named = Subagents.namedCalls();

      // A role's subagent starts on the role's list; without the binary, on its agent's model
      if (Result.isSuccess(ready)) {
        const roleModel = Subagents.make(
          call,
          context.model.list().pipe(Effect.map((found) => found.data)),
          named,
        );

        yield* context.tool.hook("execute.before", roleModel);
      }

      // Notices for every session's first step: a missing binary, a mismatch,
      // no plugin token
      const everywhere: Array<string> = [];

      if ((yield* Effect.promise(() => pluginToken())) === undefined) {
        yield* Effect.logWarning(`upkeep: ${missingNotice}`);
        everywhere.push(missingNotice);
      }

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
              execute: (input: unknown, toolContext: Tool.Context) =>
                callTool(
                  tool.service,
                  tool.op,
                  inputOf(tool, input, toolContext.sessionID),
                ).pipe(Effect.map((output) => ({ output }))),
            });
        });
      }

      // A folder however it's spelled: through a link, or with a trailing slash
      const folder = (path: string) => Effect.tryPromise(() => realpath(path));

      const sessions = make<Session.ID>(
        call,
        {
          machine: process.env.UPKEEP_MACHINE ?? hostname(),
          runner: process.env.HERDR_ENV === "1" ? "herdr" : "headless",
        },
        Effect.promise(() => isOwnService()),
        // Whether the session is in this copy's folder now
        (sessionID) =>
          context.session.get({ sessionID }).pipe(
            Effect.flatMap((session) =>
              Effect.all([
                folder(session.location.directory),
                folder(context.location.directory),
              ]),
            ),
            Effect.map(([theirs, ours]) => theirs === ours),
            // Two briefs are better than none
            Effect.catchCause(() => Effect.succeed(true)),
          ),
        undefined,
        named.take,
      );

      const replies = Replies.make(call);

      // Without a binary that speaks this protocol, a session event has nothing to call
      if (Result.isSuccess(ready))
        yield* context.event
          .subscribe({
            types: [
              "session.created",
              "session.compaction.ended",
              "session.inbox.enqueued",
            ],
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type === "session.inbox.enqueued") {
                  const { item, inboxID, sessionID } = event.data;

                  if (
                    item.type !== "synthetic" ||
                    item.payload.metadata?.["source"] !== "automation"
                  )
                    return;

                  yield* replies
                    .onAutomation({
                      sessionID,
                      id: inboxID,
                      text: item.payload.text,
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logError(
                          "upkeep: an automation couldn't be passed on",
                          cause,
                        ),
                      ),
                      // Started at once, so a step waits for it
                      Effect.forkScoped({ startImmediately: true }),
                    );

                  return;
                }

                if (event.type === "session.compaction.ended")
                  return yield* sessions.onCompacted(event.data.sessionID);

                const { parentID, model } = event.data;

                // A child created without a model runs on the default one
                const fallback =
                  parentID !== undefined && model === undefined
                    ? yield* context.model.default().pipe(
                        Effect.map((found) => found.data ?? undefined),
                        Effect.catchCause(() => Effect.succeed(undefined)),
                      )
                    : undefined;

                yield* sessions.onCreated({
                  sessionID: event.data.sessionID,
                  directory: event.data.location.directory,
                  parentID,
                  title: event.data.title,
                  agent: event.data.agent,
                  metadata: event.data.metadata,
                  model: model ?? fallback,
                });
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("upkeep: the session events stopped", cause),
            ),
            Effect.forkScoped,
          );

      if (Result.isSuccess(ready))
        yield* context.session.hook("prompt", (event) =>
          replies.onPrompt(event),
        );

      yield* context.session.hook("experimental.step", (step) =>
        Effect.gen(function* () {
          yield* replies.settled(step.sessionID);

          // The reply went to the coordinator's current session, so this one
          // makes no model call. The interrupt stops this step, so it can't be
          // waited for here: the sleep holds the call back until it lands
          if (replies.takeStub(step.sessionID)) {
            yield* context.session
              .interrupt({ sessionID: step.sessionID })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    `upkeep: couldn't interrupt ${step.sessionID}`,
                    cause,
                  ),
                ),
                Effect.forkDetach,
              );

            return yield* Effect.sleep("5 seconds");
          }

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

      // Without valid review link options, review links stay tailnet-only
      const reviewLinks = Reviews.fromOptions(context.options);

      const machine = process.env.UPKEEP_MACHINE ?? hostname();

      // This machine's tailnet host, asked when a loopback review link needs
      // it, and kept once `tailscale` has given it: a lookup that failed is
      // not kept, and the options' hosts stand in for that one link
      let host: string | undefined;

      const localised = (text: string) =>
        Effect.gen(function* () {
          if (Option.isNone(reviewLinks) || !Reviews.mentionsLoopback(text))
            return text;

          const reported = host ?? (yield* Reviews.tailscaleHost);

          if (reported !== undefined) host = reported;

          const name =
            reported ??
            Reviews.optionsHost(reviewLinks.value, [machine, hostname()]);

          return name === undefined
            ? text
            : Reviews.tailnetLinks(text, reviewLinks.value, name);
        });

      // The footer that says where a session is, unless its thread's first
      // message already links the session itself, or the thread it names is
      // already there
      const signature = (
        sessionID: Session.ID,
        body: string,
        input: Parameters<typeof Inbox.projectFolder>[0],
      ) =>
        Effect.gen(function* () {
          if (body.includes(sessionID)) return Option.none<string>();

          const session = yield* context.session
            .get({ sessionID })
            .pipe(Effect.option);

          if (Option.isNone(session)) return Option.none<string>();

          const directory = session.value.location.directory;

          const named = input.thread;

          if (
            named !== undefined &&
            (yield* Effect.promise(() =>
              Inbox.namedThreadExists(
                Inbox.runInbox,
                Inbox.projectFolder(input, directory),
                named,
              ),
            ))
          )
            return Option.none<string>();

          return Option.some(
            Inbox.footer({
              session: sessionID,
              directory,
              machine: process.env.UPKEEP_MACHINE ?? hostname(),
            }),
          );
        });

      // A message to the Inbox gets its review links' public twins, and a
      // thread's first message where its session is
      yield* context.tool.hook("execute.before", (event) =>
        Effect.gen(function* () {
          if (event.tool !== "plannotator_inbox") return;

          const send = Inbox.decodeSendInput(event.input);
          const input = decodeInput(event.input);

          if (
            Option.isNone(send) ||
            Option.isNone(input) ||
            !Inbox.carriesBody(send.value)
          )
            return;

          const body = yield* localised(send.value.body ?? "");

          const twins = Option.match(reviewLinks, {
            onNone: () => [],
            onSome: (settings) => Reviews.missingTwins(body, settings),
          });

          const footer = Inbox.startsThread(send.value)
            ? yield* signature(event.sessionID, body, send.value)
            : Option.none<string>();

          const added = [
            ...(twins.length > 0 ? [Reviews.publicLine(twins)] : []),
            ...Option.toArray(footer),
          ];

          if (added.length === 0 && body === send.value.body) return;

          event.input = { ...input.value, body: [body, ...added].join("\n\n") };
        }),
      );

      // A Plannotator review's tailnet link comes with its public one, and a
      // loopback link is given as the tailnet one first
      yield* context.tool.hook("execute.after", (event) =>
        Effect.gen(function* () {
          if (event.status !== "completed" || event.tool !== "plannotator")
            return;

          if (Option.isNone(reviewLinks)) return;

          const content: Tool.Result["content"] = Array.isArray(
            event.result.content,
          )
            ? yield* Effect.forEach(event.result.content, (part) =>
                part.type === "text"
                  ? Effect.map(localised(part.text), (text) => ({
                      ...part,
                      text,
                    }))
                  : Effect.succeed(part),
              )
            : Schema.is(Schema.String)(event.result.content)
              ? yield* localised(event.result.content)
              : event.result.content;

          const twins = Reviews.missingTwins(
            Reviews.contentText(content),
            reviewLinks.value,
          );

          if (twins.length > 0)
            event.result = {
              ...event.result,
              content: withNote(
                content,
                `${Reviews.publicLine(twins)}\nThis is the same review for anyone off the tailnet, behind a sign-in. Give it alongside the tailnet link wherever you share the review.`,
              ),
            };
          else if (content !== undefined && content !== event.result.content)
            event.result = { ...event.result, content };
        }),
      );
    }),
});
