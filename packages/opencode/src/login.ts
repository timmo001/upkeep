/**
 * No GitHub login in the shell of a session Upkeep's worker started for a run,
 * its subagents included: every command starts by giving `gh` an empty config
 * folder and a token nothing accepts, so nothing it runs can post as the user.
 * Its first line runs the same shell again inside bubblewrap, with the places a
 * login is kept empty, so a script the command runs can't find it either.
 * Upkeep's and OpenCode's own logins go the same way, and so do the SSH keys
 * and agents: its commits aren't signed there, which Upkeep does as it pushes
 * them. The home is read-only in there but for where the run's work is, so it
 * can't leave something for the user's shell, services or git to run outside;
 * the file tools write by the same list. Reading GitHub goes through the `gh`
 * tools, which keep the login. A machine care run needs root and the user's
 * services, so it gets the token but no bwrap.
 *
 * The worker starts such a session with `shellLock`, no shell at all, and it's
 * lifted here. So a plugin that predates this never hands a run the login.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the line is made from what's on disk as the command is, with plain Bun, as the plugin imports nothing from Upkeep */
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schema } from "effect";

/** The rule the worker adds to a run's session, as `posting.ts` has it. */
export const shellLock = {
  action: "shell",
  resource: "*",
  effect: "deny",
} as const;

/** `gh` takes a token from the environment over any it has stored, a keyring's too. */
const noToken = "no-github-login-in-an-upkeep-run";

/** The user's own login, which OpenCode's launcher sets for its GitHub server. */
const launcherToken = "DOT_GH_MCP_BEARER";

/**
 * A run's installs copy their packages, so its folder shares no file with a
 * cache another folder installs from. The worker sets the same names
 * (worker/src/checkouts/ownFiles.ts).
 */
const copyingInstalls = [
  "BUN_OPTIONS=--backend=copyfile",
  "BUN_INSTALL_GLOBAL_STORE=0",
  "pnpm_config_package_import_method=clone-or-copy",
  "pnpm_config_enable_global_virtual_store=false",
  "npm_config_package_import_method=clone-or-copy",
  "npm_config_enable_global_virtual_store=false",
  "AUBE_PACKAGE_IMPORT_METHOD=clone-or-copy",
  "AUBE_ENABLE_GLOBAL_VIRTUAL_STORE=false",
  "AUBE_SIDE_EFFECTS_CACHE=false",
  "UV_LINK_MODE=copy",
  "YARN_NM_MODE=classic",
].join(" ");

// Set on the command's own line, so a shell with no bwrap has them too
export const withoutLogin = (folder: string, command: string) =>
  `export GH_CONFIG_DIR='${folder}' GH_TOKEN=${noToken} ${copyingInstalls}; unset GITHUB_TOKEN GH_HOST ${launcherToken}\n${command}`;

export type Environment = Readonly<Record<string, string | undefined>>;

const githubToken = /^(?:gh[pousr]_|github_pat_)/;

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const existing = (paths: ReadonlyArray<string | undefined>) => [
  ...new Set(
    paths.flatMap((path) =>
      path && existsSync(path) ? [realpathSync(path)] : [],
    ),
  ),
];

const under = (
  bases: ReadonlyArray<string | undefined>,
  names: ReadonlyArray<string>,
) =>
  bases.flatMap((base) => (base ? names.map((name) => `${base}/${name}`) : []));

const places = (env: Environment) => {
  const home = env["HOME"] ?? "/";

  return { home, configs: [env["XDG_CONFIG_HOME"], `${home}/.config`] };
};

const within = (path: string, folders: ReadonlyArray<string>) =>
  folders.some(
    (folder) =>
      path === folder ||
      path.startsWith(folder === "/" ? folder : `${folder}/`),
  );

/** Whether a path is itself a folder, not a link to one. */
const isFolder = (path: string) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

const entriesOf = (folder: string): Array<Dirent> => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** What of `~/.ssh` a run still reads: no private key is among these. */
const sshRead =
  /^(?:config|config\.d|known_hosts2?|known_hosts\.old|allowed_signers)$|\.pub$/;

/** Where `ssh-agent`, and `sshd` for a forwarded one, make their sockets. */
const agentFolders = (env: Environment, user: number | undefined) =>
  [env["TMPDIR"], "/tmp"].flatMap((base) =>
    base
      ? entriesOf(base)
          .filter(
            (entry) => entry.isDirectory() && entry.name.startsWith("ssh-"),
          )
          .map((entry) => `${base}/${entry.name}`)
          .filter((path) => isFolder(path) && lstatSync(path).uid === user)
      : [],
  );

/**
 * The SSH keys and agent a file at a time: what `~/.ssh` links to elsewhere,
 * GPG's sockets, which can answer as an agent, and the agent the environment
 * names.
 */
