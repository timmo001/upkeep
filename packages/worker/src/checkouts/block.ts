/**
 * A repository's code runs inside the block, as an agent's shell does: bwrap's
 * options from the plugin's `block.ts`, with processes of its own. It runs
 * outside only in a folder made for a step that says why, at a commit on the
 * default branch, until an agent's session opens in it.
 *
 * What can't work inside, so a check that needs one of these fails there and
 * not outside:
 *
 * - a login or a token, for `gh` or a server
 * - SSH, and signing with your keys
 * - the session bus: `systemctl --user`, notifications and the keyring
 * - a display: `DISPLAY` and `WAYLAND_DISPLAY` aren't passed on
 * - writing anywhere but the folder, `/tmp` and the run's own caches, so
 *   nothing that changes git's config or hooks
 * - an environment variable that isn't listed in `unlisted`
 * - seeing or signalling the machine's processes
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- what's read here is `/proc` and `lstat`, which Effect's FileSystem doesn't give, and bwrap's options are made at once */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { bwrapOptions, unlisted, within } from "@upkeep/opencode/block";
import { Effect, Schema, Semaphore } from "effect";
import { copyingInstalls } from "./ownFiles.ts";

/** The worker's own blocks that are running: each bwrap's id, and when it started. */
const running = new Map<number, string>();

// Held while a block starts and while `/proc` is looked through, so none is
// seen before it's known
const looking = Semaphore.makeUnsafe(1);

/** What `/proc/<pid>/stat` says after the name, which may hold anything. */
const statOf = (pid: number) => {
  const text = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");

  return { parent: Number(fields[1]), started: fields[19] ?? "" };
};

/**
 * Spawns a block of the worker's own, known as one until the scope closes.
 * It's known from memory alone, as anything on disk, in a name or in an
 * environment is something a run could make.
 */
export const known = Effect.fnUntraced(function* <
  H extends { readonly pid: number },
  E,
  R,
>(spawn: Effect.Effect<H, E, R>) {
  let pid: number | undefined;

  // Added first, so it runs after what the spawn adds has ended the process
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (pid !== undefined) running.delete(pid);
    }),
  );

  return yield* looking.withPermit(
    spawn.pipe(
      Effect.tap((handle) =>
        Effect.sync(() => {
          try {
            running.set(handle.pid, statOf(handle.pid).started);
            pid = handle.pid;
          } catch {
            // Ended already
          }
        }),
      ),
    ),
  );
});

/**
 * Whether a process is in a block this worker started and still runs: one
 * that's its child, under the id and since the time it was spawned. All of a
 * block's processes stay under that one, as they have their own process ids,
 * and no other process can move under it.
 */
const ownBlock = (pid: number) => {
  // A parent that ends as it's read hands its children on, so it's read again
  for (let tries = 0; tries < 3; tries++)
    try {
      for (let at = pid; at > 1;) {
        const { parent, started } = statOf(at);

        if (running.get(at) === started && parent === process.pid) return true;

        at = parent;
      }

      return false;
    } catch {
      // Read again
    }

  return false;
};

/** Why a step runs a folder's code outside the block. */
export type Outside = "a commit on the default branch" | "a nightly update";

export class BlockFailed extends Schema.TaggedError<BlockFailed>()(
  "BlockFailed",
  { message: Schema.String },
) {}

/** Added to what a command that failed inside printed. */
export const insideNote =
  "[ran inside Upkeep's block: no login, SSH agent or token, and only its folder, /tmp and the run's caches can be written]";

const bwrap = "/usr/bin/bwrap";

const real = (path: string) =>
  existsSync(path) ? realpathSync(path) : resolve(path);

const above = (path: string): ReadonlyArray<string> =>
  dirname(path) === path ? [path] : [...above(dirname(path)), path];

/**
 * The worktree a folder is in: the outermost one with a `.git` file, as an
 * agent can make one inside its own but not around it. Else the folder.
 */
export const rootOf = (folder: string) => {
  const path = real(folder);

  return (
    above(path).find((at) =>
      lstatSync(`${at}/.git`, { throwIfNoEntry: false })?.isFile(),
    ) ?? path
  );
};

const cacheHome = (env: Readonly<Record<string, string | undefined>>) =>
  env["XDG_CACHE_HOME"] || `${env["HOME"] ?? "/"}/.cache`;

/** The clean marks of every folder, by the worker's own environment. */
const marksFolder = () => `${cacheHome(process.env)}/upkeep/clean`;

const markName = (path: string) =>
  createHash("sha256").update(path).digest("hex");

