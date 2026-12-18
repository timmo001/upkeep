/**
 * The upkeep plugin's TUI part, built to `dist/tui.js`. C4 rewrites it in
 * wave 3; until then it shows nothing.
 */
import { Plugin } from "@opencode/plugin/tui";

export default Plugin.define({
  id: "upkeep",
  setup() {
    return () => undefined;
  },
});
