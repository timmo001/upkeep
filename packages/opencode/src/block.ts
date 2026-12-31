/**
 * The block: the options bubblewrap starts with, so that what runs inside can't
 * reach a login or a key, and can write only where the work is and in scratch
 * folders. The plugin runs a run's shell in it (`login.ts`).
 *
 * It imports nothing but Node's, so the worker can depend on it too. Each has
 * its own copy, the plugin's from the checkout and the worker's in its binary,
 * so neither may rely on the other's version.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the options are made from what's on disk as a command is, with plain Bun, as the plugin imports nothing from Upkeep */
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
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { madeGitConfig } from "./git-config";
import { heldSettings } from "./settings";

/** The user's own login, which OpenCode's launcher sets for its GitHub server. */
export const launcherToken = "DOT_GH_MCP_BEARER";

export type Environment = Readonly<Record<string, string | undefined>>;

const githubToken = /^(?:gh[pousr]_|github_pat_)/;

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

export const places = (env: Environment) => {
  const home = env["HOME"] ?? "/";

  return { home, configs: [env["XDG_CONFIG_HOME"], `${home}/.config`] };
};

export const within = (path: string, folders: ReadonlyArray<string>) =>
  folders.some(
    (folder) =>
      path === folder ||
      path.startsWith(folder === "/" ? folder : `${folder}/`),
  );

/** Whether a path is in one of `places`, or is a folder that holds one. */
const overlaps = (path: string, places: ReadonlyArray<string>) =>
  places.some((place) => within(path, [place]) || within(place, [path]));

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

/**
 * The config folders, where they really are. A run sees each empty but for what
 * `givenBack` names. Not one that holds the home, which would hide its work, so
 * where `~/.config` links to the home itself nothing in it is hidden for being
 * there.
 */
export const configFolders = (env: Environment) => {
  const { home, configs } = places(env);
  const [own = home] = existing([home]);

  return existing(configs).filter(
    (path) => isFolder(path) && !within(own, [path]),
  );
};

/** What's in them that's given by name. */
const namedConfigs = ["mise/config.toml", "mise/mise.lock", "aube/config.toml"];

/** The links in a folder, and in folders up to `deeper` levels inside it. */
const linksIn = (folder: string, deeper: number): Array<string> =>
  entriesOf(folder).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;

    if (entry.isSymbolicLink()) return [path];

    return deeper > 0 && entry.isDirectory() ? linksIn(path, deeper - 1) : [];
  });

/** A config folder's path that's a link, with where it really is. */
const linkedConfigs = (env: Environment) =>
  places(env).configs.flatMap((folder) => {
    const [real] = existing([folder]);

    return folder && real && real !== folder ? [[folder, real] as const] : [];
  });

/** A path with a config folder written as it really is. */
export const inRealConfigs = (path: string, env: Environment) =>
  linkedConfigs(env).reduce<string>(
    (at, [folder, real]) =>
      within(at, [folder]) ? `${real}${at.slice(folder.length)}` : at,
    path,
  );

/**
 * A folder of nothing but files that are given back is given whole: it's one
 * mount, and `bwrap` takes a while over each.
 */
const together = (
  files: ReadonlyArray<string>,
  configs: ReadonlyArray<string>,
) => {
  const given = new Set(files);

  return [...Map.groupBy(given, (path) => dirname(path))].flatMap(
    ([folder, inside]) => {
      const entries =
        inside.length > 1 && !configs.some((config) => within(config, [folder]))
          ? entriesOf(folder)
          : [];

      return entries.length === inside.length &&
        entries.every(
          (entry) => entry.isFile() && given.has(`${folder}/${entry.name}`),
        )
        ? [folder]
        : inside;
    },
  );
};

/**
 * What a run still reads of the config folders, from where it really is: the
 * files named above, and what a link to a program in `~/.local/bin`, or in a
 * skill, leads to in one. A link with another on the way is left out, as is
 * one in a `writable` folder, so a run can't point one at a login.
 */
