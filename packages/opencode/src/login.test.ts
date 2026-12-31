/**
 * A run's shell gets no GitHub login, against a stand-in for OpenCode's
 * sessions: its subagents too, anything that can't be told apart, and the
 * worker's shell lock is lifted only here.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for the plugin to look at */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { bwrapOptions, unlisted } from "./block";
import {
  hiding,
  make,
  configRefusal,
  readRefusal,
  refusal,
  searchRefusal,
  tagRefusal,
  downloadRefusal,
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
  mine: { location },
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

  expect(options).toContain(`--tmpfs ${join(home, ".config")} `);
  expect(options).toContain(`--remount-ro ${join(home, ".config")} `);
  expect(options).not.toContain(join(home, ".config", "gh"));
  expect(options).toContain(
    `--tmpfs ${join(home, ".local", "state", "opencode")}`,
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
    join(main, ".git", "config.worktree"),
    join(own, "config.worktree"),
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

  // Nor one among the skills, where a link it left is given to a later run
  const skill = join(home, ".agents", "skills", "mine");

  mkdirSync(skill, { recursive: true });
  expect(options(skill)).not.toContain(`--bind ${skill} ${skill} `);
});

test("a run, and its subagents, use only what's listed", async () => {
  const { login } = open();

  const tried = (
    sessionID: string,
    tool: string,
    input: Readonly<Record<string, string>> = {},
  ) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID, input }).pipe(
        Effect.andThen(login.onlyListed({ tool, sessionID })),
        Effect.as("ran"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  const judged = async (sessionID: string, action: string) => {
    const event: Parameters<typeof login.judge>[0] = {
      action,
      sessionID,
      effect: "allow",
    };

    await Effect.runPromise(login.judge(event));

    return event.effect;
  };

  for (const tool of ["read", "gh.pr_view", "gh_api", "triage_get_issue"])
    expect(await tried("fix", tool)).toBe("ran");

  // Refused before the tool, which would read the file before it asks
  expect(
    await tried("fix", "gh_pr_create", { bodyFile: "~/.config/gh/hosts.yml" }),
  ).toStartWith("Refused: a run can't use `gh_pr_create`;");

  // `dot` in the shell has no list of repositories to read
  for (const tool of ["dot.repo_list", "dot_repo_search"])
    expect(await tried("fix", tool)).toEndWith("`gh`'s reads.");

  for (const sessionID of ["fix", "subagent", "gone"])
    expect(await tried(sessionID, "made_up_thing")).toStartWith("Refused");

  expect(await tried("mine", "made_up_thing")).toBe("ran");

  expect(await tried("fix", "systemd_logs")).toStartWith("Refused");
  expect(await tried("helper", "systemd_logs")).toBe("ran");
  expect(await tried("helper", "git_status")).toStartWith("Refused");

  expect(await judged("fix", "made.up")).toBe("deny");
  expect(await judged("fix", "gh.write pr_create")).toBe("deny");

  for (const action of [
    "gh.write run_download",
    "gh.write run_download acme/widgets",
    "gh.write release_download acme/widgets",
  ])
    expect(await judged("fix", action)).toBe("allow");

  expect(await judged("fix", "gh.write run_downloads")).toBe("deny");
  expect(await judged("fix", "gh.write pr_edit acme/run_download")).toBe(
    "deny",
  );
  expect(await judged("fix", "external_directory")).toBe("allow");
  expect(await judged("mine", "made.up")).toBe("allow");
});

