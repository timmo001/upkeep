/**
 * What counts as the same kind of permission request. Two answers, as they are
 * wanted for different things: `countedKind` only counts and names, so it is
 * forgiving, and `lastingKinds` says what a saved answer may cover, so it says
 * nothing whenever it isn't sure. Neither reads what OpenCode would save.
 */
import {
  basename,
  commandsOf,
  onlySets,
  programOf,
  unwrap,
  type Command,
} from "./shell.ts";

export interface KindRequest {
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  /** The shell command's own text, which keeps what the resources can lose. */
  readonly command?: string | undefined;
  /** The session's folder. */
  readonly directory?: string | undefined;
  /** Where the command runs, when that isn't the session's folder. */
  readonly workdir?: string | undefined;
  /** It's on the user's list (`metadata.required`). */
  readonly required?: boolean | undefined;
}

const isShell = (action: string) =>
  action === "shell" || action === "shell.listed";

/** A Code Mode request: its namespace, its tool and what the tool acts on. */
const toolAction = /^([a-z0-9-]+)\.(write|bot) ([a-z0-9_]+)(?: (.*))?$/s;

/** An MCP tool: its server, then a name with `__` in it. */
const mcpAction = /^([a-z0-9-]+)_([a-z0-9_]*?__[a-z0-9_]+)$/;

const homePath = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;

const unique = (names: ReadonlyArray<string>) =>
  [...new Set(names)].sort((left, right) => left.localeCompare(right));

// Counting

/** Left out of a name when a main command is beside it. */
const plumbing = new Set(
  (
    "cd export set : cat echo jq sed grep rg cut tail head wc sort uniq tr ls " +
    "sleep shuf wait printf base64 which command dirname basename true false " +
    "test [ pwd mkdir mktemp cp ln"
  ).split(" "),
);

/** Words of the shell's own, which name nothing that runs. */
const syntax = new Set(["for", "done", "fi", "esac", "case", "}", "read"]);

const withSubcommands = new Set(
  (
    "git gh dot bun bunx npm pnpm aube mise systemctl upkeep cargo docker " +
    "pacman uv go hc opencode2 ha-bridge kubectl omarchy tailscale hyprctl adb"
  ).split(" "),
);

/** Names after which the next word is still part of the name. */
const deeper = new Set(
  (
    "git worktree,git stash,git remote,git submodule,dot agent,dot overlay," +
    "dot git,dot session,dot repo,dot services,dot skills,dot agent screen," +
    "gh pr,gh issue,gh run,gh repo,gh release,gh workflow,gh label," +
    "docker compose,bun run,npm run,pnpm run,mise run,uv run,bunx tear," +
    "upkeep work,upkeep sessions,upkeep infra,upkeep coordinators"
  ).split(","),
);

/** Flags before a subcommand that take the next word. */
const globalValued = new Map([
  ["git", /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/],
  ["systemctl", /^(?:-M|-H|--machine|--host)$/],
  ["mise", /^(?:-C|--cd|-E|--env|-j|--jobs)$/],
  ["gh", /^(?:-R|--repo)$/],
  ["bun", /^--cwd$/],
  ["pnpm", /^(?:-C|--dir|-F|--filter)$/],
  ["docker", /^(?:-H|--host|--context)$/],
  ["kubectl", /^(?:-n|--namespace|--context)$/],
  ["adb", /^-s$/],
]);

const scriptName = (path: string) =>
  /^(?:\/tmp\/|\/var\/tmp\/|.*\/\.cache\/|\$)/.test(path) ||
  /\d{4,}|[0-9a-f]{10,}/.test(basename(path))
    ? "<script>"
    : basename(path);

/** An interpreter's name with what it was handed, or nothing when it isn't one. */
const interpreterName = (
  program: string,
  args: ReadonlyArray<string>,
  command: Command,
) => {
  const script = /^(?:sh|bash|zsh|dash|python)$/.test(program);

  if (!script && !/^(?:node|deno|bun)$/.test(program)) return undefined;

  if (script && args.some((word) => /^-[a-z]*c$/.test(word)))
    return `${program} -c`;

  if (!script && args.some((word) => /^(?:-e|--eval|-p|--print)$/.test(word)))
    return `${program} -e`;

  // `bun` has subcommands of its own
  if (program === "bun") return undefined;

  if (program === "python" && args[0] === "-m")
    return `python -m ${args[1] ?? ""}`.trim();

  const file = args.find((word) => word === "-" || !word.startsWith("-"));

  if (file !== undefined)
    return `${program} ${file === "-" ? file : scriptName(file)}`;

  return command.heredocs.length > 0 ? `${program} -` : program;
};

