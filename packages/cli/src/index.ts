/** The Upkeep CLI: every command lives in this tree so help and completions come from one place. */
import { BunRuntime, BunServices, BunSocket } from "@effect/platform-bun";
import { Api, Client, Domain } from "@upkeep/api";
import { Server, version } from "@upkeep/server";
import {
  Checkouts,
  ghLayer,
  handlers,
  Lookups,
  observeHere,
  Outages,
  Prompts,
  Relay,
  Remote,
  RunLog,
  selfUpdate,
  ShepherdPullRequests,
  Worker,
  Workers,
  workersLayer,
} from "@upkeep/worker";
import {
  Cause,
  Config,
  Console,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Runtime,
  Schema,
  Stream,
} from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { call, manifest } from "./agent";
import { adminClient, workerClient } from "./clients";
import { Jobs } from "./jobs/Jobs";
import { runSession, serveMcp } from "./mcp";
import { extensionPath, nativeHost, setupExtension } from "./nativeHost";
import { toolNames } from "./operations";
import { layerAdminEnv, layerOptions } from "./options";
import * as Shepherd from "./shepherd";
import * as Status from "./status";

const json = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON for scripts and agents instead of text"),
  Flag.withDefault(false),
);

/** The server to talk to, from `--server` or `$UPKEEP_SERVER`. */
const server = Flag.String("server").pipe(
  Flag.withDescription("The Upkeep server's URL, or $UPKEEP_SERVER"),
  Flag.withFallbackConfig(Config.String("UPKEEP_SERVER")),
);

const jobs = Command.make(
  "jobs",
  { json },
  Effect.fn("jobs")(function* ({ json }) {
    const list = yield* (yield* Jobs).list();

    if (json)
      return yield* Console.log(JSON.stringify({ jobs: list }, null, 2));

    if (list.length === 0) return yield* Console.log("No jobs yet");

    for (const job of list) {
      yield* Console.log(`${job.name}  ${job.description}`);
    }
  }),
).pipe(Command.withDescription("List the jobs upkeep runs"));

const status = Command.make(
  "status",
  {
    server,
    json,
    barJson: Flag.Boolean("bar-json").pipe(
      Flag.withDescription(
        "Print only the bar's text, tooltip and class, for a status bar",
      ),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(
    function* (input) {
      const current = yield* (yield* Client).status.get();

      if (input.barJson)
        return yield* Console.log(JSON.stringify(Status.bar(current)));

      if (input.json)
        return yield* Console.log(
          JSON.stringify(
            {
              ...current,
              bar: Status.bar(current),
              footer: Status.footer(current),
            },
            null,
            2,
          ),
        );

      yield* Console.log(current.summary);

      for (const item of current.needs) yield* Console.log(`  ${item.title}`);

      yield* Console.log(
        current.workers.length === 0
          ? "No worker is live"
          : `Workers: ${current.workers.join(", ")}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Show what needs you, from the server: the one status the bar and dashboard read",
  ),
);

/** The Code Mode manifest: every operation with how an agent may use it. */
const agentTools = Command.make(
  "tools",
  { json },
  Effect.fn("agentTools")(function* () {
    yield* Console.log(JSON.stringify(manifest(), null, 2));
  }),
).pipe(Command.withDescription("Print the Code Mode manifest as JSON"));

const agentCall = Command.make(
  "call",
  {
    tool: Argument.Literals("tool", toolNames).pipe(
      Argument.withDescription("The tool to run, from upkeep agent tools"),
    ),
  },
  ({ tool }) => call(tool),
).pipe(
  Command.withDescription(
    "Run a Code Mode tool with its input as JSON on stdin and print its result",
  ),
);

const agent = Command.make("agent").pipe(
  Command.withDescription("Agent surfaces"),
  Command.withSubcommands([agentTools, agentCall]),
);

const mcp = Command.make("mcp", {}, () => serveMcp()).pipe(
  Command.withDescription("Serve the operations over MCP on stdio"),
);

const serve = Command.make(
  "serve",
  {
    hostname: Flag.String("hostname").pipe(
      Flag.withDescription("The address to listen on"),
      Flag.withFallbackConfig(Config.String("UPKEEP_HOSTNAME")),
      Flag.withDefault("127.0.0.1"),
    ),
    port: Flag.Int("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("The port to listen on"),
      Flag.withFallbackConfig(Config.Int("UPKEEP_PORT")),
      Flag.withDefault(7272),
    ),
    ingressPort: Flag.Int("ingress-port").pipe(
      Flag.withDescription(
        "A second port for Home Assistant ingress, which only answers --ingress-from and needs no admin token",
      ),
      Flag.withFallbackConfig(Config.Int("UPKEEP_INGRESS_PORT")),
      Flag.optional,
    ),
    ingressFrom: Flag.String("ingress-from").pipe(
      Flag.withDescription(
        "The only address the ingress port answers, Home Assistant's Supervisor",
      ),
      Flag.withFallbackConfig(Config.String("UPKEEP_INGRESS_FROM")),
      Flag.withDefault("172.30.32.2"),
    ),
    publicUrl: Flag.String("public-url").pipe(
      Flag.withDescription(
        "The server's public URL for phone pairing links, or $UPKEEP_PUBLIC_URL",
      ),
      Flag.withFallbackConfig(Config.String("UPKEEP_PUBLIC_URL")),
      Flag.optional,
    ),
  },
  (options) => Server.run(options),
).pipe(
  Command.withDescription(
    "Run the server: the API, the dashboard, the job schedule and the store in $UPKEEP_SERVER_DB",
  ),
);

export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

const time = (at: number | null) =>
  at === null ? "-" : new Date(at).toISOString();

export class GitHubPartDown extends Schema.TaggedError<GitHubPartDown>()(
  "GitHubPartDown",
  { message: Schema.String },
) {}

/**
 * Check the parts of GitHub given with the same small read a run does,
 * failing when one doesn't answer, so a shell check, such as the one the
 * worker puts on a session's wake-up schedule, can wait on it.
 */
const githubCheck = Command.make(
  "check",
  {
    parts: Argument.Literals("part", Outages.parts).pipe(
      Argument.withDescription("A part of GitHub to check"),
      Argument.atLeast(1),
    ),
  },
  Effect.fn("githubCheck")(function* ({ parts }) {
    const down = yield* Outages.down(parts);

    if (Option.isSome(down))
      return yield* new GitHubPartDown({
        message: `GitHub's ${Outages.names[down.value]} isn't answering`,
      });

    yield* Console.log(
      `GitHub's ${parts.map((part) => Outages.names[part]).join(", ")} answered`,
    );
  }),
).pipe(
  Command.withDescription(
    "Check parts of GitHub answer, exiting with an error when one doesn't",
  ),
);

const github = Command.make("github").pipe(
  Command.withDescription("GitHub as the worker sees it"),
  Command.withSubcommands([githubCheck]),
);

/** The runs a run links to: its heals, its retry and what settled it. */
const runLinks = (run: Domain.Run) =>
  [
    run.heal !== null || (run.heals ?? []).length === 0
      ? ""
      : `heal runs ${(run.heals ?? []).join(", ")}`,
    run.retry == null ? "" : `retried as ${run.retry}`,
    run.retryOf == null ? "" : `retries ${run.retryOf}`,
    run.settledBy == null ? "" : `settled by ${run.settledBy}`,
  ]
    .filter((part) => part !== "")
    .join(", ");

const runLine = (run: Domain.Run) =>
  [
    run.id,
    run.job,
    run.state,
    time(run.queuedAt),
    run.worker ?? "-",
    run.release === null ? "" : `${run.release.repo}@${run.release.tag}`,
    run.repo == null ? "" : `for ${run.repo}`,
    run.heal === null
      ? ""
      : `heals ${run.heal.job} ${run.heal.of} (${run.heal.target.kind === "upkeep" ? "upkeep" : Domain.targetRepos(run.heal.target).join(", ")})${run.heal.decision === null ? "" : `: ${run.heal.decision}`}`,
    runLinks(run),
  ]
    .join("  ")
    .trimEnd();

/**
 * SIGHUP asks the worker to drain, as the package's upgrade does, so it
 * finishes its runs before restarting on the new binary. SIGTERM still stops
 * it straight away. Each SIGHUP is one ask, and the listener stays while it
 * drains, so a second upgrade meanwhile is told when it drains rather than
 * killing it as an unhandled SIGHUP would.
 */
const hangup = Stream.callback<void>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onHangup = () => {
        Queue.offerUnsafe(queue, undefined);
      };

      process.on("SIGHUP", onHangup);

      return onHangup;
    }),
    (onHangup) =>
      Effect.sync(() => {
        process.off("SIGHUP", onHangup);
      }),
  ),
);

/**
 * What a drained worker exits with, which upkeep-worker.service counts as
 * clean and always restarts on, so it comes back on the new binary.
 */
const drainedExitCode = 75;

let drained = false;