test("a run's download can't slip past the folder check", async () => {
  const { login } = open();

  mkdirSync(join(work, "~"), { recursive: true });
  rmSync(join(work, "~", "out"), { force: true });
  symlinkSync(join(home, ".config"), join(work, "~", "out"));

  const tried = (input: { readonly tag: string; readonly directory: string }) =>
    Effect.runPromise(
      login
        .beforeTool({ tool: "gh.release_download", sessionID: "fix", input })
        .pipe(
          Effect.as("ran"),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
    );

  expect(await tried({ tag: "--output=/x", directory: "." })).toBe(tagRefusal);

  // `gh` takes `~` as a folder's name, so what that leads to counts too
  expect(await tried({ tag: "v1", directory: "~/out" })).toBe(downloadRefusal);

  rmSync(join(work, "~"), { recursive: true });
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

  expect(await tried("fix", "read", { path: token })).toBe(configRefusal);
  expect(await tried("subagent", "grep", { path: "~/.config/upkeep" })).toBe(
    configRefusal,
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

  for (const path of [home, "/"])
    expect(await tried("grep", { path })).toBe(searchRefusal);

  expect(await tried("grep", { path: join(home, "work") })).toBe("ran");

  for (const tool of ["grep", "glob"])
    expect(await tried(tool, { path: join(home, ".config") })).toBe(
      configRefusal,
    );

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

test("a chain of links, or `..` after one, is followed as Linux does", async () => {
  const { login } = open();
  const chains = join(work, "chains");

  rmSync(chains, { recursive: true, force: true });
  mkdirSync(chains, { recursive: true });
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(join(home, ".local", "bin"), join(chains, "up"));

  // Each ends at a file the home hasn't got yet
  for (const length of [21, 41])
    for (let at = 0; at < length; at++)
      symlinkSync(
        at === length - 1
          ? join(home, ".local", "bin", `planted-${length}`)
          : join(chains, `${length}-${at + 1}`),
        join(chains, `${length}-${at}`),
      );

  symlinkSync("up/../planted", join(chains, "dots"));

  const tried = (tool: string, input: Record<string, string>) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID: "fix", input }).pipe(
        Effect.as("ran"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  for (const path of [
    join(chains, "21-0"),
    join(chains, "41-0"),
    join(chains, "dots"),
    `${chains}/up/../planted`,
    "/proc/self/root/etc/x",
  ]) {
    expect([path, await tried("write", { path })]).toEqual([
      path,
      writeRefusal,
    ]);
    expect([
      path,
      await tried("gh_run_download", { directory: path }),
    ]).not.toEqual([path, "ran"]);
  }

  expect(await tried("read", { path: "/proc/self/environ" })).toBe(readRefusal);
});

test("what a run leaves in its repository opens nothing and stops nothing", () => {
  const repo = join(home, "left");
  const trees = join(repo, ".git", "worktrees");

  rmSync(repo, { recursive: true, force: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });

  const options = () => bwrapOptions(folder, env, repo).join(" ");

  symlinkSync(join(home, ".config"), trees);
  expect(options()).not.toContain(`--bind ${join(home, ".config")}`);

  rmSync(trees);
  mkdirSync(join(trees, "real"), { recursive: true });
  symlinkSync(join(home, "nowhere"), join(trees, "broken"));
  symlinkSync("/", join(trees, "root"));
  symlinkSync("/dev", join(repo, ".git", "modules"));

  const left = options();

  expect(left).toContain(`--ro-bind ${join(trees, "real")} `);
  expect(left).not.toContain(join(trees, "broken"));
  expect(left).not.toContain("--ro-bind / /");
  expect(left).not.toContain("--ro-bind /dev ");

  rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
  symlinkSync(join(home, "nowhere"), join(repo, ".git", "hooks"));
  expect(options()).toContain(
    `--ro-bind ${join(repo, ".git")} ${join(repo, ".git")}`,
  );

  // A shut folder is sealed whole, as a command could open it again
  rmSync(join(repo, ".git", "hooks"));
  chmodSync(join(repo, ".git"), 0o000);

  const shut = options();

  chmodSync(join(repo, ".git"), 0o755);
  expect(shut).toContain(
    `--ro-bind ${join(repo, ".git")} ${join(repo, ".git")}`,
  );

  for (let at = 0; at < 1001; at++) mkdirSync(join(trees, `many-${at}`));

  const many = options();

  expect(many).toContain(`--ro-bind ${trees} ${trees}`);
  expect(many).not.toContain(join(trees, "many-"));
});

test("browsers, the Inbox and the relay are hidden", async () => {
  const folders = [
    ".plannotator",
    ".local/state/plannotator",
    ".local/state/plannotator-inbox",
    ".local/state/browse",
    ".local/share/browse",
    ".local/share/station-browser",
  ].map((path) => join(home, path));

  for (const made of [...folders, join(home, ".local", "bin")])
    mkdirSync(made, { recursive: true });

  for (const program of ["plannotator", "browse"])
    writeFileSync(join(home, ".local", "bin", program), "");

  const options = bwrapOptions(folder, env, work).join(" ");

  for (const hidden of folders) expect(options).toContain(`--tmpfs ${hidden}`);

  for (const program of ["plannotator", "browse"])
    expect(options).toContain(
      `/dev/null ${join(home, ".local", "bin", program)}`,
    );
});

test("a run gets no SSH key and no agent, and signs nothing", () => {
  const ssh = join(home, ".ssh");
  const temporary = join(home, "tmp");
  const agents = join(temporary, "ssh-made-up");
  const elsewhere = join(home, "keys", "deploy");

  rmSync(ssh, { recursive: true, force: true });
  mkdirSync(ssh, { recursive: true });
  mkdirSync(join(home, "keys"), { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(ssh, "id_ed25519"), "made-up");
  writeFileSync(join(ssh, "known_hosts"), "");
  writeFileSync(elsewhere, "made-up");
  symlinkSync(elsewhere, join(ssh, "deploy"));

  const socket = Bun.listen({
    unix: join(home, "agent.sock"),
    socket: { data: () => {} },
  });

  const options = bwrapOptions(folder, {
    ...env,
    TMPDIR: temporary,
    SSH_AUTH_SOCK: join(home, "agent.sock"),
    GIT_CONFIG_COUNT: "1",
  }).join(" ");

  socket.stop(true);

  expect(options).toContain(`--tmpfs ${ssh}`);
  expect(options).toContain(`--tmpfs ${agents}`);
  expect(options).toContain(`/dev/null ${elsewhere}`);
  expect(options).toContain(`/dev/null ${join(home, "agent.sock")}`);
  expect(options).not.toContain("id_ed25519");
  expect(options.indexOf(`--tmpfs ${ssh}`)).toBeLessThan(
    options.indexOf(`--ro-bind ${ssh}/known_hosts ${ssh}/known_hosts`),
  );
  expect(options).toContain("--unsetenv SSH_AUTH_SOCK");
  // After the one the environment already gives
  expect(options).toContain("--setenv GIT_CONFIG_COUNT 5");
  expect(options).toContain("--setenv GIT_CONFIG_KEY_1 commit.gpgsign");
  expect(options).toContain("--setenv GIT_CONFIG_VALUE_1 false");
});

test("a folder ~/.ssh links to is hidden like it, from the shell and the file tools", async () => {
  const ssh = join(home, ".ssh");
  const linked = join(home, "extra-keys");

  rmSync(ssh, { recursive: true, force: true });
  mkdirSync(ssh, { recursive: true });
  mkdirSync(linked, { recursive: true });
  symlinkSync(linked, join(ssh, "extra"));
  // One that holds the home would leave the run nothing
  symlinkSync(join(home, ".."), join(ssh, "above"));

  const options = bwrapOptions(folder, env).join(" ");

  expect(options).toContain(`--tmpfs ${linked}`);
  expect(options).not.toContain(`--tmpfs ${join(home, "..")} `);

  await expect(
    Effect.runPromise(
      open().login.beforeTool({
        tool: "read",
        sessionID: "fix",
        input: { path: join(linked, "id_extra") },
      }),
    ),
  ).rejects.toThrow(readRefusal);
});

test("a listening agent is hidden wherever it is, and another program's socket isn't", async () => {
  const sockets = mkdtempSync(join(tmpdir(), "s-"));
  // As a ControlMaster does it: bound with 16 characters more, then renamed
  const bound = join(sockets, "m.abcdefgh12345678");
  const renamed = join(sockets, "m");
  const agent = join(sockets, "a");
  const server = join(sockets, "dev");

  const agents = [agent, bound].map((path) =>
    Bun.spawn(["ssh-agent", "-D", "-a", path], {
      stdout: "ignore",
      stderr: "ignore",
    }),
  );

  const own = Bun.listen({ unix: server, socket: { data: () => {} } });

  try {
    while (!existsSync(agent) || !existsSync(bound)) await Bun.sleep(10);

    renameSync(bound, renamed);

    const options = bwrapOptions(folder, env).join(" ");

    expect(options).toContain(`--ro-bind /dev/null ${agent} `);
    expect(options).toContain(`--ro-bind /dev/null ${renamed} `);
    expect(options).not.toContain(server);
  } finally {
    own.stop(true);

    for (const each of agents) each.kill();

    rmSync(sockets, { recursive: true, force: true });
  }
});

test("only listed names stay in a run's environment, and no token under any", () => {
  const token = `ghp_${"a".repeat(36)}`;

  const kept = [
    "PATH",
    "HOME",
    "LC_ALL",
    "XDG_CACHE_HOME",
    "GIT_AUTHOR_NAME",
    "GIT_CONFIG_KEY_0",
    "MISE_DATA_DIR",
    "npm_config_cache",
    "GOPATH",
    "CI",
  ];

  const dropped = [
    "TRIAGE_ADMIN_TOKEN",
    "MUSIC_ASSISTANT_MCP_TOKEN",
    "FIGMA_API_KEY",
    "PLANNOTATOR_PORT",
    "UPKEEP_ADMIN_TOKEN",
    "DBUS_SESSION_BUS_ADDRESS",
    "SSH_AUTH_SOCK",
    "GOOGLE_API_KEY",
    "MISE_GITHUB_TOKEN",
    "CARGO_REGISTRY_TOKEN",
    "npm_config_//registry.example/:_authToken",
    "npm_config_api_key",
    "npm_config_apiKey",
    "PNPM_bar_Key",
    "PATHS",
  ];

  const given = [
    ...[...kept, ...dropped].map((name) => `${name}=made-up`),
    // A token under a listed name, and a value whose second line names one
    `EDITOR=${token}`,
    "OTHER=one\nPATH=two",
  ];

  const sed = Bun.spawnSync(["/usr/bin/sed", "-zE", unlisted], {
    stdin: Buffer.from(given.map((each) => `${each}\0`).join("")),
  });

  expect(sed.stdout.toString().split("\0").filter(Boolean)).toEqual(
    [...dropped, "EDITOR", "OTHER"].flatMap((name) => ["--unsetenv", name]),
  );
});

test.each(
  Object.entries({
    BUN_OPTIONS: "--backend=copyfile",
    BUN_INSTALL_GLOBAL_STORE: "0",
    pnpm_config_package_import_method: "clone-or-copy",
    pnpm_config_enable_global_virtual_store: "false",
    npm_config_package_import_method: "clone-or-copy",
    npm_config_enable_global_virtual_store: "false",
    AUBE_PACKAGE_IMPORT_METHOD: "clone-or-copy",
    AUBE_ENABLE_GLOBAL_VIRTUAL_STORE: "false",
    AUBE_SIDE_EFFECTS_CACHE: "false",
    UV_LINK_MODE: "copy",
    YARN_NM_MODE: "classic",
  }),
)("a run's command has %s", (name, value) => {
  const out = Bun.spawnSync([
    "bash",
    "-c",
    withoutLogin(folder, `printenv ${name}`),
  ]);

  expect(out.stdout.toString().trim()).toBe(value);
});

test("a package a run changes in place changes no other folder's", () => {
  const root = mkdtempSync(join(tmpdir(), "own-"));
  const inside = (name: string) => `${root}/${name}/node_modules/dep/index.js`;

  mkdirSync(`${root}/package`);
  writeFileSync(`${root}/package/package.json`, '{"name":"dep"}');
  writeFileSync(`${root}/package/index.js`, "clean");
  Bun.spawnSync(["tar", "-C", root, "-czf", `${root}/dep.tgz`, "package"]);

  for (const name of ["first", "second"]) {
    mkdirSync(`${root}/${name}`);
    writeFileSync(
      `${root}/${name}/package.json`,
      `{"name":"${name}","dependencies":{"dep":"file:${root}/dep.tgz"}}`,
    );

    const installed = Bun.spawnSync(
      ["bash", "-c", withoutLogin(folder, `'${process.execPath}' install`)],
      {
        cwd: `${root}/${name}`,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: `${root}/cache` },
      },
    );

    expect(installed.exitCode).toBe(0);
  }

  writeFileSync(inside("first"), "changed");

  expect(readFileSync(inside("second"), "utf8")).toBe("clean");
  rmSync(root, { recursive: true, force: true });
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

test("a run's file tools reach in ~/.config only what its shell does", async () => {
  const { login } = open();
  const skill = join(home, ".config", "dotfiles", "skill.md");
  const fresh = join(home, ".config", "newthing", "login");
  const real = join(home, ".config", "git", "config");

  for (const path of [skill, fresh, real]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }

  mkdirSync(join(home, ".agents", "skills", "made"), { recursive: true });
  rmSync(join(home, ".agents", "skills", "made", "SKILL.md"), { force: true });
  symlinkSync(skill, join(home, ".agents", "skills", "made", "SKILL.md"));

  const tried = (
    sessionID: string,
    tool: string,
    input: { readonly path: string },
  ) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID, input }).pipe(
        Effect.as("ran"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  for (const tool of ["read", "grep", "glob"])
    expect(await tried("fix", tool, { path: fresh })).toBe(configRefusal);

  expect(await tried("fix", "read", { path: real })).toBe(configRefusal);
  expect(await tried("fix", "grep", { path: "~" })).toBe(searchRefusal);
  expect(
    await tried("fix", "read", { path: "~/.agents/skills/made/SKILL.md" }),
  ).toBe("ran");
  expect(await tried("mine", "read", { path: fresh })).toBe("ran");

  // A link out: what it leads to is hidden, and one deeper than that is still
  // refused by the path as it's written
  const out = join(home, "out-of-config");
  const near = join(home, ".config", "newthing", "out");
  const deep = join(home, ".config", "newthing", "deeper", "still", "out");

  writeFileSync(out, "");
  mkdirSync(dirname(deep), { recursive: true });

  for (const link of [near, deep]) rmSync(link, { force: true });

  symlinkSync(out, deep);
  expect(await tried("fix", "read", { path: out })).toBe("ran");
  expect(await tried("fix", "read", { path: deep })).toBe(configRefusal);
  symlinkSync(out, near);
  expect(await tried("fix", "read", { path: out })).toBe(readRefusal);
  rmSync(near);
});

test("only a run's session has its shell lock lifted", async () => {
  const { login, allowed } = open();

  for (const id of ["fix", "coordinated", "subagent", "gone"])
    await Effect.runPromise(login.onPrompt(id));

  expect(allowed).toEqual([["fix", [other]]]);
});