export const givenBack = (
  env: Environment,
  writable: ReadonlyArray<string>,
) => {
  const { home } = places(env);
  const configs = configFolders(env);

  const named = configs.flatMap((folder) =>
    namedConfigs.flatMap((name) => {
      const [source] = existing([`${folder}/${name}`]);

      // Only a file of that name, as its own link could lead anywhere
      return source?.endsWith(`/${name}`) && !isFolder(source)
        ? [{ source, at: `${folder}/${name}` }]
        : [];
    }),
  );

  const links = [
    ...existing([`${home}/.local/bin`]).flatMap((folder) => linksIn(folder, 0)),
    // Each skill is a folder, and what's linked is in it
    ...existing([`${home}/.agents/skills`]).flatMap((folder) =>
      linksIn(folder, Infinity),
    ),
  ];

  const linked = links.flatMap((link) => {
    const written = inRealConfigs(
      resolve(dirname(link), readlinkSync(link)),
      env,
    );

    if (within(dirname(link), writable) || !within(written, configs)) return [];

    const [target] = existing([link]);

    return target === written &&
      !configs.some((folder) => within(folder, [target]))
      ? [target]
      : [];
  });

  return [
    ...named,
    ...together(linked, configs).map((path) => ({ source: path, at: path })),
  ];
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

/**
 * What a link in a config folder, or in a folder right inside one, leads to
 * elsewhere in the home: folders and files, hidden as `linkedFolders` are. Not
 * one that holds any of `kept`, which would take the run's work with it.
 */
const linkedOut = (
  env: Environment,
  configs: ReadonlyArray<string>,
  kept: ReadonlyArray<string>,
) => {
  const { home } = places(env);
  const [own = home] = existing([home]);

  return existing(configs.flatMap((folder) => linksIn(folder, 1))).filter(
    (path) =>
      within(path, [own]) &&
      !overlaps(path, configs) &&
      !kept.some((place) => within(place, [path])),
  );
};

/** What a run has: its folder, where it writes and what it's given back. */
export const runsOwn = (
  directory: string | undefined,
  writable: ReadonlyArray<string>,
  given: ReturnType<typeof givenBack>,
) => [
  ...existing([directory]),
  ...writable,
  ...given.flatMap(({ source, at }) => [source, at]),
];

/** What of OpenCode's data folder a run's commands may need. */
const openCodeShared = ["tool-output", "shell", "repos", "worktree"];

/**
 * OpenCode's data folders, where its database holds the user's sign-ins and
 * every conversation. A run sees none of one but the `shared` folders, so
 * neither what OpenCode makes there later. `linked` is what else in one is a
 * link to somewhere outside it, which covering the folder leaves in reach.
 */
export const openCodeData = (env: Environment) => {
  const { home } = places(env);
  const [own = home] = existing([home]);

  const folders = existing(
    under([env["XDG_DATA_HOME"], `${home}/.local/share`], ["opencode"]),
  ).filter((folder) => isFolder(folder) && !within(own, [folder]));

  const shared = folders.flatMap((folder) =>
    openCodeShared.flatMap((name) => {
      const at = `${folder}/${name}`;
      const [source] = existing([at]);

      // A link may lead elsewhere, but never back over what's hidden
      return source !== undefined &&
        (source === at || !overlaps(source, folders))
        ? [{ source, at }]
        : [];
    }),
  );

  const linked = existing(
    folders.flatMap((folder) =>
      entriesOf(folder)
        .filter(
          (entry) =>
            entry.isSymbolicLink() && !openCodeShared.includes(entry.name),
        )
        .map((entry) => `${folder}/${entry.name}`),
    ),
  ).filter((path) => !within(own, [path]) && !within(path, folders));

  return { folders, shared, linked };
};

/** Whether a path is in one of OpenCode's data folders, and not a shared one. */
export const inOpenCodeData = (
  path: string,
  { folders, shared }: ReturnType<typeof openCodeData>,
) =>
  within(path, folders) &&
  !within(
    path,
    shared.map(({ at }) => at),
  );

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
 * The user's sockets an agent or an open SSH connection listens on, but for the
 * `covered` ones. `ssh-agent` and `sshd` don't let their files be read, so a
 * socket is left only when a program that isn't one of theirs is seen holding
 * it, as a dev server's is.
 */
const agentSockets = (env: Environment, covered: (path: string) => boolean) => {
  const user = process.getuid?.();

  const outside = (paths: ReadonlyArray<string>) =>
    existing(paths.filter((path) => ownSocket(path, user))).filter(
      (path) => !covered(path),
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
 * OpenCode's data is apart, in `data`, as some of it is shared. `kept` is what
 * the run has, from `runsOwn`.
 */
export const secrets = (env: Environment, kept: ReadonlyArray<string>) => {
  const { home } = places(env);
  const configs = configFolders(env);
  const shares = [env["XDG_DATA_HOME"], `${home}/.local/share`];
  const states = [env["XDG_STATE_HOME"], `${home}/.local/state`];
  const user = process.getuid?.();
  const data = openCodeData(env);
  const [own = home] = existing([home]);
  const claudeFolder = env["CLAUDE_CONFIG_DIR"];

  const claude =
    claudeFolder && isAbsolute(claudeFolder) ? claudeFolder : undefined;

  const listed = existing([
    ...linkedFolders(env),
    ...linkedOut(env, configs, [...kept, ...data.shared.map(({ at }) => at)]),
    env["GH_CONFIG_DIR"],
    // Upkeep's database, with its push key and token hashes, and its backups.
    // The plugin and the worker use it from outside
    env["UPKEEP_STATE_DIR"],
    // Where Claude Code keeps all of its own, when it isn't ~/.claude
    claude,
    // Its login by name too, as a folder that holds the home isn't covered
    ...under([claude], [".credentials.json"]),
    // OpenCode's server password, and what's left over from writing it
    ...under(states, [
      "opencode",
      "plannotator",
      "plannotator-inbox",
      "browse",
      // Its API key and the key it's known to other machines by
      "syncthing",
      // Copies of services' keys and databases, staged for a backup
      "kopia-backup",
      "robotgo",
      "upkeep",
      "herdr-core",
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
        ".pki",
        // Claude Code's conversations, history and login. A run's skills are
        // in ~/.agents, so nothing of it is given back
        ".claude",
        // A Home Assistant run from a checkout keeps its users' tokens here
        ".homeassistant/.storage",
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
      "opentunnel",
      "system-bridge",
      "claude-swap",
      "pki",
      "devvm/secrets",
      "devvm/logins",
      // Services' data, their keys and users' logins with it
      "authelia",
      "forgejo",
      "music-assistant",
      "seerr",
      "immich",
      "immich-before-4",
      "forgejo-runner",
    ]),
    // The session bus (keyring, systemd) and what else is running keeps there
    env["XDG_RUNTIME_DIR"],
    `/run/user/${user}`,
    `${home}/.git-credentials`,
    `${home}/.netrc`,
    `${home}/.npmrc`,
    // Claude Code's settings, and the copies it leaves beside them
    ...entriesOf(home)
      .filter((entry) => entry.name.startsWith(".claude.json"))
      .map((entry) => `${home}/${entry.name}`),
    `${home}/.cursor/mcp.json`,
    `${home}/.pi/agent/auth.json`,
    `${home}/.android/adbkey`,
    `${home}/.emulator_console_auth_token`,
    // Where a token may have been typed or pasted. A run's shell reads none
    // of them, as it isn't interactive
    `${home}/.zshrc-private`,
    `${home}/.zshrc-private.zwc`,
    `${home}/.zsh_history`,
    `${home}/.bash_history`,
    ...under(shares, [
      "fish/fish_history",
      "krdpserver/krdp.key",
      "esphome/secrets.yaml",
      "esphome/.device-builder-peer-link-key.bin",
    ]),
    ...under(states, ["kestrel/owner.token", "herdr/client/endpoints.json"]),
    // A data folder that's a link to the home isn't covered, so by name too
    ...existing(
      under(shares, [
        "opencode/auth.json",
        "opencode/mcp-auth.json",
        "opencode/opencode.db",
        "opencode/opencode.db-wal",
        "opencode/opencode.db-shm",
      ]),
    ).filter((file) => !within(file, data.folders)),
    // A shim's link ends at mise itself, which a run needs
    ...existing(under([`${home}/.local/bin`], programs)).filter(
      (file) => basename(file) !== "mise",
    ),
    ...keyFiles(env),
    ...data.linked,
    // Hiding what holds the home would hide the run's own work too
  ]).filter((path) => !within(own, [path]));

  // By what each is, whatever its name says: bwrap stops at a tmpfs over a
  // file, and at /dev/null over a folder
  const folders = listed.filter(isFolder);

  const files = listed.filter(
    (path) => !isFolder(path) && !within(path, folders),
  );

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

  const hidden = [...configs, ...folders, ...sockets, ...files];

  return {
    // Apart, as the run's own folder and what's given back go in them
    configs,
    folders,
    sockets,
    files,
    // Shared folders are bound before these are covered, so a link to one of
    // them, bound from it, would show what's really there
    data: {
      ...data,
      shared: data.shared.filter(
        ({ source, at }) => source === at || !overlaps(source, hidden),
      ),
    },
  };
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

const userCache = (env: Environment) =>
  env["XDG_CACHE_HOME"] || `${env["HOME"] ?? "/"}/.cache`;

/** Where tools cache for a run, in place of the user's own caches. */
const runCache = (env: Environment) => `${userCache(env)}/upkeep/run-cache`;

/**
 * Where a run's state goes that's bound over a folder of the user's. Beside
 * `runCache`, not in it: a run can't move a folder here, so none can put a link
 * in its place, which bwrap would follow and open for writing.
 */
const runState = (env: Environment) => `${userCache(env)}/upkeep/run-state`;

const userState = (env: Environment) =>
  env["XDG_STATE_HOME"] || `${env["HOME"] ?? "/"}/.local/state`;

/** Where mise keeps the user's installs, state and downloads. */
const miseFolders = (env: Environment) => ({
  data:
    env["MISE_DATA_DIR"] ||
    `${env["XDG_DATA_HOME"] || `${env["HOME"] ?? "/"}/.local/share`}/mise`,
  state: env["MISE_STATE_DIR"] || `${userState(env)}/mise`,
  cache: env["MISE_CACHE_DIR"] || `${userCache(env)}/mise`,
});

/**
 * A folder under `root`, made as needed, or nothing where a run has left a link
 * or a file in the way.
 */
const madeUnder = (root: string, names: string) => {
  let at = root;

  for (const name of names.split("/")) {
    at = `${at}/${name}`;

    try {
      mkdirSync(at);
    } catch {
      // There already, or not to be made
    }

    if (!isFolder(at)) return undefined;
  }

  return at;
};

/**
 * The user's own, read-only over the run's caches where they have them: without
 * these a run downloads them again, and offline it fails.
 */
const sharedCaches = (env: Environment, cache: string) => {
  const mise = miseFolders(env);
  // A mount of its own, so a run can't move it aside with the registry in it.
  // The other two are mounts already, being right under the run's caches
  const tools = madeUnder(cache, "mise");

  const shared = [
    [`${mise.cache}/aqua-registry`, "mise/aqua-registry"],
    [env["HK_CACHE_DIR"] || `${userCache(env)}/hk`, "hk"],
    [`${userCache(env)}/pkl`, "pkl"],
  ].flatMap(([own = "", name = ""]) => {
    const [source] = existing([own]);
    const over = source === undefined ? undefined : madeUnder(cache, name);

    return source && over ? [["--ro-bind", source, over]] : [];
  });

  return [...(tools ? [["--bind", tools, tools]] : []), ...shared];
};

/**
 * What a run keeps that can hold a program, or says what's trusted: a folder for
 * each repository, which all its worktrees share, or for the folder itself with
 * none. Under `runState`, where only the folders bound from it can be written.
 */
const keptFolder = (env: Environment, keptBy: string) => {
  const name = createHash("sha256").update(keptBy).digest("hex").slice(0, 32);
  const folder = `${runState(env)}/repos/${name}`;

  mkdirSync(folder, { recursive: true });

  return realpathSync(folder);
};

/** Each bound by itself, so none can be moved aside for a link to another's. */
const keptPrograms = (state: string) =>
  ["mise-data", "hutch", "go", "uv-tools"].flatMap((name) => {
    const folder = madeUnder(state, name);

    return folder ? [["--bind", folder, folder]] : [];
  });

/**
 * A run's `mise` state, with what's trusted read-only inside it: the user's own,
 * or an empty folder where they have none. Bound by itself from a folder no run
 * can write, so none can move it aside and leave the next command without that.
 */
const miseState = (env: Environment, state: string) => {
  const trusted = madeUnder(state, "mise-state/trusted-configs");

  if (trusted === undefined) return [];

  const [own] = existing([`${miseFolders(env).state}/trusted-configs`]);

  return [
    ["--bind", dirname(trusted), dirname(trusted)],
    own
      ? ["--ro-bind", own, trusted]
      : ["--tmpfs", trusted, "--remount-ro", trusted],
  ];
};

/** `blood` keeps state under the home, whatever it's told about caches. */
const bloodState = (env: Environment) => {
  const state = `${userState(env)}/blood`;
  const own = `${runState(env)}/blood`;

  try {
    mkdirSync(state, { recursive: true });
    mkdirSync(own, { recursive: true });
  } catch {
    return [];
  }

  return isFolder(own) ? [["--bind", own, realpathSync(state)]] : [];
};

/**
 * Whether a folder is under `/run`, so that binding it would bring back what's
 * hidden there. Drives are mounted in `/run/media`, so a session can be in one.
 */
const underRun = (path: string) =>
  within(path, ["/run"]) && !within(path, ["/run/media"]);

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
      !underRun(path) &&
      canWrite(path),
  );

/** More worktrees than this and bwrap has too many options to start. */
const mostWorktrees = 1000;

/** Whether a sealed path that's a link leads somewhere bwrap can bind again. */
export const bindable = (path: string, roots: ReadonlyArray<string>) =>
  !roots.some((root) => within(root, [path])) &&
  path !== "/tmp" &&
  !within(path, ["/dev", "/proc", "/sys"]) &&
  !underRun(path);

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
export const reach = (env: Environment, directory: string | undefined) => {
  const home = existing([env["HOME"]])[0] ?? "/";

  const roots = existing([
    home,
    env["XDG_CONFIG_HOME"],
    env["XDG_DATA_HOME"],
    env["XDG_STATE_HOME"],
    env["XDG_CACHE_HOME"],
  ]);

  const data = openCodeData(env);

  // Never a folder that holds more than a run's work
  const broad = [
    home,
    ...[".config", ".cache", ".local/bin", ".local/share", ".local/state"].map(
      (name) => `${home}/${name}`,
    ),
    ...data.folders,
  ];

  // Nor one among the skills, where a link it left would be given to a later run
  const skills = existing([`${home}/.agents`, `${home}/.agents/skills`]);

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
      !within(folder, skills) &&
      // Binding it would put it back over what's hidden
      !inOpenCodeData(folder, data) &&
      !underRun(folder) &&
      (within(resolve(directory ?? "/"), homes) || !within(folder, roots)),
  );

  const found = own === undefined ? undefined : repository(own, home);

  // Nor is a hidden git folder bound, for the same reason
  const git =
    found && !inOpenCodeData(found.common, data) && !underRun(found.common)
      ? found
      : undefined;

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
      existing([own, git?.common, worktrees, git?.own, runCache(env)]),
    ),
  ];

  const sealed = [
    // A folder a run has shut could be opened again inside, with what's in it
    // never sealed
    ...existing([own, git?.common, worktrees]).filter((path) => !open(path)),
    ...existing([...stuck]),
    ...existing([
      ...(git
        ? [
            ...["config", "config.worktree", "hooks", "modules"].map(
              (name) => `${git.common}/${name}`,
            ),
            ...["commondir", "gitdir", "config.worktree"].map(
              (name) => git.own && `${git.own}/${name}`,
            ),
          ]
        : []),
      // Even with its git folder hidden, so it can't be pointed elsewhere
      found?.file,
    ]).filter((path) => bindable(path, roots)),
    // Other worktrees of the repository, whose own git reads these
    ...(crowded ? [] : existing(others)),
    ...reached(env, roots),
    // Never a run's to write, wherever its folder is: what's in the first runs
    // outside, and the second holds what `bwrapOptions` binds over
    ...existing([`${home}/.hutch`, runState(env)]).filter((path) =>
      bindable(path, roots),
    ),
  ];

  return {
    roots,
    writable,
    sealed,
    crowded,
    gitDir: git?.own,
    // What a run's own tools are kept by: its repository, or else its folder
    keptBy: git?.common ?? own ?? resolve(directory ?? home),
  };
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

/**
 * What tasks need in place of files they don't get. `nix.conf` can hold tokens,
 * and Astro stops where it can't make a folder to say it was run.
 */
const configSettings = (configs: ReadonlyArray<string>) => [
  ["ASTRO_TELEMETRY_DISABLED", "1"],
  ...(configs.some((folder) => existsSync(`${folder}/nix/nix.conf`))
    ? [["NIX_CONFIG", "experimental-features = nix-command flakes"]]
    : []),
];

/** Outside the home, where a run's file tools may still write. */
export const scratch = ["/tmp", "/var/tmp"];

/**
 * The real `/`, an entry at a time, so that the block's own `/` belongs to the
 * user. With `--dev-bind / /` it's nobody's, and `hutch` won't use a temporary
 * folder under that. An entry made after the options is simply missing inside.
 *
 * Read-only but for `scratch` and the processes: some places outside the home
 * are the user's, and root installs from one. `/dev` is bwrap's own, with none
 * of the machine's devices, terminals or shared memory. `/run` is empty: sockets
 * there are open to every user, and a read-only mount stops no connection.
 */
const rootLayout = () => [
  ...readdirSync("/", { withFileTypes: true }).flatMap((entry) => {
    const path = `/${entry.name}`;

    if (path === "/run") return [["--tmpfs", path]];

    if (path === "/dev") return [["--dev", path]];

    if (entry.isSymbolicLink())
      return [["--symlink", readlinkSync(path), path]];

    const bind = within(path, ["/proc", ...scratch])
      ? "--dev-bind"
      : "--ro-bind";

    // Not a mount that no longer answers, which bwrap would stop at
    return existsSync(path) ? [[bind, path, path]] : [];
  }),
  // Back over the read-only `/var`
  ...existing(["/var/tmp"]).map((path) => ["--bind", path, path]),
];

/**
 * What goes back into `/run`: the DNS servers to ask, where `/etc/resolv.conf`
 * links to a file there. Without systemd-resolved's socket, names are looked up
 * through the servers that file gives.
 */
const resolverFile = () =>
  existing(["/etc/resolv.conf"])
    .filter((file) => within(file, ["/run"]))
    .map((file) => ["--ro-bind-try", file, file]);

/** What `hutch` unpacks into, which every folder above must be the user's for. */
const hutchTemp = "/hutch-tmp";

/** The git settings made for a run, at each config folder that has some. */
const gitConfigs = (env: Environment) =>
  configFolders(env).flatMap((folder) => {
    const made = madeGitConfig(
      `${folder}/git/config`,
      `${runState(env)}/git-config`,
      env,
    );

    return made ? [["--ro-bind", made, `${folder}/git/config`]] : [];
  });

/**
 * bwrap's options, for the places that exist now. Makes the places a run caches
 * in, so they can be opened for writing. `more` goes in while the config folders
 * can still be mounted on.
 */
export const bwrapOptions = (
  marker: string,
  env: Environment,
  directory?: string,
  more: ReadonlyArray<string> = [],
) => {
  const cache = runCache(env);

  mkdirSync(cache, { recursive: true });
  mkdirSync(runState(env), { recursive: true });

  const { roots, writable, sealed, crowded, gitDir, keptBy } = reach(
    env,
    directory,
  );

  const given = givenBack(env, writable);

  const { configs, folders, sockets, files, data } = secrets(
    env,
    runsOwn(directory, writable, given),
  );

  const state = keptFolder(env, keptBy);

  const agents = agentSockets(
    env,
    (path) =>
      within(path, [...folders, ...sockets]) || inOpenCodeData(path, data),
  );

  // Not in `secrets`, or `grep` would refuse a folder for a socket it can't print
  const masked = new Set([
    ...files,
    ...agents,
    // A shared folder that's a link shows its sockets under its own name too
    ...data.shared.flatMap(({ source, at }) =>
      agents
        .filter((path) => within(path, [source]))
        .map((path) => `${at}${path.slice(source.length)}`),
    ),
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
    // pnpm before 11 reads the first, and since then the second
    ["npm_config_store_dir", `${cache}/pnpm`],
    ["pnpm_config_store_dir", `${cache}/pnpm`],
    // The checksum database is under GOPATH, not the module cache, and
    // `go install` puts programs there
    ["GOPATH", `${state}/go`],
    ["GOMODCACHE", `${cache}/go/pkg/mod`],
    ["HUTCH_HOME", `${state}/hutch`],
    // `uvx` locks and writes here, even for a program it only runs once
    ["UV_TOOL_DIR", `${state}/uv-tools`],
    ["TEMP", hutchTemp],
    // Chromium won't start without a config folder it can write, whatever
    // profile it's given, and the user's is read-only here
    ["CHROME_CONFIG_HOME", `${hutchTemp}/chrome`],
    // Or Python and the like would take TEMP, which is emptied after each command
    ...(env["TMPDIR"] ? [] : [["TMPDIR", "/tmp"]]),
    [
      "PLAYWRIGHT_BROWSERS_PATH",
      env["PLAYWRIGHT_BROWSERS_PATH"] ?? `${userCache(env)}/ms-playwright`,
    ],
    // A version the user hasn't got installs into the run's own folder, and
    // the ones they have are read from theirs
    ["MISE_CACHE_DIR", `${cache}/mise`],
    ["MISE_DATA_DIR", `${state}/mise-data`],
    ["MISE_STATE_DIR", `${state}/mise-state`],
    [
      "MISE_SHARED_INSTALL_DIRS",
      [`${miseFolders(env).data}/installs`, env["MISE_SHARED_INSTALL_DIRS"]]
        .filter(Boolean)
        .join(":"),
    ],
  ];

  return [
    // Always a user namespace of its own, which bwrap installed setuid wouldn't
    // make: without one, /proc gives the environment of the server's process.
    // Message queues and shared memory are its own too
    "--unshare-user",
    "--unshare-ipc",
    ...rootLayout(),
    ...resolverFile(),
    ["--perms", "0700", "--tmpfs", hutchTemp],
    // Ahead of the hidden places, some of which are inside these
    ...roots.map((path) => ["--ro-bind", path, path]),
    // Covered whole, so a file made there later is hidden too. Ahead of the
    // writable places, as a session may be in one of the shared folders
    ...data.folders.map((folder) => ["--tmpfs", folder]),
    ...data.shared.map(({ source, at }) => ["--ro-bind", source, at]),
    // Empty but for what's named, ahead of the run's own folder in one, and of
    // what's hidden, so nothing given back shows that
    ...configs.map((folder) => ["--tmpfs", folder]),
    ...given.map(({ source, at }) => ["--ro-bind", source, at]),
    ...gitConfigs(env),
    ...writable.map((path) => ["--bind", path, path]),
    // All of them at once, but the session's own
    ...(crowded ? [["--ro-bind", crowded, crowded]] : []),
    ...(crowded && gitDir ? [["--bind", gitDir, gitDir]] : []),
    ...sealed.map((path) => ["--ro-bind", path, path]),
    ...heldSettings(directory).map((path) => ["--ro-bind", path, path]),
    // Before what's hidden, so a link in the caches can't put one over that
    ...sharedCaches(env, realpathSync(cache)),
    ...keptPrograms(state),
    ...miseState(env, state),
    ...bloodState(env),
    // `mise install` rewrites the links beside the user's installs, and fails
    // on a read-only one. Each command writes those into memory of its own
    ...existing([`${miseFolders(env).data}/installs`]).map((installs) => [
      "--overlay-src",
      installs,
      "--tmp-overlay",
      installs,
    ]),
    ["--tmpfs", marker],
    ...sshDropIns(marker),
    ...[...folders, ...sockets].map((folder) => ["--tmpfs", folder]),
    ...[...masked].map((file) => ["--ro-bind", "/dev/null", file]),
    ...sshRestored(env),
    ...[...new Set(unset)].map((name) => ["--unsetenv", name]),
    ...[...caches, ...gitSettings(env), ...configSettings(configs)].map(
      ([name = "", value = ""]) => ["--setenv", name, value],
    ),
    more,
    // Read-only, as the real ones are to the user. Last, after what's made in
    // them
    ...configs.map((folder) => ["--remount-ro", folder]),
    ["--remount-ro", "/run"],
    ["--remount-ro", "/"],
  ].flat();
};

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
  "/^(LC|XDG|MISE|BUN|PNPM|npm_config|COREPACK|UV|CARGO|RUSTUP|PLAYWRIGHT)_/{/^[^=]*(TOKEN|SECRET|PASSWORD|AUTH|KEY|BEARER|CREDENTIAL)/I!d}",
  String.raw`s/=.*//;s/^/--unsetenv\x00/`,
].join(";");
