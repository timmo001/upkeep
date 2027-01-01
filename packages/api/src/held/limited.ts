/**
 * What an answer that ends with its agent or its work may cover: every call of
 * a program, a tool or a folder that it's known to be safe for. Each later
 * request is read afresh by the same rules, and it says no when it can't tell.
 */
import type { Schema } from "effect";

import {
  fieldsOf,
  isShell,
  type KindRequest,
  lastingCommand,
  lastingFolder,
  mayLast,
  mcpScriptTool,
  placeOf,
  plainCommands,
} from "./kinds.ts";
import { commandsOf, unwrap } from "./shell.ts";

const words = (text: string) => new Set(text.split(" "));

type Reads = (args: ReadonlyArray<string>) => boolean;

/** No option of it writes, deletes or runs anything. */
const whatever: Reads = () => true;

/**
 * For a program with options that do more than read: only these, written out in
 * full, as GNU takes any start of a long option's name.
 */
const only = (known: {
  /** Short options that take no value. */
  readonly letters: string;
  /** Short options that take one, which may be the rest of the word. */
  readonly valued: string;
  readonly long: string;
}): Reads => {
  const long = words(known.long);

  const reads = (arg: string) => {
    if (!arg.startsWith("-") || arg === "-" || arg === "--") return true;

    if (arg.startsWith("--")) return long.has(arg.replace(/=.*$/s, ""));

    for (const letter of arg.slice(1)) {
      if (known.valued.includes(letter)) return true;

      if (!known.letters.includes(letter)) return false;
    }

    return true;
  };

  return (args) => args.every(reads);
};

/** `p`, `d`, `q`, `=` and `s`, which neither write a file nor run. */
const sedScript =
  /^(?:(?:\d+|\$|\/[^/\\\n;]*\/)(?:,(?:\d+|\$|\/[^/\\\n;]*\/))?)?(?:[pdq=]|s([/|#,])(?:(?!\1)[^\\\n]|\\[^\n])*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[gIip0-9]*)$/;

/** Only `sed -n`, and never `-i` or `-f`. */
const plainSed: Reads = (args) => {
  const scripts: Array<string> = [];
  const operands: Array<string> = [];
  let quiet = false;

  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";

    if (!arg.startsWith("-") || arg === "-") operands.push(arg);
    else if (
      /^(?:-[nErsz]+|-[nErsz]*e|--quiet|--silent|--regexp-extended)$/.test(arg)
    ) {
      quiet ||= /^(?:-[nErsz]*n|--quiet$|--silent$)/.test(arg);

      if (/^-[nErsz]*e$/.test(arg)) scripts.push(args[++at] ?? "");
    } else return false;
  }

  // Without `-e`, the first operand is the script
  if (scripts.length === 0) scripts.push(operands[0] ?? "");

  return (
    quiet &&
    scripts.every((script) =>
      // A `;` between addresses and letters is two scripts
      (/^[\d$,pdq=; ]+$/.test(script) ? script.split(/ *; */) : [script]).every(
        (each) => sedScript.test(each),
      ),
    )
  );
};

/** `uniq`'s second operand is a file it writes over. */
const plainUniq: Reads = (args) => {
  let operands = 0;

  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";

    if (arg === "--") return operands + args.length - at - 1 <= 1;

    if (arg === "-" || !arg.startsWith("-")) operands++;
    // Its value is the next word
    else if (
      /^(?:-[cdDiuz0-9]*[fsw]|--(?:skip-fields|skip-chars|check-chars))$/.test(
        arg,
      )
    )
      at++;
    else if (
      !/^(?:-[cdDiuz0-9]*(?:[fsw]\d+)?|--(?:count|repeated|ignore-case|unique|zero-terminated|help|version|(?:all-repeated|group)(?:=[a-z-]+)?|(?:skip-fields|skip-chars|check-chars)=\d+))$/.test(
        arg,
      )
    )
      return false;
  }

  return operands <= 1;
};

/** What `find` is told that only looks and prints: no `-exec` or `-delete`. */
const findWords = words(
  "H L P name iname path ipath wholename iwholename regex iregex regextype " +
    "type xtype maxdepth mindepth depth d mount xdev follow daystart noleaf " +
    "warn nowarn ignore_readdir_race noignore_readdir_race size empty newer " +
    "anewer cnewer mtime mmin atime amin ctime cmin used user group uid gid " +
    "nouser nogroup perm links inum samefile lname ilname readable writable " +
    "executable fstype context true false not a o and or print print0 printf " +
    "ls prune quit help version -help -version",
);

const plainFind: Reads = (args) =>
  args.every(
    (arg) =>
      !arg.startsWith("-") ||
      /^-(?:O?\d|newer[aBcm][aBcmt]$)/.test(arg) ||
      findWords.has(arg.slice(1)),
  );

const probeFlags = words(
  "-hide_banner -show_streams -show_format -show_frames -show_packets " +
    "-show_chapters -show_programs -show_error -show_data -count_frames " +
    "-count_packets -sexagesimal -unit -prefix -byte_binary_prefix -pretty " +
    "-bitexact -version",
);

const probeValued = words(
  "-v -loglevel -of -output_format -print_format -show_entries " +
    "-select_streams -read_intervals -show_data_hash",
);

/**
 * `-o` and `-report` write files and `-f lavfi` runs any filter. A name with a
 * `:` may be a protocol, which can reach the network.
 */
const plainProbe: Reads = (args) => {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";

    if (probeValued.has(arg)) at++;
    else if (!probeFlags.has(arg)) {
      const input = arg === "-i" ? (args[++at] ?? "") : arg;

      if ((input !== "-" && input.startsWith("-")) || input.includes(":"))
        return false;
    }
  }

  return true;
};