/**
 * The marks' folder, or nothing where a run could write it, and so forge one.
 * Every block has the home read-only, wherever it is itself told the caches
 * are, so the folder has to be in there, in none of the caches a run writes
 * and in none of the folders about to be used.
 */
const sealedMarks = (folders: ReadonlyArray<string>) => {
  const home = process.env["HOME"];

  if (!home || real(home) === "/") return undefined;

  try {
    mkdirSync(marksFolder(), { recursive: true, mode: 0o700 });

    const made = realpathSync(marksFolder());

    return within(made, [real(home)]) &&
      !made.includes("/upkeep/run-cache/") &&
      !within(made, folders)
      ? made
      : undefined;
  } catch {
    return undefined;
  }
};

/** Removes a mark that was kept beside its folder, where some runs could write. */
const dropBeside = (folder: string) => {
  const beside = `${folder}.upkeep-clean`;

  if (lstatSync(beside, { throwIfNoEntry: false })?.isFile())
    rmSync(beside, { force: true });
};

/** Lets a new worktree's code run outside the block, until an agent is in it. */
export const markClean = (folder: string, why: Outside) => {
  const path = real(folder);
  const marks = sealedMarks([path]);

  dropBeside(path);

  if (marks) writeFileSync(`${marks}/${markName(path)}`, why);
};

/**
 * Before an agent's session opens in a folder, or its patch goes into one, and
 * as a worktree is removed.
 */
export const agentEntered = (folder: string) => {
  for (const at of new Set([
    ...above(resolve(folder)),
    ...above(real(folder)),
  ])) {
    dropBeside(at);
    rmSync(`${marksFolder()}/${markName(at)}`, { force: true });
  }
};

/** Whether all of these folders are marked, where no run could have done it. */
const allClean = (folders: ReadonlyArray<string>) => {
  folders.forEach(dropBeside);

  const marks = sealedMarks(folders);

  return (
    marks !== undefined &&
    folders.every((each) => existsSync(`${marks}/${markName(each)}`))
  );
};

export const isClean = (folder: string) => allClean([rootOf(folder)]);

/** An empty folder, which a block has in place of `gh`'s settings. */
const noLogin = (env: Readonly<Record<string, string | undefined>>) => {
  const folder = `${cacheHome(env)}/upkeep/no-login`;

  mkdirSync(folder, { recursive: true });

  return realpathSync(folder);
};

const unescaped = (path: string) =>
  path.replace(/\\([0-7]{3})/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 8)),
  );

const namespaceOf = (pid: string) => {
  try {
    return readlinkSync(`/proc/${pid}/ns/mnt`);
  } catch {
    return undefined;
  }
};

export interface Held {
  readonly pid: number;
  readonly name: string;
}

/**
 * The processes in a run's block that can write one of these folders: what a
 * run's commands started and left, wherever it moved to since. The user's own
 * processes have no mount there, and the blocks the worker is running are
 * passed over.
 *
 * After a restart no block counts as the worker's own. One the old worker
 * started ended with it (`--die-with-parent`); any that didn't is ended here
 * with the rest.
 */
export const holding = (
  folders: ReadonlyArray<string>,
): ReadonlyArray<Held> => {
  if (process.platform !== "linux") return [];

  const ours = namespaceOf("self");
  // Processes of one mount namespace see the same mounts, so each is read once
  const seen = new Map<string, boolean>();

  const reaches = (pid: string) => {
    const mounts = readFileSync(`/proc/${pid}/mountinfo`, "utf8")
      .split("\n")
      .map((line) => {
        const fields = line.split(" ");

        return {
          at: unescaped(fields[4] ?? ""),
          writable: fields[5]?.split(",").includes("rw") === true,
        };
      });

    return mounts.some((each) => each.writable && within(each.at, folders));
  };

  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid)) return [];

    const namespace = namespaceOf(pid);

    if (namespace !== undefined && namespace === ours) return [];

    try {
      const known = namespace === undefined ? undefined : seen.get(namespace);
      const found = known ?? reaches(pid);

      if (namespace !== undefined) seen.set(namespace, found);

      return found && !ownBlock(Number(pid))
        ? [
            {
              pid: Number(pid),
              name: readFileSync(`/proc/${pid}/comm`, "utf8").trim(),
            },
          ]
        : [];
    } catch {
      // Ended since, or another user's, which no run of ours started
      return [];
    }
  });
};

/** Waits of a tenth of a second: half of them for `SIGTERM`, then `SIGKILL`. */
const waits = 40;

