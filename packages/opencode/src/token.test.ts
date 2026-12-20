/**
 * The plugin's token: the environment's, else the one in `upkeep/plugin.env`,
 * so a server started without it in its environment doesn't call as the
 * machine's worker.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginToken, tokenIn } from "./token";

const made: Array<string> = [];

afterEach(() => {
  for (const directory of made.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const configWith = (text: string | undefined) => {
  const directory = mkdtempSync(join(tmpdir(), "upkeep-plugin-token-"));

  made.push(directory);

  if (text !== undefined) {
    mkdirSync(join(directory, "upkeep"));
    writeFileSync(join(directory, "upkeep", "plugin.env"), text);
  }

  return directory;
};

test("the environment's token wins, and without one the file's is used", async () => {
  const XDG_CONFIG_HOME = configWith("UPKEEP_PLUGIN_TOKEN=from-file\n");

  expect(
    await pluginToken({ UPKEEP_PLUGIN_TOKEN: "from-env", XDG_CONFIG_HOME }),
  ).toBe("from-env");
  expect(await pluginToken({ XDG_CONFIG_HOME })).toBe("from-file");
  expect(await pluginToken({ UPKEEP_PLUGIN_TOKEN: "", XDG_CONFIG_HOME })).toBe(
    "from-file",
  );
});

test("no file, no token in it or nowhere to look is no token", async () => {
  expect(await pluginToken({ XDG_CONFIG_HOME: configWith(undefined) })).toBe(
    undefined,
  );
  expect(
    await pluginToken({ XDG_CONFIG_HOME: configWith("OTHER=1\n") }),
  ).toBeUndefined();
  expect(await pluginToken({})).toBeUndefined();
});

test("an empty HOME is nowhere to look, not a .config folder in the working directory", async () => {
  const directory = configWith(undefined);
  const before = process.cwd();

  mkdirSync(join(directory, ".config", "upkeep"), { recursive: true });
  writeFileSync(
    join(directory, ".config", "upkeep", "plugin.env"),
    "UPKEEP_PLUGIN_TOKEN=from-cwd\n",
  );
  process.chdir(directory);

  try {
    expect(await pluginToken({ HOME: "" })).toBeUndefined();
    expect(
      await pluginToken({ HOME: "", XDG_CONFIG_HOME: "" }),
    ).toBeUndefined();
  } finally {
    process.chdir(before);
  }
});

test("a token is read from dotenv text with its quotes and export taken off", () => {
  expect(tokenIn("A=1\nUPKEEP_PLUGIN_TOKEN=upk_abc\n")).toBe("upk_abc");
  expect(tokenIn('export UPKEEP_PLUGIN_TOKEN="upk_abc"')).toBe("upk_abc");
  expect(tokenIn("UPKEEP_PLUGIN_TOKEN='upk_abc'  ")).toBe("upk_abc");
  expect(tokenIn("UPKEEP_PLUGIN_TOKEN=\n")).toBeUndefined();
});