const subcommandName = (program: string, args: ReadonlyArray<string>) => {
  const words = args.filter(
    (word, at) =>
      !word.startsWith("-") &&
      globalValued.get(program)?.test(args[at - 1] ?? "") !== true,
  );

  let name = program;

  for (const word of words) {
    const runs = program === "bun" || name === `${program} run`;

    if (runs && /\/|\.\w+$/.test(word)) return `${name} ${scriptName(word)}`;

    if (!/^[a-z/][a-z0-9_:./-]*$/.test(word) || /\d{4,}/.test(word)) break;

    name = `${name} ${word}`;

    if (!deeper.has(name)) break;
  }

  return name;
};

/** `flock <lock> <command>`, past the lock. */
const unlocked = (words: ReadonlyArray<string>) => {
  if (programOf(words[0] ?? "") !== "flock") return words;

  let at = 1;

  while (words[at]?.startsWith("-"))
    at += /^(?:-w|--timeout|-E)$/.test(words[at] ?? "") ? 2 : 1;

  const rest = unwrap(words.slice(at + 1));

  return rest.length === 0 ? words : rest;
};

const countedCommand = (command: Command) => {
  const words = unlocked(unwrap(command.words));
  const [first, ...args] = words;

  // A home folder run as a program would be named for its user
  if (
    first === undefined ||
    onlySets(words) ||
    first.startsWith("<") ||
    homePath.exec(first)?.[0] === first
  )
    return undefined;

  const found = programOf(first);

  if (found === undefined || syntax.has(found)) return undefined;

  const program = /^python[\d.]*$/.test(found)
    ? "python"
    : /^tmp\.|\d{5,}/.test(found)
      ? "<script>"
      : found;

  if (program === "mise" && args[0] === "which")
    return { name: "mise which", aside: true };

  if (plumbing.has(program)) return { name: program, aside: true };

  return {
    name:
      interpreterName(program, args, command) ??
      (withSubcommands.has(program) ? subcommandName(program, args) : program),
    aside: false,
  };
};

const countedShell = (texts: ReadonlyArray<string>) => {
  const found = texts.flatMap((text) =>
    commandsOf(text).flatMap((command) => countedCommand(command) ?? []),
  );

  const main = found.filter((each) => !each.aside);

  const names = unique(
    (main.length > 0 ? main : found).map((each) => each.name),
  );

  return names.length > 0 ? `shell ${names.join(", ")}` : undefined;
};

