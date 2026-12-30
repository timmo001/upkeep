/**
 * OpenCode reads the settings in a session's folder, plugins and all, as soon as
 * they're there. So a run's folder never has them: git is told to leave them
 * out, and a locked folder takes each name, which git can't write over and the
 * shell's block mounts read-only.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- `FileSystem` has no `lstat`, and a link must not pass for a placeholder */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { OpenCodeRejected } from "@upkeep/opencode-client/Errors";
import { Effect, Layer, Option, Schema, Semaphore } from "effect";
import * as Git from "../../checkouts/Git.ts";

export const settingsNames = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
] as const;

/** The one empty folder in a placeholder, which nothing can remove while it's locked. */
const inside = "held";

export class NotCovered extends Schema.TaggedError<NotCovered>()("NotCovered", {
  message: Schema.String,
}) {}

const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const lockedFolder = (path: string) => {
  const stat = found(path);

  return stat !== undefined && stat.isDirectory() && (stat.mode & 0o222) === 0;
};

export const isHeld = (path: string) =>
  lockedFolder(path) &&
  readdirSync(path).join() === inside &&
  lockedFolder(join(path, inside)) &&
  readdirSync(join(path, inside)).length === 0;

/** A placeholder, whole or half made or half taken away. */
const placeholder = (path: string) =>
  found(path)?.isDirectory() === true &&
  ["", inside].includes(readdirSync(path).join()) &&
  (!existsSync(join(path, inside)) ||
    (found(join(path, inside))?.isDirectory() === true &&
      readdirSync(join(path, inside)).length === 0));

const open = (path: string) => {
  chmodSync(path, 0o755);

  if (existsSync(join(path, inside))) {
    chmodSync(join(path, inside), 0o755);
    rmdirSync(join(path, inside));
  }
};

/** Takes the placeholders away, so the folder can be removed. */
export const uncover = (directory: string) =>
  Effect.try(() => {
    for (const name of settingsNames) {
      const path = join(directory, name);

      if (!placeholder(path)) continue;

      open(path);
      rmdirSync(path);
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`Couldn't uncover ${directory}`, error),
    ),
  );

const configuring = Semaphore.makeUnsafe(1);

/**
 * Sparse checkout settings of the worktree's own, in one of Upkeep's mirrors. A
 * bare repository's `core.bare` has to move with them, or its worktrees read it.
 */
const leaveOut = Effect.fnUntraced(function* (directory: string) {
  const git = yield* Git.make;
  const at = { cwd: directory };

  const [common = "", own = ""] = (yield* git.run(
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"],
    at,
  )).split("\n");

  const changed = yield* git.run(
    ["status", "--porcelain", "--untracked-files=all", "--", ...settingsNames],
    at,
  );

  if (changed.trim() !== "")
    return yield* new NotCovered({
      message: `the folder has changes of its own to ${settingsNames.join(", ")}`,
    });

  // Anywhere else is someone's checkout, whose files aren't ours to take away
  if (!common.endsWith(".git") || basename(common) === ".git") {
    const tracked = yield* git.run(["ls-files", "--", ...settingsNames], at);

    if (tracked.trim() === "") return;

    return yield* new NotCovered({
      message: "the folder isn't Upkeep's own copy of the repository",
    });
  }

  const shared = ["config", "--file", `${common}/config`];
  const main = ["config", "--file", `${common}/config.worktree`];

  yield* configuring.withPermit(
    Effect.gen(function* () {
      const bare = yield* git.attempt([...shared, "--get", "core.bare"], at);
      const move = bare.stdout.trim() === "true";

      if (move) yield* git.run([...main, "core.bare", "true"], at);

      yield* git.run([...shared, "extensions.worktreeConfig", "true"], at);

      if (move) yield* git.run([...shared, "--unset", "core.bare"], at);
    }),
  );

  for (const [key, value] of [
    ["core.sparseCheckout", "true"],
    ["core.sparseCheckoutCone", "false"],
    // Or git takes a placeholder for the file, and shows it as deleted
    ["sparse.expectFilesOutsideOfPatterns", "true"],
  ] as const)
    yield* git.run(["config", "--worktree", key, value], at);

  yield* Effect.sync(() => {
    mkdirSync(join(own, "info"), { recursive: true });
    writeFileSync(
      join(own, "info", "sparse-checkout"),
      ["/*", ...settingsNames.map((name) => `!/${name}`), ""].join("\n"),
    );
  });

  yield* git.run(["sparse-checkout", "reapply"], at);
});

/**
 * Leaves a run's folder without settings of its own, before a session or a
 * prompt, and fails when it can't. One that's covered already is left alone.
 */
export const cover = Effect.fn("RunSettings.cover")(function* (
  directory: string,
) {
  const refused = (error: { readonly message: string }) =>
    new NotCovered({
      message: `Couldn't keep OpenCode's project settings out of ${directory}: ${error.message}`,
    });

  // Nothing to load. The plugin looks again before it lets the run at a shell
  if (!existsSync(directory)) return;

  const paths = settingsNames.map((name) => join(directory, name));

  if (paths.every(isHeld)) return;

  if (existsSync(join(directory, ".git")))
    yield* leaveOut(directory).pipe(Effect.mapError(refused));

  yield* Effect.try({
    try: () => {
      for (const path of paths) {
        if (isHeld(path)) continue;

        if (placeholder(path)) open(path);
        // Only what git ignores is left of one in a checkout
        else if (existsSync(join(directory, ".git")))
          rmSync(path, { recursive: true, force: true });
        else if (found(path) !== undefined)
          throw new Error(`${basename(path)} is in it already`);

        mkdirSync(join(path, inside), { recursive: true });
        chmodSync(join(path, inside), 0o555);
        chmodSync(path, 0o555);
      }

      if (!paths.every(isHeld)) throw new Error("the placeholders didn't hold");
    },
    catch: (cause) =>
      refused({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
});

const Sent = Schema.Struct({ metadata: Schema.optionalKey(Schema.Unknown) });

const Marked = Schema.Struct({
  upkeep: Schema.Struct({
    run: Schema.String,
    ask: Schema.optionalKey(Schema.Boolean),
  }),
});

const marked = Schema.decodeUnknownOption(Marked);

// An ask has every tool denied, in a folder made for it
const isRun = (session: typeof Sent.Type) =>
  Option.exists(marked(session.metadata), ({ upkeep }) => upkeep.ask !== true);

/** OpenCode, with every run's folder covered before it's started or prompted. */
export const layer = Layer.effect(
  OpenCode,
  Effect.gen(function* () {
    const oc = yield* OpenCode;

    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof cover>>>();

    const covered = (directory: string) =>
      cover(directory).pipe(
        Effect.provide(context),
        Effect.mapError(
          (error) =>
            new OpenCodeRejected({ status: 409, message: error.message }),
        ),
      );

    const session = (id: string) =>
      oc
        .get(id)
        .pipe(
          Effect.flatMap((info) =>
            isRun(info) ? covered(info.location.directory) : Effect.void,
          ),
        );

    return OpenCode.of({
      ...oc,
      create: (input) =>
        (isRun(input) ? covered(input.directory) : Effect.void).pipe(
          Effect.andThen(oc.create(input)),
        ),
      prompt: (id, ...rest) =>
        session(id).pipe(Effect.andThen(oc.prompt(id, ...rest))),
      command: (id, ...rest) =>
        session(id).pipe(Effect.andThen(oc.command(id, ...rest))),
    });
  }),
).pipe(Layer.provide(OpenCode.layer));
