/**
 * Which commits the `activity` step folds away as routine, a pure module
 * lifted from the old watch job: a commit that only moves versions,
 * lockfiles, pins or tool versions. Also whether a commit is Upkeep's own,
 * from the `Upkeep-Run` trailer its runs push with, so a commit a run already
 * logged isn't logged again.
 */
import { runOf } from "../../checkouts/trailer.ts";

/** A file a commit touched, and its diff when GitHub sends one. */
export interface Touched {
  readonly filename: string;
  readonly patch?: string | undefined;
}

const lockfile =
  /(^|\/)(bun\.lockb|package-lock\.json|npm-shrinkwrap\.json|go\.sum)$|\.lock$|-lock\.ya?ml$|(^|\/)\.mise\/locks\//;

const toolFile =
  /(^|\/)(\.?mise\.toml|mise\/config\.toml|\.tool-versions|tooling\.ya?ml|renovate\.json5?|\.renovaterc(\.json)?)$/;

/** Source code, which a bot's update never needs to touch. */
const sourceFile =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|c|h|cc|cpp|cs|rb|php|qml|lua|sh|bash|zsh|fish|vue|svelte|astro|css|scss)$/;

const workflow = /(^\.github\/workflows\/.+|(^|\/)action)\.ya?ml$/;

const manifest =
  /(^|\/)(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt)$/;

/** A changed line that only moves a version or a pin. */
const versionLine = [
  // package.json: "name": "^1.2.3"
  /^\s*"[^"]+":\s*"[^"]*",?\s*$/,
  // a workflow step's action pin: uses: owner/action@sha # v1
  /^\s*-?\s*uses:\s*\S+@\S+(\s*#.*)?$/,
  // Cargo.toml and pyproject.toml: name = "1.2", or name = { version = "1.2" }
  /^\s*[\w.-]+\s*=\s*("[^"]*"|\{[^}]*version[^}]*\})\s*,?\s*$/,
  // pyproject.toml lists: "name>=1.2",
  /^\s*"[\w.[\]-]+\s*[<>=~!]=?[^"]*",?\s*$/,
  // requirements files: name==1.2
  /^\s*[\w.[\]-]+\s*[<>=~!]=\s*[\w.*+!-]+\s*$/,
  // go.mod: require module v1.2.3
  /^\s*(require\s+)?\S+\s+v\S+(\s*\/\/.*)?$/,
];

/** The lines a diff adds or removes, without the file headers. */
const changedLines = (patch: string) =>
  patch
    .split("\n")
    .filter(
      (line) =>
        (line.startsWith("+") || line.startsWith("-")) &&
        !line.startsWith("+++") &&
        !line.startsWith("---"),
    )
    .map((line) => line.slice(1))
    .filter((line) => line.trim() !== "");

/** A diff that only moves a submodule to another commit; a diff with no changed line, such as a rename or a mode change, isn't one. */
const submoduleMove = (patch: string) => {
  const lines = changedLines(patch);

  return (
    lines.length > 0 &&
    lines.every((line) => line.startsWith("Subproject commit "))
  );
};

/**
 * Whether a commit is routine: every file it touched is a lockfile, a tool or
 * updater config, a submodule moved, or a manifest or workflow whose diff only
 * moves versions. A bot's commit, such as Renovate's or a release mirrored to
 * another repository, is routine unless it touches source code, since a code
 * change an update needs comes as a commit of its own.
 */
export const routine = (files: ReadonlyArray<Touched>, bot = false) =>
  files.length > 0 &&
  files.every(({ filename, patch }) => {
    if (bot) return !sourceFile.test(filename);

    if (lockfile.test(filename) || toolFile.test(filename)) return true;

    if (patch !== undefined && submoduleMove(patch)) return true;

    if (!workflow.test(filename) && !manifest.test(filename)) return false;

    // Without a diff, such as one too big for GitHub to send, it's not clear.
    if (patch === undefined) return false;

    const lines = changedLines(patch);

    return (
      lines.length > 0 &&
      lines.every((line) => versionLine.some((pattern) => pattern.test(line)))
    );
  });

/**
 * The page a notification's subject opens on github.com, from the API URL
 * GitHub sends: a pull request is `/pull/<n>` there, not `/pulls/<n>`, and a
 * commit `/commit/<sha>`. Issues and discussions keep their path, and a URL
 * that isn't an API one is returned as it is.
 */
export const webUrl = (url: string) =>
  url
    .replace(/^https:\/\/api\.github\.com\/repos\//, "https://github.com/")
    .replace(
      /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pulls\/(\d+)$/,
      "$1/pull/$2",
    )
    .replace(
      /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/commits\/([0-9a-f]+)$/,
      "$1/commit/$2",
    );

/** Whether a commit message carries a run's trailer, so a run already logged it. */
export const trailered = (message: string) => runOf(message) !== undefined;

/** Whether a login is a bot's. */
export const botLogin = (login: string | null | undefined) =>
  login !== null && login !== undefined && /\[bot\]$/i.test(login);
