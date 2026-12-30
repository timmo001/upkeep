/**
 * A run's shell gets no GitHub login, against a stand-in for OpenCode's
 * sessions: its subagents too, anything that can't be told apart, and the
 * worker's shell lock is lifted only here.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for the plugin to look at */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  bwrapOptions,
  hiding,
  make,
  readRefusal,
  refusal,
  searchRefusal,
  shellLock,
  withoutLogin,
  worktreeRefusal,
  writeRefusal,
  type Session,
} from "./login";

const home = join(import.meta.dir, "..", "node_modules", ".cache", "login");
const folder = join(home, "no-github-login");
const env = { HOME: home };

mkdirSync(home, { recursive: true });

const run = { upkeep: { run: "run_1" } };
const care = { upkeep: { run: "run_2", machineCare: true } };
const other = { action: "shell", resource: "gh *", effect: "deny" } as const;

const work = join(home, "work");
const location = { directory: work };

const sessions = {
  fix: { metadata: run, permissions: [other, shellLock], location },
  subagent: { parentID: "fix", location },
  care: { metadata: care },
  helper: { parentID: "care" },
  unclear: { metadata: { upkeep: { run: "run_3", machineCare: "yes" } } },
  coordinated: {
    metadata: { upkeep: { coordinator: "upkeep" } },
    permissions: [shellLock],
  },
} satisfies Record<string, Session<string>>;

const open = (given: { [name: string]: string } = env) => {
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
    given,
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

const locked = (directory: string | undefined = work) => ({
  command: `${hiding(folder, env, directory)}${withoutLogin(folder, "gh api user")}`,
  workdir: "/",
});

test("a run's commands, and its subagents', start with no login and it hidden", async () => {
  const { shell } = open();

  mkdirSync(work, { recursive: true });

  expect(await shell("fix")).toEqual(locked());
  expect(await shell("subagent")).toEqual(locked());
});

test("a session that can't be read, or whose mark can't, is hidden from", async () => {
  const unplaced = {
    command: `${hiding(folder, env)}${withoutLogin(folder, "gh api user")}`,
    workdir: "/",
  };

  expect(await open().shell("gone")).toEqual(unplaced);
  expect(await open().shell("unclear")).toEqual(unplaced);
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
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(join(home, ".local", "state", "opencode"), { recursive: true });
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "service.json"), "");

  const options = bwrapOptions(folder, {
    ...env,
    SOME_BEARER: `gho_${"a".repeat(36)}`,
    UPKEEP_OTHER_TOKEN: "made-up",
    UPKEEP_MACHINE: "station",
  }).join(" ");

  expect(options).toContain(`--tmpfs ${join(home, ".config", "gh")}`);
  expect(options).toContain(`--tmpfs ${join(home, ".config", "upkeep")}`);
  expect(options).toContain(
    `--tmpfs ${join(home, ".local", "state", "opencode")}`,
  );
  expect(options).toContain(
    `/dev/null ${join(home, ".config", "opencode", "service.json")}`,
  );

  expect(options).toContain(`--ro-bind ${home} ${home}`);
  expect(options).not.toContain("github-bot");
  expect(options).toContain("--unsetenv SOME_BEARER");
  expect(options).toContain("--unsetenv UPKEEP_OTHER_TOKEN");
  expect(options).toContain("--unsetenv UPKEEP_ADMIN_TOKEN");
  expect(options).not.toContain("--unsetenv UPKEEP_MACHINE");
});

