/**
 * The real `upkeep worker` command, but with something in the worker's scope
 * that never closes (a step registry swapped for one whose finalizer never
 * ends) and with the limits `exit-limit.test.ts` passes, in ms.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { plugin } from "bun";
import { Duration, Effect } from "effect";
import { Command } from "effect/cli";

plugin({
  name: "a-scope-that-never-closes",
  setup: (build) => {
    // The command tree imports the server, whose dashboard a macro would
    // build on every start
    build.onLoad({ filter: /server\/src\/host\/bundled\.ts$/ }, () => ({
      loader: "ts",
      contents: `
        import { DashboardFiles } from "./DashboardFiles.ts";

        export const layer = DashboardFiles.fromBundle({});
      `,
    }));

    build.onLoad({ filter: /worker\/src\/steps\/registry\.ts$/ }, () => ({
      loader: "ts",
      contents: `
        import { Effect, Layer } from "effect";
        import { registerSteps } from "../runtime/Steps.ts";

        export const layer = Layer.merge(
          registerSteps([]),
          Layer.effectDiscard(Effect.addFinalizer(() => Effect.never)),
        );
      `,
    }));
  },
});

// Imported once the plugin is in place, so the worker gets the swapped registry
const { upkeep } = await import("./commands.ts");
const { ExitLimits } = await import("./exit-limit.ts");

const [stop, firstHangup, secondHangup] = (process.env["TEST_LIMITS"] ?? "")
  .split(",")
  .map(Number);

// The worker's SIGHUP listener and the command's: both are up
const listening = setInterval(() => {
  if (process.listenerCount("SIGHUP") < 2) return;

  clearInterval(listening);
  console.log("listening");
}, 20);

upkeep.pipe(
  Command.run({ version: "0.0.0-test" }),
  Effect.provideService(ExitLimits, {
    stop: Duration.millis(Number(stop)),
    firstHangup: Duration.millis(Number(firstHangup)),
    secondHangup: Duration.millis(Number(secondHangup)),
  }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
