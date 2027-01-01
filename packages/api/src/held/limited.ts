/**
 * What an answer that ends with its agent or its work may cover: every call of
 * a program, a tool or a folder, whatever it's given. Each later request is
 * read afresh by the same rules, and it says no when it can't tell.
 */
import { Predicate } from "effect";
import {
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

/**
 * Programs no such answer covers: they run whatever they're given, change or
 * stop things, act as the user somewhere, or aren't well enough known to say.
 * Anything doubtful goes here.
 */
const never = words(
  // Shells and interpreters
  "sh bash zsh dash fish ksh csh tcsh nu pwsh busybox toybox " +
    "python pypy node nodejs deno bun bunx ruby irb perl php lua luajit " +
    "julia r rscript tclsh wish expect guile racket scheme sbcl ghci runghc " +
    "runhaskell scala kotlin groovy java jshell jar osascript blood ocaml " +
    "elixir iex erl escript clojure bb swift dart " +
    // Builds, package managers and task runners
    "go cargo rustc rustup zig nim v gcc g++ cc c++ clang tcc as ld make " +
    "gmake just task ninja meson cmake ctest scons rake gradle gradlew mvn " +
    "ant bazel mise asdf direnv npm npx pnpm pnpx yarn corepack aube pip pipx " +
    "uv uvx poetry conda gem bundle bundler composer nuget dotnet msbuild tsc " +
    "tsx esbuild vite vitest jest pytest tox nox playwright turbo nx lerna " +
    "bunfig hatch pdm rye brew " +
    // What runs another command, here or elsewhere
    "env sudo su doas pkexec run0 runuser setpriv ssh sshpass scp sftp rsync " +
    "mosh telnet nc ncat netcat socat xargs parallel watch timeout nice " +
    "nohup time stdbuf ionice chrt taskset setsid unshare nsenter chroot " +
    "flock script unbuffer strace ltrace gdb lldb perf valgrind fakeroot " +
    "firejail bwrap flatpak snap systemd dbus-send busctl gdbus qdbus at " +
    "batch crontab fd fdfind entr watchexec inotifywait chronic ifne " +
    // The shell's own words, which change what the rest of a line means
    "source eval exec command builtin export set unset alias unalias hash " +
    "enable trap shopt setopt unsetopt declare typeset local readonly read " +
    "mapfile readarray getopts shift exit return break continue wait jobs fg " +
    "bg disown coproc function select if then else elif fi for while until " +
    "do done case esac in let pushd popd umask ulimit noglob nocorrect repeat " +
    "foreach end integer float zmodload autoload sched zpty emulate vared " +
    "zle compinit compdef complete compgen bind history fc logout suspend " +
    "always print " +
    // Containers and machines elsewhere
    "docker podman kubectl helm k9s nerdctl lxc incus distrobox toolbox " +
    "vagrant terraform tofu ansible pulumi " +
    // The network as the user
    "curl wget http https xh aria2c gh glab hub openssl gpg gpg2 age op pass " +
    "secret-tool aws gcloud az wrangler rclone sendmail mail mutt " +
    // Changing and removing
    "rm rmdir unlink mv cp ln install dd truncate shred tee chmod chown chgrp " +
    "chattr setfacl kill pkill killall xkill fuser mkfs fdisk parted mount " +
    "umount swapon swapoff losetup wipefs blkdiscard sysctl modprobe insmod " +
    "rmmod useradd usermod userdel groupadd passwd tar bsdtar zip unzip 7z " +
    "7za cpio ar pax split patch trash " +
    // The system and the desktop
    "systemctl journalctl loginctl hostnamectl timedatectl localectl " +
    "networkctl resolvectl nmcli bluetoothctl ip iptables nft ufw " +
    "firewall-cmd shutdown reboot poweroff halt init telinit service pacman " +
    "yay paru makepkg apt apt-get dnf pkg hyprctl swaymsg wtype ydotool " +
    "xdotool wl-copy wl-paste xclip xdg-open gio open xdg-mime " +
    // Editors, pagers and what can open a shell
    "vi vim nvim emacs emacsclient nano ed ex less more most man info view " +
    "pico micro hx helix kak tmux screen zellij sqlite psql mysql mariadb " +
    "redis-cli mongosh bq " +
    // Programs that run others through their options, and the agents' own
    "git svn hg jj awk gawk mawk nawk m4 diff3 sdiff magick convert mogrify " +
    "gs pandoc latex pdflatex xelatex lualatex tex dot hc herdr opencode " +
    "opencode2 claude codex pi upkeep ha ha-bridge system-bridge plannotator " +
    "omarchy browse ba termctrl android adb fastboot emulator " +
    // Others that run a command, a script or a config through their options
    "ash hush yash mksh oksh elvish xonsh rc sg newgrp login setarch prlimit " +
    "numactl cgexec capsh ssh-agent xvfb-run dbus-run-session run-parts " +
    "uwsm sem hyperfine bfs gsed gfind gsort grm gcp gmv gtimeout ag ack ug " +
    "ugrep rga bat delta fzf sk lesspipe nmap tcpdump ssh-keygen exiftool " +
    "identify montage composite display import stream compare inkscape " +
    "blender gimp libreoffice soffice chromium chromium-browser " +
    "google-chrome firefox brave code cursor zed kitty alacritty foot " +
    "ghostty wezterm xterm walker rofi wofi fuzzel ipython jupyter ollama " +
    "llm mono wine qemu virsh mpv vlc obs lftp ftp smbclient pre-commit " +
    "eslint prettier oxlint oxfmt stylelint biome mypy webpack rollup parcel " +
    "tailwindcss blume astro next mix lein stack cabal dune flutter bw sops " +
    "chezmoi stow watchman nodemon pm2 supervisorctl pitchfork overmind " +
    "foreman bazelisk earthly dagger act nix guix mamba micromamba pixi " +
    "volta fnm nvm rbenv pyenv strobe hex superwhisper kestrel triage notes " +
    "tear cua cua-driver hutch bloodshot upnext skill-maintenance",
);

/** The first part of a name whose whole family is never covered. */
const neverFamilies = words(
  "omarchy dot upkeep git docker podman kubectl systemd mkfs pacman ansible " +
    "ssh plannotator opencode herdr nix python pip npm mise hypr xdg ld cargo " +
    "qemu",
);

const plainName = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;

/** A script on the `PATH`, which is whatever was written in it. */
const scriptName = /\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|lua|php)$/i;