/**
 * The only programs such an answer covers, so any other starts out refused:
 * each only reads or prints, and was checked against its manual for an option
 * that writes, deletes or runs something.
 */
const programs = new Map<string, Reads>([
  ["cat", whatever],
  ["cut", whatever],
  ["df", whatever],
  ["du", whatever],
  ["grep", whatever],
  ["head", whatever],
  ["jq", whatever],
  ["ls", whatever],
  ["stat", whatever],
  ["tail", whatever],
  ["tr", whatever],
  ["wc", whatever],
  // `-l` runs `pr`
  [
    "diff",
    only({
      letters: "abBcdeEHiNnPpqrsTtuvwyZ0123456789",
      valued: "CDFILSUWxX",
      long:
        "--normal --brief --report-identical-files --context --unified --ed " +
        "--rcs --side-by-side --width --left-column --suppress-common-lines " +
        "--show-c-function --show-function-line --label --expand-tabs " +
        "--initial-tab --tabsize --suppress-blank-empty --recursive " +
        "--no-dereference --new-file --unidirectional-new-file " +
        "--ignore-file-name-case --no-ignore-file-name-case --exclude " +
        "--exclude-from --starting-file --from-file --to-file --ignore-case " +
        "--ignore-tab-expansion --ignore-trailing-space " +
        "--ignore-space-change --ignore-all-space --ignore-blank-lines " +
        "--ignore-matching-lines --text --strip-trailing-cr --minimal " +
        "--horizon-lines --speed-large-files --color --help --version",
    }),
  ],
  // `-C` writes a file, `-z` and `-Z` may run a decompressor
  [
    "file",
    only({
      letters: "0bcdhikLlNnrsv",
      valued: "eFfmP",
      long:
        "--brief --mime --mime-type --mime-encoding --dereference " +
        "--no-dereference --keep-going --raw --print0 --separator " +
        "--extension --magic-file --exclude --files-from --no-pad " +
        "--no-buffer --special-files --help --version",
    }),
  ],
  // `--pre` and `--hostname-bin` run a program, `-z` a decompressor
  [
    "rg",
    only({
      letters: "0.FHILNPSUVabchilnopqsuvwx",
      valued: "ABCEMTdefgjmrt",
      long:
        "--after-context --before-context --context --binary " +
        "--case-sensitive --color --colors --column --count --count-matches " +
        "--fixed-strings --files --files-with-matches " +
        "--files-without-match --follow --glob --heading --hidden --iglob " +
        "--ignore-case --invert-match --json --line-number --line-regexp " +
        "--max-columns --max-count --max-depth --max-filesize --multiline " +
        "--multiline-dotall --no-filename --no-heading --no-ignore " +
        "--no-ignore-vcs --no-line-number --no-messages --null " +
        "--one-file-system --only-matching --passthru --pcre2 --pretty " +
        "--quiet --regexp --replace --smart-case --sort --sortr --stats " +
        "--text --threads --trim --type --type-list --type-not " +
        "--unrestricted --vimgrep --with-filename --word-regexp --no-config " +
        "--byte-offset --include-zero --help --version",
    }),
  ],
  // `-o` writes a file, `-T` others, `--compress-program` runs one
  [
    "sort",
    only({
      letters: "bcCdfghiMmnRrsuVz0123456789",
      valued: "kSt",
      long:
        "--ignore-leading-blanks --dictionary-order --ignore-case " +
        "--general-numeric-sort --ignore-nonprinting --month-sort " +
        "--human-numeric-sort --numeric-sort --random-sort --reverse --sort " +
        "--version-sort --check --debug --key --merge --stable " +
        "--buffer-size --field-separator --parallel --unique " +
        "--zero-terminated --help --version",
    }),
  ],
  ["ffprobe", plainProbe],
  ["find", plainFind],
  ["sed", plainSed],
  ["uniq", plainUniq],
]);

