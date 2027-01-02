/**
 * Running the `upkeep` binary: the plugin's only way to Upkeep. It reads the
 * tools manifest from `upkeep ops --json` and calls `upkeep <service> <op>
 * --json -` for each tool call, with the input on standard input, so the
 * binary does the typed decoding
 * and the plugin imports nothing of Upkeep's. A call made with a plugin
 * token (`UPKEEP_PLUGIN_TOKEN`, or the one in `plugin.env`, see `token.ts`)
 * sends it as the binary's `UPKEEP_TOKEN`;
 * without one the binary uses the machine's own pairing.
 */
/* oxlint-disable timmo-effect/prefer-platform-services, anti-slop/no-conditional-empty-object-spread, anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- the plugin imports nothing from Upkeep, so it spawns the binary with plain Bun and hands tool input over as JSON */
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Result, Schema } from "effect";
import { failureMessage } from "./link";
import { protocol } from "./protocol";
import { pluginToken } from "./token";

const Manifest = Schema.Struct({
  version: Schema.String,
  protocol: Schema.Int,
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tag: Schema.String,
      service: Schema.String,
      op: Schema.String,
      description: Schema.String,
      keyed: Schema.Boolean,
      empty: Schema.Boolean,
      fixed: Schema.Record(Schema.String, Schema.Unknown),
      input: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});

export type Manifest = typeof Manifest.Type;

export type ManifestTool = Manifest["tools"][number];

export interface Run {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const binary = () => process.env.UPKEEP_BIN ?? "upkeep";

/** Runs the binary to completion with `args`, as the plugin token's holder when one is set, with `stdin` on its standard input when given. Interrupting it, as a time limit does, stops the binary. */
export const execute = (args: ReadonlyArray<string>, stdin?: string) =>
  Effect.tryPromise({
    try: async (signal): Promise<Run> => {
      const token = await pluginToken();

      signal.throwIfAborted();

      const child = Bun.spawn([binary(), ...args], {
        signal,
        stdout: "pipe",
        stderr: "pipe",
        stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
        env: {
          ...process.env,
          // `toolCallEnv` in Upkeep's protocol: set on this one process, so the
          // server can tell a tool's call from a shell's with the same token
          UPKEEP_TOOL_CALL: "1",
          ...(token === undefined ? {} : { UPKEEP_TOKEN: token }),
        },
      });

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return { stdout, stderr, exitCode };
    },
    catch: (error) =>
      new Tool.Error({ message: `Couldn't run ${binary()}: ${String(error)}` }),
  });

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown),
);

/** The tools that carry the session they were called from, and in which field. */
const stamped: ReadonlyMap<string, string> = new Map([
  ["coordinators.send", "session"],
  ["held.answer", "session"],
  ["held.escalate", "session"],
  ["held.withdraw", "session"],
  ["work.update", "session"],
  ["sessions.start", "by"],
  // `session` is the one it ends
  ["sessions.end", "by"],
  ["sessions.stopLeft", "by"],
]);

/** What a tool call hands the binary: the agent's input over the tool's fixed fields, and for a message to a coordinator, an answer recorded for him, a pull-back of a held item or the end of a session the session it was called from, whatever the agent said, as that is what lets the server check and show which session spoke. */
export const inputOf = (
  tool: Pick<ManifestTool, "tag" | "empty" | "fixed">,
  input: unknown,
  sessionID: string,
): object | null => {
  if (tool.empty) return null;

  // A pull request is read on the calling session's machine
  const field =
    tool.tag === "held.hold" &&
    typeof input === "object" &&
    input !== null &&
    "pull" in input
      ? "session"
      : stamped.get(tool.tag);

  return {
    ...(typeof input === "object" && input !== null ? input : {}),
    ...tool.fixed,
    ...(field !== undefined && { [field]: sessionID }),
  };
};

/**
 * `<service> <op>` with a JSON input, handed over on standard input (`--json
 * -`), as one argument over 128 KiB can't be passed at all: the call's
 * output, or a failed tool call carrying the reason.
 */
