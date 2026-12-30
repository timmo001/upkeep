/**
 * A run's shell gets no GitHub login, against a stand-in for OpenCode's
 * sessions: its subagents too, anything that can't be told apart, and the
 * worker's shell lock is lifted only here.
 */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { make, refusal, shellLock, withoutLogin, type Session } from "./login";

const run = { upkeep: { run: "run_1" } };
const other = { action: "shell", resource: "gh *", effect: "deny" } as const;

const sessions = {
  fix: { metadata: run, permissions: [other, shellLock] },
  subagent: { parentID: "fix" },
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
    "/tmp/none",
  );

  const shell = async (sessionID: string) => {
    const event = {
      tool: "shell",
      sessionID,
      input: { command: "gh api user", workdir: "/" },
    };

    await Effect.runPromise(login.beforeTool(event));

    return event.input;
  };

  return { login, shell, allowed };
};

const locked = {
  command: withoutLogin("/tmp/none", "gh api user"),
  workdir: "/",
};

test("a run's commands, and its subagents', start with no login", async () => {
  const { shell } = open();

  expect(await shell("fix")).toEqual(locked);
  expect(await shell("subagent")).toEqual(locked);
});

test("a session that can't be read counts as a run's", async () => {
  expect(await open().shell("gone")).toEqual(locked);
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
    withoutLogin("/tmp/none", "mise run check"),
  ])
    expect([command, await tried(command)]).toEqual([command, "ran"]);
});

test("only a run's session has its shell lock lifted", async () => {
  const { login, allowed } = open();

  for (const id of ["fix", "coordinated", "subagent", "gone"])
    await Effect.runPromise(login.onPrompt(id));

  expect(allowed).toEqual([["fix", [other]]]);
});
