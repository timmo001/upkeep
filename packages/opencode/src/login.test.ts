/**
 * A run's shell gets no GitHub login, against a stand-in for OpenCode's
 * sessions: its subagents too, anything that can't be told apart, and the
 * worker's shell lock is lifted only here.
 */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { make, shellLock, withoutLogin, type Session } from "./login";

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

test("only a run's session has its shell lock lifted", async () => {
  const { login, allowed } = open();

  for (const id of ["fix", "coordinated", "subagent", "gone"])
    await Effect.runPromise(login.onPrompt(id));

  expect(allowed).toEqual([["fix", [other]]]);
});