const worker = Command.make("worker", { server }, (input) =>
  Effect.gen(function* () {
    // The server reaches this machine's OpenCode through a channel the worker
    // opens, which stays up for as long as the worker does, and a coordinator
    // on another machine starts and follows headless workers here through it
    const ownWorkers = yield* Workers.Workers;

    const here = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
    >();

    const observe = (linked: ReadonlyArray<string>) =>
      observeHere(linked).pipe(Effect.provideContext(here));

    yield* Relay.maintain({
      server: input.server,
      token: yield* Config.Redacted("UPKEEP_WORKER_TOKEN"),
      workers: Remote.answer(ownWorkers, observe, yield* Checkouts, (reply) =>
        Prompts.answerHere(reply).pipe(Effect.provideContext(here)),
      ),
    }).pipe(
      Effect.provide([
        BunSocket.layerWebSocketConstructor,
        FetchHttpClient.layer,
      ]),
      Effect.forkScoped,
    );

    return yield* Worker.work(handlers, {
      onOutdated: selfUpdate,
      drain: hangup,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(workerClient(input.server)),
    // Built once, so a job's runs share what each looked up
    Effect.provide(Lookups.layer),
    Effect.andThen(
      Effect.sync(() => {
        drained = true;
      }),
    ),
  ),
).pipe(
  Command.withDescription(
    "Take and run jobs from the server with the token in $UPKEEP_WORKER_TOKEN",
  ),
);

export class SelfUpdateError extends Schema.TaggedError<SelfUpdateError>()(
  "SelfUpdateError",
  { message: Schema.String },
) {}

/**
 * Update this binary to the one the server runs, for a worker installed
 * without a package, such as on a machine that isn't Arch, so it follows the
 * server's main build rather than releases. It's downloaded beside itself,
 * checked to run, then moved over itself, so a failed download leaves the
 * one in place. A worker's `machine.selfUpdate` runs it when the server
 * refuses the worker as older than itself.
 */
const updateSelf = Effect.fn("updateSelf")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const own = process.execPath;

  if (version === "dev")
    return yield* new SelfUpdateError({
      message: "This upkeep runs from source, so there's no binary to replace",
    });

  if (own.startsWith("/usr/"))
    return yield* new SelfUpdateError({
      message: `${own} came from a package, so update it through the package, such as upkeep-git`,
    });

  const response = yield* (yield* Client).work.binary({
    query: { platform: process.platform, arch: process.arch },
  });

  const theirs = response.headers["x-upkeep-version"];

  if (theirs === version)
    return yield* Console.log(`Already the server's version, ${version}`);

  const staged = `${own}.new`;

  yield* response.body.pipe(Stream.run(fs.sink(staged)));
  yield* fs.chmod(staged, 0o755);

  // One that doesn't run, such as a download cut short, never replaces
  // the one that does
  const code = yield* Effect.scoped(
    spawner
      .spawn(
        ChildProcess.make(staged, ["--version"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(Effect.flatMap((handle) => handle.exitCode)),
  );

  if (Number(code) !== 0) {
    yield* fs.remove(staged);

    return yield* new SelfUpdateError({
      message: `The server's binary didn't run here (exit ${code}), so ${own} is left as it was`,
    });
  }

  yield* fs.rename(staged, own);
  yield* Console.log(`Updated ${own} from ${version} to ${theirs}`);
});

const selfUpdateCommand = Command.make("self-update", { server }, (input) =>
  updateSelf().pipe(Effect.provide(workerClient(input.server))),
).pipe(
  Command.withDescription(
    "Replace this upkeep with the binary the server runs, for a worker installed without a package, with the token in $UPKEEP_WORKER_TOKEN",
  ),
);

/** A release given as `owner/name@tag`. */
const release = Flag.String("release").pipe(
  Flag.withDescription("The release to run it for, as owner/name@tag"),
  Flag.mapEffect((value) => {
    const at = value.lastIndexOf("@");

    return Option.match(
      Schema.decodeUnknownOption(Domain.Release)({
        repo: value.slice(0, at),
        tag: value.slice(at + 1),
        url: `https://github.com/${value.slice(0, at)}/releases/tag/${value.slice(at + 1)}`,
      }),
      {
        onNone: () =>
          Effect.fail(
            new CliError.InvalidValue({
              option: "release",
              value,
              expected: "an owner/name@tag release",
              kind: "flag",
            }),
          ),
        onSome: Effect.succeed,
      },
    );
  }),
  Flag.optional,
);

/** A repository given as `owner/name`. */
const repo = Flag.String("repo").pipe(
  Flag.withDescription(
    "Only work on this tracked repository, as owner/name, instead of every one the job tracks",
  ),
  Flag.withSchema(Domain.RepoName),
  Flag.optional,
);

const run = Command.make(
  "run",
  {
    job: Argument.String("job").pipe(
      Argument.withDescription("The job's ID, such as releases"),
    ),
    release,
    repo,
    instructions: Flag.String("instructions").pipe(
      Flag.withDescription(
        "For wiki-survey with --repo: a head start, such as what changed or where to begin; the survey still reads the whole repository",
      ),
      Flag.optional,
    ),
    local: Flag.Boolean("local").pipe(
      Flag.withDescription(
        "Run it here and print its log, instead of queueing it on the server",
      ),
      Flag.withDefault(false),
    ),
    server: Flag.optional(server),
    json,
  },
  Effect.fn("run")(function* (input) {
    if (input.local) {
      const handler = Option.fromNullishOr(handlers[input.job]);

      if (Option.isNone(handler)) {
        return yield* new UsageError({
          message: `There's no job ${input.job} to run here`,
        });
      }

      return yield* Worker.runLocal(
        handler.value,
        Option.getOrNull(input.release),
        (job) =>
          Option.match(input.server, {
            onNone: () =>
              Effect.fail(
                new UsageError({
                  message:
                    "Give --server or set $UPKEEP_SERVER to read the repositories tracked for it",
                }),
              ),
            onSome: (url) =>
              Effect.gen(function* () {
                const client = yield* Client;
                const all = yield* client.repos.list();

                return all
                  .filter(
                    (tracked) =>
                      job === undefined || tracked.jobs.includes(job),
                  )
                  .map((tracked) => tracked.repo);
              }).pipe(Effect.provide(adminClient(url))),
          }),
        Option.getOrNull(input.repo),
      ).pipe(Effect.provide(Lookups.layer));
    }

    if (Option.isNone(input.server)) {
      return yield* new UsageError({
        message: "Give --server or set $UPKEEP_SERVER, or run it with --local",
      });
    }

    const instructions = Option.getOrElse(input.instructions, () => "").trim();

    if (
      instructions !== "" &&
      (input.job !== "wiki-survey" || Option.isNone(input.repo))
    ) {
      return yield* new UsageError({
        message: "--instructions is for wiki-survey with --repo",
      });
    }

    const queued = yield* Effect.gen(function* () {
      const client = yield* Client;

      if (instructions !== "" && Option.isSome(input.repo))
        return yield* client.attention.command({
          payload: {
            kind: "wiki-survey",
            repo: input.repo.value,
            instructions,
          },
        });

      return yield* client.jobs.run({
        params: { id: input.job },
        payload: {
          ...Option.match(input.release, {
            onNone: () => ({}),
            onSome: (value) => ({ release: value }),
          }),
          ...Option.match(input.repo, {
            onNone: () => ({}),
            onSome: (value) => ({ repo: value }),
          }),
        },
      });
    }).pipe(Effect.provide(adminClient(input.server.value)));

    if (input.json) return yield* Console.log(JSON.stringify(queued, null, 2));

    yield* Console.log(
      `Queued ${queued.job}${queued.repo == null ? "" : ` for ${queued.repo}`} as ${queued.id}. Follow it with upkeep log ${queued.id} --follow.`,
    );
  }),
).pipe(Command.withDescription("Queue a run of a job, or run it here"));

const change = Command.make(
  "change",
  {
    repos: Argument.String("repo").pipe(
      Argument.withDescription(
        "A repository to make it in, as owner/name; give several to make it in each in one session",
      ),
      Argument.withSchema(Domain.RepoName),
      Argument.atLeast(1),
    ),
    prompt: Flag.String("prompt").pipe(
      Flag.withDescription(
        "The change to make, for the agent; its first line is the commit subject when a script makes it",
      ),
    ),
    script: Flag.String("script").pipe(
      Flag.withDescription(
        "A shell command that makes the change in each checkout, tried with no agent first; the agent takes over when it or the checks fail",
      ),
      Flag.optional,
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const queued = yield* client.attention.command({
        payload: {
          kind: "change",
          repos: input.repos,
          prompt: input.prompt,
          ...Option.match(input.script, {
            onNone: () => ({}),
            onSome: (script) => ({ script }),
          }),
        },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(queued, null, 2));
      }

      yield* Console.log(
        `Queued a change to ${input.repos.join(", ")} as ${queued.id}. Follow it with upkeep log ${queued.id} --follow.`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Have one agent make a change across several repositories in one session, checking and pushing each",
  ),
);

const assist = Command.make(
  "assist",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("The issue or pull request, as its GitHub URL"),
      Argument.map(Domain.assistUrlOf),
      Argument.withSchema(Domain.AssistUrl),
    ),
    ask: Flag.String("ask").pipe(
      Flag.withDescription(
        "What the agent should find out or write, for it; optional with any of the evidence flags below",
      ),
      Flag.optional,
    ),
    screenshots: Flag.Boolean("screenshots").pipe(
      Flag.withDescription(
        "For a pull request: take before and after screenshots of what it changes, and a short video when something moves",
      ),
      Flag.withDefault(false),
    ),
    tests: Flag.Boolean("tests").pipe(
      Flag.withDescription(
        "For a pull request: run its checks and tests, and report the results with the commit they ran on",
      ),
      Flag.withDefault(false),
    ),
    details: Flag.Boolean("details").pipe(
      Flag.withDescription(
        "For an issue: find its duplicates and related issues and pull requests, and ask only for what it's missing",
      ),
      Flag.withDefault(false),
    ),
    reproduce: Flag.Boolean("reproduce").pipe(
      Flag.withDescription(
        "For an issue: try its steps in the VM and report exactly what happened",
      ),
      Flag.withDefault(false),
    ),
    triage: Flag.Boolean("triage").pipe(
      Flag.withDescription(
        "For an issue: bring in what triage has seen of the same failure on your machines, with their names hidden",
      ),
      Flag.withDefault(false),
    ),
    hold: Flag.Boolean("hold").pipe(
      Flag.withDescription(
        "Wait for your approval in the Inbox even where the bot would post straight away, on your own issues and pull requests",
      ),
      Flag.withDefault(false),
    ),
    agent: Flag.String("agent").pipe(
      Flag.withDescription(
        "The agent in the worker's assist.agents to use, by its name, what it's for or its model; the first by default",
      ),
      Flag.optional,
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const evidence = Domain.AssistEvidence.literals.filter(
        (kind) => input[kind],
      );

      const ask = Option.getOrElse(
        Option.filter(input.ask, (text) => text.trim() !== ""),
        () => Domain.evidenceAsk(evidence),
      );

      if (ask === "")
        return yield* new UsageError({
          message:
            "Give --ask, or --screenshots or --tests for a pull request, or --details, --reproduce or --triage for an issue",
        });

      const mismatch = Domain.evidenceMismatch(input.url, evidence);

      if (mismatch !== undefined)
        return yield* new UsageError({
          message: mismatch.replace(/^./, (first) => first.toUpperCase()),
        });

      const queued = yield* client.attention.command({
        payload: {
          kind: "assist",
          url: input.url,
          ask,
          ...(evidence.length > 0 && { evidence }),
          ...(input.hold && { hold: true }),
          ...Option.match(input.agent, {
            onNone: () => ({}),
            onSome: (agent) => ({ agent }),
          }),
        },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(queued, null, 2));
      }

      yield* Console.log(
        `Queued an assist for ${input.url} as ${queued.id}. Follow it with upkeep log ${queued.id} --follow; the draft waits for you in the Inbox.`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Have an agent in a VM of its own draft a comment on an issue or pull request, for your approval before timmo001-bot posts it",
  ),
);

const nativeHostCommand = Command.make(
  "native-host",
  {},
  () => nativeHost,
).pipe(
  Command.withDescription(
    "The Upkeep Chromium extension's native messaging host, which Chromium runs through /usr/lib/upkeep/native-host: answers one request on stdin, status or assist, queueing an assist with this CLI's server and admin token, so the extension holds no token",
  ),
);

const extensionSetup = Command.make(
  "setup",
  {
    browserDir: Flag.String("browser-dir").pipe(
      Flag.withDescription(
        "A Chromium-family browser's user data folder, such as ~/.config/chromium, repeatable; the usual browsers' that exist by default",
      ),
      Flag.atLeast(0),
    ),
  },
  Effect.fn("extension setup")(function* (input) {
    const { written, missing } = yield* setupExtension(input.browserDir);

    for (const folder of missing)
      yield* Console.error(`No browser data in ${folder}, so skipped it`);

    if (written.length === 0)
      return yield* new UsageError({
        message:
          "Found no browser to set up: give its user data folder with --browser-dir",
      });

    for (const folder of written)
      yield* Console.log(`Registered the native host for ${folder}`);

    yield* Console.log(
      `Load the extension once in chrome://extensions, with Developer mode on and Load unpacked: ${extensionPath}`,
    );
  }),
).pipe(
  Command.withDescription(
    "Register the Upkeep extension's native messaging host with your Chromium-family browsers, and say where the extension is to load",
  ),
);

const extension = Command.make("extension").pipe(
  Command.withDescription(
    "The Upkeep Chromium extension, which starts an assist from a GitHub issue or pull request",
  ),
  Command.withSubcommands([extensionSetup]),
);

const runs = Command.make(
  "runs",
  {
    job: Flag.String("job").pipe(
      Flag.withDescription("Only this job's runs"),
      Flag.optional,
    ),
    state: Flag.Literals("state", Domain.RunState.literals).pipe(
      Flag.withDescription("Only runs in this state"),
      Flag.optional,
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription(
        "Only failures nothing has settled yet, whether or not they're being healed",
      ),
      Flag.withDefault(false),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription(`How many, up to ${Api.maxRuns}`),
      Flag.withDefault(20),
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const all = yield* client.runs.list({
        query: {
          job: Option.getOrUndefined(input.job),
          state: Option.getOrUndefined(input.state),
          open: input.open ? "true" : undefined,
          limit: input.limit,
        },
      });

      if (input.json) return yield* Console.log(JSON.stringify(all, null, 2));

      if (all.length === 0) return yield* Console.log("No runs yet");

      for (const each of all) yield* Console.log(runLine(each));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("List runs, newest first"));

const log = Command.make(
  "log",
  {
    run: Argument.String("run").pipe(Argument.withDescription("The run's ID")),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Keep printing new lines until the run ends"),
      Flag.withDefault(false),
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const params = { id: input.run };
      let after = 0;

      while (true) {
        const finished = input.follow
          ? (yield* client.runs.get({ params })).finishedAt !== null
          : true;

        const lines = yield* client.runs.log({ params, query: { after } });

        for (const line of lines) {
          yield* Console.log(
            input.json
              ? JSON.stringify(line)
              : `${time(line.at)}  ${line.level === "info" ? "" : `${line.level}: `}${line.message}`,
          );

          after = line.seq;
        }

        if (lines.length > 0) continue;

        if (finished) return;

        yield* Effect.sleep("2 seconds");
      }
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Print a run's log, as JSON lines with --json"));

const cancel = Command.make(
  "cancel",
  {
    run: Argument.String("run").pipe(Argument.withDescription("The run's ID")),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const cancelled = yield* client.runs.cancel({
        params: { id: input.run },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(cancelled, null, 2));
      }

      yield* Console.log(
        cancelled.dropped
          ? `Dropped ${cancelled.run.job} from the queue`
          : `Cancelled ${cancelled.run.job}; ${cancelled.run.worker ?? "its worker"} stops it shortly`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Cancel a run: drop it from the queue, or stop it on its worker",
  ),
);

const retry = Command.make(
  "retry",
  {
    run: Argument.String("run").pipe(Argument.withDescription("The run's ID")),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const queued = yield* client.runs.retry({ params: { id: input.run } });

      if (input.json) {
        return yield* Console.log(JSON.stringify(queued, null, 2));
      }

      yield* Console.log(`Queued ${queued.job} again as ${queued.id}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Run a finished run again, a heal as the same heal, and dismiss the old one",
  ),
);

const dismiss = Command.make(
  "dismiss",
  {
    run: Argument.String("run").pipe(Argument.withDescription("The run's ID")),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const dismissed = yield* client.runs.dismiss({
        params: { id: input.run },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(dismissed, null, 2));
      }

      yield* Console.log(`Dismissed ${dismissed.job} run ${dismissed.id}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Clear what a run left for a person, and its Needs you item",
  ),
);

const unpark = Command.make(
  "unpark",
  {
    job: Argument.String("job").pipe(Argument.withDescription("The job's ID")),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.jobs.unpark({ params: { id: input.job } });
      yield* Console.log(`Unparked ${input.job}; it's queued as usual again`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Unpark a job the server stopped queueing after too many heals",
  ),
);

const jobToggle = (options: {
  readonly name: "pause" | "resume";
  readonly description: string;
  readonly done: (job: string) => string;
}) =>
  Command.make(
    options.name,
    {
      job: Argument.String("job").pipe(
        Argument.withDescription("The job's ID"),
      ),
      server,
    },
    Effect.fn(
      function* (input) {
        const client = yield* Client;

        // Pausing from here is always a person asking for it
        yield* options.name === "pause"
          ? client.jobs.pause({
              params: { id: input.job },
              payload: { reason: Domain.userRequest },
            })
          : client.jobs.resume({ params: { id: input.job } });
        yield* Console.log(options.done(input.job));
      },
      (effect, input) => Effect.provide(effect, adminClient(input.server)),
    ),
  ).pipe(Command.withDescription(options.description));

const pause = jobToggle({
  name: "pause",
  description:
    "Turn a job off without stopping anything, giving User request as the reason: nothing queues it until it's resumed. Pause heal to stop every heal",
  done: (job) => `Paused ${job}; it only runs by hand until it's resumed`,
});

const resume = jobToggle({
  name: "resume",
  description: "Turn a paused job back on",
  done: (job) => `Resumed ${job}; it's queued as usual again`,
});

const tokenCommands = (options: {
  readonly scope: Api.TokenScope;
  readonly command: string;
  readonly description: string;
  readonly noun: string;
  readonly nameDescription: string;
  readonly variable: string;
}) => {
  const name = Argument.String("name").pipe(
    Argument.withDescription(options.nameDescription),
    Argument.withSchema(Api.TokenName),
  );

  const add = Command.make(
    "add",
    { name, server },
    Effect.fn(
      function* (input) {
        const client = yield* Client;

        const { token } = yield* client.tokens.add({
          params: { scope: options.scope },
          payload: { name: input.name },
        });

        yield* Console.log(
          `Added ${input.name}. Set this as ${options.variable}; it won't be shown again:\n${token}`,
        );
      },
      (effect, input) => Effect.provide(effect, adminClient(input.server)),
    ),
  ).pipe(Command.withDescription(`Add ${options.noun} and print its token`));

  const list = Command.make(
    "list",
    { json, server },
    Effect.fn(
      function* (input) {
        const client = yield* Client;

        const all = yield* client.tokens.list({
          params: { scope: options.scope },
        });

        if (input.json) return yield* Console.log(JSON.stringify(all, null, 2));

        if (all.length === 0) {
          return yield* Console.log(
            `No ${options.command} yet. Add one with upkeep ${options.command} add <name>.`,
          );
        }

        for (const token of all) {
          yield* Console.log(
            `${token.name}  ${new Date(token.createdAt).toISOString()}`,
          );
        }
      },
      (effect, input) => Effect.provide(effect, adminClient(input.server)),
    ),
  ).pipe(Command.withDescription(`List the ${options.command}, oldest first`));

  const remove = Command.make(
    "remove",
    { name, server },
    Effect.fn(
      function* (input) {
        const client = yield* Client;

        yield* client.tokens.remove({
          params: { scope: options.scope, name: input.name },
        });

        yield* Console.log(`Removed ${input.name}; its token no longer works`);
      },
      (effect, input) => Effect.provide(effect, adminClient(input.server)),
    ),
  ).pipe(Command.withDescription(`Remove ${options.noun}, revoking its token`));

  return Command.make(options.command).pipe(
    Command.withDescription(options.description),
    Command.withSubcommands([add, list, remove]),
  );
};

const admins = tokenCommands({
  scope: "admin",
  command: "admins",
  description:
    "Manage the admins that can read runs, start jobs and manage tokens",
  noun: "an admin",
  nameDescription: "A name for the admin, such as aidan",
  variable: "UPKEEP_ADMIN_TOKEN wherever you run upkeep",
});

const workers = tokenCommands({
  scope: "worker",
  command: "workers",
  description: "Manage the workers that can take and run jobs",
  noun: "a worker",
  nameDescription:
    "A name for the worker that doesn't identify the machine, such as desktop",
  variable: "UPKEEP_WORKER_TOKEN on the worker",
});

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const backupsList = Command.make(
  "backups",
  { json, server },
  Effect.fn(
    function* (input) {
      const all = yield* (yield* Client).backups.list();

      if (input.json) return yield* Console.log(JSON.stringify(all, null, 2));

      if (all.length === 0) {
        return yield* Console.log(
          "No backups are kept on the server. Make one with upkeep backups make.",
        );
      }

      for (const backup of all) {
        yield* Console.log(
          `${backup.name}  ${megabytes(backup.bytes)}  ${time(backup.at)}`,
        );
      }
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
);

const backupsMake = Command.make(
  "make",
  { json, server },
  Effect.fn(
    function* (input) {
      const made = yield* (yield* Client).backups.create();

      if (input.json) return yield* Console.log(JSON.stringify(made, null, 2));

      yield* Console.log(
        `Made ${made.name} (${megabytes(made.bytes)}). Download it with upkeep backups get ${made.name}.`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Back up the server's store, keeping it on the server. Settings aren't in it",
  ),
);

const backupName = Argument.String("name").pipe(
  Argument.withDescription(
    "The backup's name on the server, from upkeep backups",
  ),
);

const backupsGet = Command.make(
  "get",
  {
    name: backupName,
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Where to save it; its own name here by default"),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const fs = yield* FileSystem.FileSystem;
      const file = Option.getOrElse(input.output, () => input.name);

      const response = yield* (yield* Client).backups.file({
        params: { name: input.name },
      });

      yield* response.body.pipe(Stream.run(fs.sink(file)));

      const info = yield* fs.stat(file);

      yield* Console.log(`Saved ${file} (${megabytes(Number(info.size))})`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Download a backup kept on the server"));

const backupsRemove = Command.make(
  "remove",
  { name: backupName, server },
  Effect.fn(
    function* (input) {
      yield* (yield* Client).backups.remove({ params: { name: input.name } });

      yield* Console.log(`Removed ${input.name}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Remove a backup kept on the server"));

const backupsRestore = Command.make(
  "restore",
  {
    backup: Argument.String("backup").pipe(
      Argument.withDescription(
        "A backup file here, or the name of one kept on the server, from upkeep backups",
      ),
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const fs = yield* FileSystem.FileSystem;
      const client = yield* Client;

      if (yield* fs.exists(input.backup)) {
        yield* client.backups.upload({ payload: fs.stream(input.backup) });
      } else {
        yield* client.backups.restore({ params: { name: input.backup } });
      }

      yield* Console.log(
        `Restoring ${input.backup}: the server checked it and is starting again on it. The store it replaced is kept beside it as server.db.before-restore.`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Restore a backup, from a file here or one kept on the server. The server checks it, then starts again on it",
  ),
);

const backups = backupsList.pipe(
  Command.withDescription(
    "The backups of the server's store kept on it, and making, downloading, removing and restoring them",
  ),
  Command.withSubcommands([
    backupsMake,
    backupsGet,
    backupsRemove,
    backupsRestore,
  ]),
);

const repoName = Argument.String("repo").pipe(
  Argument.withDescription("The repository, as owner/name"),
  Argument.withSchema(Domain.RepoName),
);

const repoParams = (repo: string) => {
  const [owner = "", name = ""] = repo.split("/");

  return { owner, name };
};

const reposAdd = Command.make(
  "add",
  {
    repo: repoName,
    job: Flag.String("job").pipe(
      Flag.withDescription(
        "A job to opt it into, repeatable; every job that works on repositories by default",
      ),
      Flag.atLeast(0),
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const tracked = yield* client.repos.track({
        params: repoParams(input.repo),
        payload: input.job.length === 0 ? {} : { jobs: input.job },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(tracked, null, 2));
      }

      yield* Console.log(
        `Tracking ${tracked.repo} for ${tracked.jobs.join(", ")}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Track a repository, or change the jobs it's opted into",
  ),
);

const reposList = Command.make(
  "list",
  { json, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const all = yield* client.repos.list();

      if (input.json) return yield* Console.log(JSON.stringify(all, null, 2));

      if (all.length === 0) {
        return yield* Console.log(
          "No repositories tracked yet. Add one with upkeep repos add <owner/name>.",
        );
      }

      for (const tracked of all) {
        const shown = tracked.name ?? tracked.title;

        yield* Console.log(
          `${tracked.repo}${shown === null ? "" : `  ${shown}`}  ${tracked.jobs.join(",")}`,
        );
      }
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("List the tracked repositories and their jobs"));

const reposRemove = Command.make(
  "remove",
  { repo: repoName, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.repos.untrack({ params: repoParams(input.repo) });
      yield* Console.log(`Stopped tracking ${input.repo}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription("Stop tracking a repository, so no job works on it"),
);

const reposRename = Command.make(
  "rename",
  {
    repo: repoName,
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "The name to show it by; leave it out to clear the name, so a worker's name or its README title shows",
      ),
      Argument.optional,
    ),
    server,
    json,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const typed = Option.getOrElse(input.name, () => "").trim();
      const name = typed === "" ? null : typed;

      const renamed = yield* client.repos.rename({
        params: repoParams(input.repo),
        payload: { name },
      });

      if (input.json) {
        return yield* Console.log(JSON.stringify(renamed, null, 2));
      }

      yield* Console.log(
        name === null
          ? `Cleared the name of ${renamed.repo}`
          : `Named ${renamed.repo} ${name}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Set the name a repository shows by, over its README title and any name a worker gives it",
  ),
);

const repos = Command.make("repos").pipe(
  Command.withDescription(
    "Manage the repositories Upkeep works on, the jobs each is opted into and the names they show by",
  ),
  Command.withSubcommands([reposAdd, reposList, reposRename, reposRemove]),
);

const noteId = Argument.String("note").pipe(
  Argument.withDescription("The note's ID, from upkeep notes list"),
);

const expires = Flag.String("expires").pipe(
  Flag.withDescription(
    "The last day agents read it, as YYYY-MM-DD, or never to keep it until it's deleted",
  ),
  Flag.optional,
);

/**
 * When a note given `--expires` stops being read: the end of that local day,
 * or null for never.
 */
const expiryOf = (day: string) => {
  if (day === "never") return Effect.succeed(null);

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);

  if (match === null) {
    return Effect.fail(
      new UsageError({ message: "Give --expires as YYYY-MM-DD or never" }),
    );
  }

  const [, year = "", month = "", date = ""] = match;

  return Effect.succeed(
    new Date(Number(year), Number(month) - 1, Number(date) + 1).getTime(),
  );
};

/** What `upkeep notes edit` changes: only what it was given. */
interface NoteEdit {
  text?: string;
  expiresAt?: number | null;
}

const noteLine = (note: Domain.Note) =>
  [
    `${note.id}  ${note.scope}  ${note.run === null ? "you" : `agent in ${note.run}`}`,
    note.expiresAt === null
      ? ""
      : `  ${Domain.noteCurrent(note, Date.now()) ? "expires" : "expired"} ${new Date(note.expiresAt).toISOString().slice(0, 10)}`,
    note.stale === null ? "" : `  OUT OF DATE? ${note.stale.reason}`,
    `\n  ${note.text.replaceAll("\n", "\n  ")}`,
  ].join("");

const notesList = Command.make(
  "list",
  {
    scope: Argument.String("scope").pipe(
      Argument.withDescription(
        "Only the notes for owner/name, upkeep or attention",
      ),
      Argument.optional,
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const notes = (yield* client.notes.list()).filter((note) =>
        Option.match(input.scope, {
          onNone: () => true,
          onSome: (scope) => note.scope.toLowerCase() === scope.toLowerCase(),
        }),
      );

      if (input.json) return yield* Console.log(JSON.stringify(notes, null, 2));

      if (notes.length === 0) return yield* Console.log("No notes.");

      for (const note of notes) yield* Console.log(noteLine(note));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "List the notes agents read, with their IDs, who wrote them and any an agent says are out of date",
  ),
);

const notesAdd = Command.make(
  "add",
  {
    scope: Argument.String("scope").pipe(
      Argument.withDescription(
        "owner/name for a repository's agents, upkeep for Upkeep's, attention for the attention agent, or coordinator for the coordinator's own records",
      ),
    ),
    text: Argument.String("text").pipe(Argument.withDescription("The note")),
    expires,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const expiresAt = yield* Option.match(input.expires, {
        onNone: () => Effect.succeed(null),
        onSome: expiryOf,
      });

      const note = yield* client.notes.add({
        payload: { scope: input.scope, text: input.text, expiresAt },
      });

      yield* Console.log(`Kept note ${note.id} for ${note.scope}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Keep a note for the agents to read"));

const notesEdit = Command.make(
  "edit",
  {
    note: noteId,
    text: Flag.String("text").pipe(
      Flag.withDescription("The note's new text"),
      Flag.optional,
    ),
    expires,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const payload: NoteEdit = {};

      if (Option.isSome(input.text)) payload.text = input.text.value;

      if (Option.isSome(input.expires)) {
        payload.expiresAt = yield* expiryOf(input.expires.value);
      }

      const note = yield* client.notes.edit({
        params: { id: input.note },
        payload,
      });

      yield* Console.log(noteLine(note));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Change a note's text or expiry, which also clears an out-of-date flag",
  ),
);

const notesDelete = Command.make(
  "delete",
  { note: noteId, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.notes.remove({ params: { id: input.note } });
      yield* Console.log(`Deleted note ${input.note}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Delete a note"));

const notesStale = Command.make(
  "stale",
  {
    note: noteId,
    reason: Argument.String("reason").pipe(
      Argument.withDescription("Why it no longer holds"),
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.notes.stale({
        params: { id: input.note },
        payload: { reason: input.reason },
      });

      yield* Console.log(`Flagged note ${input.note} as out of date`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Flag a note as out of date, which asks whether to drop it",
  ),
);

const notesKeep = Command.make(
  "keep",
  { note: noteId, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.notes.keep({ params: { id: input.note } });
      yield* Console.log(`Kept note ${input.note}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Keep a note flagged as out of date, clearing the flag",
  ),
);

const notes = Command.make("notes").pipe(
  Command.withDescription(
    "The standing notes agents read for a repository, Upkeep or the attention agent",
  ),
  Command.withSubcommands([
    notesList,
    notesAdd,
    notesEdit,
    notesDelete,
    notesStale,
    notesKeep,
  ]),
);

const taskId = Argument.String("task").pipe(
  Argument.withDescription("The task's ID, from upkeep tasks list"),
);

const taskState = Flag.Literals("state", Domain.TaskState.literals).pipe(
  Flag.withDescription("Where it stands: working, needs-you, done or failed"),
  Flag.optional,
);

const taskSummary = Flag.String("summary").pipe(
  Flag.withDescription("One line on where it stands"),
  Flag.optional,
);

const taskLinkKind = Argument.Literals(
  "kind",
  Domain.TaskLinkKind.literals,
).pipe(
  Argument.withDescription(
    "What it links: thread, session, pane, issue, pull or run",
  ),
);

const taskLinkRef = Argument.String("ref").pipe(
  Argument.withDescription(
    "Its ID (for a pane, its hc terminal's address such as t7), or for an issue or pull request owner/repo#123 or its URL",
  ),
);

/** A task as one line: its state, ID, title and summary. */
const taskLine = (task: Domain.Task) =>
  `${task.state.padEnd(9)}  ${task.id}  ${task.title}${task.summary === null ? "" : `  ${task.summary}`}`;

const taskLinkLine = (link: Domain.TaskLink) =>
  `  ${link.kind.padEnd(7)}  ${link.ref}${link.machine === null ? "" : `  on ${link.machine}`}`;

/** A link given to `upkeep tasks add --link` as kind=ref. */
const taskLinkOf = (given: string) => {
  const at = given.indexOf("=");
  const kind = given.slice(0, at);
  const ref = given.slice(at + 1);

  return at > 0 && ref !== "" && Schema.is(Domain.TaskLinkKind)(kind)
    ? Effect.succeed({ kind, ref })
    : Effect.fail(
        new UsageError({
          message: `Give --link as kind=ref, with kind one of ${Domain.TaskLinkKind.literals.join(", ")}`,
        }),
      );
};

/** What `upkeep tasks edit` changes: only what it was given. */
interface TaskChange {
  title?: string;
  state?: Domain.TaskState;
  summary?: string | null;
}

const tasksList = Command.make(
  "list",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Include the done and failed tasks"),
      Flag.withDefault(false),
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      const listed = yield* client.tasks.list({
        query: { all: input.all ? "true" : undefined },
      });

      if (input.json)
        return yield* Console.log(JSON.stringify(listed, null, 2));

      if (listed.length === 0) return yield* Console.log("No tasks.");

      for (const task of listed) yield* Console.log(taskLine(task));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "List the coordinator's open tasks, newest updated first, with their state and summary",
  ),
);

const tasksShow = Command.make(
  "show",
  { task: taskId, json, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const task = yield* client.tasks.get({ params: { id: input.task } });

      if (input.json) return yield* Console.log(JSON.stringify(task, null, 2));

      yield* Console.log(taskLine(task));

      for (const link of task.links) yield* Console.log(taskLinkLine(link));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Show a task and what's linked to it"));

const tasksAdd = Command.make(
  "add",
  {
    title: Argument.String("title").pipe(
      Argument.withDescription("A short name for the work"),
    ),
    state: taskState,
    summary: taskSummary,
    link: Flag.String("link").pipe(
      Flag.withDescription(
        "Something that belongs to it as kind=ref, such as pull=owner/repo#123, repeatable",
      ),
      Flag.atLeast(0),
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const links = yield* Effect.forEach(input.link, taskLinkOf);

      const task = yield* client.tasks.add({
        payload: {
          title: input.title,
          ...(Option.isSome(input.state) && { state: input.state.value }),
          summary: Option.getOrNull(input.summary),
          links,
        },
      });

      if (input.json) return yield* Console.log(JSON.stringify(task, null, 2));

      yield* Console.log(`Started task ${task.id}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Start a task for the coordinator"));

const tasksEdit = Command.make(
  "edit",
  {
    task: taskId,
    title: Flag.String("title").pipe(
      Flag.withDescription("The task's new title"),
      Flag.optional,
    ),
    state: taskState,
    summary: taskSummary,
    clearSummary: Flag.Boolean("clear-summary").pipe(
      Flag.withDescription("Clear its summary"),
      Flag.withDefault(false),
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const payload: TaskChange = {};

      if (Option.isSome(input.summary) && input.clearSummary) {
        return yield* new UsageError({
          message: "Give --summary or --clear-summary, not both",
        });
      }

      if (Option.isSome(input.title)) payload.title = input.title.value;

      if (Option.isSome(input.state)) payload.state = input.state.value;

      if (Option.isSome(input.summary)) payload.summary = input.summary.value;

      if (input.clearSummary) payload.summary = null;

      if (Object.keys(payload).length === 0) {
        return yield* new UsageError({
          message: "Give --title, --state, --summary or --clear-summary",
        });
      }

      const task = yield* client.tasks.edit({
        params: { id: input.task },
        payload,
      });

      yield* Console.log(taskLine(task));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Change a task's title, state or summary; done or failed marks when it ended",
  ),
);

const tasksLink = Command.make(
  "link",
  {
    task: taskId,
    kind: taskLinkKind,
    ref: taskLinkRef,
    machine: Flag.String("machine").pipe(
      Flag.withDescription(
        "The machine a session or pane is on, as hc's machines name it, when it isn't this one",
      ),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.tasks.link({
        params: { id: input.task },
        payload: {
          kind: input.kind,
          ref: input.ref,
          ...(Option.isSome(input.machine) && {
            machine: input.machine.value,
          }),
        },
      });

      yield* Console.log(
        `Linked ${input.kind} ${input.ref} to task ${input.task}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Link something to a task; linking it again only changes its machine",
  ),
);

const tasksUnlink = Command.make(
  "unlink",
  { task: taskId, kind: taskLinkKind, ref: taskLinkRef, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.tasks.unlink({
        params: { id: input.task },
        payload: { kind: input.kind, ref: input.ref },
      });

      yield* Console.log(
        `Unlinked ${input.kind} ${input.ref} from task ${input.task}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Take a link off a task"));

const tasksDelete = Command.make(
  "delete",
  { task: taskId, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      yield* client.tasks.remove({ params: { id: input.task } });
      yield* Console.log(`Deleted task ${input.task}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Delete a task and its links"));

const tasks = Command.make("tasks").pipe(
  Command.withDescription(
    "The work handed to the coordinator agent, where each stands and what belongs to it",
  ),
  Command.withSubcommands([
    tasksList,
    tasksShow,
    tasksAdd,
    tasksEdit,
    tasksLink,
    tasksUnlink,
    tasksDelete,
  ]),
);

const moveId = Argument.String("move").pipe(
  Argument.withDescription("The move's ID, from upkeep moves list"),
);

/** A move as one line: its state, ID, title, machines and what it's doing. */
const moveLine = (move: Api.SessionMove) =>
  `${move.state.padEnd(9)}  ${move.id}  ${move.title}  ${move.from} to ${move.to}${move.message === null ? "" : `  ${move.message}`}`;

const movesList = Command.make(
  "list",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Include the moves that ended in the last hour"),
      Flag.withDefault(false),
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const listed = yield* (yield* Client).chat.moves();

      const moves = input.all
        ? listed.moves
        : listed.moves.filter((move) => !Api.moveEnded(move.state));

      if (input.json)
        return yield* Console.log(
          JSON.stringify({ moves, targets: listed.targets }, null, 2),
        );

      if (moves.length === 0) yield* Console.log("No moves.");

      for (const move of moves) yield* Console.log(moveLine(move));

      yield* Console.log(`Machines to move to: ${listed.targets.join(", ")}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "List the moves going on, newest first, and the machines a session can move to",
  ),
);

const movesStart = Command.make(
  "start",
  {
    session: Argument.String("session").pipe(
      Argument.withDescription("The OpenCode session to move, top-level"),
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription("The machine it moves to, from upkeep moves list"),
    ),
    from: Flag.String("from").pipe(
      Flag.withDescription(
        "The machine it's on; without it, the online machine that has it",
      ),
      Flag.optional,
    ),
    wait: Flag.Boolean("wait").pipe(
      Flag.withDescription(
        "Print what it does until it has landed, waits for its machine, or fails",
      ),
      Flag.withDefault(false),
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;

      let move = yield* client.chat.move({
        payload: {
          session: input.session,
          to: input.to,
          ...(Option.isSome(input.from) && { from: input.from.value }),
        },
      });

      let said: string | null = null;

      while (true) {
        if (!input.json && move.message !== said)
          yield* Console.log(moveLine(move));

        said = move.message;

        if (!input.wait || move.state !== "moving") break;

        yield* Effect.sleep("2 seconds");

        const id = move.id;

        move =
          (yield* client.chat.moves()).moves.find((each) => each.id === id) ??
          move;
      }

      if (input.json) yield* Console.log(JSON.stringify(move, null, 2));
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Move a session and everything under it to another machine, as the dashboard's Move does: it stops a running turn, carries the checkouts' changes and archives the originals once the copy has the handoff. To a machine that's off, it waits on the server until that machine is back.",
  ),
);

const movesCancel = Command.make(
  "cancel",
  { move: moveId, json, server },
  Effect.fn(
    function* (input) {
      const move = yield* (yield* Client).chat.cancelMove({
        params: { id: input.move },
      });

      yield* Console.log(
        input.json ? JSON.stringify(move, null, 2) : moveLine(move),
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Cancel a move that waits for its machine, leaving the originals where they are",
  ),
);

const moves = Command.make("moves").pipe(
  Command.withDescription(
    "Move sessions between machines, as the dashboard's Move does",
  ),
  Command.withSubcommands([movesList, movesStart, movesCancel]),
);

const scheduleRun = Argument.String("run").pipe(
  Argument.withDescription("The ID of the run whose agent session it's on"),
);

const schedulesList = Command.make(
  "list",
  { run: scheduleRun, server, json },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const found = yield* client.runs.schedules({ params: { id: input.run } });

      if (input.json) return yield* Console.log(JSON.stringify(found, null, 2));

      if (found.session === null) {
        return yield* Console.log("That run had no agent session");
      }

      if (found.schedules.length === 0) {
        return yield* Console.log(`No schedules on ${found.session}`);
      }

      for (const each of found.schedules) {
        yield* Console.log(
          `${each.id}  ${each.status}  ${each.when}  ${each.name ?? each.prompt}`,
        );
      }
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "List the schedules on the agent's session a run worked in",
  ),
);

const scheduleChange = (action: "pause" | "resume" | "delete") =>
  Command.make(
    action,
    {
      run: scheduleRun,
      schedule: Argument.String("schedule").pipe(
        Argument.withDescription("The schedule's ID, sch_…"),
      ),
      server,
    },
    Effect.fn(
      function* (input) {
        const client = yield* Client;
        const target = yield* runSession(input.run);

        const queued = yield* client.attention.command({
          payload: {
            kind: `schedule-${action}`,
            ...target,
            schedule: input.schedule,
          },
        });

        yield* Console.log(`Queued on ${target.worker} as ${queued.id}`);
      },
      (effect, input) => Effect.provide(effect, adminClient(input.server)),
    ),
  ).pipe(
    Command.withDescription(
      `${action[0]?.toUpperCase()}${action.slice(1)} a schedule on the agent's session a run worked in`,
    ),
  );

/** `every 30 minutes` as OpenCode takes it, from the word before the rest. */
const whenOf = (text: string): Domain.ScheduleWhen | null => {
  const [kind = "", ...rest] = text.trim().split(/\s+/);
  const value = rest.join(" ");

  if (value === "") return null;

  switch (kind) {
    case "in":
      return { in: value };
    case "at":
      return { at: value };
    case "every":
      return { every: value };
    case "cron":
      return { cron: value };
    default:
      return null;
  }
};

const schedulesAdd = Command.make(
  "add",
  {
    run: scheduleRun,
    when: Argument.String("when").pipe(
      Argument.withDescription(
        'When it wakes: "in 2 hours", "at 2026-11-16T09:00", "every 30 minutes" or "cron 0 9 * * *"',
      ),
      Argument.mapEffect((value) => {
        const when = whenOf(value);

        return when === null
          ? Effect.fail(
              new CliError.InvalidValue({
                option: "when",
                value,
                expected: '"in …", "at …", "every …" or "cron …"',
                kind: "argument",
              }),
            )
          : Effect.succeed(when);
      }),
    ),
    prompt: Argument.String("prompt").pipe(
      Argument.withDescription("What to tell the agent when it wakes"),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("A name to show it by"),
      Flag.optional,
    ),
    condition: Flag.String("condition").pipe(
      Flag.withDescription("A shell command that must pass before it wakes"),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const target = yield* runSession(input.run);
      const name = Option.getOrUndefined(input.name);
      const condition = Option.getOrUndefined(input.condition);

      const queued = yield* client.attention.command({
        payload: {
          kind: "schedule-add",
          ...target,
          when: input.when,
          prompt: input.prompt,
          ...(name !== undefined && { name }),
          ...(condition !== undefined && { condition }),
        },
      });

      yield* Console.log(`Queued on ${target.worker} as ${queued.id}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Schedule a prompt in the agent's session a run worked in",
  ),
);

const schedules = Command.make("schedules").pipe(
  Command.withDescription(
    "See and change the OpenCode schedules on a run's agent session",
  ),
  Command.withSubcommands([
    schedulesList,
    schedulesAdd,
    scheduleChange("pause"),
    scheduleChange("resume"),
    scheduleChange("delete"),
  ]),
);

const shepherdTarget = Argument.String("pr").pipe(
  Argument.withDescription(
    "The pull request: its URL, owner/name#123, owner/name:branch for a branch waiting for one, or its ID from upkeep shepherd list",
  ),
);

/** The Shepherd pull request a target names, or a usage error. */
const shepherdPr = Effect.fnUntraced(function* (text: string) {
  const client = yield* Client;
  const { prs } = yield* client.shepherd.get();
  const found = Shepherd.find(prs, Shepherd.targetOf(text));

  if (Option.isNone(found))
    return yield* new UsageError({
      message: `Shepherd isn't looking after ${text}; see upkeep shepherd list`,
    });

  return found.value;
});

const repoHoursWords: Record<Domain.ShepherdHours, string> = {
  work: "working hours only",
  any: "any time",
};

const shepherdList = Command.make(
  "list",
  { json, server },
  Effect.fn(
    function* (input) {
      const page = yield* (yield* Client).shepherd.get();

      if (input.json) return yield* Console.log(JSON.stringify(page, null, 2));

      if (page.paused)
        yield* Console.log(
          "Shepherd is paused: nothing is read or fixed until upkeep shepherd carry-on.\n",
        );

      if (page.prs.length === 0)
        yield* Console.log("Shepherd isn't looking after any pull requests.");

      for (const pr of page.prs) yield* Console.log(Shepherd.line(pr));

      if (page.held.length > 0)
        yield* Console.log(
          `\n${page.held.length} held for your answer: upkeep shepherd answer <run> approve|send-back|drop`,
        );

      if (page.repos.length > 0) yield* Console.log("\nRepositories:");

      for (const repo of page.repos)
        yield* Console.log(
          `  ${repo.repo}  ${repo.setting}${repo.chosen ? "" : " (where it starts)"}${repo.hours === null ? "" : `, ${repoHoursWords[repo.hours]}`}`,
        );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "List the pull requests Shepherd looks after, with their settings and states, and the repositories' settings",
  ),
);

const shepherdAdd = Command.make(
  "add",
  {
    target: Argument.String("pr").pipe(
      Argument.withDescription(
        "The pull request, as its URL or owner/name#123, or a pushed branch as owner/name:branch, which joins once its pull request opens",
      ),
    ),
    theirs: Flag.Boolean("theirs").pipe(
      Flag.withDescription(
        "It's someone else's pull request: it starts at strict, and asks you to pick a setting",
      ),
      Flag.withDefault(false),
    ),
    session: Flag.String("session").pipe(
      Flag.withDescription("The OpenCode session it was pushed from"),
      Flag.optional,
    ),
    export: Flag.String("export").pipe(
      Flag.withDescription(
        "A file holding that session as opencode session export wrote it, which fixes start from a copy of",
      ),
      Flag.optional,
    ),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("The Plannotator Inbox thread it was pushed from"),
      Flag.optional,
    ),
    machine: Flag.String("machine").pipe(
      Flag.withDescription("The machine it was pushed from"),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const fs = yield* FileSystem.FileSystem;
      const target = Shepherd.targetOf(input.target);

      if (target.kind !== "pr" && target.kind !== "branch")
        return yield* new UsageError({
          message: `Give a pull request's URL, owner/name#123 or owner/name:branch, not ${input.target}`,
        });

      const found = yield* Shepherd.resolve(target);

      const exported = yield* Option.match(input.export, {
        onNone: () => Effect.succeed(Option.none<string>()),
        onSome: (file) => fs.readFileString(file).pipe(Effect.map(Option.some)),
      });

      const session = Option.orElse(input.session, () =>
        Option.flatMap(exported, Shepherd.exportedSession),
      );

      if (Option.isSome(exported) && Option.isNone(session))
        return yield* new UsageError({
          message: `${Option.getOrElse(input.export, () => "The export")} isn't an OpenCode session export; give its session with --session`,
        });

      const pr = yield* client.shepherd.add({
        payload: {
          ...found,
          theirs: input.theirs,
          ...(Option.isSome(session) && { session: session.value }),
          ...(Option.isSome(exported) && { export: exported.value }),
          ...(Option.isSome(input.thread) && { thread: input.thread.value }),
          ...(Option.isSome(input.machine) && {
            machine: input.machine.value,
          }),
        },
      });

      yield* Console.log(
        pr.number === null
          ? `Shepherd has ${Shepherd.nameOf(pr)}, and takes its pull request once it opens`
          : `Shepherd is looking after ${Shepherd.nameOf(pr)} at ${pr.setting}${pr.confirm ? ", until you pick a setting" : ""}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Hand Shepherd a pull request, or a pushed branch with none yet, with the session it was pushed from. Adding one again updates it.",
  ),
);

const shepherdRemove = Command.make(
  "remove",
  { pr: shepherdTarget, server },
  Effect.fn(
    function* (input) {
      const pr = yield* shepherdPr(input.pr);

      yield* (yield* Client).shepherd.remove({ params: { id: pr.id } });
      yield* Console.log(
        `Shepherd stopped looking after ${Shepherd.nameOf(pr)}, and deleted what it kept of it`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Stop looking after a pull request, deleting its session export. What Shepherd pushed stays.",
  ),
);

const shepherdLevels = [...Domain.ShepherdSetting.literals, "default"] as const;

const shepherdLevel = Command.make(
  "level",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription(
        "A pull request, as for upkeep shepherd remove, or owner/name for the repository's setting",
      ),
    ),
    setting: Argument.Literals("setting", shepherdLevels).pipe(
      Argument.withDescription(
        "hands-off, light, standard or strict; default takes the repository's on a pull request, or where a repository starts",
      ),
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const target = Shepherd.targetOf(input.target);
      const setting = input.setting === "default" ? null : input.setting;

      if (target.kind === "repo") {
        const [owner = "", name = ""] = target.repo.split("/");

        const saved = yield* client.shepherd.repo({
          params: { owner, name },
          payload: { setting },
        });

        return yield* Console.log(
          `${saved.repo} is ${saved.setting}${saved.chosen ? "" : ", where it starts"}`,
        );
      }

      const pr = yield* shepherdPr(input.target);

      const saved = yield* client.shepherd.level({
        params: { id: pr.id },
        payload: { setting },
      });

      yield* Console.log(
        `${Shepherd.nameOf(saved)} is ${saved.setting}${saved.override === null ? ", its repository's" : ""}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Set how much Shepherd does without asking, for one pull request or a whole repository",
  ),
);

const shepherdHours = Command.make(
  "hours",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription(
        "A pull request, as for upkeep shepherd remove, or owner/name for the repository's hours",
      ),
    ),
    hours: Argument.Literals("hours", ["work", "any", "default"] as const).pipe(
      Argument.withDescription(
        "work for working hours only, any for any time; default takes the repository's on a pull request, or where your work sites put a repository",
      ),
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const target = Shepherd.targetOf(input.target);
      const hours = input.hours === "default" ? null : input.hours;
      const words = { work: "working hours only", any: "any time" } as const;

      if (target.kind === "repo") {
        const [owner = "", name = ""] = target.repo.split("/");

        const saved = yield* client.shepherd.repoHours({
          params: { owner, name },
          payload: { hours },
        });

        return yield* Console.log(
          `${saved.repo} is ${saved.hours === null ? "on your work sites' hours" : words[saved.hours]}`,
        );
      }

      const pr = yield* shepherdPr(input.target);

      const saved = yield* client.shepherd.hours({
        params: { id: pr.id },
        payload: { hours },
      });

      yield* Console.log(
        `${Shepherd.nameOf(saved)} is ${saved.hours === null ? "on its repository's hours" : words[saved.hours]}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Set when Shepherd may read and fix a pull request or a repository's: working hours only, or any time",
  ),
);

/** Pause all of Shepherd, or carry on, and say which. */
const pauseShepherd = (paused: boolean, said: string) =>
  Effect.gen(function* () {
    yield* (yield* Client).shepherd.pause({ payload: { paused } });
    yield* Console.log(said);
  });

const shepherdPause = Command.make("pause", { server }, (input) =>
  pauseShepherd(
    true,
    "Shepherd is paused: nothing is read or fixed until upkeep shepherd carry-on",
  ).pipe(Effect.provide(adminClient(input.server))),
).pipe(Command.withDescription("Pause all of Shepherd"));

const shepherdCarryOn = Command.make("carry-on", { server }, (input) =>
  pauseShepherd(false, "Shepherd is carrying on").pipe(
    Effect.provide(adminClient(input.server)),
  ),
).pipe(Command.withDescription("Carry on after pausing Shepherd"));

const answered = {
  approve: "Approved",
  "send-back": "Sent back",
  drop: "Dropped",
} as const;

const shepherdAnswerFix = Command.make(
  "answer",
  {
    run: Argument.String("run").pipe(
      Argument.withDescription(
        "The held fix's run, as upkeep shepherd events shows it",
      ),
    ),
    answer: Argument.Literals("answer", [
      "approve",
      "send-back",
      "drop",
    ] as const).pipe(
      Argument.withDescription(
        "approve pushes it, or agrees with one that changed nothing; send-back gives the next fix your note; drop lets it go",
      ),
    ),
    note: Flag.String("note").pipe(
      Flag.withDescription("What the next fix should do differently"),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const answer = input.answer === "send-back" ? "revise" : input.answer;

      const fix = yield* (yield* Client).shepherd.answer({
        params: { run: input.run },
        payload: Option.match(input.note, {
          onNone: () => ({ answer }),
          onSome: (note) => ({ answer, note }),
        }),
      });

      yield* Console.log(
        `${answered[input.answer]}: ${fix.worker} acts on it within a minute`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Answer a fix Shepherd holds for you, as its Inbox question and the dashboard do",
  ),
);

const shepherdStop = Command.make(
  "stop",
  {
    pr: shepherdTarget,
    reason: Flag.String("reason").pipe(
      Flag.withDescription("Why, shown with it until it's resumed"),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const pr = yield* shepherdPr(input.pr);

      yield* (yield* Client).shepherd.stop({
        params: { id: pr.id },
        payload: Option.match(input.reason, {
          onNone: () => ({}),
          onSome: (reason) => ({ reason }),
        }),
      });

      yield* Console.log(`Shepherd stopped fixing ${Shepherd.nameOf(pr)}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Stop fixing a pull request until it's resumed, keeping it in the list",
  ),
);

const shepherdResume = Command.make(
  "resume",
  { pr: shepherdTarget, server },
  Effect.fn(
    function* (input) {
      const pr = yield* shepherdPr(input.pr);

      yield* (yield* Client).shepherd.resume({ params: { id: pr.id } });
      yield* Console.log(
        `Shepherd is looking after ${Shepherd.nameOf(pr)} again`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Start fixing a stopped pull request again"));

/** The OpenCode session holding a stack, from `--session` or `$OPENCODE_SESSION_ID`. */
const holder = Flag.String("session").pipe(
  Flag.withDescription(
    "The OpenCode session working on the stack, $OPENCODE_SESSION_ID by default",
  ),
  Flag.withFallbackConfig(Config.String("OPENCODE_SESSION_ID")),
);

const shepherdHold = Command.make(
  "hold",
  {
    pr: shepherdTarget,
    session: holder,
    wait: Flag.Int("wait").pipe(
      Flag.withDescription(
        "Minutes to wait for a fix Shepherd is already running to end, 30 by default",
      ),
      Flag.withDefault(30),
    ),
    json,
    server,
  },
  Effect.fn(
    function* (input) {
      const pr = yield* shepherdPr(input.pr);

      const held = yield* Shepherd.hold(pr, input.session, {
        wait: Duration.minutes(input.wait),
        interval: Duration.seconds(15),
      });

      // Out of time with a fix still running, as a watch ends
      if (held.running) watchEnd = 124;

      yield* Console.log(
        input.json
          ? JSON.stringify(held, null, 2)
          : Shepherd.holdLines(held, input.session, input.wait).join("\n"),
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Before working on a stack, stop Shepherd on every layer of it for your session, wait for a fix it's already running to end, and say what it pushed so you fetch it first. A push from the session through dot git commit, or shepherd release, lets go. Exits 124 when a fix is still running after --wait.",
  ),
);

const shepherdRelease = Command.make(
  "release",
  { session: holder, server },
  Effect.fn(
    function* (input) {
      const released = yield* (yield* Client).shepherd.release({
        payload: { session: input.session },
      });

      yield* Console.log(
        released.length === 0
          ? `Session ${input.session} holds nothing of Shepherd's`
          : `Shepherd carries on with ${released.map(Shepherd.nameOf).join(", ")}`,
      );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Let Shepherd carry on with everything your session holds, such as after a gh stack push with no commit; dot git commit --push does it for you",
  ),
);

/**
 * The repository and number a target names: a pull request as given, read
 * without the server, or one of Shepherd's, looked up on it.
 */
const pullOf = Effect.fnUntraced(function* (
  text: string,
  server: Option.Option<string>,
) {
  const target = Shepherd.targetOf(text);

  if (target.kind === "pr") return { repo: target.repo, number: target.number };

  if (Option.isNone(server))
    return yield* new UsageError({
      message: `Give ${text} as a pull request URL or owner/name#123, or set $UPKEEP_SERVER to find it among Shepherd's`,
    });

  const pr = yield* shepherdPr(text).pipe(
    Effect.provide(adminClient(server.value)),
  );

  if (pr.number === null)
    return yield* new UsageError({
      message: `${Shepherd.nameOf(pr)} has no pull request yet`,
    });

  return { repo: pr.repo, number: pr.number };
});

const shepherdEvents = Command.make(
  "events",
  { pr: shepherdTarget, json, server },
  Effect.fn(
    function* (input) {
      const client = yield* Client;
      const pr = yield* shepherdPr(input.pr);

      const [events, fixes] = yield* Effect.all([
        client.shepherd.events({ params: { id: pr.id } }),
        client.shepherd.fixes({ params: { id: pr.id } }),
      ]);

      if (input.json)
        return yield* Console.log(JSON.stringify({ events, fixes }, null, 2));

      yield* Console.log(Shepherd.line(pr));

      if (events.length === 0) yield* Console.log("\nNothing noticed yet.");

      for (const event of events)
        yield* Console.log(
          `\n${new Date(event.at).toISOString()}  ${event.kind}  ${event.trusted ? (event.run === null ? "waiting for a fix" : `taken by ${event.run}`) : "not acted on: untrusted"}\n  ${event.title}${event.url === null ? "" : `\n  ${event.url}`}`,
        );

      for (const fix of fixes)
        yield* Console.log(
          `\nFix ${fix.run} on ${fix.worker}: ${fix.state}${fix.outcome === null ? "" : `, ${fix.outcome}`}${fix.row === null ? "" : ` as "${fix.row}"`}${fix.commit === null ? "" : `, ${fix.pushed ? "pushed" : "held"} ${fix.commit.slice(0, 7)}`}`,
        );
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Show what Shepherd noticed on a pull request, newest first, with what it won't act on because it came from someone untrusted, and its fixes",
  ),
);

const shepherdReviews = Command.make(
  "reviews",
  { pr: shepherdTarget, json, server: Flag.optional(server) },
  Effect.fn("shepherdReviews")(function* (input) {
    const { repo, number } = yield* pullOf(input.pr, input.server);
    const full = yield* ShepherdPullRequests.read(repo, number);

    yield* Console.log(
      input.json
        ? JSON.stringify({ repo, ...full }, null, 2)
        : Shepherd.reviewsMarkdown(repo, full),
    );
  }),
).pipe(
  Command.withDescription(
    "Print a pull request's checks, reviews and review threads once: every unresolved thread in full, newest review first",
  ),
);

/** What a watch exited with, read when the CLI ends. */
let watchEnd: Shepherd.WatchEnd | null = null;

const shepherdWatch = Command.make(
  "watch",
  {
    pr: shepherdTarget,
    stopOn: Flag.Literals("stop-on", Shepherd.stopOns).pipe(
      Flag.withDescription(
        "Stop early on a failed check, or on review feedback: a new review, thread or comment, or a thread already unanswered at the start",
      ),
      Flag.atLeast(0),
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription("Minutes before it gives up, 60 by default"),
      Flag.withDefault(60),
    ),
    interval: Flag.Int("interval").pipe(
      Flag.withDescription("Seconds between reads, 30 by default"),
      Flag.withDefault(30),
    ),
    server: Flag.optional(server),
  },
  Effect.fn("shepherdWatch")(function* (input) {
    const { repo, number } = yield* pullOf(input.pr, input.server);

    watchEnd = yield* Shepherd.watch(repo, number, {
      stopOn: new Set(input.stopOn),
      timeout: Duration.minutes(input.timeout),
      interval: Duration.seconds(input.interval),
    });
  }),
).pipe(
  Command.withDescription(
    "Follow a pull request's checks and reviews until they settle, a line for each as it comes. Exits 0 when everything passed, 1 on a failed check, 3 when stopped on review feedback, and 124 out of time.",
  ),
);

const shepherd = Command.make("shepherd").pipe(
  Command.withDescription(
    "Look after your pull requests once you push: CI, checks, reviews and conflicts, fixed from a copy of your session",
  ),
  Command.withSubcommands([
    shepherdList,
    shepherdAdd,
    shepherdRemove,
    shepherdLevel,
    shepherdHours,
    shepherdStop,
    shepherdResume,
    shepherdHold,
    shepherdRelease,
    shepherdPause,
    shepherdCarryOn,
    shepherdAnswerFix,
    shepherdEvents,
    shepherdWatch,
    shepherdReviews,
  ]),
);

const reportIdArg = Argument.String("report").pipe(
  Argument.withDescription("The report's ID, from upkeep reports list"),
);

const reportsList = Command.make(
  "list",
  { server },
  Effect.fn(
    function* (_input) {
      const list = yield* (yield* Client).reports.list();

      if (list.length === 0) {
        yield* Console.log("No reports configured.");

        return;
      }

      for (const item of list) {
        const when = item.definition.schedule ?? "manual";
        const latest = item.latest?.headline ?? "never run";

        yield* Console.log(
          `${item.definition.id.padEnd(20)}  ${item.definition.kind.padEnd(10)}  ${when.padEnd(15)}  ${item.definition.title}  (${latest})`,
        );
      }
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("List configured reports"));

const reportsRun = Command.make(
  "run",
  { id: reportIdArg, server },
  Effect.fn(
    function* (input) {
      const queued = yield* (yield* Client).reports.run({
        params: { id: input.id },
      });

      yield* Console.log(`Queued report ${input.id} (run ${queued.id})`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Run a report now"));

const reportsDelete = Command.make(
  "delete",
  { id: reportIdArg, server },
  Effect.fn(
    function* (input) {
      yield* (yield* Client).reports.remove({ params: { id: input.id } });
      yield* Console.log(`Deleted report ${input.id}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(Command.withDescription("Delete a report and its history"));

const reportsExport = Command.make(
  "export",
  {
    id: reportIdArg,
    entry: Flag.String("entry").pipe(
      Flag.withDescription(
        "The entry's ID, from the report's history; the latest by default",
      ),
      Flag.optional,
    ),
    format: Flag.ChoiceWithValue("format", [
      ["html", "html"],
      ["markdown", "markdown"],
    ] as const).pipe(
      Flag.withDescription("html (a standalone page) or markdown"),
      Flag.withDefault("html"),
    ),
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription(
        "Where to save it, - for the standard output; <id>-<date>.html or .md here by default",
      ),
      Flag.optional,
    ),
    server,
  },
  Effect.fn(
    function* (input) {
      const fs = yield* FileSystem.FileSystem;
      const client = yield* Client;
      const params = { id: input.id };

      const query = Option.match(input.entry, {
        onNone: () => ({}),
        onSome: (entry) => ({ entry }),
      });

      const file =
        input.format === "html"
          ? yield* client.reports.exportHtml({ params, query })
          : yield* client.reports.exportMarkdown({ params, query });

      const output = Option.getOrElse(
        input.output,
        () =>
          /filename="([^"]+)"/.exec(file.headers["content-disposition"])?.[1] ??
          `${input.id}.${input.format === "html" ? "html" : "md"}`,
      );

      if (output === "-") {
        yield* Console.log(file.body);

        return;
      }

      yield* fs.writeFileString(output, file.body);
      yield* Console.log(`Saved ${output}`);
    },
    (effect, input) => Effect.provide(effect, adminClient(input.server)),
  ),
).pipe(
  Command.withDescription(
    "Save a report's latest or chosen entry as a standalone HTML page or Markdown",
  ),
);

const reportsCommand = Command.make("reports").pipe(
  Command.withDescription(
    "Configured structured and agent reports, managed in Upkeep",
  ),
  Command.withSubcommands([
    reportsList,
    reportsRun,
    reportsExport,
    reportsDelete,
  ]),
);

const upkeep = Command.make("upkeep").pipe(
  Command.withDescription("Keep repositories and their consumers up to date"),
  Command.withSubcommands([
    status,
    jobs,
    run,
    change,
    assist,
    extension,
    nativeHostCommand,
    runs,
    log,
    cancel,
    retry,
    dismiss,
    unpark,
    pause,
    resume,
    repos,
    reportsCommand,
    notes,
    tasks,
    moves,
    schedules,
    shepherd,
    serve,
    worker,
    selfUpdateCommand,
    github,
    admins,
    workers,
    backups,
    agent,
    mcp,
  ]),
);

// SIGTERM is a request to stop, as from Docker or the Home Assistant
// Supervisor, so stopping because of it exits with 0. Ctrl-C still exits
// with 130.
let terminated = false;

process.once("SIGTERM", () => {
  terminated = true;
});

upkeep.pipe(
  Command.run({ version }),
  Effect.provide(
    Layer.mergeAll(
      Jobs.catalogue,
      // A worker tool's result, or MCP, has stdout, so its log goes to stderr
      workersLayer.pipe(Layer.provide(RunLog.RunLog.stderr)),
      layerOptions.pipe(Layer.provide(layerAdminEnv)),
    ).pipe(
      Layer.provideMerge(ghLayer()),
      Layer.provideMerge(
        Layer.mergeAll(FetchHttpClient.layer, BunServices.layer),
      ),
    ),
  ),
  BunRuntime.runMain({
    teardown: (exit, onExit) =>
      drained && Exit.isSuccess(exit)
        ? onExit(drainedExitCode)
        : watchEnd !== null && Exit.isSuccess(exit)
          ? onExit(watchEnd)
          : terminated &&
              Exit.isFailure(exit) &&
              Cause.hasInterruptsOnly(exit.cause)
            ? onExit(0)
            : Runtime.defaultTeardown(exit, onExit),
  }),
);
