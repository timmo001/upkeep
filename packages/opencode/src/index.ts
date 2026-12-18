/**
 * The upkeep OpenCode plugin: Upkeep's operations as the `upkeep` Code Mode
 * namespace, and each session's brief. C4 rewrites it in wave 3 over the new
 * services; until then it adds nothing.
 */
import { Plugin } from "@opencode/plugin/effect";
import { Effect } from "effect";

export default Plugin.define({
  id: "upkeep",
  effect: () => Effect.void,
});