const keyFiles = (env: Environment) => {
  const { home } = places(env);

  return existing([
    ...entriesOf(`${home}/.ssh`)
      .filter((entry) => !sshRead.test(entry.name))
      .map((entry) => `${home}/.ssh/${entry.name}`),
    ...entriesOf(`${home}/.gnupg`)
      .filter(
        (entry) => entry.name.startsWith("S.") || entry.name === "secring.gpg",
      )
      .map((entry) => `${home}/.gnupg/${entry.name}`),
    env["SSH_AUTH_SOCK"],
  ]).filter((path) => !statSync(path).isDirectory());
};

/**
 * The folders `~/.ssh` links to elsewhere, hidden like itself. Not one that
 * holds the whole home.
 */
const linkedFolders = (env: Environment) => {
  const { home } = places(env);
  const [own = home] = existing([home]);

  return existing(
    entriesOf(`${home}/.ssh`)
      .filter((entry) => entry.isSymbolicLink() && !sshRead.test(entry.name))
      .map((entry) => `${home}/.ssh/${entry.name}`),
  ).filter((path) => isFolder(path) && !within(own, [path]));
};

/** What SSH and GPG run as: whoever reaches a socket of theirs can sign in. */
const agentPrograms =
  /^(?:ssh|ssh-agent|sshd|sshd-session|gpg-agent|scdaemon)$/;

const ownSocket = (path: string, user: number | undefined) => {
  try {
    const found = lstatSync(path);

    return found.isSocket() && found.uid === user;
  } catch {
    return false;
  }
};

/** The programs holding each of `sockets`, of the processes that can be read. */
const holders = (sockets: ReadonlySet<string>) => {
  const held = new Map<string, Array<string>>();

  if (sockets.size === 0) return held;

  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;

    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const socket = readlinkSync(`/proc/${pid}/fd/${fd}`);

        if (sockets.has(socket))
          held.set(socket, [
            ...(held.get(socket) ?? []),
            readFileSync(`/proc/${pid}/comm`, "utf8").trim(),
          ]);
      }
    } catch {
      // Ended since it was listed, or one that keeps its files to itself
    }
  }

  return held;
};

/**
 * Whether each listening socket is an agent's, as first seen. Its holder stays,
 * and looking takes reading every open file, so it's looked up once.
 */
const agentOwned = new Map<string, boolean>();

/**
 * The user's sockets an agent or an open SSH connection listens on, outside the
 * `hidden` folders. `ssh-agent` and `sshd` don't let their files be read, so a
 * socket is left only when a program that isn't one of theirs is seen holding
 * it, as a dev server's is.
 */
const agentSockets = (env: Environment, hidden: ReadonlyArray<string>) => {
  const user = process.getuid?.();

  const outside = (paths: ReadonlyArray<string>) =>
    existing(paths.filter((path) => ownSocket(path, user))).filter(
      (path) => !within(path, hidden),
    );

  try {
    const listening = readFileSync("/proc/net/unix", "utf8")
      .split("\n")
      .flatMap((line) => {
        // `00010000` marks one that listens
        const [, inode, name] =
          /^\S+ \S+ \S+ 00010000 \S+ \S+ +(\d+) (\/.*)$/.exec(line) ?? [];

        if (name === undefined) return [];

        // An SSH ControlMaster binds its name with 16 random characters after
        // it, then links the socket to the name alone
        return outside([name, name.replace(/\.[A-Za-z0-9]{16}$/, "")]).map(
          (path) => ({ path, socket: `socket:[${inode}]` }),
        );
      });

    const unseen = new Set(
      listening
        .map(({ socket }) => socket)
        .filter((socket) => !agentOwned.has(socket)),
    );

    const held = holders(unseen);

    for (const socket of unseen)
      agentOwned.set(
        socket,
        held.get(socket)?.some((name) => agentPrograms.test(name)) ?? true,
      );

    return listening
      .filter(({ socket }) => agentOwned.get(socket))
      .map(({ path }) => path);
  } catch {
    // Without `/proc`, every socket of the user's where agents put theirs
    return outside(
      [env["TMPDIR"], "/tmp"].flatMap((base) =>
        base ? entriesOf(base).map((entry) => `${base}/${entry.name}`) : [],
      ),
    );
  }
};

/** Programs that reach the Inbox's agents or the user's browser. */
const programs = ["plannotator", "browse"];

/**
 * Where a login is kept, for a run to see none of it, the folders of the
 * sockets that start a process outside, and the programs it can't run.
 */