/** What runs a command and no more, so that command is what's judged. */
const inside = (
  command: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const [first, ...rest] = command;
  let at = 0;

  if (first === "nohup" || first === "time") {
    if (first === "time" && rest[0] === "-p") at = 1;
  } else if (first === "nice") {
    if (rest[0] === "-n" || rest[0] === "--adjustment") at = 2;
    else if (/^(?:-\d+|-n-?\d+|--adjustment=-?\d+)$/.test(rest[0] ?? ""))
      at = 1;
  } else if (first === "ionice") {
    // Never `-p`, which changes a process that's already running
    for (; rest[at]?.startsWith("-"); at++) {
      const option = rest[at] ?? "";

      if (option === "-c" || option === "-n") at++;
      else if (!/^(?:-[cn]\d+|-t|--(?:class|classdata)=\w+)$/.test(option))
        return undefined;
    }
  } else if (first === "timeout") {
    for (; rest[at]?.startsWith("-"); at++) {
      const option = rest[at] ?? "";

      if (option === "-s" || option === "-k") at++;
      else if (
        !/^(?:-v|--verbose|--foreground|--preserve-status|--(?:signal|kill-after)=\w+)$/.test(
          option,
        )
      )
        return undefined;
    }

    if (!/^\d+(?:\.\d+)?[smhd]?$/.test(rest[at] ?? "")) return undefined;

    at++;
  } else return command;

  const left = rest.slice(at);

  return left.length === 0 || left[0]?.startsWith("-")
    ? undefined
    : inside(left);
};

/**
 * Programs with commands of their own, where these only read or render, and
 * the flags each may take: nothing that types into or runs a terminal.
 */
const readers = new Map([
  [
    "termctrl",
    new Map([
      ["markers", words("--json")],
      [
        "show",
        words(
          "--recording --at-marker --at-ms --input --format --cols --rows " +
            "--cell-width --cell-height --padding --font-family --pixel-ratio " +
            "--hide-cursor",
        ),
      ],
      [
        "video",
        words(
          "--pointer-overlay --pointer-reduced-motion --cell-width " +
            "--cell-height --padding --font-family --pixel-ratio -o --out " +
            "--hide-cursor --footer --fps --edit --tail-ms --include-startup",
        ),
      ],
      ["list", words("--all --running --state --command --cwd --json")],
    ]),
  ],
]);

/** The commands a program's answer names, for its label. */
export const readingCommands = (program: string) => [
  ...(readers.get(program)?.keys() ?? []),
];

const videoName = /\.(?:mp4|webm|gif|mov)$/i;

/** It writes over whatever file it's told to, so only over a video. */
const overVideo: Reads = (args) =>
  args.every((arg, at) =>
    arg === "-o" || arg === "--out"
      ? videoName.test(args[at + 1] ?? "")
      : !arg.startsWith("--out=") || videoName.test(arg),
  );

