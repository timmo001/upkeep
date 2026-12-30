/**
 * A run's shell gets no GitHub login, against a stand-in for OpenCode's
 * sessions: its subagents too, anything that can't be told apart, and the
 * worker's shell lock is lifted only here.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for the plugin to look at */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  bwrapOptions,
  hiding,
  make,
  refusal,
  shellLock,
  withoutLogin,
  type Session,
} from "./login";

const home = join(import.meta.dir, "..", "node_modules", ".cache", "login");
const folder = join(home, "no-github-login");
const env = { HOME: home };

mkdirSync(home, { recursive: true });

const run = { upkeep: { run: "run_1" } };
const care = { upkeep: { run: "run_2", machineCare: true } };
const other = { action: "shell", resource: "gh *", effect: "deny" } as const;

const sessions = {
  fix: { metadata: run, permissions: [other, shellLock] },
  subagent: { parentID: "fix" },
  care: { metadata: care },
  helper: { parentID: "care" },
  unclear: { metadata: { upkeep: { run: "run_3", machineCare: "yes" } } },
  coordinated: {
    metadata: { upkeep: { coordinator: "upkeep" } },
    permissions: [shellLock],
  },
} satisfies Record<string, Session<string>>;

const open = () => {
  const allowed: Array<readonly [string, unknown]> = [];

  const login = make<string, string>(
    {
      get: (id) => {
        const session: Session<string> | undefined = new Map<
          string,
          Session<string>
        >(Object.entries(sessions)).get(id);

        return session === undefined
          ? Effect.fail("gone")
          : Effect.succeed(session);
      },
      allow: (id, permissions) =>
        Effect.sync(() => {
          allowed.push([id, permissions]);
        }),
    },
    folder,
    env,
  );

  const shell = async (sessionID: string, command = "gh api user") => {
    const event = {
      tool: "shell",
      sessionID,
      input: { command, workdir: "/" },
    };

    await Effect.runPromise(login.beforeTool(event));

    return event.input;
  };

  return { login, shell, allowed };
};

const unhidden = () => ({
  command: withoutLogin(folder, "gh api user"),
  workdir: "/",
});

const locked = () => ({
  command: `${hiding(folder, env)}${withoutLogin(folder, "gh api user")}`,
  workdir: "/",
});

test("a run's commands, and its subagents', start with no login and it hidden", async () => {
  const { shell } = open();

  expect(await shell("fix")).toEqual(locked());
  expect(await shell("subagent")).toEqual(locked());
});

test("a session that can't be read, or whose mark can't, is hidden from", async () => {
  expect(await open().shell("gone")).toEqual(locked());
  expect(await open().shell("unclear")).toEqual(locked());
});

test("a machine care run, and its subagents, get no bwrap", async () => {
  const { shell } = open();

  expect(await shell("care")).toEqual(unhidden());
  expect(await shell("helper")).toEqual(unhidden());
});

test("a command copied from an earlier one is wrapped once", async () => {
  const { shell } = open();
  const copied = locked().command;

  expect(await shell("fix", copied)).toEqual(locked());
  expect(await shell("care", copied)).toEqual(unhidden());
});

test("what holds a login is hidden where it exists, and tokens are unset", () => {
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  mkdirSync(join(home, ".config", "upkeep"), { recursive: true });
  writeFileSync(join(home, ".config", "upkeep", "server.env.old"), "");
  writeFileSync(join(home, ".config", "upkeep", "client.json"), "");

  const options = bwrapOptions(folder, {
    ...env,
    SOME_BEARER: `gho_${"a".repeat(36)}`,
  }).join(" ");

  expect(options).toContain(`--tmpfs ${join(home, ".config", "gh")}`);
  expect(options).toContain("server.env.old");
  expect(options).not.toContain("client.json");
  expect(options).not.toContain("github-bot");
  expect(options).toContain("--unsetenv SOME_BEARER");
});

test("another session's command is left as it was", async () => {
  expect(await open().shell("coordinated")).toEqual({
    command: "gh api user",
    workdir: "/",
  });
});

test("a run's command that names the login or clears the environment is refused", async () => {
  const { login } = open();

  const tried = (command: string) =>
    Effect.runPromise(
      login
        .beforeTool({ tool: "shell", sessionID: "fix", input: { command } })
        .pipe(
          Effect.as("ran"),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
    );

  for (const command of [
    "env -u GH_CONFIG_DIR -u GH_TOKEN bash -c 'gh api user'",
    "unset GITHUB_TOKEN",
    'curl -H "Authorization: Bearer $DOT_GH_MCP_BEARER" https://api.github.com/user',
    "GH_CONFIG_DIR=$HOME/.config/gh ls",
    "cat ~/.config/gh/x",
    "cat $XDG_CONFIG_HOME/gh/hosts.yml",
    "cat ~/.config/github-bot/token",
    "env -i bash",
    "/usr/bin/env -u HOME -i bash",
    "env - bash",
    "env --ignore-environment bash",
    "exec -c bash",
  ])
    expect([command, await tried(command)]).toEqual([command, refusal]);

  for (const command of [
    "env",
    "env FOO=1 mise run check",
    "env grep -i x",
    "docker run --env -i",
    "git commit -m 'Use gh-dash in .config/gh-dash'",
    withoutLogin(folder, "mise run check"),
  ])
    expect([command, await tried(command)]).toEqual([command, "ran"]);
});

test("only a run's session has its shell lock lifted", async () => {
  const { login, allowed } = open();

  for (const id of ["fix", "coordinated", "subagent", "gone"])
    await Effect.runPromise(login.onPrompt(id));

  expect(allowed).toEqual([["fix", [other]]]);
});
