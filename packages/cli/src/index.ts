/**
 * The Upkeep CLI's entry: runs the command tree in `commands.ts`.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { version } from "@upkeep/server";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { upkeep } from "./commands.ts";

upkeep.pipe(
  Command.run({ version }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
