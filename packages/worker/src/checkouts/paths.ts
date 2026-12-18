/**
 * Where mirrors and worktrees live, a pure module. Every path is built under
 * its root from names made safe for a folder, so nothing a repository or a
 * caller names can climb out of it.
 */

const trimmed = (root: string) => root.replace(/\/+$/, "");

/** A repository's owner or name as one lowercase path segment, never `.` or `..`. */
const segment = (value: string) => {
  const lower = value.toLowerCase();

  return lower === "." || lower === ".." ? `%${lower}` : lower;
};

const parts = (repo: string): readonly [string, string] => {
  const slash = repo.indexOf("/");

  return slash === -1
    ? ["", repo.replaceAll("/", "%")]
    : [repo.slice(0, slash), repo.slice(slash + 1).replaceAll("/", "%")];
};

/** A worktree's name with every unknown character made a `-`. */
export const clean = (name: string) => {
  const safe = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

  return safe === "" ? "work" : safe;
};

/** The repository's one bare clone: `<root>/<owner>/<name>.git`, lowercased. */
export const mirror = (root: string, repo: string) => {
  const [owner, name] = parts(repo);

  return `${trimmed(root)}/${segment(owner)}/${segment(name)}.git`;
};

/** The folder a repository's worktrees go in, `<root>/<owner>-<name>`. */
export const folder = (root: string, repo: string) => {
  const [owner, name] = parts(repo);

  return `${trimmed(root)}/${owner.toLowerCase()}-${name.toLowerCase()}`;
};

/** One worktree: `<root>/<owner>-<name>/upkeep-<name>-<id>`, `id` 8 hex characters. */
export const worktree = (
  root: string,
  repo: string,
  name: string,
  id: string,
) => `${folder(root, repo)}/upkeep-${clean(name)}-${id}`;

/** Whether `path` is inside `root`, and not the root itself. */
export const isWithin = (root: string, path: string) =>
  path.startsWith(`${trimmed(root)}/`) &&
  !path.split("/").some((part) => part === "..");