const apiFamily = (endpoint: string) => {
  const path = (endpoint.split("?")[0] ?? "")
    .replace(/^(?:https?:\/\/[^/]+)?\/*/, "")
    .replace(
      /^(?:repos\/[^/]+\/[^/]+|(?:repositories|orgs|organizations|users)\/[^/]+)(?:\/|$)/,
      "",
    );

  if (path === "") return "repo";

  if (/^pulls\/[^/]+\/reviews/.test(path)) return "pulls/reviews";

  return (
    /^(?:git\/refs|dependabot\/alerts|actions\/\w+|[a-z_-]+(?=\/|$))/.exec(
      path,
    )?.[0] ?? "other"
  );
};

/** A folder with the parts that change from one request to the next taken out. */
const countedFolder = (path: string, users: ReadonlySet<string>) =>
  path
    .replace(/^\/proc\/\d+(?=\/|$)/, "/proc/<pid>")
    .replace(/^\/run\/user\/\d+(?=\/|$)/, "/run/user/<uid>")
    .replace(/(user[-@])\d+(?=\.)/g, "$1<uid>")
    .replace(homePath, "~")
    .replace(/^(\/sys\/class\/power_supply|\/sys\/fs\/cgroup)\/.*\*$/, "$1/*")
    // Under a scratch root, one request's folders are not the next one's
    .replace(
      /^(\/tmp\/opencode|\/tmp|\/var\/tmp|~\/\.cache\/[^/*]+|~\/\.local\/share\/opencode\/worktree|~\/repos\/[^/*]+-worktrees)\/(?!opencode\/)[^*]+\/\*$/,
      "$1/<dir>/*",
    )
    .split("/")
    .map((part) =>
      users.has(part)
        ? "<user>"
        : /\d{5,}|[0-9a-f]{12,}|^run_/.test(part)
          ? "<id>"
          : part,
    )
    .join("/");

/**
 * What a request is called in the record and counted as for the third of a
 * kind. Nothing when there's nothing to call it. It gives no permission.
 */
export const countedKind = (request: KindRequest): string | undefined => {
  const { action, resources, command, directory = "" } = request;

  if (isShell(action))
    return (
      (command === undefined ? undefined : countedShell([command])) ??
      countedShell(resources)
    );

  if (action === "external_directory") {
    const users = new Set(
      [directory, ...resources].flatMap(
        (path) => /^\/(?:home|Users)\/([^/*]+)/.exec(path)?.[1] ?? [],
      ),
    );

    const folders = unique(resources.map((path) => countedFolder(path, users)));

    return folders.length > 0 ? `${action} ${folders.join(", ")}` : undefined;
  }

  const [, namespace, , tool, rest = ""] = toolAction.exec(action) ?? [];

  if (namespace !== undefined && tool !== undefined) {
    if (namespace !== "gh" || tool !== "api") return `${namespace}.${tool}`;

    const [method = "", endpoint = ""] = rest.split(" ");

    return /^[A-Z]+$/.test(method)
      ? `gh.api ${method} ${apiFamily(endpoint)}`
      : "gh.api";
  }

  // `git.write *` names no tool
  if (/\.(?:write|bot)(?: |$)/.test(action)) return undefined;

  const [, server, name] = mcpAction.exec(action) ?? [];

  if (server !== undefined) return `${server}.${name}`;

  return action.split(" ")[0] || undefined;
};

// What never lasts

/** What Home Assistant, its host and its supervisor are called. */
const homeAssistant =
  /home[-_ ]?assistant|hassio|(?<![\w-])(?:hass|haos|supervisor|ha-bridge)(?![\w-])|(?<![\w./-])ha(?:[-_](?:core|os|supervisor))?(?![\w./-])/i;

/**
 * What stops, restarts or changes something under itself, or runs an action by
 * name. A `$` is a verb that isn't written out.
 */
const down =
  /restart|stop|reboot|shutdown|poweroff|halt|rebuild|upgrade|restore|install|call_?(?:action|service)|fire_event|agent call|\$|(?<![a-z])down(?![a-z])|(?<!\w)(?:update|p?kill|killall|rm|pause|destroy|disable|mask)(?!\w)/i;

/** Turning a machine off, whichever machine it is. */
const power = /(?<![\w-])(?:reboot|poweroff|shutdown|halt)(?![\w.-])/;

/** Home Assistant's actions over its REST API. */
const restApi = /api\/services\/(?:homeassistant|hassio|update|backup|\S*\$)/;

const remote = /(?<![\w-])(?:ssh|mosh)(?![\w-])/;

/**
 * Whether a command might bring Home Assistant down. It reads the text with the
 * quoting taken off, so what's inside a wrapper or a string is read too.
 */
const bringsDown = (text: string, folders: ReadonlyArray<string>) => {
  const flat = text
    .replace(/\\\r?\n|\$\{IFS\}|\$IFS/g, " ")
    .replace(/["'\\]/g, "");

  if (power.test(flat) || restApi.test(flat)) return true;

  if (remote.test(flat) && (homeAssistant.test(flat) || down.test(flat)))
    return true;

  // Where a command goes does no harm: a repository may be called home-assistant
  let said = flat.replace(/(?<![\w-])cd [^\s;&|]+/g, "cd");

  for (const folder of folders)
    said = said.replace(
      new RegExp(`(?<![\\w./])${RegExp.escape(folder)}(?![\\w-])`, "g"),
      ".",
    );

  // Compose names nothing: the folder it runs in says what it's for
  const compose = flat.includes("compose") ? folders.join(" ") : "";

  return down.test(said) && homeAssistant.test(`${said} ${compose}`);
};

/** An MCP tool's name that stops, installs or restores, or runs what's given. */
const mcpBringsDown =
  /^(?:hassio|update|backup|supervisor|host)__|restart|stop|reboot|shutdown|restore|rebuild|install|call_|trigger|execute|run|fire/i;

/**
 * Whether any lasting answer may be offered or matched for a request, the exact
 * one included. Not for what's on the user's list, nor for what might bring Home
 * Assistant down: when it can't tell, it says no.
 */
export const mayLast = (request: KindRequest) => {
  const { action, resources } = request;

  if (request.required === true || action === "shell.listed") return false;

  const [, server, mcp = ""] = mcpAction.exec(action) ?? [];

  if (server !== undefined)
    return !(
      /^(?:home-assistant|homeassistant|spook|ha)$/.test(server) &&
      mcpBringsDown.test(mcp)
    );

  const namespace = toolAction.exec(action)?.[1];

  // Only a command or a tool brings anything down, and a repository is neither
  if (action !== "shell" && namespace === undefined) return true;

  if (namespace === "gh" || namespace === "git") return true;

  const texts =
    namespace === undefined
      ? [request.command ?? "", ...resources]
      : [`${action}\n${resources.join("\n")}`];

  const folders = [request.directory, request.workdir].flatMap((folder) =>
    folder?.startsWith("/") && folder.length > 1 ? folder : [],
  );

  return !texts.some((text) => bringsDown(text, folders));
};

// Lasting answers

/** The only redirects that write nothing and read nothing. */
const harmlessRedirect =
  /^(?:[12]?>&[12]|(?:[12]|&)?>[ \t]*\/dev\/null|<[ \t]*\/dev\/null)(?=[ \t\n;&|]|$)/;

/**
 * A plain command's simple commands, as their words. Nothing when anything in it
 * isn't plain: it reads far less than `commandsOf`, which is what makes it safe
 * to give permission by.
 */
const plainCommands = (text: string): Array<Array<string>> | undefined => {
  const commands: Array<Array<string>> = [];
  let words: Array<string> = [];
  let word: string | undefined;

  const endWord = () => {
    if (word !== undefined) words.push(word);

    word = undefined;
  };

  const endCommand = () => {
    endWord();

    if (words.length > 0) commands.push(words);

    words = [];
  };

  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at);
    const next = text.charAt(at + 1);

    if (char === " " || char === "\t") endWord();
    else if (char === "\n" || char === ";") endCommand();
    else if (char === "&" && next === "&") {
      endCommand();
      at++;
    } else if (char === "|") {
      if (next === "&") return undefined;

      endCommand();

      if (next === "|") at++;
    } else if (char === ">" || char === "<" || char === "&") {
      // A number against the arrow is a file descriptor, not an argument
      let descriptor = "";

      if (word !== undefined && /^\d+$/.test(word)) {
        descriptor =
          /(?:^|[ \t\n;&|])([12])$/.exec(text.slice(0, at))?.[1] ?? "";

        if (descriptor !== word) return undefined;

        word = undefined;
      }

      endWord();

      const redirect = harmlessRedirect.exec(descriptor + text.slice(at));

      if (redirect === null) return undefined;

      at += redirect[0].length - descriptor.length - 1;
    } else if (char === "#" && word === undefined) {
      const end = text.indexOf("\n", at);

      at = end === -1 ? text.length : end - 1;
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);

      if (end === -1) return undefined;

      word = (word ?? "") + text.slice(at + 1, end);
      at = end;
    } else if (char === '"') {
      word ??= "";

      for (at++; text.charAt(at) !== '"'; at++) {
        const inner = text.charAt(at);
        const after = text.charAt(at + 1);

        if (at >= text.length || inner === "$" || inner === "`")
          return undefined;

        if (inner === "\\" && '"\\$`\n'.includes(after)) {
          if (after !== "\n") word += after;

          at++;
        } else word += inner;
      }
    } else if (char === "\\") {
      // Only to carry a line on
      if (next !== "\n") return undefined;

      at++;
    } else if ("$`(){}*?[]".includes(char) || char < " ") return undefined;
    else word = (word ?? "") + char;
  }

  endCommand();

  return commands;
};

interface Usage {
  /** Flags that change nothing worth naming. */
  readonly flags?: string;
  /** Harmless flags that take a value. */
  readonly valued?: string;
  /** Flags that are part of the name, and what each adds to it. */
  readonly marks?: Readonly<Record<string, string>>;
  /** Whether `-5` is a count. */
  readonly numeric?: boolean;
  /**
   * What may follow as operands, none unless said: paths in the project, one
   * task's name, a remote and its refs, or a path anywhere.
   */
  readonly operands?: "paths" | "task" | "remote" | "anywhere";
  /** Whether `--` may end the flags. */
  readonly separator?: boolean;
}

const force = { "-f": "--force", "--force": "--force" };
const paths = { operands: "paths", separator: true } as const;

const history: Usage = {
  flags:
    "--oneline --stat --numstat --shortstat --name-only --name-status --graph " +
    "--all --decorate --no-decorate --merges --no-merges --first-parent " +
    "--reverse -p --patch --follow --abbrev-commit --no-color --no-ext-diff " +
    "-s --no-patch",
  valued:
    "-n --max-count --format --pretty --since --until --author --grep --date " +
    "-S -G --color --diff-filter",
  numeric: true,
  ...paths,
};

const ends: Usage = { valued: "-n -c", numeric: true };

/**
 * The shell commands a saved answer may cover: git's everyday work, the
 * project's own tasks, and a few that can do nothing beside them. A flag that
 * isn't named here, however harmless, means no kind.
 */
const lastingShell = new Map<string, Usage>(
  Object.entries<Usage>({
    "git status": {
      flags: "-s --short -b --branch --porcelain --ignored --long",
      valued: "--porcelain --untracked-files",
      ...paths,
    },
    "git diff": {
      flags:
        "--stat --numstat --shortstat --name-only --name-status --cached " +
        "--staged --check -p --patch -w --summary --no-color --color " +
        "--no-ext-diff --quiet --exit-code",
      valued: "-U --unified --color --diff-filter --stat",
      ...paths,
    },
    "git log": history,
    "git show": history,
    "git rev-parse": {
      flags: "--short --abbrev-ref --show-toplevel --verify -q",
      ...paths,
    },
    "git add": {
      flags: "-A --all -u --update -N --intent-to-add -n --dry-run -v",
      marks: force,
      ...paths,
    },
    "git commit": {
      flags: "-a --all -q --quiet -v -s --signoff --no-edit",
      valued: "-m --message",
      marks: { "--amend": "--amend" },
    },
    "git push": {
      flags: "-u --set-upstream -q --quiet --porcelain -n --dry-run",
      marks: {
        ...force,
        "--force-with-lease": "--force",
        "--force-if-includes": "--force",
        "-d": "--delete",
        "--delete": "--delete",
        "--all": "--all",
        "--tags": "--tags",
        "--follow-tags": "--tags",
      },
      operands: "remote",
    },
    "git fetch": {
      flags: "-q --quiet -p --prune --all --tags --no-tags -v",
      valued: "--depth",
      marks: force,
      operands: "remote",
    },
    "git pull": {
      flags: "--ff-only --ff --no-ff --rebase --no-rebase -q --autostash",
      marks: force,
      operands: "remote",
    },
    "git switch": {
      flags: "-q --detach -d",
      valued: "-c --create",
      marks: {
        ...force,
        "--discard-changes": "--force",
        "-C": "--force",
        "--force-create": "--force",
      },
      operands: "paths",
    },
    "git merge": {
      flags: "--ff-only --no-ff --ff --no-edit --abort --continue -q",
      valued: "-m",
      operands: "paths",
    },
    "git rebase": {
      flags: "--continue --abort --skip --autostash -q",
      valued: "--onto",
      operands: "paths",
    },
    "git branch": {
      flags: "-a --all -r --remotes -v -vv --list -l --show-current",
      valued: "--contains --sort --format",
      marks: {
        ...force,
        "-d": "-d",
        "--delete": "-d",
        "-D": "-D",
        "-m": "-m",
        "--move": "-m",
        "-M": "--force",
      },
      operands: "paths",
    },
    "git worktree list": { flags: "--porcelain -v" },
    "git worktree add": {
      flags: "-q --detach",
      valued: "-b",
      marks: { ...force, "-B": "--force" },
      operands: "paths",
    },
    // git only removes its own repository's worktrees, wherever they are
    "git worktree remove": { marks: force, operands: "anywhere" },
    "git stash list": {},
    "git stash push": {
      flags: "-u --include-untracked -k --keep-index -q --staged",
      valued: "-m --message",
      ...paths,
    },
    "git stash pop": { flags: "-q --index", operands: "paths" },
    "git stash drop": { flags: "-q", operands: "paths" },
    "dot git commit": {
      flags: "--dry-run",
      valued: "-m --message --path",
      marks: { "--amend": "--amend", "--push": "--push" },
    },
    "bun test": {
      flags: "--bail --only --todo --coverage --silent --only-failures",
      valued: "--timeout -t --test-name-pattern",
      operands: "paths",
    },
    "bun run": { flags: "--silent", operands: "task" },
    "bun install": { flags: "--frozen-lockfile --silent --no-progress" },
    "mise run": { flags: "-q --quiet", operands: "task" },
    // Beside another command: none of these can write, or read a file
    cd: {},
    echo: {},
    head: ends,
    tail: ends,
  }),
);

const isWithin = (folder: string, path: string) =>
  path === folder || path.startsWith(`${folder}/`);

/** Whether a path may point out of the project. */
const leaves = (path: string, project: string | undefined) =>
  path.startsWith("~") ||
  path.split("/").includes("..") ||
  (path.startsWith("/") && (project === undefined || !isWithin(project, path)));

/** A path under a folder of the project, or nothing when it may leave it. */
const resolved = (path: string, from: string, project: string) => {
  if (leaves(path, project)) return undefined;

  const parts = (path.startsWith("/") ? path : `${from}/${path}`)
    .split("/")
    .filter((part) => part !== "" && part !== ".");

  const found = `/${parts.join("/")}`;

  return isWithin(project, found) ? found : undefined;
};

/** What the operands add to the name, or nothing when they aren't allowed. */
const operandMarks = (
  usage: Usage,
  operands: ReadonlyArray<string>,
  project: string | undefined,
): Array<string> | undefined => {
  const [first = "", ...more] = operands;

  // The task is the name, and nothing is passed to it
  if (usage.operands === "task")
    return more.length === 0 && /^[a-z][a-z0-9_:-]*$/.test(first)
      ? [first]
      : undefined;

  if (usage.operands === "anywhere")
    return operands.length === 1 ? [] : undefined;

  if (operands.length === 0) return [];

  if (
    usage.operands === undefined ||
    operands.some((each) => leaves(each, project) || /:\/\/|@.*:/.test(each))
  )
    return undefined;

  if (usage.operands === "paths") return [];

  // A URL or a path for a remote would send the code somewhere else
  if (!/^[A-Za-z0-9][\w.-]*$/.test(first)) return undefined;

  return more.flatMap((ref) =>
    ref.startsWith("+") ? "--force" : ref.startsWith(":") ? "--delete" : [],
  );
};

/** A command's flags and operands against what its usage allows. */
const usageMarks = (
  usage: Usage,
  args: ReadonlyArray<string>,
  project: string | undefined,
) => {
  const flags = new Set(usage.flags?.split(" "));
  const valued = new Set(usage.valued?.split(" "));
  const marks: Array<string> = [];
  const operands: Array<string> = [];

  for (let at = 0; at < args.length; at++) {
    const word = args[at] ?? "";

    if (word === "--") {
      if (usage.separator !== true) return undefined;

      operands.push(...args.slice(at + 1));
      break;
    }

    if (!word.startsWith("-") || word === "-") {
      operands.push(word);
    } else if (usage.numeric === true && /^-n?\d+$/.test(word)) {
      continue;
    } else if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const flag = equals === -1 ? word : word.slice(0, equals);
      const mark = usage.marks?.[flag];

      if (mark !== undefined) marks.push(mark);
      else if (equals === -1 && flags.has(flag)) continue;
      else if (valued.has(flag)) {
        const value = equals === -1 ? args[++at] : word.slice(equals + 1);

        if (value === undefined) return undefined;

        if (flag === "--path" && leaves(value, project)) return undefined;
      } else return undefined;
    } else if (!flags.has(word)) {
      // Short flags run together
      for (let letter = 1; letter < word.length; letter++) {
        const flag = `-${word.charAt(letter)}`;
        const mark = usage.marks?.[flag];

        if (mark !== undefined) marks.push(mark);
        else if (valued.has(flag)) {
          if (letter === word.length - 1 && args[++at] === undefined)
            return undefined;

          break;
        } else if (!flags.has(flag)) return undefined;
      }
    }
  }

  const more = operandMarks(usage, operands, project);

  return more === undefined ? undefined : [...marks, ...more];
};

interface Place {
  /** The session's folder, when known. */
  readonly project: string | undefined;
  /** Where the next command runs. */
  cwd: string | undefined;
}

/** The folder a command may be judged in, or nothing when it has no project. */
const placeOf = (request: KindRequest): Place | undefined => {
  const directory = request.directory?.replace(/(?<=.)\/+$/, "");

  // Everything is inside a home folder or `/`, so neither is a project
  if (
    directory !== undefined &&
    (!directory.startsWith("/") ||
      directory === "/" ||
      homePath.exec(directory)?.[0] === directory)
  )
    return undefined;

  if (request.workdir === undefined)
    return { project: directory, cwd: directory };

  const cwd =
    directory === undefined
      ? undefined
      : resolved(request.workdir, directory, directory);

  return cwd === undefined ? undefined : { project: directory, cwd };
};

const lastingCommand = (words: ReadonlyArray<string>, place: Place) => {
  const [program = "", ...args] = words;
  const { project } = place;

  if (program === "cd") {
    const [target = "-", ...more] = args;

    if (project === undefined || place.cwd === undefined) return undefined;

    if (target.startsWith("-") || more.length > 0) return undefined;

    place.cwd = resolved(target, place.cwd, project);

    return place.cwd === undefined ? undefined : "shell cd";
  }

  // It prints whatever it's given, and can do no more
  if (program === "echo") return "shell echo";

  // The longest name the list knows, so `git -C` and any other flag first has none
  for (let length = 3; length > 0; length--) {
    const parts = words.slice(0, length);
    const name = parts.join(" ");
    const usage = lastingShell.get(name);

    // A quoted "worktree remove" is one word, not two
    if (usage === undefined || parts.some((part) => part.includes(" ")))
      continue;

    const marks = usageMarks(usage, words.slice(length), project);

    return marks && ["shell", name, ...unique(marks)].join(" ");
  }

  return undefined;
};

const lastingShellKinds = (request: KindRequest) => {
  const place = placeOf(request);

  if (place === undefined) return undefined;

  const asked = request.resources.map(plainCommands);

  if (asked.some((each) => each === undefined)) return undefined;

  const fromResources = asked.flatMap((each) => each ?? []);

  const commands =
    request.command === undefined
      ? fromResources
      : plainCommands(request.command);

  if (commands === undefined) return undefined;

  const written = new Set(commands.map((words) => JSON.stringify(words)));

  if (fromResources.some((words) => !written.has(JSON.stringify(words))))
    return undefined;

  return commands.map((words) => lastingCommand(words, place));
};

/** Folders that hold sign-ins, as they are under a home folder. */
const signIns = (
  ".ssh .gnupg .config .local/share .local/state .password-store .aws .azure " +
  ".kube .docker .claude .codex .mozilla"
).split(" ");

const lastingFolder = (path: string) => {
  const folder = path.replace(/\/\*$/, "");

  if (!folder.startsWith("/") || /[*?[\]{}$]/.test(folder)) return undefined;

  const parts = folder.slice(1).split("/");

  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return undefined;

  // Anything holding every home, and what gives away a process's secrets
  if (
    /^\/(?:home|Users|proc|run|etc)(?:\/[^/]+)?$|^\/(?:proc|run)\//.test(folder)
  )
    return undefined;

  const home = homePath.exec(folder)?.[0];

  if (home === undefined) return `external_directory ${path}`;

  const under = folder.slice(home.length + 1);

  // A folder above one that holds sign-ins holds them too
  const holds = signIns.some(
    (held) => isWithin(held, under) || isWithin(under, held),
  );

  return under === "" || holds
    ? undefined
    : `external_directory ~${path.slice(home.length)}`;
};

/**
 * The Code Mode tools whose name alone says enough: each creates, changes,
 * opens or restarts something, or works inside the project's git. One that runs
 * what it's given, posts words as the user, or takes something away outside the
 * project's git isn't here.
 */
const lastingTools = new Set(
  Object.entries({
    gh:
      "pr_create pr_edit pr_ready pr_reopen pr_checkout issue_create " +
      "issue_edit issue_reopen label_create label_edit label_clone " +
      "release_create release_edit repo_clone repo_create repo_fork " +
      "repo_sync run_rerun workflow_dispatch review_thread_resolve " +
      "review_thread_unresolve stack_add stack_checkout stack_init " +
      "stack_link stack_push stack_rebase stack_submit stack_sync",
    git:
      "add branch_delete cherry_pick clone fetch merge pull push_with_lease " +
      "rebase restore stash_apply stash_drop stash_pop stash_push " +
      "submodule_update switch worktree_add worktree_remove",
    dot:
      "git_commit overlay_open overlay_camera overlay_place overlay_view " +
      "services_start updates_refresh up up_agents up_herdr up_plugins " +
      "up_shell up_stow",
    mise: "upgrade",
    bun: "test install",
    npm: "install",
    pnpm: "install",
    aube: "install",
    systemd: "unit_start unit_restart daemon_reload",
    pitchfork: "start restart",
    triage: "set_issue_status add_issue_note label_issue",
    notes: "create write move priority",
    opencode2: "service_restart",
    "skill-maintenance": "consumers_sync skill_reviews_mark",
    "ha-bridge":
      "create_label create_category update_label update_category set_category " +
      "set_device_area set_entity_area change_labels",
  }).flatMap(([namespace, tools]) =>
    tools.split(" ").map((tool) => `${namespace}.${tool}`),
  ),
);

const lastingMcpTools = new Set([
  "home-assistant.config__update_entity_settings",
]);

const repositoryName = /^(?:[\w.-]+\/)?[A-Za-z0-9][\w-]*\/[\w.-]+$/;

/** Words of a tool's target that change what it does. */
const toolMarks = new Map([
  ["gh.repo_create", /^(?:public|private|internal)$/],
  ["gh.pr_ready", /^draft$/],
]);

const lastingTool = (request: KindRequest) => {
  const [, server, mcp] = mcpAction.exec(request.action) ?? [];

  if (server !== undefined) {
    const name = `${server}.${mcp}`;

    return lastingMcpTools.has(name) ? name : undefined;
  }

  const [, namespace = "", access, tool, rest] =
    toolAction.exec(request.action) ?? [];

  const name = `${namespace}.${tool}`;
  const target = rest === undefined ? tool : `${tool} ${rest}`;

  if (access !== "write" || !lastingTools.has(name)) return undefined;

  // What it asks for must be what it says it does
  if (
    request.resources.length !== 1 ||
    request.resources[0] !== `${namespace}_${target}`
  )
    return undefined;

  const words = rest?.split(" ").filter((word) => word !== "") ?? [];

  // These act on a folder, which must be in the project
  if (
    /^(?:bun\.test|gh\.stack_)/.test(name) &&
    words.some((word) => leaves(word, placeOf(request)?.project))
  )
    return undefined;

  const repository =
    name === "gh.repo_create"
      ? words[0]
      : /^(?:gh\.|git\.clone$|skill-maintenance\.)/.test(name)
        ? words.find((word) => repositoryName.test(word))
        : undefined;

  const marks = words.filter(
    (word) =>
      word !== repository &&
      (/^--[a-z-]+$/.test(word) || toolMarks.get(name)?.test(word) === true),
  );

  return [name, ...(repository ? [repository] : []), ...unique(marks)].join(
    " ",
  );
};

/**
 * Every part of a request as a kind a saved answer may cover, or nothing when
 * any one part has none. A request is covered when every kind this gives it is
 * in the answer.
 */
export const lastingKinds = (
  request: KindRequest,
): ReadonlyArray<string> | undefined => {
  if (!mayLast(request)) return undefined;

  const kinds = isShell(request.action)
    ? lastingShellKinds(request)
    : request.action === "external_directory"
      ? request.resources.map(lastingFolder)
      : [lastingTool(request)];

  if (kinds === undefined || kinds.length === 0) return undefined;

  const found = kinds.flatMap((kind) => kind ?? []);

  return found.length === kinds.length ? unique(found) : undefined;
};
