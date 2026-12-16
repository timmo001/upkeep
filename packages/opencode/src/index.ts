/**
 * The upkeep OpenCode plugin: upkeep's operations as the `upkeep` Code Mode
 * namespace. It reads them from `upkeep agent tools --json` and runs each with
 * `upkeep agent call`, so the tools always match the binary on the PATH. It
 * also gives every session its repository's wiki page in brief, and asks the
 * agent to file what it settled once it pushes (see `wiki.ts`), ends each
 * Inbox thread a session starts with where it is (see `inbox.ts`), pairs
 * each tailnet review link with its public one (see `reviews.ts`), and keeps
 * the coordinator agent's records in front of it (see `coordinator.ts`), and
 * turns a `timeout` or `git commit` that would ask into a denial that names
 * the proper route (see `steer.ts`).
 * Modelled on the dotfiles cli-tools plugin.
 */
import { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Result, Schema } from "effect";
// oxlint-disable-next-line timmo-effect/prefer-platform-services
import { hostname } from "node:os";
import * as Coordinator from "./coordinator";
import * as Inbox from "./inbox";
import { strictInput } from "./input";
import * as Reviews from "./reviews";
import * as Steer from "./steer";
import { loadManifest, type ManifestTool, runUpkeep } from "./upkeep";
import * as Wiki from "./wiki";

const namespace = "upkeep";

/** A tool result's content with a note for the agent added at the end. */
const withNote = (content: Tool.Result["content"], note: string) =>
  Array.isArray(content)
    ? [...content, { type: "text" as const, text: note }]
    : Schema.is(Schema.String)(content)
      ? `${content}\n\n${note}`
      : note;

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

/** Tool input as JSON; each tool's own schema has already checked it. */
const Input = Schema.Record(Schema.String, Schema.Json);

const decodeInput = Schema.decodeUnknownEffect(Input);

const decodeInputOption = Schema.decodeUnknownOption(Input);

const decodeSessionID = Schema.decodeUnknownOption(Session.ID);