const secrets = (env: Environment) => {
  const { home, configs } = places(env);
  const shares = [env["XDG_DATA_HOME"], `${home}/.local/share`];
  const states = [env["XDG_STATE_HOME"], `${home}/.local/state`];
  const user = process.getuid?.();

  const folders = existing([
    ...linkedFolders(env),
    env["GH_CONFIG_DIR"],
    ...under(configs, [
      "gh",
      "github-bot",
      "github-copilot",
      "kopia",
      "1Password",
      // Browsers, signed in to GitHub or not
      "chromium",
      "chromium-headless",
      "google-chrome",
      "google-chrome-beta",
      "google-chrome-for-testing",
      "google-chrome-unstable",
      "BraveSoftware",
      "vivaldi",
      "vivaldi-snapshot",
      "microsoft-edge",
      "microsoft-edge-beta",
      "microsoft-edge-dev",
      "mozilla",
      "librewolf",
      "zen",
      "opera",
      "thorium",
      "net.imput.helium",
      // The Inbox, which starts and messages agents, and the browser relay
      "plannotator",
      "browse",
      // Upkeep's tokens, the server's GitHub token and App key among them
      "upkeep",
    ]),
    // OpenCode's server password, and what's left over from writing it
    ...under(states, [
      "opencode",
      "plannotator",
      "plannotator-inbox",
      "browse",
    ]),
    ...under(
      [home],
      [
        ".mozilla",
        ".librewolf",
        ".zen",
        ".var/app",
        ".plannotator",
        ".copilot",
        // Private keys, and the sockets agents answer on
        ".ssh",
        ".1password",
        ".gnupg/private-keys-v1.d",
      ],
    ),
    // `browse` has the relay's token, `klipper` what was on the clipboard
    ...under(shares, [
      "keyrings",
      "kwalletd",
      "klipper",
      "browse",
      "station-browser",
      "atuin",
    ]),
    // The session bus (keyring, systemd) and what else is running keeps there
    env["XDG_RUNTIME_DIR"],
    `/run/user/${user}`,
  ]);

  // Of podman, Herdr, pitchfork, tmux and `ssh-agent`: nothing in them to read.
  // A run can write /tmp, and a file or link put there would stop bwrap starting
  const sockets = existing(
    [
      ...under(states, ["pitchfork/sock"]),
      `/tmp/tmux-${user}`,
      `/tmp/opencode-pty-${user}`,
      ...agentFolders(env, user),
    ].filter(isFolder),
  );

  const files = [
    ...existing([
      `${home}/.git-credentials`,
      `${home}/.netrc`,
      `${home}/.npmrc`,
      `${home}/.claude.json`,
      `${home}/.claude/.credentials.json`,
      `${home}/.cursor/mcp.json`,
      `${home}/.pi/agent/auth.json`,
      // Where a token may have been typed or pasted. A run's shell reads none
      // of them, as it isn't interactive
      `${home}/.zshrc-private`,
      `${home}/.zshrc-private.zwc`,
      `${home}/.zsh_history`,
      `${home}/.bash_history`,
      ...under(shares, ["opencode/auth.json", "fish/fish_history"]),
      ...under(configs, [
        "git/credentials",
        "hub",
        "opencode/service.json",
        // What OpenCode's launcher loads for its MCP servers
        "music-assistant/mcp.env",
        "figma/mcp.env",
        "triage/admin.env",
      ]),
    ]),
    // A shim's link ends at mise itself, which a run needs
    ...existing(under([`${home}/.local/bin`], programs)).filter(
      (file) => basename(file) !== "mise",
    ),
    ...keyFiles(env),
  ].filter((file) => !within(file, folders));

  return { folders, sockets, files };
};

const canWrite = (path: string) => {
  try {
    accessSync(path, constants.W_OK);

    return true;
  } catch {
    return false;
  }
};

/** The first line of one of git's pointer files, as a path from `base`. */
const pointed = (file: string, base: string, prefix = "") => {
  try {
    if (!lstatSync(file).isFile()) return undefined;

    const [line = ""] = readFileSync(file, "utf8").split("\n");

    return line.startsWith(prefix) && line.length > prefix.length
      ? realpathSync(resolve(base, line.slice(prefix.length)))
      : undefined;
  } catch {
    return undefined;
  }
};

/** Whether a folder can be looked through, which its owner can take away. */
const open = (folder: string) => {
  try {
    accessSync(folder, constants.R_OK | constants.X_OK);

    return true;
  } catch {
    return false;
  }
};

/**
 * The git folder of the repository a folder is in. A run can write its own
 * `.git`, so a link there opens nothing, and a `.git` file only a git folder
 * that already points back at it.
 */
const repository = (folder: string, home: string) => {
  for (let at = folder; at !== home; at = dirname(at)) {
    const file = `${at}/.git`;
    let kind;

    try {
      kind = lstatSync(file);
    } catch {
      if (at === dirname(at)) return undefined;

      continue;
    }

    if (kind.isDirectory()) return { common: file };

    const own = pointed(file, at, "gitdir: ");

    if (own === undefined || pointed(`${own}/gitdir`, own) !== file)
      return undefined;

    const common = pointed(`${own}/commondir`, own);

    return common !== undefined && dirname(own) === `${common}/worktrees`
      ? { common, own, file }
      : undefined;
  }

  return undefined;
};

/** Where tools cache for a run, in place of the user's own caches. */
const runCache = (env: Environment) =>
  `${env["XDG_CACHE_HOME"] || `${env["HOME"] ?? "/"}/.cache`}/upkeep/run-cache`;