export const call = (service: string, op: string, input: object | null) =>
  Effect.flatMap(
    input === null
      ? execute([service, op])
      : execute([service, op, "--json", "-"], JSON.stringify(input)),
    (run) =>
      run.exitCode === 0
        ? Effect.succeed(
            Option.getOrElse(decodeJson(run.stdout.trim()), () => run.stdout),
          )
        : Effect.fail(new Tool.Error({ message: failureMessage(run.stderr) })),
  );

/** A reply's fields that only add to it, so it can go without them. Never `files`: a reply without its picture isn't the one meant. */
const extras: ReadonlySet<string> = new Set(["suggestions", "spoken"]);

/** What `sessions.end` can go without: the server records an end from the plugin's token that has no `by` as an agent's, unnamed. No other tool's `by` is ever left out. */
const endExtras: ReadonlySet<string> = new Set(["by", "reason"]);

/** What `sessions.start` can go without: the session still starts, placed without knowing who asked. */
const startExtras: ReadonlySet<string> = new Set(["by"]);

/**
 * A tool call. An installed binary older than a reply's `suggestions` or
 * `spoken`, or than the `by` and `reason` of `sessions.end`, refuses the whole
 * call, and the plugin's checkout can be ahead of it, so it's sent again
 * without them.
 */
export const callTool = (
  service: string,
  op: string,
  input: object | null,
  send = call,
  token = pluginToken,
) =>
  send(service, op, input).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // The binary's refusal names every field it doesn't know
        const refused = /takes no fields? (.*?) here/.exec(error.message)?.[1];

        const names = [...(refused ?? "").matchAll(/(\w+)/g)].map(
          ([name]) => name,
        );

        const spare =
          service === "sessions" && op === "end"
            ? endExtras
            : service === "sessions" && op === "start"
              ? startExtras
              : extras;

        if (
          input === null ||
          names.length === 0 ||
          !names.every((name) => spare.has(name) && name in input)
        )
          return yield* Effect.fail(error);

        // Without the plugin's token the call is the machine's own pairing's, and with no `by` that can be recorded as the user's
        if (
          op === "end" &&
          names.includes("by") &&
          (yield* Effect.promise(() => token())) === undefined
        )
          return yield* Effect.fail(error);

        return yield* send(
          service,
          op,
          Object.fromEntries(
            Object.entries(input).filter(([name]) => !names.includes(name)),
          ),
        );
      }),
    ),
  );

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Manifest),
);

/** What's wrong with the binary's manifest for this plugin, if anything. */
export const mismatch = (manifest: Manifest) =>
  manifest.protocol === protocol
    ? Option.none<string>()
    : Option.some(
        `The upkeep binary (${manifest.version}) speaks protocol ${manifest.protocol} and this plugin was built for ${protocol}: update the binary and the plugin together`,
      );

/**
 * The manifest when this plugin can use it, else the notice every session
 * gets: no binary, or one on another protocol. Both leave the plugin with no
 * tools and no session calls.
 */
export const usable = (
  loaded: Result.Result<Manifest, { readonly message: string }>,
): Result.Result<Manifest, string> => {
  if (Result.isFailure(loaded))
    return Result.fail(
      `Upkeep's tools aren't available in this session: ${loaded.failure.message}`,
    );

  const wrong = mismatch(loaded.success);

  return Option.isSome(wrong)
    ? Result.fail(`Upkeep's tools are off: ${wrong.value}`)
    : Result.succeed(loaded.success);
};

/** The tools manifest from `upkeep ops --json`, which a folder waits on to open. */
export const loadManifest = execute(["ops", "--json"]).pipe(
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () =>
      Effect.fail(
        new Tool.Error({
          message: "upkeep ops --json gave no answer in 30 seconds",
        }),
      ),
  }),
  Effect.flatMap((run) =>
    run.exitCode === 0
      ? decodeManifest(run.stdout).pipe(
          Effect.mapError(
            (error) =>
              new Tool.Error({
                message: `upkeep ops --json didn't print a manifest: ${error.message}`,
              }),
          ),
        )
      : Effect.fail(
          new Tool.Error({
            message: `upkeep ops --json exited ${run.exitCode}: ${failureMessage(run.stderr)}`,
          }),
        ),
  ),
);
