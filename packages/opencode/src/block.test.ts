/**
 * The block itself, started by bwrap over a made-up home, and what it keeps
 * apart from the user's own.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for bwrap to look at */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { Effect } from "effect";
import { bindable, bwrapOptions } from "./block";
import {
  make,
  configRefusal,
  readRefusal,
  searchRefusal,
  withoutLogin,
  writeRefusal,
} from "./login";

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
      'mkdir "$CHROME_CONFIG_HOME" && echo made',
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
      "made",
      "/tmp",
      expect.stringMatching(
        `^${home}/.cache/upkeep/run-state/repos/[0-9a-f]{32}/hutch$`,
      ),
    ]);
  },
);

/** Runs a command in the block, as a run's session in `directory` would. */
const run = (
  script: string,
  directory?: string,
  from: { HOME: string; XDG_DATA_HOME?: string } = env,
) =>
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

test.skipIf(!canStart)(
  "outside the home only /tmp and /var/tmp can be written",
  async () => {
    // Everyone may write `/var/spool/mail`, so only the block stops that
    const script = [
      "for at in /usr /var /sys/fs/cgroup; do",
      'findmnt -no OPTIONS -T "$at" | grep -qE "^ro(,|$)" && echo "$at read-only"',
      "done",
      "for at in /var/spool/mail /tmp /var/tmp; do",
      '[ -w "$at" ] && echo "$at written" || echo "$at read-only"',
      "done",
    ].join("\n");

    expect(run(script).split("\n")).toEqual([
      "/usr read-only",
      "/var read-only",
      "/sys/fs/cgroup read-only",
      "/var/spool/mail read-only",
      "/tmp written",
      "/var/tmp written",
    ]);

    // The file tools only check, so nothing is made
    const written = await Promise.all(
      [
        "/var/spool/mail/made",
        "/usr/made",
        "/dev/shm/made",
        "/dev/null",
        "/tmp/made",
        "/var/tmp/made",
      ].map((path) => tried(home, "write", path)),
    );

    expect(written).toEqual([
      writeRefusal,
      writeRefusal,
      writeRefusal,
      writeRefusal,
      "allowed",
      "allowed",
    ]);
  },
);

test.skipIf(!canStart)(
  "a run has a user namespace and message queues of its own",
  () => {
    // Said outright, as bwrap installed setuid makes neither unasked
    expect(bwrapOptions(marker, env)).toContain("--unshare-user");

    for (const name of ["user", "ipc"])
      expect(run(`readlink /proc/self/ns/${name}`)).not.toBe(
        readlinkSync(`/proc/self/ns/${name}`),
      );
  },
);

test.skipIf(!canStart)("a run sees none of the machine's devices", () => {
  const probe = `/dev/shm/upkeep-block-${process.pid}`;

  const script = [
    "for at in /dev/kvm /dev/fuse /dev/net/tun /dev/dri /dev/snd /dev/video0 /dev/mqueue; do",
    '[ -e "$at" ] && echo "$at"',
    "done",
    "echo made > /dev/null && echo discarded",
    `touch ${probe} && echo shared`,
  ].join("\n");

  try {
    expect(run(script).split("\n")).toEqual(["discarded", "shared"]);
    expect(existsSync(probe)).toBe(false);
  } finally {
    rmSync(probe, { force: true });
  }
});

test.skipIf(!canStart)(
  "a login that's a folder where a file is expected, or a file where a folder is, is hidden and stops nothing",
  async () => {
    const own = join(home, "mistaken");
    // Read through each: a file in a folder's place, and a folder in a file's
    const places = ["server-state", ".config/gh", ".claude.json.d/made"];

    for (const file of places) {
      mkdirSync(dirname(join(own, file)), { recursive: true });
      writeFileSync(join(own, file), "made-up");
    }

    symlinkSync(join(own, ".claude.json.d"), join(own, ".claude.json.link"));

    const from = { HOME: own, UPKEEP_STATE_DIR: join(own, "server-state") };
    const read = [...places, ".claude.json.link/made"];
    const script = `cd "$HOME"; for file in ${read.join(" ")}; do [ "$(cat $file 2>/dev/null)" = made-up ] && echo "$file"; done; echo looked`;

    expect(run(script, undefined, from)).toBe("looked");

    expect(
      await Promise.all(
        read.map((file) => tried(own, "read", join(own, file), from)),
      ),
    ).toEqual(
      read.map((file) =>
        file.startsWith(".config/") ? configRefusal : readRefusal,
      ),
    );
  },
);

