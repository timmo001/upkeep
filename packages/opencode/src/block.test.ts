/**
 * The block itself, started by bwrap over a made-up home, and what it keeps
 * apart from the user's own.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for bwrap to look at */
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { bwrapOptions } from "./block";
import { make, withoutLogin, writeRefusal } from "./login";

const home = join(import.meta.dir, "..", "node_modules", ".cache", "block");
const marker = join(home, "no-github-login");
const env = { HOME: home };

rmSync(home, { recursive: true, force: true });

mkdirSync(marker, { recursive: true });

// Not where user namespaces are off, as on some CI runners
const canStart =
  existsSync("/usr/bin/bwrap") &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

test.skipIf(!canStart)(
  "the block's `/` is the user's and read-only, with a folder for TEMP alone",
  () => {
    const script = [
      "stat -c %u /",
      "touch /made 2>/dev/null || echo read-only",
      'stat -c "%a %u" "$TEMP"',
      'touch "$TEMP/made" && echo written',
      'echo "$TMPDIR"',
      'echo "$HUTCH_HOME"',
    ].join("\n");

    const out = Bun.spawnSync(
      ["/usr/bin/bwrap", ...bwrapOptions(marker, env), "/bin/sh", "-c", script],
      { env: { PATH: "/usr/bin", TMPDIR: "/tmp" } },
    );

    const user = `${process.getuid?.()}`;

    expect(out.stderr.toString()).toBe("");
    expect(out.stdout.toString().trim().split("\n")).toEqual([
      user,
      "read-only",
      `700 ${user}`,
      "written",
      "/tmp",
      expect.stringMatching(
        `^${home}/.cache/upkeep/run-state/repos/[0-9a-f]{32}/hutch$`,
      ),
    ]);
  },
);

/** Runs a command in the block, as a run's session in `directory` would. */
const run = (script: string, directory?: string, from = env) =>
  Bun.spawnSync(
    [
      "/usr/bin/bwrap",
      ...bwrapOptions(marker, from, directory),
      "/bin/sh",
      "-c",
      script,
    ],
    { env: { PATH: "/usr/bin", HOME: from.HOME } },
  )
    .stdout.toString()
    .trim();

/** Moves the state folder aside and links one of the run's own in its place. */
const swap = [
  'mv "$MISE_STATE_DIR" "$MISE_STATE_DIR-old"',
  'mkdir -p "$MISE_STATE_DIR" "$HOME/.cache/upkeep/run-cache/fake"',
  'ln -s "$HOME/.cache/upkeep/run-cache/fake" "$MISE_STATE_DIR/trusted-configs"',
  "true",
].join("; ");

const trust =
  'touch "$MISE_STATE_DIR/trusted-configs/made" 2>/dev/null && echo trusted || echo refused';

test.skipIf(!canStart)(
  "a run can't lift the read-only trusted-configs for its next command",
  () => {
    mkdirSync(join(home, ".local/state/mise/trusted-configs"), {
      recursive: true,
    });

    run(swap);

    expect(run(trust)).toBe("refused");
  },
);

test.skipIf(!canStart)(
  "a user with no trusted-configs gets an empty, read-only folder for a run",
  () => {
    const bare = join(home, "bare");

    mkdirSync(bare, { recursive: true });

    expect(
      run(`ls -A "$MISE_STATE_DIR/trusted-configs"; ${trust}`, undefined, {
        HOME: bare,
      }),
    ).toBe("refused");
  },
);

test.skipIf(!canStart)(
  "a tool one repository's run leaves isn't another's to use or write",
  () => {
    const [one, two, tree] = ["one", "two", "tree"].map((name) =>
      join(home, name),
    );

    const linked = `${one}/.git/worktrees/tree`;

    mkdirSync(linked, { recursive: true });
    mkdirSync(`${two}/.git`, { recursive: true });
    mkdirSync(`${tree}`, { recursive: true });
    writeFileSync(`${linked}/gitdir`, `${tree}/.git\n`);
    writeFileSync(`${linked}/commondir`, "../..\n");
    writeFileSync(`${tree}/.git`, `gitdir: ${linked}\n`);

    const kept =
      '"$MISE_DATA_DIR" "$MISE_STATE_DIR" "$HUTCH_HOME" "$GOPATH" "$UV_TOOL_DIR"';

    const leave = `for at in ${kept}; do mkdir -p "$at/bin" && touch "$at/bin/left"; done; echo ${kept}`;
    const look = `for at in ${kept}; do ls "$at/bin" 2>/dev/null; done`;
    const theirs = run(leave, one).split(" ");

    expect(theirs).toHaveLength(5);
    expect(run(look, tree).split("\n")).toHaveLength(5);
    expect(run(look, two)).toBe("");

    for (const folder of theirs)
      expect(run(`touch ${folder}/made || echo refused`, two)).toBe("refused");
  },
);

