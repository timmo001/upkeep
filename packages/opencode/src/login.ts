/**
 * No GitHub login in the shell of a session Upkeep's worker started for a run,
 * its subagents included: every command starts by giving `gh` an empty config
 * folder and a token nothing accepts, so nothing it runs can post as the user.
 * Its first line runs the same shell again inside bubblewrap, with the places a
 * login is kept empty, so a script the command runs can't find it either.
 * Upkeep's and OpenCode's own logins go the same way, and so do the SSH keys
 * and agents: its commits aren't signed there, which Upkeep does as it pushes
 * them. Everything is read-only in there but for where the run's work is, /tmp
 * and /var/tmp, so it can't leave something for the user's shell, services or
 * git to run outside;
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
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schema } from "effect";
import { allowsAction, allowsTool, refusal as offList } from "./allowed";
import {
  bwrapOptions,
  inOpenCodeData,
  inRealConfigs,
  type Environment,
  launcherToken,
  givenBack,
  places,
  reach,
  runsOwn,
  scratch,
  secrets,
  unlisted,
  within,
} from "./block";
import { above, covered, namesSettings, settingsRefusal } from "./settings";

/** The rule the worker adds to a run's session, as `posting.ts` has it. */
export const shellLock = {
  action: "shell",
  resource: "*",
  effect: "deny",
} as const;

/** `gh` takes a token from the environment over any it has stored, a keyring's too. */
const noToken = "no-github-login-in-an-upkeep-run";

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

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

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

export const configRefusal =
  "Refused: a run sees almost nothing in ~/.config; read a file of the dotfiles from GitHub with `gh`'s `repo_read_file`.";

export const writeRefusal =
  "Refused: a run can't change where a login is kept, or anything but its own folder, its repository's git folder (not git's config or hooks) and ~/.cache/upkeep/run-cache; /tmp and /var/tmp are open.";

export const downloadRefusal =
  "Refused: a run can't change the folder that download would fill, or one around git's config or hooks; name a new folder, such as one in /tmp.";

export const searchRefusal =
  "Refused: a run can't search a folder a login is kept in, as that prints it; search a narrower one.";

export const tagRefusal =
  "Refused: a run can't give a release tag that starts with `-`, as `gh` reads it as a flag.";

const patched = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm;

/** Kept by the worker until this lifts it, once the run's folder is covered. */
export const coverLock = {
  action: "run-settings",
  resource: "*",
  effect: "deny",
} as const satisfies Rule;

/** The refusal for a file tool's call, if it reaches where it mustn't. */
const fileRefusal = (
  tool: string,
  input: FileInput,
  directory: string,
  env: Environment,
) => {
  const downloads = downloadTool.test(tool);
  const writes = writeTools.has(tool) || downloads;

  // `gh release download` takes the tag where a flag such as `--output` fits
  if (downloads && input.tag?.startsWith("-")) return tagRefusal;
  const unnamed = tool === "grep" || downloads ? "." : undefined;

  const named = [
    input.path ?? (tool === "grep" ? unnamed : undefined),
    input.directory ?? (downloads ? unnamed : undefined),
    ...[...(input.patchText ?? "").matchAll(patched)].map((found) => found[1]),
  ].filter((path) => path !== undefined);

  if (named.length === 0) return undefined;

  const { roots, writable, sealed, crowded, gitDir } = reach(env, directory);
  const given = givenBack(env, writable);

  const { configs, folders, files, data } = secrets(
    env,
    runsOwn(directory, writable, given),
  );

  const kept = [...folders, ...files];

  // What a tool given a folder above would reach into
  const inside = [...configs, ...kept, ...data.folders];

  const hidden = (target: string) =>
    within(target, kept) || inOpenCodeData(target, data);

  const { home } = places(env);

  // A tool may drop `..` from the text first, or leave it to Linux
  const targets = named.flatMap((path) => {
    const full = path.replace(/^~(?=\/|$)/, home);

    // `gh` leaves a `~` as it's written, a folder of that name in the run's
    const spellings = downloads && full !== path ? [full, path] : [full];

    return spellings.flatMap((spelled) => [
      landing(resolve(directory, spelled)),
      landing(spelled.startsWith("/") ? spelled : `${directory}/${spelled}`),
    ]);
  });

  if (!writes) {
    if (targets.some(hidden)) return readRefusal;

    // Of the config folders, only what the shell sees, by where a path leads
    // and as it's written, as a link there that leads out isn't there for the
    // shell. It has a git config of its own, so the user's isn't among that
    const from = landing(directory);

    const asWritten = named.map((path) =>
      inRealConfigs(resolve(from, path.replace(/^~(?=\/|$)/, home)), env),
    );

    const configured = [...targets, ...asWritten].filter((path) =>
      within(path, configs),
    );

    if (configured.length > 0) {
      const shown = [
        ...writable,
        ...sealed,
        ...given.flatMap(({ source, at }) => [source, at]),
      ];

      if (configured.some((path) => !within(path, shown))) return configRefusal;
    }

    // `grep` prints what's anywhere under its folder. Names alone, as `glob`
    // and `read` give, are fine
    return tool === "grep" && inside.some((place) => within(place, targets))
      ? searchRefusal
      : undefined;
  }

  const written = named.map((path) => resolve(directory, path));

  if ([...written, ...targets].some(namesSettings)) return settingsRefusal;

  const refused = targets.some(
    (target) =>
      hidden(target) ||
      within(target, sealed) ||
      (crowded !== undefined &&
        within(target, [crowded]) &&
        !within(target, gitDir ? [gitDir] : [])) ||
      (!within(target, writable) &&
        (within(target, roots) || !within(target, scratch))),
  );

  // A download puts files anywhere under its folder
  if (downloads)
    return refused ||
      [...inside, ...sealed].some((place) => within(place, targets))
      ? downloadRefusal
      : undefined;

  return refused ? writeRefusal : undefined;
};

