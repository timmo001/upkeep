/**
 * Checks the part specs' `paths` blocks: each `spec/<part>.md` lists the
 * paths its builder owns in a fenced block tagged `paths`, and parts build
 * in parallel, so no two may own the same file. It fails when two parts'
 * entries overlap (equal paths, a file inside another's folder glob, or two
 * nested folder globs), when an entry is outside a package or folder the
 * repository has, or when a part owns a contract file in `packages/api`
 * that isn't scaffolded. Run it with `mise run check:spec-paths`; `mise run
 * check` runs it too.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const specDir = join(root, "spec");

interface Entry {
  readonly part: string;
  readonly path: string;
}

const entriesOf = (part: string, text: string): ReadonlyArray<Entry> =>
  [...text.matchAll(/```paths\n([\s\S]*?)```/g)].flatMap((block) =>
    (block[1] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((path) => ({ part, path })),
  );

const entries = readdirSync(specDir)
  .filter((name) => name.endsWith(".md"))
  .toSorted()
  .flatMap((name) =>
    entriesOf(
      name.replace(/\.md$/, ""),
      readFileSync(join(specDir, name), "utf8"),
    ),
  );

/** A folder glob's folder, such as `packages/server/src/runs/` for `packages/server/src/runs/**`. */
const folderOf = (path: string) =>
  path.endsWith("/**") ? path.slice(0, -2) : undefined;

const matches = (glob: string, path: string) => new Bun.Glob(glob).match(path);

const overlap = (a: string, b: string) => {
  const folderA = folderOf(a);
  const folderB = folderOf(b);

  if (folderA !== undefined && folderB !== undefined)
    return folderA.startsWith(folderB) || folderB.startsWith(folderA);

  if (folderA !== undefined) return b.startsWith(folderA) || matches(a, b);

  if (folderB !== undefined) return a.startsWith(folderB) || matches(b, a);

  return a === b || matches(a, b) || matches(b, a);
};

const problems: Array<string> = [];

for (const [index, a] of entries.entries()) {
  for (const b of entries.slice(index + 1)) {
    if (a.part !== b.part && overlap(a.path, b.path))
      problems.push(`${a.part} and ${b.part} overlap: ${a.path} / ${b.path}`);
  }
}

/** The package or top-level folder an entry lives in, which must exist. */
const rootOf = (path: string) => {
  const [first = "", second = ""] = path.split("/");

  return first === "packages" || first === "test"
    ? `${first}/${second}`
    : first;
};

for (const { part, path } of entries) {
  if (!existsSync(join(root, rootOf(path))))
    problems.push(`${part} owns ${path}, but ${rootOf(path)} doesn't exist`);

  if (
    path.startsWith("packages/api/") &&
    !path.includes("*") &&
    !path.endsWith(".test.ts") &&
    !existsSync(join(root, path))
  )
    problems.push(
      `${part} owns ${path}, a contract file that isn't scaffolded`,
    );
}

const parts = new Set(entries.map((entry) => entry.part));

console.log(
  `${entries.length} paths across ${parts.size} part specs: ${[...parts].join(", ")}`,
);

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);

  process.exit(1);
}

console.log("No overlaps, and every path has a place to go.");