const reads = (program: string, args: ReadonlyArray<string>) => {
  const [command = "", ...rest] = args;
  const flags = readers.get(program)?.get(command);

  return (
    flags !== undefined &&
    rest.every(
      (arg) =>
        !arg.startsWith("-") || flags.has(arg.replace(/^(--[^=]+)=.*$/, "$1")),
    ) &&
    overVideo(rest)
  );
};

/** Programs whose everyday commands `lastingCommand` already names. */
const vetted = words("git bun mise dot");

/** These run what the folder they're in holds: its tasks, scripts and tests. */
const runsFolder = words("bun mise");

/** What a line's commands are judged by beyond their own words. */
interface Line {
  /** Where the vetted commands run; gone once a `cd` leaves it. */
  place: ReturnType<typeof placeOf>;
  /** The folder is the agent's own, or a repository Upkeep tracks. */
  readonly trusted: boolean;
  /** A push from there may be covered: tracked, or its own and the user's. */
  readonly mayPush: boolean;
}

/** A command that only says what a program is or where: `help` kinds. */
const asksAbout = (name: string, args: ReadonlyArray<string>) => {
  const about = (arg: string | undefined) =>
    arg === "--help" || arg === "--version";

  const named = (each: string) => plainName.test(each);

  if (name === "which")
    return args.every((arg) => arg === "-a" || named(arg))
      ? "help which"
      : undefined;

  if (name === "command")
    return /^-[vV]$/.test(args[0] ?? "") && args.slice(1).every(named)
      ? "help command -v"
      : undefined;

  // Any other program may just run, whatever it's asked
  if (!programs.has(name) && !readers.has(name) && !vetted.has(name))
    return undefined;

  if (args.length === 1 && about(args[0])) return `help ${name}`;

  // Only where the program is known to read its flags before its command runs
  return readers.has(name) &&
    args.length === 2 &&
    /^[a-z][a-z-]*$/.test(args[0] ?? "") &&
    about(args[1])
    ? `help ${name}`
    : undefined;
};

/** A vetted command that sends commits somewhere. */
const publishes = (name: string, args: ReadonlyArray<string>) =>
  (name === "git" && args[0] === "push") ||
  (name === "dot" && args.includes("--push"));

/** A command as what an answer covers. */
const covered = (command: ReadonlyArray<string>, line: Line) => {
  const run = inside(command);
  const [name, ...args] = run ?? [];

  if (run === undefined || name === undefined) return undefined;

  const about = asksAbout(name, args);

  if (about !== undefined) return about;

  // Harmless beside others, so `named` with the programs they're beside
  if (name === "cd") {
    if (line.place && lastingCommand(run, line.place) === undefined)
      line.place = undefined;

    return "shell cd";
  }

  if (name === "echo") return "shell echo";

  if (vetted.has(name)) {
    // A folder's own settings can have even `git status` run something
    if (!line.trusted) return undefined;

    if (publishes(name, args) && !line.mayPush) return undefined;

    const kind = line.place && lastingCommand(run, line.place);

    // One that forces or deletes is never for a while
    return kind && !/ --(?:force|delete)\b/.test(kind) ? kind : undefined;
  }

  if (readers.has(name)) return reads(name, args) ? `shell ${name}` : undefined;

  return programs.get(name)?.(args) === true ? `shell ${name}` : undefined;
};

/** A shell line's commands as read; nothing unless every one is plain. */
const commandsIn = (request: KindRequest) => {
  if (request.command === undefined) return undefined;

  const commands = plainCommands(request.command);
  const asked = request.resources.map(plainCommands);

  if (commands === undefined || asked.some((each) => each === undefined))
    return undefined;

  const written = new Set(commands.map((each) => JSON.stringify(each)));

  return asked
    .flatMap((each) => each ?? [])
    .some((each) => !written.has(JSON.stringify(each)))
    ? undefined
    : commands;
};

/**
 * Where the vetted commands are judged: under the session's folder, or else the
 * folder the line runs in, as no repository is needed.
 */
const folderOf = (request: KindRequest) =>
  placeOf(request) ??
  (request.workdir === undefined
    ? undefined
    : placeOf({ ...request, directory: request.workdir, workdir: undefined }));

