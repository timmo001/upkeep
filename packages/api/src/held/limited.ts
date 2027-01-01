/**
 * What an answer that ends with its agent or its work may cover: every call of
 * a program, a tool or a folder, whatever it's given. Each later request is
 * read afresh by the same rules, and it says no when it can't tell.
 */
import {
  coversScript,
  isShell,
  type KindRequest,
  lastingFolder,
  mayLast,
  mcpScriptTool,
  plainCommands,
} from "./kinds.ts";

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

const programOf = (command: ReadonlyArray<string>) => {
  const [name, ...args] = inside(command) ?? [];

  // Harmless beside others, so `named` with the programs they're beside
  if (name === "cd" || name === "echo") return `shell ${name}`;

  if (name === undefined || neverNamed(name)) return undefined;

  return guarded.get(name)?.(args) === false ? undefined : `shell ${name}`;
};

/** A shell line's programs; nothing unless every command is a plain one. */
const programsOf = (request: KindRequest) => {
  if (request.command === undefined) return undefined;

  const commands = plainCommands(request.command);
  const asked = request.resources.map(plainCommands);

  if (commands === undefined || asked.some((each) => each === undefined))
    return undefined;

  const written = new Set(commands.map((each) => JSON.stringify(each)));

  if (
    asked
      .flatMap((each) => each ?? [])
      .some((each) => !written.has(JSON.stringify(each)))
  )
    return undefined;

  return commands.map(programOf);
};

/** A Code Mode or MCP tool's action, without what it acts on. */
const toolAction = /^([a-z0-9-]+)\.(write|bot) ([a-z0-9_]+)(?= |$)/;

/**
 * Tools no such answer covers, past those a script's answer can't: ones that
 * press and type in the user's apps, act on a home or a machine, or remove,
 * stop, publish or hand out access.
 */
const neverTool =
  /^(?:browse|automation|jobs|hyprctl|ha-bridge|home-assistant|spook|system-bridge|opencode|systemd|pitchfork|omarchy|upkeep)[._]|(?:delete|remove|uninstall|clear|discard|drop|reset|restore|clean|prune|close|kill|stop|restart|merge|push|publish|release|secret|variable|transfer|archive|visibility|rename|move|edit|update|write|set|create|fork|import|copy|upload|run|exec|eval|dispatch|api|graphql|action|command|send|post)/;

const toolOf = (request: KindRequest) => {
  const [action, namespace, access, name] =
    toolAction.exec(request.action) ?? [];

  const tool =
    namespace === undefined
      ? mcpScriptTool(request.action)
      : `${namespace}.${name}`;

  if (
    tool === undefined ||
    // With no input there's no telling what it does
    request.input === undefined ||
    neverTool.test(tool) ||
    !coversScript({ ...request, tool })
  )
    return undefined;

  return `tool ${access === undefined ? request.action : action}`;
};

/**
 * Every part of a request as what an answer for an agent or a piece of work
 * covers: `shell ffmpeg`, `tool git.write fetch` or a folder's kind. Nothing
 * when any one part has none.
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