const opening = `case "$(</proc/self/mountinfo)" in *' `;

const unavailable =
  "Refused: bwrap couldn't start, and a run's commands only run with the GitHub login hidden.";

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
  tag: Schema.optionalKey(Schema.String),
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

const is = (lock: Rule) => (rule: Rule) =>
  rule.action === lock.action &&
  rule.resource === lock.resource &&
  rule.effect === lock.effect;

export const make = <Id, E>(
  sessions: Sessions<Id, E>,
  folder: string,
  env: Environment = process.env,
) => {
  // A session that can't be read, or has too many above it, counts as a run's
  const runOf = (
    sessionID: Id,
    above = 0,
  ): Effect.Effect<{
    readonly kind: "none" | "hidden" | "care";
    readonly run: string;
  }> => {
    const unread = { kind: "hidden", run: String(sessionID) } as const;

    return sessions.get(sessionID).pipe(
      Effect.flatMap((session) => {
        if (isMarked(session.metadata))
          return Effect.succeed({
            kind: isCare(session.metadata)
              ? ("care" as const)
              : ("hidden" as const),
            run: session.metadata.upkeep.run,
          });

        if (session.parentID === undefined)
          return Effect.succeed({ kind: "none" as const, run: "" });

        return above === 8
          ? Effect.succeed(unread)
          : runOf(session.parentID, above + 1);
      }),
      Effect.catchCause(() => Effect.succeed(unread)),
    );
  };

  const ofRun = (sessionID: Id) =>
    Effect.map(runOf(sessionID), (found) => found.kind);

  /** Each refusal off the list is logged once per run, so a gap in it shows. */
  const logged = new Set<string>();

  const notListed = (
    sessionID: Id,
    name: string,
    listed: (name: string, care: boolean) => boolean,
  ) =>
    Effect.gen(function* () {
      if (listed(name, false)) return undefined;

      const { kind, run } = yield* runOf(sessionID);

      if (kind === "none" || listed(name, kind === "care")) return undefined;

      const message = offList(name);

      if (!logged.has(`${run} ${name}`)) {
        logged.add(`${run} ${name}`);
        yield* Effect.logWarning(`upkeep: run ${run}: ${message}`);
      }

      return message;
    });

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
    /** Refuses a run any tool that isn't listed, before the tool sees the call. */
    onlyListed: (event: { readonly tool: string; readonly sessionID: Id }) =>
      Effect.gen(function* () {
        const message = yield* notListed(
          event.sessionID,
          event.tool,
          allowsTool,
        );

        if (message !== undefined)
          return yield* Effect.fail(new Tool.Error({ message }));
      }),
    /** The same for what asks permission and is no tool. It only ever refuses. */
    judge: (event: {
      readonly action: string;
      readonly sessionID: Id;
      effect: Rule["effect"];
      message?: string | undefined;
    }) =>
      Effect.gen(function* () {
        const message = yield* notListed(
          event.sessionID,
          event.action,
          allowsAction,
        );

        if (message === undefined) return;

        event.effect = "deny";
        event.message = message;
      }),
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

        const shell = rules.some(is(shellLock));
        const cover = rules.some(is(coverLock));

        if (!isMarked(session.metadata) || !(shell || cover)) return;

        // Both stay where the folder isn't covered, and the worker stops the run
        if (cover && !covered(session.location?.directory))
          return yield* Effect.logError(
            `upkeep: a run's folder could still give it OpenCode settings: ${session.location?.directory}, above it: ${above(session.location?.directory) ?? "nothing"}`,
          );

        yield* sessions.allow(
          sessionID,
          rules.filter((rule) => !is(shellLock)(rule) && !is(coverLock)(rule)),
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