/** What a run's file tool is told, in a session whose folder is `directory`. */
const tried = (
  directory: string,
  tool: string,
  path: string,
  from: { HOME: string } = env,
) =>
  Effect.runPromise(
    make<string, string>(
      {
        get: () =>
          Effect.succeed({
            metadata: { upkeep: { run: "run_1" } },
            location: { directory },
          }),
        allow: () => Effect.void,
      },
      marker,
      from,
    )
      .beforeTool({ tool, sessionID: "fix", input: { path } })
      .pipe(
        Effect.as("allowed"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
  );

test.skipIf(!canStart)(
  "a run's shell and read tool get none of the logins kept by name",
  async () => {
    const own = join(home, "logins");

    const logins = [
      ".config/ha-bridge/config.yml",
      ".config/triage/server.env",
      ".config/cloudflare-ddns/env",
      ".config/authelia/users.yml",
      ".config/kestrel/client.json",
      ".config/files/cli.env",
      ".config/environment.d/70-upkeep-plugin.conf",
      ".local/share/opentunnel/default/token",
      ".local/share/system-bridge/v5/owner-key",
      ".local/share/claude-swap/sequence.json",
      ".local/state/syncthing/config.xml",
      ".local/state/kopia-backup/made/private_key.pem",
      ".claude.json",
      ".claude.json.tmp.1",
      ".local/state/upkeep/server.db",
      "server-state/server.db",
      ".local/share/immich-before-4/postgres/made",
      ".config/dot/brief/workers-ai.yml",
      ".local/state/herdr/client/endpoints.json",
      ".claude/history.jsonl",
      ".claude/projects/made/talk.jsonl",
      ".config/anthropic/made",
      "claude-config/history.jsonl",
    ];

    const from = {
      HOME: own,
      UPKEEP_STATE_DIR: join(own, "server-state"),
      CLAUDE_CONFIG_DIR: join(own, "claude-config"),
    };

    for (const file of logins) {
      mkdirSync(dirname(join(own, file)), { recursive: true });
      writeFileSync(join(own, file), "made-up");
    }

    const script = `cd "$HOME"; for file in ${logins.join(" ")}; do [ "$(cat $file 2>/dev/null)" = made-up ] && echo "$file"; done; echo looked`;

    expect(run(script, undefined, from)).toBe("looked");

    const refused = await Promise.all(
      logins.map((file) => tried(own, "read", join(own, file), from)),
    );

    expect(refused).toEqual(
      logins.map((file) =>
        file.startsWith(".config/") ? configRefusal : readRefusal,
      ),
    );
  },
);

test.skipIf(!canStart)(
  "a folder the environment names that holds the home hides nothing but Claude Code's login there",
  async () => {
    const own = join(home, "whole");
    const work = join(own, "work");
    const files = ["work/kept", ".credentials.json"];

    mkdirSync(work, { recursive: true });

    for (const file of files) writeFileSync(join(own, file), "made-up");

    const from = { HOME: own, CLAUDE_CONFIG_DIR: own, GH_CONFIG_DIR: home };
    const script = `cd "$HOME"; for file in ${files.join(" ")}; do [ "$(cat $file 2>/dev/null)" = made-up ] && echo "$file"; done; echo looked`;

    expect(run(script, work, from)).toBe("work/kept\nlooked");

    expect(
      await Promise.all(
        files.map((file) => tried(work, "read", join(own, file), from)),
      ),
    ).toEqual(["allowed", readRefusal]);
  },
);

test.skipIf(!canStart)(
  "a run sees nothing in /run but the DNS servers to ask",
  () => {
    // A link into /run with systemd-resolved, a file of /etc's own without
    const resolver = realpathSync("/etc/resolv.conf");

    // Listing only: what's there is the machine's own, and none of it is opened
    const out = run(
      "find /run ! -type d; touch /run/made 2>/dev/null || echo read-only",
    );

    expect(out.split("\n")).toEqual([
      ...(resolver.startsWith("/run/") ? [resolver] : []),
      "read-only",
    ]);
  },
);

test.skipIf(!canStart)(
  "a session folder in /run isn't bound, and its command still starts",
  () => {
    for (const directory of ["/run", "/run/lock"]) {
      expect(bwrapOptions(marker, env, directory).join(" ")).not.toMatch(
        /--(dev-)?bind \/run[ /]/,
      );
      expect(run("echo started", directory)).toBe("started");
    }
  },
);

test("git's settings are sealed on a drive in /run/media, and nothing else in /run is bound", () => {
  // The paths alone: a repository there would need a real drive
  expect(bindable("/run/media/user/drive/repo/.git/config", [home])).toBe(true);
  expect(bindable("/run/lock", [home])).toBe(false);

  // A folder in /run a run could write, named in `PATH`
  expect(
    bwrapOptions(marker, { ...env, PATH: "/run/lock" }).join(" "),
  ).not.toContain("bind /run/lock");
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

/** OpenCode's data folder, in a home of its own, with `made` files in it. */
const openCodeHome = (name: string, made: ReadonlyArray<string>) => {
  const own = join(home, name);
  const data = join(own, ".local", "share", "opencode");

  for (const file of made) {
    mkdirSync(dirname(join(data, file)), { recursive: true });
    writeFileSync(join(data, file), "made-up");
  }

  return { own, data };
};

test.skipIf(!canStart)(
  "a run sees none of OpenCode's data but its shared folders",
  () => {
    const { own, data } = openCodeHome("opencode", [
      "opencode.db",
      "mcp-auth.json",
      "auth.json",
      "tool-output/made",
    ]);

    const script = [
      'cd "$HOME/.local/share/opencode"',
      "for file in opencode.db opencode.db-wal mcp-auth.json auth.json; do cat $file 2>/dev/null || echo hidden; done",
      "echo $(ls -A)",
      "cat tool-output/made",
    ].join("\n");

    const options = bwrapOptions(marker, { HOME: own });

    // As SQLite may, after the command's options are made
    writeFileSync(join(data, "opencode.db-wal"), "made-up");

    const out = Bun.spawnSync(
      ["/usr/bin/bwrap", ...options, "/bin/sh", "-c", script],
      { env: { PATH: "/usr/bin", HOME: own } },
    );

    expect(out.stdout.toString().trim().split("\n")).toEqual([
      "hidden",
      "hidden",
      "hidden",
      "hidden",
      "tool-output",
      "made-up",
    ]);
  },
);

test.skipIf(!canStart)(
  "links in OpenCode's data folder neither stop a run nor open the folder",
  () => {
    const { own, data } = openCodeHome("linked", ["worktree/tree/made"]);
    const elsewhere = join(own, "elsewhere");

    mkdirSync(join(elsewhere, "repos"), { recursive: true });
    mkdirSync(join(elsewhere, "log"), { recursive: true });
    writeFileSync(join(elsewhere, "repos", "made"), "cloned");
    writeFileSync(join(elsewhere, "log", "made"), "logged");
    writeFileSync(join(elsewhere, "database"), "made-up");
    symlinkSync(join(elsewhere, "repos"), join(data, "repos"));
    symlinkSync(join(elsewhere, "log"), join(data, "log"));
    symlinkSync(join(elsewhere, "database"), join(data, "opencode.db"));
    // Back over what's hidden
    symlinkSync(".", join(data, "shell"));

    const script = [
      `cat ${data}/repos/made`,
      `echo`,
      `cat ${elsewhere}/log/made ${elsewhere}/database ${data}/shell/opencode.db 2>/dev/null || echo hidden`,
      `touch ${data}/worktree/tree/new && echo written`,
    ].join("\n");

    expect(
      run(script, join(data, "worktree", "tree"), { HOME: own }).split("\n"),
    ).toEqual(["cloned", "hidden", "written"]);
  },
);

test.skipIf(!canStart)(
  "a shared folder that's a link gives nothing hidden back",
  () => {
    const { own, data } = openCodeHome("crossed", ["opencode.db"]);
    const xdg = join(own, "xdg");
    const other = join(xdg, "opencode");
    const gh = join(own, ".config", "gh");
    const claude = join(own, ".claude");

    mkdirSync(other, { recursive: true });
    mkdirSync(join(gh, "inside"), { recursive: true });
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(gh, "hosts.yml"), "made-up");
    writeFileSync(join(gh, "inside", "made"), "made-up");
    writeFileSync(join(claude, ".credentials.json"), "made-up");

    // Another data folder, a hidden folder, one that holds a hidden file, and
    // one inside a hidden folder
    symlinkSync(data, join(other, "tool-output"));
    symlinkSync(gh, join(data, "shell"));
    symlinkSync(claude, join(data, "repos"));
    symlinkSync(join(gh, "inside"), join(data, "worktree"));

    const script = [
      `for file in ${other}/tool-output/opencode.db ${data}/shell/hosts.yml`,
      `${data}/repos/.credentials.json ${data}/worktree/made;`,
      "do cat $file 2>/dev/null || echo hidden; done",
    ].join(" ");

    expect(
      run(script, undefined, { HOME: own, XDG_DATA_HOME: xdg }).split("\n"),
    ).toEqual(["hidden", "hidden", "hidden", "hidden"]);
  },
);

test.skipIf(!canStart || !existsSync("/usr/bin/ssh-agent"))(
  "a run can't reach an agent in a shared folder, or in one that's a link",
  async () => {
    const { own, data } = openCodeHome("agents", []);
    const linked = join(own, "cloned");
    const folders = [join(data, "tool-output"), linked];

    for (const folder of folders) mkdirSync(folder, { recursive: true });

    symlinkSync(linked, join(data, "repos"));

    // A socket's name holds 107 bytes, too few for these paths, so each is bound
    // through its open folder
    const opened = folders.map((folder) => openSync(folder, "r"));

    const agents = opened.map((folder) =>
      Bun.spawn(
        [
          "/usr/bin/ssh-agent",
          "-D",
          "-a",
          `/proc/${process.pid}/fd/${folder}/agent`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      ),
    );

    try {
      for (const folder of folders)
        while (!existsSync(join(folder, "agent"))) await Bun.sleep(10);

      // `ssh-add` ends with 2 when it reaches no agent
      const script = [data + "/tool-output", data + "/repos", linked]
        .map(
          (folder) =>
            `cd ${folder}; SSH_AUTH_SOCK=agent ssh-add -l >/dev/null 2>&1; echo $?`,
        )
        .join("; ");

      const out = run(script, undefined, { HOME: own });

      expect(out.split("\n")).toEqual(["2", "2", "2"]);
    } finally {
      for (const agent of agents) agent.kill();

      for (const folder of opened) closeSync(folder);
    }
  },
);

test("a run's file tools read none of OpenCode's data but its shared folders", async () => {
  const { own, data } = openCodeHome("tools", [
    "auth.json",
    "opencode.db",
    "tool-output/made",
  ]);

  const login = make<string, string>(
    {
      get: () =>
        Effect.succeed({
          metadata: { upkeep: { run: "run_1" } },
          location: { directory: own },
        }),
      allow: () => Effect.void,
    },
    marker,
    { HOME: own },
  );

  const tried = (tool: string, path: string) =>
    Effect.runPromise(
      login.beforeTool({ tool, sessionID: "fix", input: { path } }).pipe(
        Effect.as("allowed"),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );

  expect(await tried("read", join(data, "auth.json"))).toBe(readRefusal);
  expect(await tried("read", join(data, "opencode.db"))).toBe(readRefusal);
  expect(await tried("grep", data)).toBe(readRefusal);
  expect(await tried("grep", dirname(data))).toBe(searchRefusal);
  expect(await tried("read", join(data, "tool-output", "made"))).toBe(
    "allowed",
  );
  expect(await tried("grep", join(data, "tool-output"))).toBe("allowed");
});

test.skipIf(!canStart)(
  "a run sees nothing in ~/.config but what's named or linked to",
  () => {
    const own = join(home, "configs");
    const config = join(own, ".config");
    const skill = join(own, ".agents", "skills", "made");
    const bin = join(own, ".local", "bin");

    rmSync(own, { recursive: true, force: true });

    const put = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };

    const link = (to: string, from: string) => {
      mkdirSync(dirname(from), { recursive: true });
      symlinkSync(to, from);
    };

    put(`${config}/newthing/login`, "made-up-login");
    put(`${config}/dotfiles/bin/tool`, "tool");
    put(`${config}/dotfiles/skill.md`, "skill");
    put(`${config}/dotfiles/mise.toml.d/mise/config.toml`, "tools");
    put(`${config}/mise/mise.lock`, "lock");
    put(`${config}/mise/github_tokens.toml`, "made-up-login");
    put(`${config}/aube/config.toml`, "aube");
    put(`${config}/nix/nix.conf`, "access-tokens = made-up-login");
    link(
      "../dotfiles/mise.toml.d/mise/config.toml",
      `${config}/mise/config.toml`,
    );
    link("../../.config/dotfiles/bin/tool", `${bin}/tool`);

    // Beside a script that's linked, and one that isn't
    for (const name of ["one", "two"]) {
      put(`${config}/dotfiles/more/${name}`, name);
      link(`../../.config/dotfiles/more/${name}`, `${bin}/${name}`);
    }

    put(`${config}/dotfiles/more/login`, "made-up-login");
    link("../../.config", `${bin}/all`);
    link("../../../.config/dotfiles/skill.md", `${skill}/SKILL.md`);

    // Links out of the folder, one of them around the run's own
    put(`${own}/vault/key`, "made-up-login");
    put(`${own}/vault/app/login`, "made-up-login");
    put(`${own}/repos/project/work`, "work");
    link("../vault/key", `${config}/key`);
    link("../../vault/app", `${config}/newthing/vault`);
    link("../../repos", `${config}/newthing/repos`);
    put(
      `${config}/git/config`,
      [
        "[include]",
        "path = more",
        '[hook "hk-pre-commit"]',
        "command = true",
        "event = pre-commit",
        '[hook ""]',
        "command = true",
        '[http "https://example.com"]',
        "extraHeader = Authorization: made-up-login",
        "[credential]",
        "helper = made-up-login",
        '[url "https://made-up-login@example.com/"]',
        "insteadOf = example:",
        "[dot]",
        "fork = https://made-up-login@example.com/fork",
        "upstream = https://example.com/fork?token=made-up-login",
        "",
      ].join("\n"),
    );
    put(`${config}/git/more`, '[user]\nname = Made \\"Up\\"\n');

    const seen = () =>
      run(
        [
          'cat "$HOME/.config/newthing/login" "$HOME/.local/bin/all/newthing/login"',
          'cat "$HOME/vault/key" "$HOME/vault/app/login"',
          'grep -R made-up-login "$HOME/.config" "$HOME/.local" "$HOME/.agents"',
          "for file in .local/bin/tool .agents/skills/made/SKILL.md .config/mise/config.toml .config/mise/mise.lock .config/aube/config.toml .config/git/config; do",
          '  echo x 2>/dev/null >>"$HOME/$file" && echo "written $file"',
          "done",
          'cd "$HOME/.config" && cat ../.local/bin/tool ../.agents/skills/made/SKILL.md mise/config.toml mise/mise.lock aube/config.toml',
          'echo; echo "$NIX_CONFIG"',
          "git config --global --list",
        ].join("\n"),
        undefined,
        { HOME: own },
      );

    const given = seen();

    expect(given).not.toContain("made-up-login");
    expect(given).not.toContain("written");
    expect(given.split("\n")).toEqual([
      "toolskilltoolslockaube",
      "experimental-features = nix-command flakes",
      'user.name=Made "Up"',
      "hook.hk-pre-commit.command=true",
      "hook.hk-pre-commit.event=pre-commit",
      "hook..command=true",
    ]);

    expect(
      run('cat "$HOME/repos/project/work"', `${own}/repos/project`, {
        HOME: own,
      }),
    ).toBe("work");

    // Made again only once what it's made from has changed
    const made = () =>
      bwrapOptions(marker, { HOME: own }).find((option) =>
        option.includes("/run-state/git-config/"),
      ) ?? "";

    const before = statSync(made()).ino;

    expect(statSync(made()).ino).toBe(before);
    put(`${config}/git/more`, "[user]\nname = Other\n");
    expect(seen()).toContain("user.name=Other");

    // A link where a script was opens nothing
    rmSync(`${config}/dotfiles/bin/tool`);
    symlinkSync("../../newthing/login", `${config}/dotfiles/bin/tool`);

    expect(seen()).not.toContain("made-up-login");
  },
);