test("a run writes only its folder and git's, not what git reads to run a program", () => {
  const main = join(home, "main");
  const tree = join(home, "tree");
  const own = join(main, ".git", "worktrees", "tree");
  const other = join(main, ".git", "worktrees", "other");

  rmSync(main, { recursive: true, force: true });
  rmSync(tree, { recursive: true, force: true });

  for (const made of [own, other, tree]) mkdirSync(made, { recursive: true });

  writeFileSync(join(main, ".git", "config"), "");
  writeFileSync(join(tree, ".git"), `gitdir: ${own}\n`);
  writeFileSync(join(own, "gitdir"), `${join(tree, ".git")}\n`);
  writeFileSync(join(own, "commondir"), "../..\n");

  const options = (directory: string) =>
    bwrapOptions(folder, env, directory).join(" ");

  const linked = options(tree);

  for (const open of [tree, join(main, ".git"), own])
    expect(linked).toContain(`--bind ${open} ${open}`);

  for (const sealed of [
    join(main, ".git", "config"),
    join(main, ".git", "hooks"),
    join(tree, ".git"),
    join(own, "commondir"),
    other,
  ])
    expect(linked).toContain(`--ro-bind ${sealed} ${sealed}`);

  expect(linked).not.toContain(`--bind ${main} `);

  // A folder a run points at the home opens nothing
  for (const point of [
    () => symlinkSync(join(home, ".config"), join(work, ".git")),
    () => writeFileSync(join(work, ".git"), `gitdir: ${own}\n`),
  ]) {
    rmSync(join(work, ".git"), { force: true });
    point();

    expect(options(work)).not.toContain(`--bind ${join(home, ".config")}`);
    expect(options(work)).not.toContain(`--bind ${join(main, ".git")}`);
  }

  rmSync(join(work, ".git"), { force: true });

  // Nor does a session in a folder that holds more than its work
  for (const broad of [home, join(home, ".config"), "/"])
    expect(options(broad)).not.toContain(`--bind ${broad} ${broad} `);
});

test("a run's file tools can't read a login, or write outside its folder", async () => {
  const { login } = open();

  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  mkdirSync(join(home, ".config", "upkeep"), { recursive: true });
  rmSync(join(home, "planted"), { force: true });
  symlinkSync(join(home, ".local", "bin", "grep"), join(home, "planted"));

  const tried = (
    sessionID: string,
    tool: string,
    input: { readonly path?: string; readonly patchText?: string },
  ) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID, input }).pipe(
        Effect.as("ran"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  const token = join(home, ".config", "upkeep", "cli.token");

  expect(await tried("fix", "read", { path: token })).toBe(readRefusal);
  expect(await tried("subagent", "grep", { path: "~/.config/upkeep" })).toBe(
    readRefusal,
  );

  for (const [tool, input] of [
    ["write", { path: join(home, ".local", "bin", "grep") }],
    ["write", { path: "~/.zprofile" }],
    ["edit", { path: join(home, "planted") }],
    ["patch", { patchText: "*** Add File: ~/.config/systemd/user/x.service" }],
    ["write", { path: token }],
  ] as const) {
    mkdirSync(join(home, ".config", "systemd"), { recursive: true });

    expect(await tried("fix", tool, input)).toBe(writeRefusal);
  }

  expect(await tried("fix", "read", { path: "~/.zprofile" })).toBe("ran");
  expect(await tried("fix", "write", { path: join(home, "a.ts") })).toBe(
    writeRefusal,
  );
  expect(await tried("fix", "write", { path: join(work, "a.ts") })).toBe("ran");
  expect(await tried("fix", "write", { path: "/tmp/a.ts" })).toBe("ran");
  expect(await tried("care", "write", { path: "~/.zprofile" })).toBe("ran");
  expect(await tried("coordinated", "read", { path: token })).toBe("ran");
});

test("a run's file tools can't search above a login, and the NAS skips only bwrap", async () => {
  const { login, shell } = open();

  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  mkdirSync(join(home, "work"), { recursive: true });

  const tried = (tool: string, input: { readonly path?: string }) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID: "fix", input }).pipe(
        Effect.as("ran"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  for (const path of [join(home, ".config"), home, "/"])
    expect(await tried("grep", { path })).toBe(searchRefusal);

  expect(await tried("grep", { path: join(home, "work") })).toBe("ran");
  expect(await tried("glob", { path: join(home, ".config") })).toBe("ran");
  expect(await tried("opencode_worktree_create", {})).toBe(worktreeRefusal);

  // A run's own command can't turn the hiding off
  expect(await shell("fix", "export UPKEEP_NO_BWRAP=1; true")).toEqual({
    command: `${hiding(folder, env, work)}${withoutLogin(folder, "export UPKEEP_NO_BWRAP=1; true")}`,
    workdir: "/",
  });
  expect(await open({ ...env, UPKEEP_NO_BWRAP: "1" }).shell("fix")).toEqual(
    unhidden(),
  );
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