/** It acts in the agent's own folder, or a repository Upkeep tracks. */
const inTrustedFolder = (request: KindRequest) =>
  placeOf(request) !== undefined || request.tracked === true;

const lineOf = (request: KindRequest): Line => ({
  place: folderOf(request),
  trusted: inTrustedFolder(request),
  mayPush:
    request.tracked === true ||
    (placeOf(request) !== undefined && request.originOwn === true),
});

const programsOf = (request: KindRequest) => {
  const commands = commandsIn(request);

  if (commands === undefined) return undefined;

  const line = lineOf(request);

  return commands.map((command) => covered(command, line));
};

/** A Code Mode tool's action, without what it acts on. */
const toolAction = /^([a-z0-9-]+)\.(write|bot) ([a-z0-9_]+)(?= |$)/;

/**
 * The only tools an answer for a while covers, each placed by what it does, so a
 * new one starts out refused. Never one that merges, publishes or releases,
 * touches secrets, access, visibility or archiving, edits or deletes a
 * repository, restarts or stops anything, or clicks, types or runs something in
 * an app or a browser.
 */
const placed = words(
  // Copies a repository, or makes a private one
  "gh.repo_clone gh.repo_fork gh.repo_create " +
    // Stops one workflow run, which can be run again
    "gh.run_cancel " +
    // Brings commits here or adds to what's here, losing nothing
    "gh.pr_checkout git.add git.clone git.fetch git.switch git.worktree_add " +
    "git.stash_push git.stash_apply dot.git_commit",
);

/** These run what the hooks and settings of the folder they act in say. */
const needsTrust = words(
  "gh.pr_checkout git.add git.fetch git.switch git.worktree_add " +
    "git.stash_push git.stash_apply dot.git_commit",
);

/** Input that has such a call overwrite, drop, rewrite or push. */
const forcing =
  /^(?:force\w*|delete\w*|discard\w*|amend|push|shepherd|--(?:force|delete|amend|push)\S*)$/i;

/** Whether an input's field is there and asks for something. */
const asks = (value: Schema.Json | undefined) =>
  value !== undefined && value !== false && value !== null;

/** Why this call of a placed tool isn't one such a call is. */
const tooFar = (tool: string, request: KindRequest) => {
  const { action } = request;
  const fields = fieldsOf(request.input);

  // With no input to read there's no telling what it does
  if (fields === undefined) return unclear;

  if (
    action.split(" ").some((word) => forcing.test(word)) ||
    Object.entries(fields).some(
      ([key, value]) => forcing.test(key) && asks(value),
    )
  )
    return "this call forces, deletes, amends or pushes";

  if (tool === "git.fetch" && asks(fields["prune"]))
    return "this call deletes what's no longer on the remote";

  if (
    needsTrust.has(tool) &&
    (request.workdir === undefined || !inTrustedFolder(request))
  )
    return "it works in a folder that's neither the agent's own nor a repository Upkeep tracks";

  if (tool === "gh.run_cancel" && request.repoOwn !== true)
    return "only a run in a repository of your own can be stopped for a while";

  return tool === "gh.repo_create" &&
    (!action.endsWith(" private") ||
      (fields["visibility"] ?? "private") !== "private")
    ? "only creating a private repository can be allowed for a while"
    : undefined;
};

/** Words as the user, and services, which a card says by name. */
const postsWords = /comment|review|reply/;

const runsServices =
  /^(?:systemd\.unit_(?:start|stop|restart|reload|enable|disable)|(?:dot\.services_|pitchfork\.)(?:start|stop|restart|act))/;

const toolName = (action: string) => {
  const [, namespace, , name] = toolAction.exec(action) ?? [];

  return namespace === undefined
    ? mcpScriptTool(action)
    : `${namespace}.${name}`;
};

const toolOf = (request: KindRequest) => {
  const [kind, namespace, access, name] = toolAction.exec(request.action) ?? [];

  const tool = `${namespace}.${name}`;

  return access === "write" &&
    placed.has(tool) &&
    tooFar(tool, request) === undefined
    ? `tool ${kind}`
    : undefined;
};

