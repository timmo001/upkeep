/**
 * The Upkeep CLI's command tree. Every command lives here so help and
 * completions come from one place: the commands that are the CLI's own
 * (`serve`, `worker`, `selftest`, `self-update`, `pair`, `token issue`,
 * `ops`, `status`, `moves`, and `import`, the switch's one-off from `@upkeep/migrate`), and one
 * group per other service, generated from the ops table so an operation added to a
 * contract is a command with no further work.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop-effect/no-manual-tagged-construction, anti-slop/no-conditional-empty-object-spread -- the commands are generated from the ops table, so inputs and failures are generic, and the exit codes are plain data */
import { MachineId } from "@upkeep/api/ids";
import { protocol } from "@upkeep/api/protocol";
import { importCommand } from "@upkeep/migrate/main";
import { serve, ServerMachine, version } from "@upkeep/server";
import { work } from "@upkeep/worker";
import {
  WorkerConfig,
  layer as workerConfig,
} from "@upkeep/worker/runtime/Config";
import { Config, Console, Effect, Option, Redacted, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { hostname } from "node:os";
import { layer as apiLayer } from "./client.ts";
import { load, loadFile } from "./connection.ts";
import { exitCodeFor } from "./drain.ts";
import { exitLimit, ExitLimits } from "./exit-limit.ts";
import { movesCommand, movesService } from "./moves.ts";
import { jsonText, parseJson } from "./ops/codec.ts";
import { withSentFiles } from "./ops/reply-files.ts";
import { follow, run } from "./ops/run.ts";
import { type Operation, operations, services } from "./ops/table.ts";
import { pair } from "./pair.ts";
import { selftest } from "./selftest/selftest.ts";
import { bar, fetch as fetchStatus, json } from "./status.ts";
import { issueFirst, layer as issueLayer } from "./token/issue.ts";
import { manifest } from "./tools/manifest.ts";

/** Sets the process's exit code once the command's output is written. */
const exitWith = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code;
  });

/** A failure as the JSON the caller reads on stderr, then a non-zero exit. */
const refuse = (failure: unknown) =>
  Console.error(JSON.stringify({ error: failure })).pipe(
    Effect.andThen(exitWith(1)),
  );

const serverFlag = Flag.String("server").pipe(
  Flag.withDescription("The server's address, such as https://upkeep.example"),
);

const configFlag = Flag.String("config").pipe(
  Flag.withDescription(
    "The worker's config file, instead of upkeep/worker.json",
  ),
  Flag.optional,
);

const serveCommand = Command.make(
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
  },
  Effect.fnUntraced(function* (options) {
    // The Inbox's waiting list is read from this machine's worker first
    const paired = yield* loadFile.pipe(Effect.orElseSucceed(Option.none));

    const machine = Option.flatMap(paired, (file) =>
      Option.fromNullishOr(file.machine),
    );

    return yield* Option.match(machine, {
      onNone: () => serve(options),
      onSome: (own) =>
        serve(options).pipe(Effect.provideService(ServerMachine, own)),
    });
  }),
).pipe(Command.withDescription("Run the server: the dashboard and its API"));

const workerCommand = Command.make(
  "worker",
  {
    server: serverFlag.pipe(Flag.optional),
    machine: Flag.String("machine").pipe(
      Flag.withDescription("This machine's name, as its token names it"),
      Flag.optional,
    ),
    config: configFlag,
  },
  (options) =>
    Effect.gen(function* () {
      const file = Option.filter(
        yield* loadFile,
        (each) => each.scope === "worker",
      );

      const config = Option.getOrUndefined(options.config);
      const fromEnv = yield* Config.option(Config.Redacted("UPKEEP_TOKEN"));

      const server = Option.orElse(options.server, () =>
        Option.map(file, (each) => each.server),
      );

      const machine = Option.orElse(options.machine, () =>
        Option.flatMap(file, (each) => Option.fromNullishOr(each.machine)),
      );

      const stored = Option.orElse(fromEnv, () =>
        Option.map(file, (each) => each.token),
      );

      // The worker's own file may hold the token, as W1's config says
      const token = Option.isSome(stored)
        ? stored
        : yield* Effect.map(WorkerConfig, (each) => each.token).pipe(
            Effect.provide(workerConfig({ config })),
          );

      if (
        Option.isNone(server) ||
        Option.isNone(machine) ||
        Option.isNone(token)
      )
        return yield* refuse({
          _tag: "NotPaired",
          message:
            "A worker needs its server, machine and token: pair this machine with a worker pairing, or pass --server and --machine with UPKEEP_TOKEN",
        });

      const stopped = yield* work(
        {
          server: server.value,
          // The token names the machine; the server refuses a mismatch at hello
          machine: MachineId.make(machine.value),
          token: token.value,
          ...(config === undefined ? {} : { config }),
        },
        exitLimit(yield* ExitLimits),
      );

      yield* exitWith(exitCodeFor[stopped]);
    }).pipe(Effect.catchTag("NotPaired", refuse)),
).pipe(
  Command.withDescription(
    "Run this machine's worker until it's stopped or a self-update drains it",
  ),
);

