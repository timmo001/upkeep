/**
 * Runs one `package.json` script in every workspace package that has it
 * (`packages/*` and `test/system`), at most `--jobs` at a time, each line
 * prefixed with the package and script as `bun run --filter` prints them.
 * `bun run --filter` has no limit, and `lint` and `typecheck` each build a
 * whole TypeScript program per package, about 2 GiB for the larger ones:
 * every package at once took a CI runner past its memory. The packages with
 * the most source start first, so the run isn't left waiting on a big one
 * at the end. Every package runs; the exit code is non-zero when any failed.
 *
 *   bun scripts/workspaces.ts <script> [--jobs <n>] [-- <args for each run>]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const own = split === -1 ? argv : argv.slice(0, split);
const passed = split === -1 ? [] : argv.slice(split + 1);
const script = own.find(
  (arg, index) => index === 0 || own[index - 1] !== "--jobs",
);
const jobsAt = own.indexOf("--jobs");
const jobs = jobsAt === -1 ? Number.POSITIVE_INFINITY : Number(own[jobsAt + 1]);

if (script === undefined || !(jobs >= 1)) {
  console.error(
    "usage: bun scripts/workspaces.ts <script> [--jobs <n>] [-- <args>]",
  );
  process.exit(2);
}

interface Workspace {
  readonly dir: string;
  readonly name: string;
  readonly size: number;
}

const sourceFiles = (dir: string): number =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) =>
        /\.tsx?$/.test(file),
      ).length
    : 0;

const workspaces: ReadonlyArray<Workspace> = [
  ...readdirSync(join(root, "packages")).map((name) => join("packages", name)),
  join("test", "system"),
]
  .flatMap((dir) => {
    const manifest = join(root, dir, "package.json");

    if (!existsSync(manifest)) return [];

    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
      readonly name?: string;
      readonly scripts?: Readonly<Record<string, string>>;
    };

    return pkg.scripts?.[script] === undefined
      ? []
      : [
          {
            dir,
            name: pkg.name ?? dir,
            size: sourceFiles(join(root, dir, "src")),
          },
        ];
  })
  .toSorted((a, b) => b.size - a.size || a.name.localeCompare(b.name));

/** Writes `stream` line by line, each with `prefix`. */
const pipe = async (
  stream: ReadableStream<Uint8Array>,
  prefix: string,
  write: (text: string) => void,
) => {
  let rest = "";

  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split("\n");

    rest = lines.pop() ?? "";

    for (const line of lines) write(`${prefix}${line}\n`);
  }

  if (rest !== "") write(`${prefix}${rest}\n`);
};

const run = async (workspace: Workspace) => {
  const prefix = `${workspace.name} ${script}: `;

  const child = Bun.spawn(["bun", "run", script, ...passed], {
    cwd: join(root, workspace.dir),
    stdout: "pipe",
    stderr: "pipe",
  });

  await Promise.all([
    pipe(child.stdout, prefix, (text) => process.stdout.write(text)),
    pipe(child.stderr, prefix, (text) => process.stderr.write(text)),
  ]);

  const code = await child.exited;

  process.stdout.write(`${prefix}Exited with code ${code}\n`);

  return code;
};

const queue = [...workspaces];
const failed: Array<string> = [];

const worker = async () => {
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    if ((await run(next)) !== 0) failed.push(next.name);
};

await Promise.all(
  Array.from({ length: Math.min(jobs, workspaces.length) }, worker),
);

if (failed.length > 0) {
  console.error(`${script} failed in ${failed.toSorted().join(", ")}`);
  process.exit(1);
}
