/**
 * The door's way into this machine's Plannotator Inbox: straight over loopback
 * HTTP to the one long-lived Inbox server, as `plannotator inbox call` does
 * but without spawning its 300 MB binary for every call (about 100 ms of CPU
 * each, a pass of the watcher makes dozens).
 *
 * The port comes from the Inbox's registry (`inbox/inbox.json` under
 * `$PLANNOTATOR_DATA_DIR`, else `~/.plannotator`), read on every call because
 * it changes when the Inbox restarts. `call` is one `tools/call` to `/mcp`,
 * filled in as the CLI fills it: the session as `agent_session`, the folder as
 * `project_path`, and the peek mark on a read of one thread with no session, so
 * the door's own read leaves his reply unread for the session. A refusal is
 * `PlannotatorFailed` with its code (`invalid_supersedes`, `validation_error`)
 * when it has one. `projects` and `watched` read the Inbox's own window routes,
 * which aren't a public API: when one fails or isn't what was expected, that
 * pass uses the CLI instead (`plannotator inbox projects --json`, `inbox agents
 * list --json`) and says so once per worker run, so an Inbox update makes the
 * door slower, never blind.
 *
 * An Inbox that isn't running is started once per worker run (`plannotator
 * inbox --background`), and the call is tried again once; otherwise it's
 * `PlannotatorFailed`, never a defect.
 */
import {
  Config,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Git from "../checkouts/Git.ts";
import { Listing } from "./waiting.ts";

export class PlannotatorFailed extends Schema.TaggedError<PlannotatorFailed>()(
  "PlannotatorFailed",
  { message: Schema.String, code: Schema.optionalKey(Schema.String) },
) {}

/** No registry, or nothing answering on its port. */
class NotRunning extends Schema.TaggedError<NotRunning>()("NotRunning", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** The Inbox was reached and gave no usable answer. */
class Unanswered extends Schema.TaggedError<Unanswered>()("Unanswered", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const failure = /^([a-z][a-z0-9_]*): ([\s\S]*)$/;

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }),
  ),
);

/** A wedged Inbox mustn't hang the door: the CLI's own bound. */
const requestTimeout = "90 seconds";

/** What waits is read every pass, so a list this slow is left for the next. */
const listTimeout = "10 seconds";

const peekMeta = "ai.plannotator/inbox-peek";
const workingFolderMeta = "ai.plannotator/working-folder";

/** The tools whose `project_path` the CLI fills in with its working folder when the call names neither it nor a `reply_to`. */
const projectTools = new Set(["send_message", "submit_guide", "read_thread"]);

const Registry = Schema.Struct({
  v: Schema.Literal(1),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});

const decodeRegistry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Registry),
);

/** What `/mcp` answers: a JSON-RPC message with a result or an error. */
const Answer = Schema.Union([
  Schema.Struct({ result: Schema.Unknown }),
  Schema.Struct({
    error: Schema.Struct({ message: Schema.optionalKey(Schema.String) }),
  }),
]);

const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer));

const Result = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  content: Schema.optionalKey(
    Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
  ),
  structuredContent: Schema.optionalKey(Schema.Unknown),
});

const decodeResult = Schema.decodeUnknownOption(Result);

/** The JSON-RPC message in an MCP answer: a JSON body, or the `data:` lines of an SSE one. */
const answerOf = (text: string) => {
  const candidates = /^\s*(event:|data:|:)/m.test(text)
    ? text
        .split(/\r?\n\r?\n/)
        .map((block) =>
          block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n"),
        )
        .filter((data) => data.trim() !== "")
    : [text];

  for (const candidate of candidates) {
    const found = decodeAnswer(candidate);

    if (Option.isSome(found)) return found;
  }

  return Option.none();
};

/** The few fields of a call's input the door reads before it posts it. */
const Fields = Schema.Struct({
  project_path: Schema.optionalKey(Schema.String),
  reply_to: Schema.optionalKey(Schema.String),
  thread_id: Schema.optionalKey(Schema.String),
  message_id: Schema.optionalKey(Schema.String),
  asked_by: Schema.optionalKey(Schema.String),
});

const decodeFields = Schema.decodeUnknownOption(Fields);