const selftestCommand = Command.make("selftest", {}, () =>
  selftest().pipe(
    Effect.andThen(Console.log("selftest passed")),
    Effect.as(0),
    Effect.catchTag("SelftestFailed", (error) =>
      Console.error(
        `selftest failed at "${error.step}": ${error.message}`,
      ).pipe(Effect.as(1)),
    ),
    // What's left of its server and worker can keep the process alive for good
    Effect.flatMap((code) =>
      Effect.callback<never>(() => {
        process.stdout.write("", () =>
          process.stderr.write("", () => process.exit(code)),
        );
      }),
    ),
  ),
).pipe(
  Command.withDescription(
    "Boot a server and a worker on a temporary folder and run a no-op automation",
  ),
);

const selfUpdateCommand = Command.make(
  "self-update",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription(
        "The version to update to, for {version} in the command",
      ),
      Flag.withDefault("latest"),
    ),
    config: configFlag,
  },
  (options) =>
    Effect.gen(function* () {
      const command = (yield* WorkerConfig).selfUpdate;

      if (Option.isNone(command))
        return yield* refuse({
          _tag: "UpdateFailed",
          message: "No self-update command is set in the worker's config",
        });

      const [program, ...args] = command.value.map((part) =>
        part.replaceAll("{version}", options.version),
      );

      if (program === undefined)
        return yield* refuse({
          _tag: "UpdateFailed",
          message: "The self-update command is empty",
        });

      const code = yield* Effect.scoped(
        Effect.flatMap(
          ChildProcess.make(program, args, {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          }),
          (handle) => handle.exitCode,
        ),
      );

      if (code !== 0)
        return yield* refuse({
          _tag: "UpdateFailed",
          message: `${program} exited ${code}`,
        });
    }).pipe(
      Effect.provide(
        workerConfig({ config: Option.getOrUndefined(options.config) }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Run the worker's self-update command by hand, as the server's worker.selfUpdate does",
  ),
);

const pairCommand = Command.make(
  "pair",
  {
    code: Argument.String("code").pipe(
      Argument.withDescription("The pairing code the dashboard gave"),
    ),
    server: serverFlag.pipe(
      Flag.withFallbackConfig(Config.String("UPKEEP_SERVER")),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("What to call this machine's token"),
      Flag.withDefault(hostname()),
    ),
  },
  (options) =>
    pair(options).pipe(
      Effect.flatMap(({ issued, saved }) =>
        Console.log(
          `Paired as a ${issued.token.scope} token named ${issued.token.name}; saved to ${saved}`,
        ),
      ),
      Effect.catchTag("PairingRefused", refuse),
      Effect.provide(FetchHttpClient.layer),
    ),
).pipe(
  Command.withDescription("Complete a pairing and save this machine's token"),
);

const issueCommand = Command.make(
  "issue",
  {
    scope: Flag.String("scope").pipe(
      Flag.withDescription("dashboard or cli; a worker pairs"),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("What to call the token"),
    ),
  },
  (options) =>
    issueFirst(options).pipe(
      Effect.flatMap((issued) =>
        Console.log(Redacted.value(issued.secret)).pipe(
          Effect.andThen(
            Console.error(
              `Issued a ${issued.token.scope} token named ${issued.token.name}; this is the only time its secret is shown`,
            ),
          ),
        ),
      ),
      Effect.catchTags({ ScopeRefused: refuse, NameRefused: refuse }),
      Effect.provide(issueLayer),
    ),
).pipe(
  Command.withDescription(
    "Mint the first token on the server's own host, with no running server",
  ),
);

const tokenCommand = Command.make("token").pipe(
  Command.withDescription("Tokens, offline"),
  Command.withSubcommands([issueCommand]),
);

const opsCommand = Command.make(
  "ops",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the agent tools manifest as JSON"),
      Flag.withDefault(false),
    ),
  },
  ({ json }) =>
    json
      ? Console.log(JSON.stringify(manifest(version)))
      : Console.log(
          [
            `upkeep ${version}, protocol ${protocol}`,
            ...operations.map(
              (op) =>
                `${op.tag}${op.stream ? " (stream)" : ""}  ${op.scopes.join(",")}`,
            ),
          ].join("\n"),
        ),
).pipe(
  Command.withDescription(
    "List the operations; with --json, the agent tools manifest the plugin reads",
  ),
);