/**
 * Ends what a run left running in these folders, by process id, before they're
 * used again. Fails with what couldn't be ended.
 */
export const endLeftovers = Effect.fnUntraced(function* (
  folders: ReadonlyArray<string>,
) {
  const roots = folders.map(rootOf);
  const look = looking.withPermit(Effect.sync(() => holding(roots)));
  let left = yield* look;

  for (let waited = 0; left.length > 0 && waited < waits; waited++) {
    const kill = waited >= waits / 2;

    if (waited === 0 || kill)
      for (const { pid } of left)
        try {
          process.kill(pid, kill ? "SIGKILL" : "SIGTERM");
        } catch {
          // Ended since it was listed; the next look says if it didn't
        }

    // Real time, which a test's clock doesn't hold
    yield* Effect.promise(() => Bun.sleep(100));
    left = yield* look;
  }

  if (left.length > 0)
    return yield* new BlockFailed({
      message: `Stopped: a run left processes running in ${roots.join(", ")} that couldn't be ended: ${left.map((each) => `${each.pid} (${each.name})`).join(", ")}`,
    });
});

export interface Command {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly inside: boolean;
}

export interface Code {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Other worktrees the command writes. */
  readonly writable?: ReadonlyArray<string> | undefined;
}

/** bwrap's options for a command in these folders, with the call's own names. */
const options = (
  folder: string,
  others: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) => {
  const all = { ...process.env, ...env };
  const empty = noLogin(all);

  // The same rule as a run's shell, over the same environment
  const dropped = Bun.spawnSync(["/usr/bin/sed", "-zE", unlisted], {
    stdin: new TextEncoder().encode(
      Object.entries(all)
        .flatMap(([name, value]) =>
          value === undefined ? [] : [`${name}=${value}\0`],
        )
        .join(""),
    ),
  });

  if (!dropped.success) throw new Error(dropped.stderr.toString());

  return [
    ...dropped.stdout.toString().split("\0").filter(Boolean),
    // Ahead of the block's own, which counts on from git settings given here
    ...Object.entries({ GH_CONFIG_DIR: empty, ...env }).flatMap(
      ([name, value]) => ["--setenv", name, value],
    ),
    ...bwrapOptions(
      empty,
      all,
      folder,
      others.flatMap((path) => [
        "--bind",
        path,
        path,
        // What says which repository it is, as the block seals its own folder's
        ...(lstatSync(`${path}/.git`, { throwIfNoEntry: false })?.isFile()
          ? ["--ro-bind", `${path}/.git`, `${path}/.git`]
          : []),
      ]),
    ),
    "--unshare-pid",
    "--proc",
    "/proc",
    "--die-with-parent",
  ];
};

/**
 * How to run a repository's code. It ends what a run left in the folders first,
 * then wraps the command in the block unless every folder is still clean. When
 * bwrap can't start, this fails: nothing runs outside instead.
 */
export const prepare = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  code: Code,
) {
  const folder = rootOf(code.cwd);
  const others = (code.writable ?? []).map(rootOf);
  const folders = [folder, ...others];

  const env = {
    ...code.env,
    // Or an install inside could link what another run's left in the cache
    ...copyingInstalls(code.env?.["BUN_OPTIONS"] ?? process.env["BUN_OPTIONS"]),
  };

  yield* endLeftovers(folders);

  if (allClean(folders))
    return { command, args, env, inside: false } satisfies Command;

  // The NAS, where bwrap can't start: the plugin's fallback, the login hidden
  if (process.env["UPKEEP_NO_BWRAP"] === "1")
    return {
      command,
      args,
      env: {
        ...env,
        GH_CONFIG_DIR: noLogin(process.env),
        GH_TOKEN: "none",
        GITHUB_TOKEN: "",
        GH_HOST: "",
        DOT_GH_MCP_BEARER: "",
      },
      inside: false,
    } satisfies Command;

  const made = yield* Effect.try({
    try: () => {
      const given = options(folder, others, env);

      const probe = Bun.spawnSync([bwrap, ...given, "--", "/usr/bin/true"], {
        stdout: "ignore",
        stderr: "pipe",
      });

      if (!probe.success) throw new Error(probe.stderr.toString().trim());

      return given;
    },
    catch: (cause) =>
      new BlockFailed({
        message: `Refused: bwrap couldn't start, so nothing ran, as this code only runs inside the block. ${String(cause)}`,
      }),
  });

  return {
    command: bwrap,
    args: [...made, "--chdir", code.cwd, "--", command, ...args],
    env,
    inside: true,
  } satisfies Command;
});