test.skipIf(!canStart)("a run can't move a read-only cache aside", () => {
  const caches = ["mise/aqua-registry", "hk", "pkl"];

  for (const name of caches)
    mkdirSync(join(home, ".cache", name), { recursive: true });

  const out = run(
    `for name in mise ${caches.join(" ")}; do mv "$XDG_CACHE_HOME/$name" "$XDG_CACHE_HOME/aside" 2>/dev/null || echo stays; done`,
  );

  expect(out.split("\n")).toEqual(["stays", "stays", "stays", "stays"]);
});

test("only TEMP is emptied: TMPDIR is /tmp unless it's set", () => {
  const options = (from: Record<string, string>) =>
    bwrapOptions(marker, from).join(" ");

  expect(options(env)).toContain("--setenv TMPDIR /tmp");
  expect(options({ ...env, TMPDIR: "/var/tmp" })).not.toContain(
    "--setenv TMPDIR",
  );
});

test("a run caches beside the user's caches, and reads theirs without writing them", () => {
  const cache = join(home, ".cache", "upkeep", "run-cache");

  const own = [
    [".cache/mise/aqua-registry", "mise/aqua-registry"],
    [".cache/hk", "hk"],
    [".cache/pkl", "pkl"],
  ].map(([from = "", over = ""]) => [join(home, from), join(cache, over)]);

  for (const [from = ""] of own) mkdirSync(from, { recursive: true });

  const trusted = join(home, ".local/state/mise/trusted-configs");

  mkdirSync(trusted, { recursive: true });
  rmSync(cache, { recursive: true, force: true });

  const options = () => bwrapOptions(marker, env).join(" ");
  const made = options();

  for (const [from, over] of own)
    expect(made).toContain(`--ro-bind ${from} ${over}`);

  const state = /--setenv MISE_STATE_DIR (\S+)/.exec(made)?.[1];

  expect(made).toContain(
    `--bind ${state} ${state} --ro-bind ${trusted} ${state}/trusted-configs`,
  );

  for (const [name, value] of [
    ["pnpm_config_store_dir", "pnpm"],
    ["GOMODCACHE", "go/pkg/mod"],
  ])
    expect(made).toContain(`--setenv ${name} ${cache}/${value}`);

  expect(made).toContain(
    `--setenv MISE_SHARED_INSTALL_DIRS ${join(home, ".local/share/mise/installs")}`,
  );
  expect(made).toContain(
    `--bind ${join(home, ".cache/upkeep/run-state/blood")} ${join(home, ".local/state/blood")}`,
  );

  // What a command writes beside the user's installs is dropped with it
  const installs = join(home, ".local/share/mise/installs");

  mkdirSync(installs, { recursive: true });

  expect(options()).toContain(
    `--overlay-src ${installs} --tmp-overlay ${installs}`,
  );

  // A link a run leaves in its caches puts nothing of the user's anywhere else
  rmSync(join(cache, "hk"), { recursive: true, force: true });
  symlinkSync(join(home, ".config"), join(cache, "hk"));

  expect(options()).not.toContain(join(home, ".cache/hk"));
});

test("nothing outside the block reads run-cache, and ~/.hutch is never a run's to write", async () => {
  const hutch = join(home, ".hutch");

  mkdirSync(join(hutch, "releases"), { recursive: true });

  // Even for a session whose folder is in there
  for (const directory of [hutch, join(hutch, "releases")]) {
    const options = bwrapOptions(marker, env, directory).join(" ");

    expect(options.lastIndexOf(`--ro-bind ${hutch} ${hutch}`)).toBeGreaterThan(
      options.lastIndexOf(`--bind ${directory} ${directory}`),
    );

    const login = make<string, string>(
      {
        get: () =>
          Effect.succeed({
            metadata: { upkeep: { run: "run_1" } },
            location: { directory },
          }),
        allow: () => Effect.void,
      },
      marker,
      env,
    );

    const failed = await Effect.runPromise(
      Effect.flip(
        login.beforeTool({
          tool: "write",
          sessionID: "fix",
          input: { path: join(hutch, "releases", "made") },
        }),
      ),
    );

    expect(failed.message).toBe(writeRefusal);
  }

  // What a command runs with when it isn't in the block names none of them
  expect(withoutLogin(marker, "true")).not.toMatch(
    /run-cache|run-state|HUTCH_HOME/,
  );
});