/**
 * Where mise notes which tasks are up to date, without which `mise run` stops.
 * The rest of its state, what it trusts among it, stays read-only.
 */
const taskState = (env: Environment) => {
  const state =
    env["MISE_STATE_DIR"] ||
    `${env["XDG_STATE_HOME"] || `${env["HOME"] ?? "/"}/.local/state`}/mise`;

  return [`${state}/task-sources`, `${state}/task-auto-outputs`];
};

/**
 * What `PATH` reaches outside the read-only folders that a run could write: a
 * folder of its own, or what a link in one of the home's folders points to.
 */
const reached = (env: Environment, roots: ReadonlyArray<string>) =>
  existing(
    existing(
      (env["PATH"] ?? "").split(":").filter((entry) => entry.startsWith("/")),
    ).flatMap((folder) =>
      within(folder, roots)
        ? entriesOf(folder)
            .filter((entry) => entry.isSymbolicLink())
            .map((entry) => `${folder}/${entry.name}`)
        : [folder],
    ),
  ).filter(
    (path) =>
      !within(path, roots) &&
      !roots.some((root) => within(root, [path])) &&
      canWrite(path),
  );

/** More worktrees than this and bwrap has too many options to start. */
const mostWorktrees = 1000;

/** Whether a sealed path that's a link leads somewhere bwrap can bind again. */
const bindable = (path: string, roots: ReadonlyArray<string>) =>
  !roots.some((root) => within(root, [path])) &&
  path !== "/tmp" &&
  !within(path, ["/dev", "/proc", "/sys", "/run"]);

/**
 * Where a run whose session is in `directory` may write. The `roots`, the home
 * and any XDG folder kept outside it, are read-only but for the `writable`
 * places, and the `sealed` ones are read-only again: what git reads to choose
 * a program, which the worker's and the user's own git would then run. Each
 * writable place is a mount, so it can't be moved aside and made again.
 *
 * A run can leave anything in the writable places, so a link or a shut folder
 * there is skipped or sealed, never followed to open something.
 */
