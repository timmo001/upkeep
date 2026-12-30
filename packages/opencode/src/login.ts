/**
 * No GitHub login in the shell of a session Upkeep's worker started for a run,
 * its subagents included: every command starts by giving `gh` an empty config
 * folder and a token nothing accepts, so nothing it runs can post as the user.
 * Its first line runs the same shell again inside bubblewrap, with the places a
 * login is kept empty, so a script the command runs can't find it either.
 * Reading goes through the `gh` tools, which keep the login. A machine care
 * run needs root and the user's services, so it gets the token but no bwrap.
 *
 * The worker starts such a session with `shellLock`, no shell at all, and it's
 * lifted here. So a plugin that predates this never hands a run the login.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the line is made from what's on disk as the command is, with plain Bun, as the plugin imports nothing from Upkeep */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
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

export const withoutLogin = (folder: string, command: string) =>
  `export GH_CONFIG_DIR='${folder}' GH_TOKEN=${noToken}; unset GITHUB_TOKEN GH_HOST ${launcherToken}\n${command}`;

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

/** bwrap's options, for the places that exist now. */
export const bwrapOptions = (marker: string, env: Environment) => {
  const home = env["HOME"] ?? "/";
  const configs = [env["XDG_CONFIG_HOME"], `${home}/.config`];
  const shares = [env["XDG_DATA_HOME"], `${home}/.local/share`];
  const user = process.getuid?.();

  const under = (bases: typeof configs, names: ReadonlyArray<string>) =>
    bases.flatMap((base) =>
      base ? names.map((name) => `${base}/${name}`) : [],
    );

  const folders = existing([
    env["GH_CONFIG_DIR"],
    ...under(configs, [
      "gh",
      "github-bot",
      "kopia",
      "chromium",
      "google-chrome",
      "BraveSoftware",
    ]),
    `${home}/.mozilla`,
    ...under(shares, ["keyrings", "kwalletd"]),
    // The session bus (keyring, systemd) and the sockets of what can start a
    // process outside: systemd, podman, Herdr, pitchfork, tmux
    env["XDG_RUNTIME_DIR"],
    `/run/user/${user}`,
    `${env["XDG_STATE_HOME"] ?? `${home}/.local/state`}/pitchfork/sock`,
    `/tmp/tmux-${user}`,
    `/tmp/opencode-pty-${user}`,
  ]);

  const server = under(configs, ["upkeep"]).flatMap((folder) =>
    existsSync(folder)
      ? readdirSync(folder)
          // The server's GitHub token and App key, and the copies of them
          .filter((name) => name.startsWith("server.env"))
          .map((name) => `${folder}/${name}`)
      : [],
  );

  const files = existing([
    `${home}/.git-credentials`,
    `${home}/.netrc`,
    ...under(configs, ["git/credentials", "hub"]),
    ...under(shares, ["opencode/auth.json"]),
    ...server,
  ]).filter((file) => !folders.some((folder) => file.startsWith(`${folder}/`)));

  // git over SSH and signed commits
  const agent = existing([env["SSH_AUTH_SOCK"]]);

  // zsh reads these before the line that hides, so nothing a run starts may
  // write them: made where missing, and read-only inside
  const startup = [".zshenv", ".zshenv.zwc"].map((name) => {
    const file = `${env["ZDOTDIR"] ?? home}/${name}`;

    if (!existsSync(file)) writeFileSync(file, "", { flag: "a" });

    return realpathSync(file);
  });

  const unset = [
    "DBUS_SESSION_BUS_ADDRESS",
    "DOT_GH_MCP_BEARER",
    "UPKEEP_GITHUB_USER_TOKEN",
    "UPKEEP_GITHUB_APP_PRIVATE_KEY",
    ...Object.keys(env).filter((name) => githubToken.test(env[name] ?? "")),
  ];

  return [
    ["--dev-bind", "/", "/"],
    ["--tmpfs", marker],
    ...folders.map((folder) => ["--tmpfs", folder]),
    ...files.map((file) => ["--ro-bind", "/dev/null", file]),
    ...startup.map((file) => ["--ro-bind", file, file]),
    ...agent.map((socket) => ["--bind", socket, socket]),
    ...[...new Set(unset)].map((name) => ["--unsetenv", name]),
  ].flat();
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
export const hiding = (folder: string, env: Environment) => {
  mkdirSync(folder, { recursive: true });

  const marker = realpathSync(folder);

  const encoded = Buffer.from(
    bwrapOptions(marker, env)
      .map((option) => `${option}\0`)
      .join(""),
  ).toString("base64");

  // As a here-string gives it to `sha256sum`
  const hash = createHash("sha256").update(`${encoded}\n`).digest("hex");
  const file = `${marker}-options-${hash.slice(0, 16)}`;

  writeFileSync(file, encoded);

  const args = `9< <(/usr/bin/base64 -d <<<"$upkeep_hide")`;
  const bwrap = "/usr/bin/bwrap --args 9 --";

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

interface Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface Session<Id> {
  readonly metadata?: unknown;
  readonly parentID?: Id | undefined;
  readonly permissions?: ReadonlyArray<Rule> | undefined;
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

  return {
    /** Gives a run's shell command no login, and refuses one that reaches for it. */
    beforeTool: (event: {
      readonly tool: string;
      readonly sessionID: Id;
      input: unknown;
    }) =>
      Effect.gen(function* () {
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

        // Where the line can't be made, the command doesn't run
        const hide =
          run === "care"
            ? ""
            : yield* Effect.try({
                try: () => hiding(folder, env),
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