/**
 * Every part of a request as what an answer for an agent or a piece of work
 * covers: `shell grep`, `help sed`, `tool git.write fetch` or a folder's
 * kind. Nothing when any one part has none.
 */
export const limitedKinds = (
  request: KindRequest,
): ReadonlyArray<string> | undefined => {
  if (!mayLast(request)) return undefined;

  const kinds = isShell(request.action)
    ? programsOf(request)
    : request.action === "external_directory"
      ? request.resources.map(lastingFolder)
      : [toolOf(request)];

  if (kinds === undefined || kinds.length === 0) return undefined;

  const found = kinds.flatMap((kind) => kind ?? []);

  return found.length === kinds.length ? [...new Set(found)] : undefined;
};

const plainName = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;

/** A script on the `PATH`, which is whatever was written in it. */
const scriptName = /\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|lua|php)$/i;

/** What runs whatever a file or an argument says. */
const scripting =
  /^(?:(?:ba|z|da|fi|k)?sh|python[\d.]*|node|deno|bunx|ruby|perl|php|luajit|lua[\d.]*|source|\.|eval|g?awk)$/;

const runsScript = (name: string) =>
  scripting.test(name) || scriptName.test(name) || name.includes("/");

const unclear = "Upkeep can't tell exactly what's asked";

const aScript = "this line runs a script, which could do anything";

const whyNotLine = (request: KindRequest) => {
  const commands = commandsIn(request);

  if (commands === undefined) {
    if (request.command === undefined) return unclear;

    // Read loosely, only to say which it is
    return commandsOf(request.command).some((each) =>
      runsScript(unwrap(each.words)[0] ?? ""),
    )
      ? aScript
      : "this line has more than plain commands, such as a variable, a loop or writing to a file";
  }

  const line = lineOf(request);
  const refused = commands.find((each) => covered(each, line) === undefined);
  const [name = "", ...args] = inside(refused ?? []) ?? refused ?? [];
  const [sub] = args;

  if (refused === undefined) return unclear;

  if (runsScript(name) && !name.includes("=")) return aScript;

  // Only a plain name is said back: anything else may hold a secret
  if (!plainName.test(name))
    return "this line sets a variable or runs something that isn't a plain command";

  if (publishes(name, args) && !line.mayPush)
    return "a push publishes, and this repository isn't your own, tracked by Upkeep or named by the work";

  if (vetted.has(name) && line.place === undefined)
    return `\`${name}\` runs here from a folder that's no project, such as your home folder`;

  if (vetted.has(name) || readers.has(name)) {
    const said = /^[a-z][a-z-]*$/.test(sub ?? "") ? `${name} ${sub}` : name;

    if (vetted.has(name) && !line.trusted)
      return `\`${said}\` ${runsFolder.has(name) ? "runs what that folder holds" : "can run what that folder's settings say"}, and it's neither the agent's own nor a repository Upkeep tracks`;

    return vetted.has(name)
      ? `\`${said}\` as written here isn't one of the everyday commands an answer can name`
      : `\`${said}\` as written here does more than read or render`;
  }

  return programs.has(name)
    ? `Upkeep can't tell that \`${name}\` only reads here`
    : `\`${name}\` isn't on the short list of programs that an answer for a while covers`;
};

/** Why a request has no answer for a while, as its card finishes the line. */
export const whyNoLimited = (request: KindRequest) => {
  const { action } = request;

  if (isShell(action)) return whyNotLine(request);

  if (action === "external_directory")
    return "that folder holds sign-ins or too much of the machine";

  if (action === "edit" || action === "write" || action === "patch")
    return "a file's name doesn't say what gets written to it";

  const tool = toolName(action);

  // Code Mode's own names for a tool, such as `opencode_session_prompt`
  if (tool === undefined)
    return action.includes("_")
      ? "Upkeep can't tell what else that tool would do"
      : "only a command, a tool or a folder can be allowed for a while";

  if (fieldsOf(request.input) === undefined) return unclear;

  if (postsWords.test(tool)) return "it posts words as you";

  if (runsServices.test(tool)) return "it starts or stops a service";

  return (
    (placed.has(tool) ? tooFar(tool, request) : undefined) ??
    "it isn't on the short list of tools that an answer for a while covers"
  );
};
