/**
 * No GitHub login in the shell of a session Upkeep's worker started for a run,
 * its subagents included: every command starts by giving `gh` an empty config
 * folder and a token nothing accepts, so nothing it runs can post as the user.
 * Reading goes through the `gh` tools, which keep the login.
 *
 * The worker starts such a session with `shellLock`, no shell at all, and it's
 * lifted here. So a plugin that predates this never hands a run the login.
 */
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

export const make = <Id, E>(sessions: Sessions<Id, E>, folder: string) => {
  // A session that can't be read, or has too many above it, counts as a run's
  const ofRun = (sessionID: Id, above = 0): Effect.Effect<boolean> =>
    sessions.get(sessionID).pipe(
      Effect.flatMap((session) => {
        if (isMarked(session.metadata)) return Effect.succeed(true);

        if (session.parentID === undefined) return Effect.succeed(false);

        return above === 8
          ? Effect.succeed(true)
          : ofRun(session.parentID, above + 1);
      }),
      Effect.catchCause(() => Effect.succeed(true)),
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

        if (Option.isNone(input) || !(yield* ofRun(event.sessionID))) return;

        // A command copied from an earlier one keeps the lines this added
        const added = withoutLogin(folder, "");

        const command = input.value.command.startsWith(added)
          ? input.value.command.slice(added.length)
          : input.value.command;

        if (reachesLogin.test(command))
          return yield* Effect.fail(new Tool.Error({ message: refusal }));

        event.input = {
          ...input.value,
          command: withoutLogin(folder, command),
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
