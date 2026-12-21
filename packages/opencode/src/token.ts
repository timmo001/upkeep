/**
 * The token the plugin calls Upkeep with. One OpenCode process serves every
 * session on a machine, so the scope is the process's, not the session's:
 * `UPKEEP_PLUGIN_TOKEN` when the environment has it, else the same token from
 * `upkeep/plugin.env` (the file the environment is loaded from). Without the
 * fallback, a server started from a shell older than that file calls as the
 * machine's worker, and a coordinator is refused its own tools.
 */
import { join } from "node:path";

const name = "UPKEEP_PLUGIN_TOKEN";

/** The token in dotenv text, with its quotes taken off; nothing when there's none. */
export const tokenIn = (text: string) => {
  for (const line of text.split("\n")) {
    const found = /^\s*(?:export\s+)?UPKEEP_PLUGIN_TOKEN\s*=\s*(.*?)\s*$/.exec(
      line,
    );

    const value = found?.[1]?.replace(/^(["'])(.*)\1$/, "$2");

    if (value !== undefined && value !== "") return value;
  }

  return undefined;
};

/** The notice every session gets when the plugin loads with no plugin token. */
export const missingNotice =
  "Upkeep: this OpenCode has no plugin token (UPKEEP_PLUGIN_TOKEN, or upkeep/plugin.env under the config folder), so its Upkeep calls use this machine's own pairing, which is the worker's, and a coordinator is refused its own tools. Set the token and restart OpenCode.";

/** The plugin token from the environment, else from `plugin.env` under `XDG_CONFIG_HOME` or `~/.config`. */
export const pluginToken = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
) => {
  const given = env[name];

  if (given !== undefined && given !== "") return given;

  const config =
    env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? env.XDG_CONFIG_HOME
      : env.HOME === undefined || env.HOME === ""
        ? undefined
        : join(env.HOME, ".config");

  if (config === undefined) return undefined;

  try {
    return tokenIn(await Bun.file(join(config, "upkeep", "plugin.env")).text());
  } catch {
    return undefined;
  }
};
