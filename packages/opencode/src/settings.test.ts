/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { bwrapOptions } from "./block";
import { coverLock, make, shellLock } from "./login";
import { above, covered, settingsNames, settingsRefusal } from "./settings";

// Not under /tmp, which `covered` refuses
const root = mkdtempSync(
  join(process.env["XDG_CACHE_HOME"] ?? `${process.env["HOME"]}/.cache`, "s-"),
);

afterAll(() => {
  Bun.spawnSync(["chmod", "-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

const home = join(root, "home");
const env = { HOME: home };

const folder = (name: string, hold: boolean) => {
  const path = join(home, name);

  mkdirSync(path, { recursive: true });

  if (!hold) return path;

  for (const each of settingsNames) {
    if (each !== ".opencode") {
      writeFileSync(join(path, each), "{}\n", { mode: 0o444 });
      continue;
    }

    mkdirSync(join(path, each, "held"), { recursive: true });
    chmodSync(join(path, each, "held"), 0o555);
    chmodSync(join(path, each), 0o555);
  }

  return path;
};

const prompted = async (directory: string) => {
  const allowed: Array<ReadonlyArray<unknown>> = [];

  const login = make<string, never>(
    {
      get: () =>
        Effect.succeed({
          metadata: { upkeep: { run: "run_1" } },
          permissions: [shellLock, coverLock],
          location: { directory },
        }),
      allow: (_, permissions) => Effect.sync(() => allowed.push(permissions)),
    },
    join(root, "no-login"),
    env,
  );

  await Effect.runPromise(login.onPrompt("ses"));

  return { login, allowed };
};

test("a run is unlocked only in a folder that's covered", async () => {
  expect((await prompted(folder("covered", true))).allowed).toEqual([[]]);
  expect((await prompted(folder("bare", false))).allowed).toEqual([]);
  expect(covered("/tmp")).toBe(false);

  const under = folder("above/run", true);

  writeFileSync(join(home, "above", "opencode.json"), "{}\n");
  expect(covered(under)).toBe(false);
  expect((await prompted(under)).allowed).toEqual([]);
  // The user's own, in their home folder, is no run's to write
  expect(above(under, join(home, "above"))).toBeUndefined();
});

test("a run's file tools can't write its folder's settings, however they're named", async () => {
  const directory = folder("files", true);
  const { login } = await prompted(directory);

  symlinkSync(".opencode", join(directory, "link"));

  for (const path of [
    "opencode.json",
    `${directory}/opencode.jsonc`,
    ".opencode/plugins/a.ts",
    "link/plugins/a.ts",
    "sub/../opencode.json",
    "sub/opencode.json",
  ]) {
    const exit = await Effect.runPromiseExit(
      login.beforeTool({
        tool: "write",
        sessionID: "ses",
        input: { path, content: "" },
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain(settingsRefusal);
  }
});

test("the shell's block mounts each placeholder read-only", () => {
  const directory = folder("mounted", true);
  const options = bwrapOptions(join(root, "marker"), env, directory).join(" ");

  for (const name of settingsNames)
    expect(options).toContain(
      `--ro-bind ${directory}/${name} ${directory}/${name}`,
    );
});