const reach = (env: Environment, directory: string | undefined) => {
  const home = existing([env["HOME"]])[0] ?? "/";

  const roots = existing([
    home,
    env["XDG_CONFIG_HOME"],
    env["XDG_DATA_HOME"],
    env["XDG_STATE_HOME"],
    env["XDG_CACHE_HOME"],
  ]);

  // Never a folder that holds more than a run's work
  const broad = [
    home,
    ...[".config", ".cache", ".local/bin", ".local/share", ".local/state"].map(
      (name) => `${home}/${name}`,
    ),
  ];

  // A link from somewhere like /tmp into the home is one a run could have made
  const homes = [
    ...roots,
    ...["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].flatMap(
      (name) => env[name] ?? [],
    ),
  ];

  const [own] = existing([directory]).filter(
    (folder) =>
      !broad.some((path) => within(path, [folder])) &&
      (within(resolve(directory ?? "/"), homes) || !within(folder, roots)),
  );

  const git = own === undefined ? undefined : repository(own, home);
  const stuck = new Set<string>();

  // The hooks folder and both `config.worktree` files, empty, where a run could
  // otherwise make one
  const missing = git
    ? [
        { folder: git.common, name: "hooks" },
        { folder: git.common, name: "config.worktree" },
        ...(git.own ? [{ folder: git.own, name: "config.worktree" }] : []),
      ]
    : [];

  for (const { folder, name } of missing) {
    const path = `${folder}/${name}`;

    if (existsSync(path) || !canWrite(folder)) continue;

    try {
      if (name === "hooks") mkdirSync(path);
      else writeFileSync(path, "", { flag: "wx" });
    } catch {
      stuck.add(folder);
    }
  }

  // Not a link, which could open anywhere
  const listed = git && `${git.common}/worktrees`;
  const worktrees = listed && isFolder(listed) ? listed : undefined;

  const others = worktrees
    ? entriesOf(worktrees)
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${worktrees}/${entry.name}`)
        .filter((path) => path !== git?.own)
    : [];

  const crowded = others.length > mostWorktrees ? worktrees : undefined;

  const writable = [
    ...new Set(
      existing([
        own,
        git?.common,
        worktrees,
        git?.own,
        runCache(env),
        ...taskState(env),
      ]),
    ),
  ];

  const sealed = [
    // A folder a run has shut could be opened again inside, with what's in it
    // never sealed
    ...existing([own, git?.common, worktrees]).filter((path) => !open(path)),
    ...existing([...stuck]),
    ...existing(
      git
        ? [
            ...["config", "config.worktree", "hooks", "modules"].map(
              (name) => `${git.common}/${name}`,
            ),
            git.file,
            ...["commondir", "gitdir", "config.worktree"].map(
              (name) => git.own && `${git.own}/${name}`,
            ),
          ]
        : [],
    ).filter((path) => bindable(path, roots)),
    // Other worktrees of the repository, whose own git reads these
    ...(crowded ? [] : existing(others)),
    ...reached(env, roots),
  ];

  return { roots, writable, sealed, crowded, gitDir: git?.own };
};

/** An environment variable that holds Upkeep's or OpenCode's login. */
const ownLogin =
  /^(?:UPKEEP|OPENCODE2?)(?:_\w+)?_(?:TOKEN|PASSWORD|KEY|BEARER|SECRET)$/;

const dropIns = "/etc/ssh/ssh_config.d";

/**
 * Inside, root's files look like nobody's, and ssh stops at a system drop-in
 * it doesn't see as its own or root's, so it gets a copy that's the user's.
 */
const sshDropIns = (marker: string) => {
  if (!existsSync(dropIns)) return [];

  const copy = `${marker}-ssh_config.d`;

  mkdirSync(copy, { recursive: true });

  for (const name of readdirSync(dropIns))
    if (name.endsWith(".conf") && existsSync(`${dropIns}/${name}`))
      writeFileSync(`${copy}/${name}`, readFileSync(`${dropIns}/${name}`), {
        mode: 0o644,
      });

  return [["--ro-bind", copy, dropIns]];
};

/** What of `~/.ssh` goes back over the empty folder that hides its keys. */
const sshRestored = (env: Environment) => {
  const ssh = `${places(env).home}/.ssh`;
  const [folder] = existing([ssh]);

  if (folder === undefined) return [];

  return entriesOf(folder)
    .filter((entry) => sshRead.test(entry.name))
    .flatMap((entry) =>
      existing([`${folder}/${entry.name}`]).map((source) => [
        "--ro-bind",
        source,
        `${folder}/${entry.name}`,
      ]),
    );
};

/**
 * Git's settings for a run, through the environment. It has no key, so it signs
 * nothing, which Upkeep does as it pushes the commits, and it reaches GitHub
 * over HTTPS, without a login.
 */
const gitSettings = (env: Environment) => {
  const settings = [
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
  ];

  // After any the environment already gives
  const given = Number(env["GIT_CONFIG_COUNT"]) || 0;

  return [
    ["GIT_CONFIG_COUNT", `${given + settings.length}`],
    ...settings.flatMap(([key = "", value = ""], index) => [
      [`GIT_CONFIG_KEY_${given + index}`, key],
      [`GIT_CONFIG_VALUE_${given + index}`, value],
    ]),
  ];
};

/** bwrap's options, for the places that exist now. */
export const bwrapOptions = (
  marker: string,
  env: Environment,
  directory?: string,
) => {
  const { folders, sockets, files } = secrets(env);
  const { roots, writable, sealed, crowded, gitDir } = reach(env, directory);
  const cache = runCache(env);

  // Not in `secrets`, or `grep` would refuse a folder for a socket it can't print
  const masked = new Set([
    ...files,
    ...agentSockets(env, [...folders, ...sockets]),
  ]);

  const unset = [
    "DBUS_SESSION_BUS_ADDRESS",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    launcherToken,
    "UPKEEP_TOKEN",
    "UPKEEP_ADMIN_TOKEN",
    "UPKEEP_PLUGIN_TOKEN",
    "OPENCODE_PASSWORD",
    "OPENCODE_SERVER_PASSWORD",
    ...Object.keys(env).filter(
      (name) => ownLogin.test(name) || githubToken.test(env[name] ?? ""),
    ),
  ];

  // What a tool would write to the user's own caches, which the home has no
  // room for. Browsers already installed are still read from there
  const caches = [
    ["XDG_CACHE_HOME", cache],
    ["BUN_INSTALL_CACHE_DIR", `${cache}/bun`],
    ["npm_config_cache", `${cache}/npm`],
    ["npm_config_store_dir", `${cache}/pnpm`],
    [
      "PLAYWRIGHT_BROWSERS_PATH",
      env["PLAYWRIGHT_BROWSERS_PATH"] ??
        `${env["XDG_CACHE_HOME"] || `${env["HOME"] ?? "/"}/.cache`}/ms-playwright`,
    ],
  ];

  return [
    ["--dev-bind", "/", "/"],
    // Ahead of the hidden places, some of which are inside these
    ...roots.map((path) => ["--ro-bind", path, path]),
    ...writable.map((path) => ["--bind", path, path]),
    // All of them at once, but the session's own
    ...(crowded ? [["--ro-bind", crowded, crowded]] : []),
    ...(crowded && gitDir ? [["--bind", gitDir, gitDir]] : []),
    ...sealed.map((path) => ["--ro-bind", path, path]),
    ["--tmpfs", marker],
    ...sshDropIns(marker),
    ...[...folders, ...sockets].map((folder) => ["--tmpfs", folder]),
    ...[...masked].map((file) => ["--ro-bind", "/dev/null", file]),
    ...sshRestored(env),
    ...[...new Set(unset)].map((name) => ["--unsetenv", name]),
    ...[...caches, ...gitSettings(env)].map(([name = "", value = ""]) => [
      "--setenv",
      name,
      value,
    ]),
  ].flat();
};

/** Linux follows this many links in one path, and no more. */
const mostLinks = 40;

/**
 * Where writing a path lands, when it may not exist yet, walked a name at a
 * time as Linux does, so `..` goes up from where a link leads. What it can't
 * follow is thrown, and so is /proc, whose links lead where this can't see.
 */
const landing = (path: string) => {
  const names = path.split("/");
  let at = "/";
  let links = 0;

  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    if (name === "" || name === ".") continue;

    const next = name === ".." ? dirname(at) : join(at, name);

    if (within(next, ["/proc"])) throw new Error("A path into /proc");

    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      at = next;

      continue;
    }

    if (++links > mostLinks) throw new Error("Too many links");

    const target = readlinkSync(next);

    if (target.startsWith("/")) at = "/";

    names.unshift(...target.split("/"));
  }

  return at;
};

export const readRefusal = "Refused: a run can't read where a login is kept.";

export const writeRefusal =
  "Refused: a run can't change where a login is kept, or anything in the home but its own folder, its repository's git folder (not git's config or hooks) and ~/.cache/upkeep/run-cache; /tmp is open.";

export const downloadRefusal =
  "Refused: a run can't change the folder that download would fill, or one around git's config or hooks; name a new folder, such as one in /tmp.";

export const searchRefusal =
  "Refused: a run can't search a folder a login is kept in, as that prints it; search a narrower one.";

const patched = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm;

/** The refusal for a file tool's call, if it reaches where it mustn't. */
const fileRefusal = (
  tool: string,
  input: FileInput,
  directory: string,
  env: Environment,
) => {
  const downloads = downloadTool.test(tool);
  const writes = writeTools.has(tool) || downloads;
  const unnamed = tool === "grep" || downloads ? "." : undefined;

  const named = [
    input.path ?? (tool === "grep" ? unnamed : undefined),
    input.directory ?? (downloads ? unnamed : undefined),
    ...[...(input.patchText ?? "").matchAll(patched)].map((found) => found[1]),
  ].filter((path) => path !== undefined);

  if (named.length === 0) return undefined;

  const { folders, files } = secrets(env);
  const kept = [...folders, ...files];
  const { home } = places(env);

  // A tool may drop `..` from the text first, or leave it to Linux
  const targets = named.flatMap((path) => {
    const full = path.replace(/^~(?=\/|$)/, home);

    return [
      landing(resolve(directory, full)),
      landing(full.startsWith("/") ? full : `${directory}/${full}`),
    ];
  });

  if (!writes) {
    if (targets.some((target) => within(target, kept))) return readRefusal;

    // `grep` prints what's anywhere under its folder. Names alone, as `glob`
    // and `read` give, are fine
    return tool === "grep" && kept.some((place) => within(place, targets))
      ? searchRefusal
      : undefined;
  }

  const { roots, writable, sealed, crowded, gitDir } = reach(env, directory);

  const refused = targets.some(
    (target) =>
      within(target, [...kept, ...sealed]) ||
      (crowded !== undefined &&
        within(target, [crowded]) &&
        !within(target, gitDir ? [gitDir] : [])) ||
      (within(target, roots) && !within(target, writable)),
  );

  // A download puts files anywhere under its folder
  if (downloads)
    return refused ||
      [...kept, ...sealed].some((place) => within(place, targets))
      ? downloadRefusal
      : undefined;

  return refused ? writeRefusal : undefined;
};

const opening = `case "$(</proc/self/mountinfo)" in *' `;

const unavailable =
  "Refused: bwrap couldn't start, and a run's commands only run with the GitHub login hidden.";

/**
 * The names a run's shell may have, and what it takes away: every other name in
 * the environment the command starts with, and any whose value looks like a
 * GitHub token. A sed script over `env -0`, which gives bwrap's options, so no
 * value is written down. Git's own names are all kept, as `GIT_CONFIG_KEY_0`
 * holds the words the others are dropped for.
 */
export const unlisted = [
  String.raw`/^[^=]*=.*(gh[pousr]_[A-Za-z0-9]{20}|github_pat_)/{s/=.*//;s/^/--unsetenv\x00/;b}`,
  `/^(${[
    "PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|SHLVL|_",
    "TERM|COLORTERM|TZ|TMPDIR|LANG|LANGUAGE|EDITOR|VISUAL|PAGER",
    "AGENT|AI_AGENT|OPENCODE_SESSION_ID|OPENCODE_TERMINAL",
    "NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|CI|DEBIAN_FRONTEND",
    "SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS",
    "http_proxy|https_proxy|no_proxy|HTTP_PROXY|HTTPS_PROXY|NO_PROXY",
    "NODE_ENV|NODE_OPTIONS|NODE_PATH",
    "GOPATH|GOROOT|GOBIN|GOCACHE|GOMODCACHE|GOFLAGS|GOPROXY|GOTOOLCHAIN",
    "CGO_ENABLED|RUSTFLAGS",
  ].join("|")})=/d`,
  "/^GIT_/d",
  "/^(LC|XDG|MISE|BUN|PNPM|npm_config|COREPACK|UV|CARGO|RUSTUP|PLAYWRIGHT)_/{/^[^=]*(TOKEN|SECRET|PASSWORD|AUTH|KEY|BEARER|CREDENTIAL|token|secret|password|auth|key|bearer|credential)/!d}",
  String.raw`s/=.*//;s/^/--unsetenv\x00/`,
].join(";");

/**
 * The line that hides them. It looks for the mount only it makes, at the empty
 * folder `gh` is pointed at, so nothing set beforehand skips it. The options go
 * through a file, so the command stays short and their names don't trip the
 * rules and guards that read it. The line holds the file's hash, so a changed
 * one hides nothing and runs nothing.
 */
export const hiding = (
  folder: string,
  env: Environment,
  directory?: string,
) => {
  mkdirSync(folder, { recursive: true });

  for (const made of [runCache(env), ...taskState(env)])
    mkdirSync(made, { recursive: true });

  const marker = realpathSync(folder);

  const encoded = Buffer.from(
    bwrapOptions(marker, env, directory)
      .map((option) => `${option}\0`)
      .join(""),
  ).toString("base64");

  // As a here-string gives it to `sha256sum`
  const hash = createHash("sha256").update(`${encoded}\n`).digest("hex");
  const file = `${marker}-options-${hash.slice(0, 16)}`;

  writeFileSync(file, encoded);

  // The environment's options are read first, so the file's settings stay
  const args = `8< <(/usr/bin/env -0 | /usr/bin/sed -zE ${quoted(unlisted)}) 9< <(/usr/bin/base64 -d <<<"$upkeep_hide")`;
  const bwrap = "/usr/bin/bwrap --args 8 --args 9 --";

  return `${opening}${marker.replaceAll("'", `'\\''`)} '*) ;; *) upkeep_hide=$(<${quoted(file)}); [ "$(/usr/bin/sha256sum <<<"$upkeep_hide")" = '${hash}  -' ] && ${bwrap} /usr/bin/true ${args} || { echo ${quoted(unavailable)} >&2; exit 126; }; ${bwrap} "\${BASH:-$0}" \${ZSH_VERSION:++o} \${ZSH_VERSION:+nomatch} -c "\${ZSH_EXECUTION_STRING-\${BASH_EXECUTION_STRING:?this shell cannot hide the GitHub login}}" ${args}; exit ;; esac\n`;
};

/**
 * What a command names to get the login back: where it is, or clearing the
 * environment (`env -i`, `exec -c`). Only as written: a command that builds
 * the name or hides it still gets through.
 */
const reachesLogin =
  /GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN|DOT_GH_MCP_BEARER|\.config\/gh(?![\w-])|hosts\.yml|\.config\/github-bot|(?<![\w.-])env(?:\s+(?:-[uC]\s+\S+|-\S+|\w+=\S*))*\s+(?:-[a-zA-Z]*i[a-zA-Z]*|--ignore-environment|-)(?![^\s;&|)])|(?<![\w.-])exec\s+-[a-zA-Z]*c(?![\w-])/;

export const refusal =
  "Refused: a run can't name the GitHub login or clear the environment in a shell command, as it posts nothing; read GitHub with the `gh` tools.";

const Marked = Schema.Struct({
  upkeep: Schema.Struct({ run: Schema.String }),
});

const isMarked = Schema.is(Marked);

const Care = Schema.Struct({
  upkeep: Schema.Struct({ machineCare: Schema.Literal(true) }),
});

const isCare = Schema.is(Care);

const Command = Schema.Record(Schema.String, Schema.Json).pipe(
  Schema.decodeTo(
    Schema.StructWithRest(Schema.Struct({ command: Schema.String }), [
      Schema.Record(Schema.String, Schema.Json),
    ]),
  ),
);

const decodeCommand = Schema.decodeUnknownOption(Command);

const FileInput = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  patchText: Schema.optionalKey(Schema.String),
  directory: Schema.optionalKey(Schema.String),
});

type FileInput = typeof FileInput.Type;

const decodeFileInput = Schema.decodeUnknownOption(FileInput);

const writeTools = new Set(["write", "edit", "patch", "apply_patch"]);
const fileTools = new Set([...writeTools, "read", "grep", "glob"]);

/** The `gh` tools that write on this machine, which run in the server too. */
const downloadTool = /(?:^|[._])(?:run|release)_download$/;

/**
 * OpenCode's worktree tools run `git`, and so a repository's hooks. They ask as
 * an edit does, so no rule of a run's session names them.
 */
const worktreeTool = /(?:^|[._])worktree_(?:create|remove)$/;

export const worktreeRefusal =
  "Refused: a run can't use the worktree tools, as they run a repository's hooks; use `git worktree` in the shell.";

interface Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface Session<Id> {
  readonly metadata?: unknown;
  readonly parentID?: Id | undefined;
  readonly permissions?: ReadonlyArray<Rule> | undefined;
  readonly location?: { readonly directory: string } | undefined;
}

export interface Sessions<Id, E> {
  readonly get: (sessionID: Id) => Effect.Effect<Session<Id>, E>;
  readonly allow: (
    sessionID: Id,
    permissions: ReadonlyArray<Rule>,
  ) => Effect.Effect<unknown, E>;
}

const locked = (rule: Rule) =>
  rule.action === shellLock.action &&
  rule.resource === shellLock.resource &&
  rule.effect === shellLock.effect;

export const make = <Id, E>(
  sessions: Sessions<Id, E>,
  folder: string,
  env: Environment = process.env,
) => {
  // A session that can't be read, or has too many above it, counts as a run's
  const ofRun = (
    sessionID: Id,
    above = 0,
  ): Effect.Effect<"none" | "hidden" | "care"> =>
    sessions.get(sessionID).pipe(
      Effect.flatMap((session) => {
        if (isMarked(session.metadata))
          return Effect.succeed(
            isCare(session.metadata) ? ("care" as const) : ("hidden" as const),
          );

        if (session.parentID === undefined)
          return Effect.succeed("none" as const);

        return above === 8
          ? Effect.succeed("hidden" as const)
          : ofRun(session.parentID, above + 1);
      }),
      Effect.catchCause(() => Effect.succeed("hidden" as const)),
    );

  let warned = false;

  // Read from the server's own environment, which no command can change
  const withoutBwrap = Effect.suspend(() => {
    if (env["UPKEEP_NO_BWRAP"] !== "1") return Effect.succeed(false);

    if (warned) return Effect.succeed(true);

    warned = true;

    return Effect.logWarning(
      "upkeep: UPKEEP_NO_BWRAP is set, so a run's commands get no bwrap",
    ).pipe(Effect.as(true));
  });

  // The file tools run in the server, outside the hiding
  const fileCall = (tool: string, sessionID: Id, input: FileInput) =>
    Effect.gen(function* () {
      if ((yield* ofRun(sessionID)) !== "hidden") return;

      const unchecked = new Tool.Error({
        message:
          writeTools.has(tool) || downloadTool.test(tool)
            ? writeRefusal
            : readRefusal,
      });

      const directory = yield* sessions.get(sessionID).pipe(
        Effect.map((session) => session.location?.directory),
        Effect.mapError(() => unchecked),
      );

      const refused = yield* Effect.try({
        try: () => fileRefusal(tool, input, directory ?? "/", env),
        catch: () => unchecked,
      });

      if (refused !== undefined)
        return yield* Effect.fail(new Tool.Error({ message: refused }));
    });

  return {
    /** Gives a run's shell command no login, and refuses one that reaches for it. */
    beforeTool: (event: {
      readonly tool: string;
      readonly sessionID: Id;
      input: unknown;
    }) =>
      Effect.gen(function* () {
        if (worktreeTool.test(event.tool)) {
          if ((yield* ofRun(event.sessionID)) === "none") return;

          return yield* Effect.fail(
            new Tool.Error({ message: worktreeRefusal }),
          );
        }

        if (fileTools.has(event.tool) || downloadTool.test(event.tool)) {
          const file = decodeFileInput(event.input);

          if (Option.isSome(file))
            yield* fileCall(event.tool, event.sessionID, file.value);

          return;
        }

        if (event.tool !== "shell") return;

        const input = decodeCommand(event.input);

        if (Option.isNone(input)) return;

        const run = yield* ofRun(event.sessionID);

        if (run === "none") return;

        // A command copied from an earlier one keeps the lines this added
        const added = withoutLogin(folder, "");
        const written = input.value.command;

        const copied = written.startsWith(opening)
          ? written.slice(written.indexOf("\n") + 1)
          : written;

        const command = copied.startsWith(added)
          ? copied.slice(added.length)
          : copied;

        if (reachesLogin.test(command))
          return yield* Effect.fail(new Tool.Error({ message: refusal }));

        // A session that can't be read gets no folder of its own to write
        const directory = yield* sessions.get(event.sessionID).pipe(
          Effect.map((session) => session.location?.directory),
          Effect.catchCause(() => Effect.succeed(undefined)),
        );

        // Where the line can't be made, the command doesn't run
        const hide =
          run === "care" || (yield* withoutBwrap)
            ? ""
            : yield* Effect.try({
                try: () => hiding(folder, env, directory),
                catch: () => new Tool.Error({ message: unavailable }),
              });

        event.input = {
          ...input.value,
          command: `${hide}${withoutLogin(folder, command)}`,
        };
      }),
    /** Gives a run's session its shell, now that its commands get no login. */
    onPrompt: (sessionID: Id) =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID);
        const rules = session.permissions ?? [];

        if (isMarked(session.metadata) && rules.some(locked))
          yield* sessions.allow(
            sessionID,
            rules.filter((rule) => !locked(rule)),
          );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(
            "upkeep: a run's session is left without a shell",
            cause,
          ),
        ),
      ),
  };
};
