/**
 * The Upkeep CLI: every command lives in this tree, so help and completions
 * come from one place. Phase 0 has `serve`; the ops layer, agent tools,
 * `worker` and `selftest` come with C4 in wave 3.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { serve, version } from "@upkeep/server";
import { Config, Effect } from "effect";
import { Command, Flag } from "effect/cli";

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
  (options) => serve(options),
).pipe(Command.withDescription("Run the server: the dashboard and its API"));

const upkeep = Command.make("upkeep").pipe(
  Command.withDescription("Keep repositories and their consumers up to date"),
  Command.withSubcommands([serveCommand]),
);

upkeep.pipe(
  Command.run({ version }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