const neverNamed = (name: string) => {
  const lower = name.toLowerCase();
  // `python3.12` and `gcc-14` are their programs under a version
  const unversioned = lower.replace(/[-.]?\d+(?:\.\d+)*$/, "");

  return (
    !plainName.test(name) ||
    scriptName.test(name) ||
    never.has(lower) ||
    never.has(unversioned) ||
    neverFamilies.has(lower.split(/[-.]/)[0] ?? "")
  );
};

/** `s`, `p`, `d`, `q` and `=` alone, which neither write a file nor run. */
const sedScript =
  /^(?:(?:\d+|\$|\/[^/\\\n;]*\/)(?:,(?:\d+|\$|\/[^/\\\n;]*\/))?)?(?:[pdq=]|s([/|#,])(?:(?!\1)[^\\\n]|\\[^\n])*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[gIip0-9]*)$/;

const sedFlag = /^(?:-[nErsz]+|-i|--quiet|--silent|--regexp-extended)$/;

const plainSed = (args: ReadonlyArray<string>) => {
  const scripts: Array<string> = [];
  const operands: Array<string> = [];

  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";

    if (arg === "-e") scripts.push(args[++at] ?? "");
    else if (arg.startsWith("-") && arg !== "-") {
      if (!sedFlag.test(arg)) return false;
    } else operands.push(arg);
  }

  // Without `-e`, the first operand is the script
  if (scripts.length === 0) scripts.push(operands[0] ?? "");

  return scripts.every((script) =>
    // A `;` between addresses and letters is two scripts
    (/^[\d$,pdq=; ]+$/.test(script) ? script.split(/ *; */) : [script]).every(
      (each) => sedScript.test(each),
    ),
  );
};

/** The arguments that would have a covered program run or delete something. */
const guarded = new Map<string, (args: ReadonlyArray<string>) => boolean>([
  [
    "find",
    (args) =>
      !args.some((arg) =>
        /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls|files0-from)$/.test(
          arg,
        ),
      ),
  ],
  ["sed", plainSed],
  [
    "rg",
    (args) => !args.some((arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg)),
  ],
  // GNU takes any start of a long option's name
  ["sort", (args) => !args.some((arg) => arg.startsWith("--com"))],
  // Each runs a substitution in a name it's told to set or test
  ["printf", (args) => !args.some((arg) => arg.startsWith("-v"))],
  ["test", (args) => !args.includes("-v") && !args.includes("-R")],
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

const reads = (program: string, args: ReadonlyArray<string>) => {
  const [command = "", ...rest] = args;
  const flags = readers.get(program)?.get(command);

  return (
    flags !== undefined &&
    rest.every(
      (arg) =>
        !arg.startsWith("-") || flags.has(arg.replace(/^(--[^=]+)=.*$/, "$1")),
    )
  );
};

/** Programs whose everyday commands `lastingCommand` already names. */
const vetted = words("git bun mise dot");

/** These run what the folder they're in holds: its tasks, scripts and tests. */
const runsFolder = words("bun mise");

/** A script on the `PATH` under these reads no flags, so `--help` runs it. */
const unread = /^(?:omarchy|dot|upkeep)-/;

/** A program these lists name, so it isn't just any script on the `PATH`. */
const known = (name: string) =>
  never.has(name) ||
  never.has(name.replace(/[-.]?\d+(?:\.\d+)*$/, "")) ||
  guarded.has(name) ||
  readers.has(name);

/** What a line's commands are judged by beyond their own words. */
interface Line {
  /** Where the vetted commands run; gone once a `cd` leaves it. */
  place: ReturnType<typeof placeOf>;
  /** The folder is the agent's own, or a repository Upkeep tracks. */
  readonly trusted: boolean;
  /** A push from there may be covered: tracked, or its own and the user's. */
  readonly mayPush: boolean;
  /** The line is this one command. */
  readonly alone: boolean;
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

  if (!named(name) || scriptName.test(name) || unread.test(name))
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

  // A script that reads no flags runs for `--help`, and whether a program is an
  // installed one can't be told from a request, so one the lists don't name is
  // asked about only as a line's one command. Known gap: alone, it still runs.
  if (about !== undefined)
    return line.alone || name === "which" || known(name) ? about : undefined;

  // Harmless beside others, so `named` with the programs they're beside
  if (name === "cd") {
    if (line.place && lastingCommand(run, line.place) === undefined)
      line.place = undefined;

    return "shell cd";
  }

  if (name === "echo") return "shell echo";

  if (vetted.has(name)) {
    if (runsFolder.has(name) && !line.trusted) return undefined;

    if (publishes(name, args) && !line.mayPush) return undefined;

    const kind = line.place && lastingCommand(run, line.place);

    // One that forces or deletes is never for a while
    return kind && !/ --(?:force|delete)\b/.test(kind) ? kind : undefined;
  }

  if (readers.has(name)) return reads(name, args) ? `shell ${name}` : undefined;

  if (neverNamed(name)) return undefined;

  return guarded.get(name)?.(args) === false ? undefined : `shell ${name}`;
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

const lineOf = (
  request: KindRequest,
  commands: ReadonlyArray<ReadonlyArray<string>>,
): Line => {
  const own = placeOf(request) !== undefined;
  const tracked = request.tracked === true;

  return {
    place: folderOf(request),
    trusted: own || tracked,
    mayPush: tracked || (own && request.originOwn === true),
    alone: commands.length === 1,
  };
};

const programsOf = (request: KindRequest) => {
  const commands = commandsIn(request);

  if (commands === undefined) return undefined;

  const line = lineOf(request, commands);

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

/** Input that has such a call overwrite, drop, rewrite or push. */
const forcing =
  /^(?:force\w*|delete\w*|discard\w*|amend|push|shepherd|--(?:force|delete|amend|push)\S*)$/i;

/** Why this call of a placed tool isn't one such a call is. */
const tooFar = (tool: string, { action, input }: KindRequest) => {
  const fields = Predicate.isObject(input) ? input : {};

  if (
    action.split(" ").some((word) => forcing.test(word)) ||
    Object.entries(fields).some(
      ([key, value]) => forcing.test(key) && value !== false && value !== null,
    )
  )
    return "this call forces, deletes, amends or pushes";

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

  // With no input there's no telling what it does
  return access === "write" &&
    request.input !== undefined &&
    placed.has(tool) &&
    tooFar(tool, request) === undefined
    ? `tool ${kind}`
    : undefined;
};

/**
 * Every part of a request as what an answer for an agent or a piece of work
 * covers: `shell ffmpeg`, `help rm`, `tool git.write fetch` or a folder's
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

  const line = lineOf(request, commands);
  const refused = commands.find((each) => covered(each, line) === undefined);
  const [name = "", ...args] = inside(refused ?? []) ?? refused ?? [];
  const [sub] = args;

  if (refused === undefined) return unclear;

  if (runsScript(name) && !name.includes("=")) return aScript;

  // Only a plain name is said back: anything else may hold a secret
  if (!plainName.test(name))
    return "this line sets a variable or runs something that isn't a plain command";

  if (asksAbout(name, args) !== undefined)
    return `Upkeep doesn't know \`${name}\`, so asking it for help is only allowed as a line's one command`;

  if (publishes(name, args) && !line.mayPush)
    return "a push publishes, and this repository isn't your own, tracked by Upkeep or named by the work";

  if (vetted.has(name) && line.place === undefined)
    return `\`${name}\` runs here from a folder that's no project, such as your home folder`;

  if (vetted.has(name) || readers.has(name)) {
    const said = /^[a-z][a-z-]*$/.test(sub ?? "") ? `${name} ${sub}` : name;

    if (runsFolder.has(name) && !line.trusted)
      return `\`${said}\` runs what that folder holds, and it's neither the agent's own nor a repository Upkeep tracks`;

    return vetted.has(name)
      ? `\`${said}\` as written here isn't one of the everyday commands an answer can name`
      : `\`${said}\` as written here does more than read or render`;
  }

  return guarded.has(name) && !neverNamed(name)
    ? `\`${name}\` is told to run, write or delete something here`
    : `\`${name}\` can run or change more than its name says`;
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

  if (request.input === undefined) return unclear;

  if (postsWords.test(tool)) return "it posts words as you";

  if (runsServices.test(tool)) return "it starts or stops a service";

  return (
    (placed.has(tool) ? tooFar(tool, request) : undefined) ??
    "it isn't on the short list of tools that an answer for a while covers"
  );
};