const statusCommand = Command.make(
  "status",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDescription(
        "Print the status as JSON, with the bar's and the footer's lines",
      ),
      Flag.withDefault(false),
    ),
    barJson: Flag.Boolean("bar-json").pipe(
      Flag.withDescription(
        "Print only the bar's text, tooltip and class, for a status bar",
      ),
      Flag.withDefault(false),
    ),
  },
  (options) =>
    Effect.gen(function* () {
      const current = yield* fetchStatus.pipe(
        Effect.provide(apiLayer(yield* load)),
      );

      if (options.barJson)
        return yield* Console.log(JSON.stringify(bar(current)));

      if (options.json)
        return yield* Console.log(JSON.stringify(json(current), null, 2));

      yield* Console.log(current.summary);

      for (const item of current.needs) yield* Console.log(`  ${item.title}`);

      yield* Console.log(
        current.workers.length === 0
          ? "No worker is live"
          : `Workers: ${current.workers.join(", ")}`,
      );
    }).pipe(
      // One plain line on stderr, which the bar widget shows as its error
      Effect.catchTags({
        StatusFailed: (error) =>
          Console.error(`upkeep status failed: ${error.message}`).pipe(
            Effect.andThen(exitWith(1)),
          ),
        NotPaired: (error) =>
          Console.error(error.message).pipe(Effect.andThen(exitWith(1))),
        ConnectionInvalid: (error) =>
          Console.error(error.message).pipe(Effect.andThen(exitWith(1))),
      }),
    ),
).pipe(
  Command.withDescription(
    "Show what needs you, the live sessions and the open work; --json and --bar-json are what the desktop bar reads",
  ),
);

const opCommand = (op: Operation) =>
  Command.make(
    op.op,
    {
      json: Flag.String("json").pipe(
        Flag.withDescription(
          "The input as JSON, or - to read it from standard input; none for an operation that takes none",
        ),
        Flag.withDefault(""),
      ),
      retry: Flag.Int("retry").pipe(
        Flag.withDescription(
          "Retry this many times when the server can't be reached; the call's key makes that safe. A start takes no key, so it's never sent again",
        ),
        Flag.withDefault(0),
      ),
    },
    (options) =>
      Effect.gen(function* () {
        const parsed = yield* parseJson(op, yield* jsonText(op, options.json));
        const connection = yield* load;
        const input = yield* withSentFiles(op, connection, parsed);
        const api = apiLayer(connection);

        yield* (
          op.stream
            ? follow(op, input).pipe(
                Stream.runForEach((item) => Console.log(JSON.stringify(item))),
              )
            : run(op, input, { retries: options.retry }).pipe(
                Effect.flatMap((output) => Console.log(JSON.stringify(output))),
              )
        ).pipe(Effect.provide(api));
      }).pipe(
        Effect.catchTags({
          OpFailed: (error) => refuse(error.failure),
          InputInvalid: (error) =>
            refuse({ _tag: error._tag, message: error.message }),
          NotPaired: refuse,
          ConnectionInvalid: (error) =>
            refuse({ _tag: error._tag, message: error.message }),
        }),
      ),
  ).pipe(
    Command.withDescription(
      `${op.description} (scopes: ${op.scopes.join(", ")})${op.keyed ? "; takes a key" : ""}`,
    ),
  );

const serviceCommands = services
  .filter(([service]) => service !== movesService)
  .map(([service, ops]) =>
    Command.make(service).pipe(
      Command.withDescription(`The ${service} service's operations`),
      Command.withSubcommands(ops.map(opCommand)),
    ),
  );

export const upkeep = Command.make("upkeep").pipe(
  Command.withDescription("Keep repositories and their consumers up to date"),
  Command.withSubcommands([
    serveCommand,
    workerCommand,
    selftestCommand,
    selfUpdateCommand,
    pairCommand,
    tokenCommand,
    opsCommand,
    statusCommand,
    importCommand,
    movesCommand,
    ...serviceCommands,
  ]),
);