export default Plugin.define({
  id: "upkeep",
  effect: (context) =>
    Effect.gen(function* () {
      yield* context.permission.hook("evaluate", (event) =>
        Effect.sync(() => {
          if (event.effect !== "ask") return;

          const message = Steer.messageFor(event.action, event.resources);

          if (message === undefined) return;

          event.effect = "deny";
          event.message = message;
        }),
      );

      if (Bun.which("upkeep") === null) return;

      // Each session's brief, worked out once so its system prompt stays the
      // same from one request to the next.
      const briefs = new Map<string, { repo: string; text: string } | null>();

      const briefOf = (sessionID: Session.ID) =>
        Effect.gen(function* () {
          const known = briefs.get(sessionID);

          if (known !== undefined) return known;

          const brief = yield* context.session.get({ sessionID }).pipe(
            Effect.flatMap((session) =>
              Wiki.briefFor(session.location.directory),
            ),
            Effect.orElseSucceed(() => null),
          );

          briefs.set(sessionID, brief);

          return brief;
        });

      yield* context.session.hook("context", (event) =>
        briefOf(event.sessionID).pipe(
          Effect.map((brief) => {
            if (brief !== null)
              event.system.push({ type: "text", text: brief.text });
          }),
        ),
      );

      // The coordinator's brief of its records, kept like the wiki's until
      // the session compacts or changes them.
      const coordinatorBriefs = new Map<string, string>();

      // Coordinator sessions with a compaction queued and not yet run.
      const compactionsQueued = new Set<string>();

      // Whether a session a task links is an open coordinator session here
      const isOpenCoordinator = (ref: string) =>
        Option.match(decodeSessionID(ref), {
          onNone: () => Effect.succeed(false),
          onSome: (sessionID) =>
            context.session.get({ sessionID }).pipe(
              Effect.map(
                (session) =>
                  session.agent === Coordinator.agent &&
                  (session.parentID === undefined ||
                    session.parentID === null) &&
                  session.time.archived === undefined,
              ),
              Effect.orElseSucceed(() => false),
            ),
        });

      yield* context.session.hook("context", (event) =>
        Effect.gen(function* () {
          if (event.agent !== Coordinator.agent) return;

          const text =
            coordinatorBriefs.get(event.sessionID) ??
            (yield* Coordinator.briefNow(event.sessionID, isOpenCoordinator));

          coordinatorBriefs.set(event.sessionID, text);

          event.system.push({ type: "text", text });
        }),
      );

      yield* context.session.hook("compaction", (event) =>
        Effect.sync(() => {
          coordinatorBriefs.delete(event.sessionID);
          compactionsQueued.delete(event.sessionID);

          if (event.agent === Coordinator.agent)
            event.system.push({
              type: "text",
              text: Coordinator.compactionNote,
            });
        }),
      );

      // Without valid review link options, review links stay tailnet-only
      const reviewLinks = Reviews.fromOptions(context.options);

      // The footer that says where a session is, unless its thread's first
      // message already links the session itself.
      const signature = (sessionID: Session.ID, body: string) =>
        Effect.gen(function* () {
          if (body.includes(sessionID)) return Option.none<string>();

          const session = yield* context.session
            .get({ sessionID })
            .pipe(Effect.option);

          return Option.map(session, (found) =>
            Inbox.footer({
              session: sessionID,
              directory: found.location.directory,
              machine: hostname(),
            }),
          );
        });

      yield* context.tool.hook("execute.before", (event) =>
        Effect.gen(function* () {
          if (event.tool !== "plannotator_inbox") return;

          const send = Inbox.decodeSendInput(event.input);
          const input = decodeInputOption(event.input);

          if (
            Option.isNone(send) ||
            Option.isNone(input) ||
            !Inbox.carriesBody(send.value)
          )
            return;

          const body = send.value.body ?? "";

          const twins = Option.match(reviewLinks, {
            onNone: () => [],
            onSome: (settings) => Reviews.missingTwins(body, settings),
          });

          const footer = Inbox.startsThread(send.value)
            ? yield* signature(event.sessionID, body)
            : Option.none<string>();

          const added = [
            ...(twins.length > 0 ? [Reviews.publicLine(twins)] : []),
            ...Option.toArray(footer),
          ];

          if (added.length === 0) return;

          event.input = {
            ...input.value,
            body: [body, ...added].join("\n\n"),
          };
        }),
      );

      yield* context.tool.hook("execute.after", (event) =>
        Effect.gen(function* () {
          if (event.status !== "completed") return;

          if (Coordinator.changesRecords(event.tool, namespace))
            coordinatorBriefs.delete(event.sessionID);

          if (
            event.agent === Coordinator.agent &&
            Coordinator.endsTask(
              event.tool,
              namespace,
              Coordinator.decodeTaskEditInput(event.input),
            ) &&
            !compactionsQueued.has(event.sessionID)
          ) {
            compactionsQueued.add(event.sessionID);

            yield* context.session
              .compact({ sessionID: event.sessionID, delivery: "queue" })
              .pipe(
                Effect.catch((error) =>
                  Effect.sync(() =>
                    compactionsQueued.delete(event.sessionID),
                  ).pipe(
                    Effect.andThen(
                      Effect.logWarning(
                        `upkeep: could not queue a compaction: ${String(error)}`,
                      ),
                    ),
                  ),
                ),
              );

            return;
          }

          if (event.tool === "plannotator" && Option.isSome(reviewLinks)) {
            const twins = Reviews.missingTwins(
              Reviews.contentText(event.result.content),
              reviewLinks.value,
            );

            if (twins.length > 0)
              event.result = {
                ...event.result,
                content: withNote(
                  event.result.content,
                  `${Reviews.publicLine(twins)}\nThis is the same review for anyone off the tailnet, behind a sign-in. Give it alongside the tailnet link wherever you share the review.`,
                ),
              };

            return;
          }

          if (!Wiki.pushed(event.tool, Wiki.decodePushInput(event.input)))
            return;

          const brief = yield* briefOf(event.sessionID);

          event.result = {
            ...event.result,
            content: withNote(
              event.result.content,
              Wiki.pushNote(brief?.repo ?? null),
            ),
          };
        }),
      );

      const manifest = yield* loadManifest.pipe(Effect.result);

      if (Result.isFailure(manifest)) {
        return yield* Effect.logWarning(
          `upkeep: no Code Mode tools: ${manifest.failure.message}`,
        );
      }

      const sessionDirectory = (call: Tool.Context) =>
        context.session.get({ sessionID: call.sessionID }).pipe(
          Effect.map((session) => session.location.directory),
          Effect.mapError(
            (error) =>
              new Tool.Error({
                message: "Could not read the session's directory",
                error,
              }),
          ),
        );

      // OpenCode's prompt only shows the action for plugin permissions, so the
      // action names the tool; rules match it with `upkeep.write *`.
      const assertWrite = (
        tool: ManifestTool,
        call: Tool.Context,
        input: string,
      ) => {
        if (tool.access !== "write") return Effect.void;

        const resource = `${namespace}_${tool.name}`;

        return context.permission.assert({
          sessionID: call.sessionID,
          agent: call.agent,
          action: `${namespace}.write ${tool.name}`,
          resources: [resource],
          // An empty save list keeps "always" from being stored, so the next call asks again.
          save: tool.alwaysAsk ? [] : [resource],
          metadata: { command: `upkeep ${tool.argv.join(" ")} ${input}` },
          source: { type: "tool", messageID: call.messageID, id: call.id },
        });
      };

      const execute =
        (tool: ManifestTool) =>
        (input: typeof Input.Type, call: Tool.Context) =>
          Effect.gen(function* () {
            const stdin = JSON.stringify(input);

            yield* assertWrite(tool, call, stdin);

            const stdout = yield* runUpkeep(tool.argv, {
              cwd: yield* sessionDirectory(call),
              stdin: tool.stdin ? stdin : undefined,
              timeout: tool.timeoutMillis,
              env: { OPENCODE_SESSION_ID: call.sessionID },
            });

            if (!tool.json) return { output: stdout.trimEnd() };

            return {
              output: yield* decodeJson(stdout).pipe(
                Effect.mapError(
                  (error) =>
                    new Tool.Error({
                      message: `upkeep ${tool.name} did not print JSON: ${error.message}`,
                    }),
                ),
              ),
            };
          });

      yield* context.tool.transform((draft) => {
        draft.namespace({
          name: namespace,
          description:
            "Upkeep: the jobs it runs, and runs and their logs on the server in $UPKEEP_SERVER, with the admin token in $UPKEEP_ADMIN_TOKEN.",
        });

        for (const tool of manifest.success) {
          const run = execute(tool);

          draft.add({
            name: tool.name,
            description: tool.description,
            input: strictInput(tool.input),
            output: tool.json ? Schema.Unknown : Schema.String,
            options:
              tool.access === "write"
                ? {
                    namespace,
                    codemode: true,
                    pinned: tool.pinned,
                    permission: `${namespace}.write`,
                  }
                : { namespace, codemode: true, pinned: tool.pinned },
            execute: (input, call) =>
              decodeInput(input).pipe(
                Effect.mapError(
                  (error) =>
                    new Tool.Error({
                      message: `Invalid input: ${error.message}`,
                    }),
                ),
                Effect.flatMap((decoded) => run(decoded, call)),
              ),
          });
        }
      });
    }),
});