/** The input as a whole, passed on as it was given. */
const Raw = Schema.Record(Schema.String, Schema.Json);

const decodeRaw = Schema.decodeUnknownOption(Raw);

const Projects = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ root: Schema.String })),
});

const Agents = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      live: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

/** The window's own list: one group of agents per computer. */
const Threads = Schema.Struct({
  agents: Schema.Array(Agents),
});

/** What one Inbox registry has been through in this process: it is started once, and a route that fell back is said once. */
interface Run {
  started: boolean;
  readonly fellBack: Set<string>;
}

const runs = new Map<string, Run>();

const runOf = (registry: string) => {
  const found = runs.get(registry);

  if (found !== undefined) return found;

  const made: Run = { started: false, fellBack: new Set() };

  runs.set(registry, made);

  return made;
};

export const make = (project: string | undefined) =>
  Effect.gen(function* () {
    const git = yield* Git.make;
    const http = yield* HttpClient.HttpClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dataDir = Option.filter(
      yield* Config.option(Config.String("PLANNOTATOR_DATA_DIR")),
      (dir) => dir !== "",
    );

    const home = yield* Config.option(Config.String("HOME"));

    const registryFile = Option.match(dataDir, {
      onSome: (dir) => Option.some(path.join(dir, "inbox", "inbox.json")),
      onNone: () =>
        Option.map(home, (dir) =>
          path.join(dir, ".plannotator", "inbox", "inbox.json"),
        ),
    });

    const folder = project ?? process.cwd();

    const registry = Effect.gen(function* () {
      if (Option.isNone(registryFile))
        return yield* new NotRunning({
          message: "there's no home folder to find the Inbox's registry in",
        });

      const file = registryFile.value;

      const text = yield* fs.readFileString(file).pipe(
        Effect.mapError(
          (cause) =>
            new NotRunning({
              message: `no Inbox registry at ${file}`,
              cause,
            }),
        ),
      );

      return yield* decodeRegistry(text).pipe(
        Effect.mapError(
          (cause) =>
            new NotRunning({
              message: `the Inbox registry at ${file} isn't one this door knows`,
              cause,
            }),
        ),
      );
    });

    const state = runOf(Option.getOrElse(registryFile, () => ""));

    /** Starts the Inbox detached, once per worker run; whether it came up is what the retry finds out. */
    const start = Effect.suspend(() => {
      if (state.started) return Effect.void;

      state.started = true;

      return git
        .exec("plannotator", ["inbox", "--background"], { cwd: folder })
        .pipe(Effect.timeout("30 seconds"), Effect.ignore);
    });

    /** One request to the Inbox at the port the registry names now. */
    const exchange = (
      build: (port: number) => HttpClientRequest.HttpClientRequest,
      limit: Duration.Input = requestTimeout,
    ) =>
      Effect.gen(function* () {
        const { port } = yield* registry;

        const answered = yield* http.execute(build(port)).pipe(
          Effect.flatMap((response) =>
            Effect.map(response.text, (text) => ({
              status: response.status,
              text,
            })),
          ),
          Effect.timeout(limit),
          Effect.mapError((error) =>
            Predicate.isTagged(error, "HttpClientError") &&
            Predicate.isTagged(error.reason, "TransportError")
              ? new NotRunning({
                  message: `nothing answers on port ${port}: ${error.message}`,
                  cause: error,
                })
              : new Unanswered({ message: error.message, cause: error }),
          ),
        );

        return answered;
      });

    /** An attempt, and when the Inbox isn't running, the Inbox started and the attempt made once more. */
    const running = <A, E>(attempt: Effect.Effect<A, E | NotRunning>) =>
      attempt.pipe(
        Effect.catchTag("NotRunning", () =>
          start.pipe(Effect.andThen(attempt)),
        ),
      );

    const unreachable = (label: string) => (error: NotRunning | Unanswered) =>
      new PlannotatorFailed({
        message: `plannotator ${label} failed: ${error.message}`,
        code: Predicate.isTagged(error, "NotRunning")
          ? "inbox_not_running"
          : "inbox_no_answer",
      });

    /** `session` makes the call as that agent session, for what the Inbox keeps per session: the threads it sent in. */
    const call = <S extends Schema.Constraint>(
      action: string,
      input: Schema.Json,
      schema: S,
      session?: string,
    ): Effect.Effect<S["Type"], PlannotatorFailed, S["DecodingServices"]> => {
      const label = `inbox call ${action}`;

      const given: typeof Fields.Type = Option.getOrElse(
        decodeFields(input),
        () => ({}),
      );

      const raw: typeof Raw.Type = Option.getOrElse(
        decodeRaw(input),
        () => ({}),
      );

      const named = given.project_path !== undefined;

      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: action,
          arguments: {
            ...raw,
            ...(given.project_path !== undefined && {
              project_path: path.resolve(folder, given.project_path),
            }),
            ...(!named &&
              projectTools.has(action) &&
              given.reply_to === undefined && { project_path: folder }),
            ...(session !== undefined && { agent_session: session }),
          },
          _meta: {
            [workingFolderMeta]: folder,
            ...(session === undefined &&
              (Boolean(given.thread_id) ||
                Boolean(given.message_id) ||
                // Else the Inbox adds linked machines' threads to the listing
                given.asked_by === "anyone") && {
                [peekMeta]: true,
              }),
          },
        },
      });

      const post = running(
        exchange((port) =>
          HttpClientRequest.post(`http://127.0.0.1:${port}/mcp`).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
            }),
            HttpClientRequest.bodyText(body, "application/json"),
          ),
        ),
      );

      return post.pipe(
        Effect.mapError(unreachable(label)),
        Effect.flatMap(({ status, text }) =>
          Option.match(answerOf(text), {
            onNone: () =>
              Effect.fail(
                new PlannotatorFailed({
                  message: `plannotator ${label} failed: Plannotator Inbox gave no answer (HTTP ${status}).`,
                  code: "inbox_no_answer",
                }),
              ),
            onSome: (answer) => {
              if ("error" in answer)
                return Effect.fail(
                  new PlannotatorFailed({
                    message: `plannotator ${label} failed: ${answer.error.message ?? "The Inbox refused the call."}`,
                    code: "inbox_error",
                  }),
                );

              const result = Option.getOrUndefined(decodeResult(answer.result));

              const words = (result?.content ?? [])
                .map((part) => part.text ?? "")
                .join("\n");

              if (result?.isError === true) {
                // The code leads the text, so it's read before any cut.
                const parsed = failure.exec(words);

                const full = parsed
                  ? words
                  : `invalid_arguments: ${words || "The call was refused."}`;

                return Effect.fail(
                  new PlannotatorFailed({
                    message: `plannotator ${label} failed: ${full.slice(-4000)}`,
                    code: parsed?.[1] ?? "invalid_arguments",
                  }),
                );
              }

              return Schema.decodeUnknownEffect(schema)(
                result?.structuredContent ?? { text: words },
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new PlannotatorFailed({
                      message: `plannotator ${label} answered something unexpected: ${error.message.split("\n")[0] ?? ""}`,
                    }),
                ),
              );
            },
          }),
        ),
      );
    };

    /** `plannotator <args>`, for what the window's routes didn't give. */
    const cli = <S extends Schema.Constraint>(
      label: string,
      args: ReadonlyArray<string>,
      schema: S,
    ): Effect.Effect<S["Type"], PlannotatorFailed, S["DecodingServices"]> =>
      git.exec("plannotator", args, { cwd: folder }).pipe(
        Effect.mapError(
          (error) =>
            new PlannotatorFailed({
              message: `plannotator can't run: ${error.message}`,
            }),
        ),
        Effect.flatMap((out) => {
          if (out.exitCode !== 0) {
            const full = out.stderr.trim() || out.stdout.trim();

            // `--json` commands say their error as JSON
            const code =
              failure.exec(full)?.[1] ??
              Option.getOrUndefined(decodeRefusal(full))?.error.code;

            return Effect.fail(
              new PlannotatorFailed({
                message: `plannotator ${label} failed: ${full.slice(-4000)}`,
                ...(code !== undefined && { code }),
              }),
            );
          }

          return Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
            out.stdout,
          ).pipe(
            Effect.mapError(
              (error) =>
                new PlannotatorFailed({
                  message: `plannotator ${label} answered something unexpected: ${error.message.split("\n")[0] ?? ""}`,
                }),
            ),
          );
        }),
      );

    /** One of the window's routes, decoded strictly; an Inbox that isn't running is started once first. */
    const read = <S extends Schema.Constraint>(
      url: string,
      schema: S,
      limit?: Duration.Input,
    ) =>
      running(
        exchange(
          (port) =>
            HttpClientRequest.get(`http://127.0.0.1:${port}${url}`).pipe(
              HttpClientRequest.setHeaders({
                "x-plannotator-reader": "agent",
              }),
            ),
          limit,
        ),
      ).pipe(
        Effect.flatMap(({ status, text }) =>
          status === 200
            ? Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
                text,
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new Unanswered({
                      message: `its answer wasn't what was expected: ${error.message.split("\n")[0] ?? ""}`,
                    }),
                ),
              )
            : Effect.fail(new Unanswered({ message: `HTTP ${status}` })),
        ),
      );

    /**
     * A route with something to fall back on: when it fails or isn't what was
     * expected, `fallback` answers instead and the first time that happens is
     * logged; an Inbox that isn't running isn't a route's fault.
     */
    const route = <S extends Schema.Constraint, B>(
      label: string,
      url: string,
      schema: S,
      fallback: Effect.Effect<B, PlannotatorFailed>,
      use: (value: S["Type"]) => B,
      instead = "asks the plannotator command instead",
    ): Effect.Effect<B, PlannotatorFailed, S["DecodingServices"]> =>
      read(url, schema).pipe(
        Effect.map(use),
        Effect.catchTag("Unanswered", (error) =>
          Effect.suspend(() => {
            if (state.fellBack.has(label)) return fallback;

            state.fellBack.add(label);

            return Effect.logWarning(
              `The Inbox's ${label} route didn't answer (${error.message}), so the door ${instead}`,
            ).pipe(Effect.andThen(fallback));
          }),
        ),
        Effect.mapError((error) =>
          Predicate.isTagged(error, "NotRunning")
            ? unreachable(label)(error)
            : error,
        ),
      );

    /** The folders the Inbox has projects for on this computer. */
    const projects = route(
      "inbox projects",
      "/api/inbox/projects",
      Projects,
      cli("inbox projects", ["inbox", "projects", "--json"], Projects).pipe(
        Effect.map(({ projects: listed }) => listed.map(({ root }) => root)),
      ),
      ({ projects: listed }) => listed.map(({ root }) => root),
    );

    /** The agent sessions the Inbox itself wakes with a reply: the live ones it knows. */
    const watched = route(
      "inbox agents",
      "/api/inbox/threads?machines=1&archived=include",
      Threads,
      cli(
        "inbox agents",
        ["inbox", "agents", "list", "--all", "--json"],
        Agents,
      ).pipe(Effect.map(live)),
      ({ agents }) => live({ agents: agents.flatMap((group) => group.agents) }),
    );

    /** A thread as the window shows it, which no command says as much of. Nothing when the route doesn't give it. */
    const shown = <S extends Schema.Constraint>(thread: string, schema: S) =>
      route(
        "inbox thread",
        `/api/inbox/threads/${encodeURIComponent(thread)}`,
        schema,
        Effect.succeed(Option.none<S["Type"]>()),
        Option.some<S["Type"]>,
        "leaves a thread of other work unread",
      );

    /** Every thread the Inbox lists, which no command gives as the window does; reading it marks nothing read. Its failures are the caller's to tell. */
    const list = (archived: "exclude" | "include") =>
      read(
        `/api/inbox/threads?machines=1&archived=${archived}`,
        Listing,
        listTimeout,
      ).pipe(Effect.mapError(unreachable("inbox list")));

    /** The open threads. */
    const listing = list("exclude");

    /** The finished ones too, many times the size. */
    const everything = list("include");

    return {
      call,
      command: cli,
      listing,
      everything,
      projects,
      watched,
      shown,
    };
  });

const live = ({ agents }: typeof Agents.Type) =>
  new Set(
    agents.filter((agent) => agent.live === true).map((agent) => agent.id),
  );
