/**
 * `live:swap` of the commit that is already live does nothing and says so: no
 * build, no restart, the state and the log left as they were, unless `--force`.
 * A real repository and a swap state on a temporary home, so the machine's own
 * swap state is never touched.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// lib.ts reads HOME once when it loads, so it loads against a throwaway one
const realHome = process.env["HOME"];

process.env["HOME"] = mkdtempSync(join(tmpdir(), "upkeep-same-home-"));

const { encodeState } = await import("../../packages/api/src/swap.ts");
const { must, paths, readState } = await import("./lib.ts");
const { swap } = await import("./swap.ts");

process.env["HOME"] = realHome;

const repo = mkdtempSync(join(tmpdir(), "upkeep-same-"));

await must(["git", "-C", repo, "init", "-q", "-b", "main"]);
await must(
  [
    "git",
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "base",
  ],
  { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
);

const head = (await must(["git", "-C", repo, "rev-parse", "HEAD"])).trim();

const live = {
  commit: head,
  version: `0.0.0.r1.g${head.slice(0, 7)}-swap`,
  folder: `0.0.0.r1.g${head.slice(0, 7)}-swap`,
  protocol: 16,
  gitDir: join(repo, ".git"),
  swappedAt: "2026-12-20T09:26:13.938Z",
};

const options = {
  check: false,
  force: false,
  allowProtocol: false,
  dryRun: false,
};

const log = () =>
  existsSync(paths.log) ? readFileSync(paths.log, "utf8") : "";

test("swapping the commit that is already live builds and restarts nothing", async () => {
  mkdirSync(dirname(paths.state), { recursive: true });
  writeFileSync(paths.state, encodeState(live));

  const cwd = process.cwd();
  const logged = log();

  process.chdir(repo);

  try {
    await expect(swap(options)).resolves.toBeUndefined();
  } finally {
    process.chdir(cwd);
  }

  expect(readState()).toEqual(live);
  expect(log()).toBe(logged);
  expect(existsSync(join(repo, "dist"))).toBe(false);
  expect(existsSync(paths.binary(live.folder))).toBe(false);

  rmSync(paths.state);
});

test("--force swaps it again: it goes on to build, which this repository can't", async () => {
  mkdirSync(dirname(paths.state), { recursive: true });
  writeFileSync(paths.state, encodeState(live));

  const cwd = process.cwd();

  process.chdir(repo);

  try {
    await expect(swap({ ...options, force: true })).rejects.toThrow();
  } finally {
    process.chdir(cwd);
    rmSync(paths.state);
  }
});

test("a swap that finds its commit went live while it built does nothing, even with a run mid-step", async () => {
  const built = mkdtempSync(join(tmpdir(), "upkeep-same-built-"));
  const stubs = join(built, "stubs");
  const flag = join(built, "built");
  const landed = join(built, "landed.json");

  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ version: "0.0.0", protocol: 16 }),
  });

  mkdirSync(join(built, "repo", "packages", "api", "src"), { recursive: true });
  mkdirSync(join(built, "repo", "packages", "cli"), { recursive: true });
  mkdirSync(stubs, { recursive: true });

  const root = join(built, "repo");

  await must(["git", "-C", root, "init", "-q", "-b", "main"]);
  await must([
    "git",
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/test/repo.git",
  ]);
  writeFileSync(
    join(root, "packages", "api", "src", "protocol.ts"),
    "export const protocol = 16;\n",
  );
  writeFileSync(
    join(root, "packages", "cli", "package.json"),
    '{"version":"0.0.0"}\n',
  );
  await must(["git", "-C", root, "add", "."]);
  await must(
    [
      "git",
      "-C",
      root,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "base",
    ],
    { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
  );

  const sha = (await must(["git", "-C", root, "rev-parse", "HEAD"])).trim();
  const landedState = { ...live, commit: sha };

  writeFileSync(landed, encodeState(landedState));

  // The build "finishes" with another swap of this commit already live, and from then on a run is mid-step
  writeFileSync(
    join(stubs, "mise"),
    `#!/bin/sh\nmkdir -p dist\nprintf '#!/bin/sh\\necho "%s"\\n' "$UPKEEP_BUILD_VERSION" > dist/upkeep\nchmod +x dist/upkeep\ncp ${landed} ${paths.state}\ntouch ${flag}\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(stubs, "upkeep"),
    `#!/bin/sh\ncase "$1 $2" in\n"checks fresh") echo '{"_tag":"Fresh","check":{"name":"mise run check","state":"passed"}}';;\n"machines list") echo '[]';;\n"live snapshot") if [ -e ${flag} ]; then echo '[{"_tag":"Run","automation":"a","run":"r","step":"s"}]'; else echo '[]'; fi;;\nesac\n`,
    { mode: 0o755 },
  );

  const env = {
    PATH: process.env["PATH"],
    UPKEEP_SERVER: process.env["UPKEEP_SERVER"],
    UPKEEP_LIVE_MACHINE: process.env["UPKEEP_LIVE_MACHINE"],
  };

  process.env["PATH"] = `${stubs}:${env.PATH}`;
  process.env["UPKEEP_SERVER"] = `http://127.0.0.1:${server.port}`;
  process.env["UPKEEP_LIVE_MACHINE"] = "test-host";

  const cwd = process.cwd();
  const logged = log();

  rmSync(paths.state, { force: true });
  process.chdir(root);

  try {
    await expect(swap(options)).resolves.toBeUndefined();
  } finally {
    process.chdir(cwd);
    void server.stop(true);

    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }

  expect(existsSync(flag)).toBe(true);
  expect(readState()).toEqual(landedState);
  expect(log()).toBe(logged);
  expect(existsSync(paths.binary(live.folder))).toBe(false);

  rmSync(paths.state);
});
