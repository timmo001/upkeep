/**
 * What counts as the same kind of permission request. Two answers, as they are
 * wanted for different things: `countedKind` only counts and names, so it is
 * forgiving, and `lastingKinds` says what a saved answer may cover, so it says
 * nothing whenever it isn't sure. Neither reads what OpenCode would save.
 */
import { Option, Predicate, Schema } from "effect";

import type { TheirReason } from "./Schema.ts";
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
  /** A tool call's whole input: to a tool what the text is to the shell. */
  readonly input?: Schema.Json | undefined;
  /** The session's folder. */
  readonly directory?: string | undefined;
  /**
   * Where the command or tool call acts: its own folder, else the session's. A
   * tool that works in a folder has no lasting kind without it.
   */
  readonly workdir?: string | undefined;
  /** The session's GitHub repository. */
  readonly repository?: string | undefined;
  /** The one repository a push to `origin` from `workdir` can go to. */
  readonly pushRepository?: string | undefined;
  /** `workdir` is in a repository Upkeep tracks; only the server says so. */
  readonly tracked?: boolean | undefined;
  /** `workdir` pushes to the user's own repository, no fork; server's alone. */
  readonly originOwn?: boolean | undefined;
  /** The repository `gh.run_cancel` acts on is the user's own; server's alone. */
  readonly repoOwn?: boolean | undefined;
  /**
   * What OpenCode's "always" would save. Empty says nothing may be, as a tool
   * that always asks does; unset says nothing either way.
   */
  readonly save?: ReadonlyArray<string> | undefined;
  /** It's the user's alone: on their list (`metadata.required`), or the server said so. */
  readonly required?: boolean | undefined;
}

/** A command's action, under every name it comes. */
export const isShell = (action: string) =>
  action === "shell" || action === "bash" || action === "shell.listed";

/**
 * Code Mode's tools that run whatever they're given, a tool, a command line,
 * code, a request, keys, or what's written to be run later, so "the same tool"
 * would mean anything at all.
 */
const runsAnything =
  /^(?:(?:aube|bun|mise|npm|pnpm|yarn)\.(?:run|exec)|bun\.test|mise\.trust|jobs\.start|automation\.(?:create|update)|browse\.(?:eval|webmcp)|gh\.(?:api|graphql|workflow_dispatch)|system-bridge\.(?:run_command|run_service_action|add_command|update_command|open|keyboard_text|keyboard_keypress|hyprland_(?:eval|exec|dispatch|dispatch_raw))|dot\.services_(?:act|start)|pitchfork\.(?:start|restart)|opencode\.session\.(?:create|prompt)|upkeep_(?:sessions_start|sessions_wake|runs_queue|automations_tryIt)|home-assistant\.(?:automation__(?:create|update)_automation|script__(?:create|update)_script|config__configure_flow)|spook\.spook__(?:fix_ghost|save_config|save_blueprint|create_helper|update_helper|add_resource|app_install|app_set_options|app_set_settings))$/;

/** Code Mode's deletes and restores that can't be got back. */
const cannotUndo =
  /^(?:gh\.(?:repo|release)_delete|files\.delete|kestrel\.(?:backup_restore|config_copy)|triage\.delete_issue(?:_events)?|home-assistant\.(?:[a-z]+__delete_\w+|config__remove_entity|recorder__clear_statistics)|spook\.spook__(?:(?:delete|remove)_\w+|clear_statistics|mqtt_clear_retained|app_uninstall|take_control))$/;

/**
 * Whether an answer for the rest of a script may cover a call of `tool`, from
 * the whole request: when it can't tell, it says no.
 */
export const coversScript = (
  request: KindRequest & { readonly tool: string },
) =>
  !isShell(request.action) &&
  !isShell(request.tool) &&
  !runsAnything.test(request.tool) &&
  !cannotUndo.test(request.tool) &&
  mayLast(request);

/** A Code Mode request: its namespace, its tool and what the tool acts on. */
const toolAction = /^([a-z0-9-]+)\.(write|bot) ([a-z0-9_]+)(?: (.*))?$/s;

/** An MCP tool: its server, then a name with `__` in it. */
const mcpAction = /^([a-z0-9-]+)_([a-z0-9_]*?__[a-z0-9_]+)$/;

/** The tool an MCP request is for, as a script writes it. */
export const mcpScriptTool = (action: string) => {
  const [, server, name] = mcpAction.exec(action) ?? [];

  return server === undefined ? undefined : `${server}.${name}`;
};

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

/** An interpreter's name, nothing when it isn't one, or null for a script. */
const interpreterName = (
  program: string,
  args: ReadonlyArray<string>,
  command: Command,
) => {
  const script = /^(?:sh|bash|zsh|dash|python)$/.test(program);

  if (!script && !/^(?:node|deno|bun)$/.test(program)) return undefined;

  const inline = script ? /^-[a-z]*c$/ : /^(?:-e|--eval|-p|--print)$/;

  if (args.some((word) => inline.test(word))) return null;

  // `bun` has subcommands of its own
  if (program === "bun") return undefined;

  if (program === "python" && args[0] === "-m")
    return `python -m ${args[1] ?? ""}`.trim();

  return command.heredocs.length > 0 ||
    args.some((word) => word === "-" || !word.startsWith("-"))
    ? null
    : program;
};

const subcommandName = (program: string, args: ReadonlyArray<string>) => {
  const words = args.filter(
    (word, at) =>
      !word.startsWith("-") &&
      globalValued.get(program)?.test(args[at - 1] ?? "") !== true,
  );

  let name = program;

  for (const word of words) {
    // `bun` runs a file it's given, which is a script
    if (program === "bun" && /\/|\.\w+$/.test(word)) return null;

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

  // A script run by its own name
  if (/\.(?:sh|bash|py|js|mjs|cjs|ts|rb|pl)$|^tmp\.|\d{5,}/.test(found))
    return null;

  const program = /^python[\d.]*$/.test(found) ? "python" : found;

  if (program === "mise" && args[0] === "which")
    return { name: "mise which", aside: true };

  if (plumbing.has(program)) return { name: program, aside: true };

  const interpreter = interpreterName(program, args, command);

  const name =
    interpreter === undefined
      ? withSubcommands.has(program)
        ? subcommandName(program, args)
        : program
      : interpreter;

  return name === null ? null : { name, aside: false };
};

/**
 * A line's name, nothing when it holds no command. Null when it runs a script or
 * an inline line, which is a different thing each time.
 */
const countedShell = (texts: ReadonlyArray<string>) => {
  const found = texts.flatMap((text) =>
    commandsOf(text).flatMap((command) => {
      const each = countedCommand(command);

      return each === undefined ? [] : [each];
    }),
  );

  const commands = found.flatMap((each) => each ?? []);

  if (commands.length < found.length) return null;

  const main = commands.filter((each) => !each.aside);

  const names = unique(
    (main.length > 0 ? main : commands).map((each) => each.name),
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

  if (isShell(action)) {
    const written = command === undefined ? undefined : countedShell([command]);

    return (
      (written === undefined ? countedShell(resources) : written) ?? undefined
    );
  }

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
//
// Words, not phrases: a command, a task's name, a unit, a URL and a tool's
// input are each split at everything that isn't a letter or a digit, so it
// doesn't matter how they're spelled out. It may say no to something harmless,
// which only means being asked again.

const wordsIn = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

const wordSet = (words: string) => new Set(words.split(" "));

/** Words for the machine's power, whichever machine. */
const powerWords = wordSet("poweroff reboot halt shutdown kexec");

const hasPowerWord = (words: ReadonlyArray<string>) =>
  words.some(
    (word, at) =>
      powerWords.has(word) ||
      (/^(?:tel)?init$/.test(word) && /^[06]$/.test(words[at + 1] ?? "")),
  );

/** Words for what stops something, or changes it under itself. */
const stopWords = wordSet(
  "stop stopped stopping restart down kill pkill killall reload disable " +
    "remove delete rm uninstall purge destroy pause mask update upgrade " +
    "restore rebuild recreate redeploy deploy teardown",
);

const hasStopWord = (words: ReadonlyArray<string>) =>
  words.some((word) => stopWords.has(word) || powerWords.has(word));

/** What Home Assistant, its host and its supervisor are called. */
const homeAssistantWords = wordSet(
  "ha hass hassio haos homeassistant supervisor spook",
);

const namesHomeAssistant = (text: string) =>
  wordsIn(text).some(
    (word, at, words) =>
      homeAssistantWords.has(word) ||
      (word === "home" && words[at + 1] === "assistant"),
  );

// A repository or folder is judged by its whole name, not by its words: a card
// or a tool with `ha` in its name is neither Home Assistant's config nor its code
const homeAssistantName =
  /^(?:\.?home[-_]?assistant|(?:ha|hass|home[-_]?assistant)[-_](?:core|config|configuration|dev|workspace|supervisor|operating[-_]system))$/i;

/** What's under a `home-assistant` folder that's its own, as the folder may only hold checkouts. */
const ownCheckouts = /^(?:core|supervisor|operating-system|workspace-config)$/;

const isHomeAssistantRepository = (repository: string) => {
  const [owner = "", name = ""] = repository.split("/").slice(-2);

  return (
    owner.toLowerCase() === "home-assistant" || homeAssistantName.test(name)
  );
};

const isHomeAssistantFolder = (folder: string) =>
  // Where Home Assistant keeps its config on its own machine
  /^\/(?:config|homeassistant)(?:\/|$)/.test(folder) ||
  folder
    .split("/")
    .filter((part) => part !== "")
    .some(
      (part, at, parts) =>
        homeAssistantName.test(part) &&
        (part !== "home-assistant" ||
          at === parts.length - 1 ||
          ownCheckouts.test(parts[at + 1] ?? "")),
    );

/** Where each `cd` of a line ends up, from the folder the line starts in. */
const goesTo = (text: string, from: string) => {
  let at = from;

  return [...text.matchAll(/(?<![\w-])(?:cd|pushd) +([^\s;&|]+)/g)].map(
    ([, target = ""]) => {
      const parts: Array<string> = [];

      for (const part of (/^[~/]/.test(target)
        ? target
        : `${at}/${target}`
      ).split("/"))
        if (part === "..") parts.pop();
        else if (part !== "" && part !== ".") parts.push(part);

      at = `/${parts.join("/")}`;

      return at;
    },
  );
};

/**
 * What stops Home Assistant without saying so: an action run by name, a verb
 * that isn't written out, or an install.
 */
const unsaidByName =
  /call_?(?:action|service)|fire_event|agent call|(?<![a-z])install/i;

const unsaid = (text: string) => unsaidByName.test(text) || text.includes("$");

/** Home Assistant's actions over its REST API. */
const restApi = /api\/services\/(?:homeassistant|hassio|update|backup|\S*\$)/;

const remote = /(?<![\w-])(?:ssh|mosh)(?![\w-])/;

/** The text as a shell would join it: carried lines and quoting taken off. */
const unquoted = (text: string) =>
  text.replace(/\\\r?\n|\$\{IFS\}|\$IFS/g, " ").replace(/["'\\]/g, "");

/** What runs a task or a script by name, with or without `run`. */
const runners = wordSet("mise bun npm pnpm yarn aube make just");

/** Those given several targets at once. */
const manyTargets = wordSet("make just");

/** A runner's own commands for tools and packages, which run no task. */
const managing = wordSet(
  "add install uninstall unuse use upgrade up update remove rm un prune",
);

/** The words naming each task or script a text runs. */
const tasksIn = (text: string) =>
  text.split(/[;&|()`\n]/).flatMap((segment) => {
    const tokens = segment.trim().split(/\s+/);

    return tokens.flatMap((token, at) => {
      const runner =
        token
          .split("/")
          .at(-1)
          ?.replace(/\.write$/, "") ?? "";

      if (!runners.has(runner)) return [];

      // A flag or a folder names no task
      const args = tokens
        .slice(at + 1)
        .filter((arg) => !arg.startsWith("-") && !arg.includes("/"));

      const run = args.findIndex((arg) => /^(?:run|run-script|r)$/.test(arg));

      if (run < 0 && !manyTargets.has(runner) && managing.has(args[0] ?? ""))
        return [];

      const named =
        run >= 0
          ? args.slice(run + 1)
          : args.slice(0, manyTargets.has(runner) ? args.length : 1);

      return named.flatMap(wordsIn);
    });
  });

/** An MCP tool's name that stops, installs or restores, or runs what's given: for Home Assistant's, also one that updates, restarts, removes or disables Core, the OS, the supervisor, an app or an integration. */
const mcpBringsDown =
  /^(?:hassio|update|backup|supervisor|host)__|restart|reload|stop|reboot|shutdown|restore|rebuild|install|fix_flow|(?:set|delete|remove|disable)_config_entr|call_|trigger|execute|run|fire/i;

/** Home Assistant's own MCP servers, whose tools are judged by what they do: an entity's or a label's settings take any words. */
const homeAssistantServers = /^(?:home-assistant|homeassistant|ha)$/;

/** Home Assistant's servers and the bridge to it. */
const homeAssistantBridges =
  /^(?:home-assistant|homeassistant|ha|ha-bridge|hass)$/;

/** One of their tools under a name without `__`: its server, then the tool. */
const homeAssistantTool =
  /^(home-assistant|homeassistant|ha|ha-bridge|hass)_([A-Za-z0-9_]+)$/;

/** What a tool's input asks of Home Assistant that takes it down, whatever the tool is called. */
const stopsHomeAssistant =
  /(?:homeassistant|hassio)\.(?:restart|stop|host_(?:reboot|shutdown)|(?:addon|app)_(?:stop|restart|update))|domain (?:homeassistant|hassio) service (?:restart|stop|host_)|update\.install|backup\.restore/i;

/** What runs whatever it was set up to run: a script, an automation, a shell command or an event. */
const runsOnHomeAssistant =
  /api\/services\/(?:script|automation|shell_command|python_script|rest_command)\/|(?<![\w-])ha-bridge +(?:--?[\w-]+(?:[= ][^\s;&|-]\S*)? +)*(?:script|automation|shell_command|python_script|rest_command|event +fire)(?![\w-])(?![^\n;&|]*(?:--help| -h(?![\w-])))(?! +(?:get|list|show|search))/;

/** Actions that can't bring anything down. A switch can be a plug something needs, so none of those. */
const harmlessAction =
  /^(?:light\.(?:turn_on|turn_off|toggle)|media_player\.(?:media_(?:play|pause|play_pause|stop|next_track|previous_track)|volume_(?:set|up|down|mute))|notify\.(?:mobile_app_\w+|persistent_notification)|persistent_notification\.(?:create|dismiss)|tts\.speak|assist_satellite\.announce)$/;

/** Input that's something to say, not something to run. */
const sayings = new Set(["message", "title", "body"]);

/** A call's input by name; nothing when it isn't an object. */
const InputFields = Schema.Record(Schema.String, Schema.Json);

const isFields = Schema.is(InputFields);

export const fieldsOf = (input: Schema.Json | undefined) =>
  isFields(input) ? input : undefined;

/** A call's input as words, each value after its name. */
const spoken = (value: Schema.Json): string => {
  if (Predicate.isString(value)) return value;

  if (Array.isArray(value)) return value.map(spoken).join(" ");

  const fields = fieldsOf(value);

  return fields === undefined
    ? JSON.stringify(value)
    : Object.entries(fields)
        .map(([name, each]) => `${name} ${spoken(each)}`)
        .join(" ");
};

/** What moves a push's command somewhere else than the folder that was read. */
const movesPush = /(?<!\S)-C(?!\S)|--git-dir|--work-tree|(?<![\w-])GIT_\w+=/;

/**
 * Whether it sends commits somewhere its label may not say: what was read of
 * `origin` isn't the repository it's about, or wasn't read where it runs.
 */
const pushesElsewhere = (request: KindRequest) => {
  const { action, repository, pushRepository } = request;
  const [, namespace, , tool] = toolAction.exec(action) ?? [];
  const name = `${namespace}.${tool}`;
  const fields = fieldsOf(request.input);

  const text =
    namespace === undefined
      ? unquoted([request.command ?? "", ...request.resources].join("\n"))
      : "";

  const sends =
    namespace === undefined
      ? isShell(action) && /(?<![\w./-])(?:--)?push(?![\w./-])/.test(text)
      : pushes.test(name) ||
        (name === "dot.git_commit" && !nothing(fields?.["push"] ?? false));

  if (!sends) return false;

  const named = namedRepository(request) ?? repository;

  if (pushRepository === undefined || pushRepository !== repository)
    return true;

  if (named !== pushRepository || movesPush.test(text)) return true;

  const at = [request.directory, request.workdir].map((folder) =>
    folder?.replace(/(?<=.)\/+$/, ""),
  );

  return [...text.matchAll(/(?<![\w-])(?:cd|pushd) +([^\s;&|]+)/g)].some(
    ([, folder = ""]) => !at.includes(folder.replace(/(?<=.)\/+$/, "")),
  );
};

/** A tool that runs a task or script by name, as a runner's command. */
const runTool = (
  namespace: string | undefined,
  tool: string | undefined,
  rest: string,
  input: Schema.Json | undefined,
) => {
  if (tool !== "run" || namespace === undefined) return "";

  const fields = fieldsOf(input);

  return `${namespace} run ${rest} ${spoken(fields?.["tasks"] ?? "")} ${spoken(fields?.["script"] ?? "")}`;
};

/**
 * A command without what only says something: a git command the list knows,
 * which stops nothing whatever its words, and the title and body `gh` is given
 * to write. Only a plain command is cut: anything else is read whole.
 */
const withoutSayings = (text: string, project: string) => {
  const commands = plainCommands(text);

  if (commands === undefined) return text;

  return commands
    .flatMap((words) => {
      const [program, first = "", second = ""] = words;

      if (
        (program === "git" || (program === "dot" && first === "git")) &&
        lastingCommand(words, { project, cwd: project }) !== undefined
      )
        return [];

      const writes =
        program === "gh" &&
        /^(?:pr|issue|release)$/.test(first) &&
        /^(?:create|edit|comment|review|merge|close)$/.test(second);

      if (!writes) return [words.join(" ")];

      return [
        words
          .filter(
            (word, at) =>
              !/^(?:-t|-b|-m|--title|--body|--message)$/.test(
                words[at - 1] ?? "",
              ) && !/^--(?:title|body|message)=/.test(word),
          )
          .join(" "),
      ];
    })
    .join("\n");
};

/**
 * Whether a command or a tool might turn a machine off, stop something of Home
 * Assistant's, or run a task named for stopping something. It reads the text
 * with the quoting taken off, so what's inside a wrapper or a string is read too.
 * `excused` counts a shell's `$` only where it hides something.
 */
const bringsDown = (request: KindRequest, excused: boolean) => {
  const { action, resources, input, directory, workdir, repository } = request;
  const [, namespace, , tool, rest = ""] = toolAction.exec(action) ?? [];
  const fields = fieldsOf(input);

  const given =
    fields === undefined
      ? (input ?? "")
      : Object.fromEntries(
          Object.entries(fields).filter(([name]) => !sayings.has(name)),
        );

  const texts =
    namespace === undefined
      ? [request.command ?? "", ...resources].map((raw) => ({
          raw,
          text: withoutSayings(raw, directory ?? ""),
        }))
      : [
          {
            raw: undefined,
            text: `${action}\n${resources.join("\n")}\n${spoken(given)}`,
          },
        ];

  const folders = [directory, workdir].flatMap((folder) =>
    folder?.startsWith("/") && folder.length > 1 ? folder : [],
  );

  const there =
    folders.some(isHomeAssistantFolder) ||
    (repository !== undefined && isHomeAssistantRepository(repository));

  return (
    tasksIn(runTool(namespace, tool, rest, input)).some((word) =>
      stopWords.has(word),
    ) ||
    texts.some(({ raw, text }) => {
      const flat = unquoted(text);

      // Where a command goes does nothing by itself, whatever it's called
      let said = flat.replace(/(?<![\w-])cd [^\s;&|]+/g, "cd");

      for (const folder of folders)
        said = said.replace(
          new RegExp(`(?<![\\w./])${RegExp.escape(folder)}(?![\\w-])`, "g"),
          ".",
        );

      const words = wordsIn(said);

      const ours =
        there ||
        goesTo(flat, workdir ?? directory ?? "").some(isHomeAssistantFolder) ||
        namesHomeAssistant(said);

      const stops =
        hasStopWord(words) ||
        (excused && raw !== undefined
          ? unsaidByName.test(said) ||
            hides(raw) ||
            (unexcused(raw) && unsaid(said))
          : unsaid(said));

      return (
        hasPowerWord(words) ||
        restApi.test(flat) ||
        (namespace === undefined && runsOnHomeAssistant.test(said)) ||
        (remote.test(flat) && (ours || stops)) ||
        (ours && stops) ||
        tasksIn(said).some((word) => stopWords.has(word))
      );
    })
  );
};

/** An MCP tool's server and name. */
const serverTool = (action: string) => {
  const [, server, tool = ""] =
    mcpAction.exec(action) ?? homeAssistantTool.exec(action) ?? [];

  return { server, tool };
};

// A plain reload
//
// Home Assistant reading one integration, or one domain's YAML, again. None of
// Core's own reloads takes it down. Only the forms here are let through: a tool
// call that asks for that and nothing else, or a shell line that's one whole, as
// written. Any other line is judged as if reloads weren't known here.

/** Core's domains with a `reload` of their own. */
const reloadDomains =
  "(?:automation|bayesian|command_line|conversation|derivative|filter|" +
  "generic_thermostat|google_assistant|group|history_stats|homekit|" +
  "input_(?:boolean|button|datetime|number|select|text)|intent_script|knx|" +
  "min_max|modbus|mqtt|person|python_script|rest|rest_command|scene|schedule|" +
  "script|shell_command|statistics|template|timer|trend|universal|zone)";

/** The reloads that take no target, each as its domain, then its service. */
const ownReloads = [
  [reloadDomains, "reload"],
  ["homeassistant", "reload_(?:core_config|custom_templates)"],
  ["frontend", "reload_themes"],
  ["lovelace", "reload_resources"],
] as const;

const ownReload = new RegExp(
  `^(?:${ownReloads.map((each) => each.join("\\.")).join("|")})$`,
);

/** What names one integration to reload. A group is any number of them. */
const oneTarget = /^(?!(?:all|none)$|group\.|hassio)\w[\w.:-]*$/i;

const isOneTarget = (value: Schema.Json | undefined) =>
  Predicate.isString(value) && oneTarget.test(value);

/** Whether `call_action`'s input is one reload, and says nothing else. */
const callsReload = (fields: Readonly<Record<string, Schema.Json>>) => {
  const { action, target, data, return_response: returns, ...more } = fields;
  const aimed = fieldsOf(target ?? {});
  const given = fieldsOf(data ?? {});

  if (
    !Predicate.isString(action) ||
    aimed === undefined ||
    given === undefined ||
    !(returns === undefined || Predicate.isBoolean(returns)) ||
    Object.keys(more).length > 0
  )
    return false;

  const named = [...Object.entries(aimed), ...Object.entries(given)];

  if (action !== "homeassistant.reload_config_entry")
    return named.length === 0 && ownReload.test(action);

  const [[name, value] = [], ...others] = named;

  return (
    (name === "entry_id" || name === "entity_id") &&
    others.length === 0 &&
    isOneTarget(value)
  );
};

/**
 * Whether a tool only reloads: Home Assistant's tool for one entry, or a
 * `call_action` of a reload whose action and resources name nothing else.
 */
const reloadsOnly = ({ action, resources, input }: KindRequest) => {
  const { server, tool } = serverTool(action);
  const [, namespace, access, named = ""] = toolAction.exec(action) ?? [];
  const from = server ?? (access === "write" ? namespace : undefined);
  const name = server === undefined ? named : tool;

  if (from === undefined || !homeAssistantBridges.test(from)) return false;

  const fields = fieldsOf(input);
  let called: Schema.Json | undefined;

  if (name === "config__reload_config_entry") {
    if (
      !homeAssistantServers.test(from) ||
      fields === undefined ||
      Object.keys(fields).join() !== "entry_id" ||
      !isOneTarget(fields["entry_id"])
    )
      return false;

    called = fields["entry_id"];
  } else if (
    /(?:^|__)call_action$/.test(name) &&
    fields !== undefined &&
    callsReload(fields)
  )
    called = fields["action"];
  else return false;

  const says = [
    name,
    ...(Predicate.isString(called) ? [`${name} ${called}`] : []),
  ].flatMap((each) => [`${from}_${each}`, `${from}.write ${each}`]);

  return [action, ...resources].every(
    (each) => each === "*" || says.includes(each),
  );
};

// A shell line is read whole, as written: only the bridge's own reload, whatever
// isn't here making it an ordinary line to judge. A reload over REST needs a
// token, and where that's sent can't be told from the line.

/** The redirects that may end it, which write nothing. */
const quietEnd = /(?: +(?:2>&1|[12]?> *\/dev\/null))+$/;

const bridgeReload = new RegExp(
  `^ha-bridge +(?:${reloadDomains} +reload|frontend +reload-themes|lovelace +reload-resources|` +
    "homeassistant +reload-(?:core-config|custom-templates|config-entry +(?<entry>[\\w.:-]+)))$",
);

/** Whether the whole of a line is one plain reload. */
const isReloadCommand = (command: string) => {
  const found = bridgeReload.exec(command.replace(quietEnd, ""));
  const entry = found?.groups?.["entry"];

  return found !== null && (entry === undefined || oneTarget.test(entry));
};

/**
 * Whether a request is a shell line that's one plain reload. OpenCode sends
 * such a line as one resource, as written: any other shape isn't one.
 */
const reloadLine = ({ action, command, resources }: KindRequest) =>
  isShell(action) &&
  command !== undefined &&
  resources.length === 1 &&
  resources[0] === command &&
  isReloadCommand(command);

/** Whether a request might bring Home Assistant or a machine down. */
const mayBringDown = (request: KindRequest, excused = false) => {
  const { action, input } = request;
  const { server, tool } = serverTool(action);

  if (reloadsOnly(request)) return false;

  if (server !== undefined) {
    const said = `${tool} ${spoken(input ?? "")}`;

    if (homeAssistantServers.test(server))
      return mcpBringsDown.test(tool) || stopsHomeAssistant.test(said);

    return (
      hasPowerWord(wordsIn(said)) ||
      (namesHomeAssistant(server) &&
        (mcpBringsDown.test(tool) || hasStopWord(wordsIn(said))))
    );
  }

  const namespace = toolAction.exec(action)?.[1];

  if (!isShell(action) && namespace === undefined) {
    // An MCP tool's name without `__`: all that shows is whether it says power
    if (!action.includes("_") || action === "external_directory") return false;

    const fields = fieldsOf(input) ?? {};

    return hasPowerWord(
      wordsIn(
        `${action} ${spoken(
          Object.fromEntries(
            Object.entries(fields).filter(([name]) => !sayings.has(name)),
          ),
        )}`,
      ),
    );
  }

  // A repository is no machine
  if (namespace === "gh" || namespace === "git") return false;

  return bringsDown(request, excused);
};

/**
 * Whether the input plainly names something that can't bring Home Assistant
 * down: one of the harmless actions, or a tool of its server that only reads.
 */
const plainlyHarmless = ({ action, input }: KindRequest) => {
  const { server, tool } = serverTool(action);
  const [, namespace, , named = ""] = toolAction.exec(action) ?? [];
  const from = server ?? namespace;

  if (from === undefined || !homeAssistantBridges.test(from)) return false;

  const name = server === undefined ? named : tool;

  if (server !== undefined && /^(?:[a-z]+__)?(?:get|list|search)_/.test(name))
    return !stopsHomeAssistant.test(spoken(input ?? ""));

  const fields = fieldsOf(input);
  const called = fields?.["action"];

  return (
    /(?:^|__)call_action$/.test(name) &&
    Predicate.isString(called) &&
    harmlessAction.test(called) &&
    Object.keys(fields ?? {}).every((key) =>
      /^(?:action|target|data|return_response)$/.test(key),
    )
  );
};

// Home Assistant in the shell, and in what's saved there

/** The bridge's command where a line may run it, bare, from a `bin` folder or `./`, and what follows it. */
const bridgeRuns =
  /(?:(?<![\w./~-])|(?<=\/bin\/)|(?<=(?<!\S)\.\/))ha-bridge(?![\w./:-])([^;&|()\n<>`]*)/g;

const bridgeDomains = new Map([
  ["l", "light"],
  ["mp", "media_player"],
  ["as", "assist_satellite"],
  ["pn", "persistent_notification"],
]);

/** Whether `ha-bridge` with these words only reads, organises or does something harmless. */
const bridgeHarmless = (args: string, line: string) => {
  const words = args
    .replace(/(?<!\S)#.*/, "")
    .replace(/(?<!\S)--(?:socket|log-level|completions)[ =]\S+/g, "")
    .split(/[\s,[\]{}]+/)
    .filter((word) => word !== "");

  if (words.includes("--help") || words.includes("-h")) return true;

  const named = words.findIndex((word) => !word.startsWith("-"));

  // An option it doesn't know before its first word may take that word as a value
  if (
    words
      .slice(0, named < 0 ? words.length : named)
      .some((word) => !/^(?:--version|-v)$/.test(word))
  )
    return false;

  const [first = "", second = ""] = words.filter(
    (word) => !word.startsWith("-"),
  );

  // Alone it prints its help, unless what it's to do is piped in
  if (first === "") return !/(?<![\w-])(?:xargs|parallel)(?![\w-])/.test(line);

  if (
    /^(?:get|g|watch|w|search|history|logbook|logs|log|registry|help)$/.test(
      first,
    )
  )
    return true;

  if (/^(?:label|category)$/.test(first))
    return /^(?:list|ls|create|update|delete|add|remove|set|clear)$/.test(
      second,
    );

  if (/^(?:device|entity)$/.test(first))
    return /^(?:set|clear)-area$/.test(second);

  return (
    /^(?:get|list|ls|search)$|^(?:get|list)_/.test(second) ||
    (first === "template" && second === "render") ||
    harmlessAction.test(
      `${bridgeDomains.get(first) ?? first}.${second.replaceAll("-", "_")}`,
    )
  );
};

/** A REST address that runs an action, fires an event or saves an automation. */
const restRuns =
  /api\/(?:services\/([\w%${}-]+)\/([\w%${}-]+)|events\/|config\/[\w-]+\/config\/)/g;

/** What has `curl` or `wget` send rather than read. */
const sendsRest =
  /(?<!\S)(?:-[a-zA-Z]*[dFTX]|--data|--json|--form|--request|--post|--method|--upload-file|--body)/;

/** Whether a line asks Home Assistant for anything but what's plainly harmless. */
const asksHomeAssistant = (text: string) => {
  const commands = readWhole(text);

  const line =
    commands === undefined
      ? flattened(text)
      : commands
          .flatMap((words) =>
            programOf(words[0] ?? "") === "gh" ? [] : [words.join(" ")],
          )
          .join("\n");

  return (
    [...line.matchAll(bridgeRuns)].some(
      ([, args = ""]) => !bridgeHarmless(args, line),
    ) ||
    [...line.matchAll(restRuns)].some(([, domain, service]) =>
      domain === undefined
        ? sendsRest.test(line)
        : !harmlessAction.test(`${domain}.${service}`),
    )
  );
};

/** A Home Assistant tool that creates or changes an automation or a script. */
const savingTool =
  /^(?!(?:[a-z]+__)?(?:get|list|search|validate|delete|remove)_)(?=.*(?:create|update|set|save|edit|write|add|import|upsert))(?=.*(?:automation|script|entity_config|blueprint))/;

const savesConfig = ({ action }: KindRequest) => {
  const { server, tool } = serverTool(action);
  const [, namespace, , named = ""] = toolAction.exec(action) ?? [];
  const from = server ?? namespace;

  return (
    from !== undefined &&
    homeAssistantBridges.test(from) &&
    savingTool.test(server === undefined ? named : tool)
  );
};

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json),
);

/** What a step may say beside what it does. */
const stepNotes = wordSet("alias enabled continue_on_error note");

/** Keys that have a step do something. */
const doing =
  /^(?:action|service|service_template|event|scene|device_id|type|choose|default|if|then|else|repeat|parallel|sequence)$/;

const harmlessSteps = (steps: Schema.Json | undefined): boolean =>
  steps === undefined ||
  (Array.isArray(steps) ? steps.every(harmlessStep) : harmlessStep(steps));

/** Whether a step of an automation or a script only waits, checks or does something harmless. */
const harmlessStep = (step: Schema.Json): boolean => {
  const fields = fieldsOf(step);

  if (fields === undefined) return false;

  const keys = Object.keys(fields).filter((key) => !stepNotes.has(key));

  const only = (allowed: string) => {
    const known = wordSet(allowed);

    return keys.every((key) => known.has(key));
  };

  // Which of the two would run can't be told
  if ("action" in fields && "service" in fields) return false;

  const called = fields["action"] ?? fields["service"];

  if (called !== undefined)
    return (
      Predicate.isString(called) &&
      harmlessAction.test(called) &&
      only(
        "action service data data_template target entity_id metadata response_variable",
      )
    );

  // A condition names devices and types too, and does nothing
  if ("condition" in fields)
    return keys.every(
      (key) => key === "device_id" || key === "type" || !doing.test(key),
    );

  if ("device_id" in fields)
    return (
      harmlessAction.test(
        `${spoken(fields["domain"] ?? "")}.${spoken(fields["type"] ?? "")}`,
      ) &&
      keys.every((key) => /^(?:device_id|type)$/.test(key) || !doing.test(key))
    );

  if ("choose" in fields) {
    const { choose = [] } = fields;

    return (
      only("choose default") &&
      (Array.isArray(choose) ? choose : [choose]).every((option) => {
        const {
          conditions: _,
          alias: _alias,
          sequence,
          ...rest
        } = fieldsOf(option) ?? {};

        return (
          sequence !== undefined &&
          Object.keys(rest).length === 0 &&
          harmlessSteps(sequence)
        );
      }) &&
      harmlessSteps(fields["default"])
    );
  }

  if ("if" in fields)
    return (
      only("if then else") &&
      harmlessSteps(fields["then"]) &&
      harmlessSteps(fields["else"])
    );

  if ("repeat" in fields) {
    const { sequence } = fieldsOf(fields["repeat"]) ?? {};

    return only("repeat") && sequence !== undefined && harmlessSteps(sequence);
  }

  if ("parallel" in fields)
    return only("parallel") && harmlessSteps(fields["parallel"]);

  if ("sequence" in fields)
    return only("sequence") && harmlessSteps(fields["sequence"]);

  return (
    keys.length > 0 &&
    only(
      "delay wait_template wait_for_trigger timeout continue_on_timeout variables stop error response_variable set_conversation_response and or not",
    )
  );
};

/**
 * Whether the automation or script a call saves can be read and all it does is
 * wait, check or do something harmless. It's given as an object or as text.
 */
const harmlessConfig = ({ input }: KindRequest) => {
  const given = fieldsOf(input)?.["config"] ?? input;

  const fields = fieldsOf(
    Predicate.isString(given)
      ? Option.getOrUndefined(decodeJson(given))
      : given,
  );

  if (fields === undefined || "use_blueprint" in fields) return false;

  const runs = ["actions", "action", "sequence"].filter((key) => key in fields);

  return runs.length > 0 && runs.every((key) => harmlessSteps(fields[key]));
};

/** The bridge's tools that organise Home Assistant, which bring nothing down: deleting a label or a category included. */
const organising = new Map([
  ["create_label", "name icon color description"],
  ["update_label", "label name icon color description"],
  ["delete_label", "label"],
  ["create_category", "scope name icon"],
  ["update_category", "scope category name icon"],
  ["delete_category", "scope category"],
  ["set_category", "entity_id scope category"],
  ["set_device_area", "device_id area"],
  ["set_entity_area", "entity_id area"],
  ["change_labels", "entity_id device_id area_id add remove"],
]);

const organises = ({ action, input }: KindRequest) => {
  const [, namespace, , tool = ""] = toolAction.exec(action) ?? [];
  const takes = namespace === "ha-bridge" ? organising.get(tool) : undefined;

  if (takes === undefined) return false;

  const known = wordSet(takes);

  return Object.keys(fieldsOf(input) ?? {}).every((key) => known.has(key));
};

/** GitHub's tools whose whole job is a comment, a reply or a review. */
const ghPosts =
  /^(?:issue_comment|pr_comment|discussion_comment|comment_edit|pr_review|review_thread_reply)$/;

/** Those that post a comment only when they're given one. */
const ghCloses = /^(?:issue|pr)_(?:close|reopen)$/;

/** A REST path that takes a comment, a reply, a review or a discussion. */
const postingEndpoint =
  /(?:^|\/)(?:comments|replies|reviews|dismissals|discussions)(?:[/?#]|$)/i;

/** GraphQL's address. */
const graphqlAddress = /(?:^|\/)graphql\/?(?:[?#]|$)/i;

/** The only mutations that say nothing in anyone's name. */
const quietMutation =
  /^(?:requestReviews(?:ByLogin)?|(?:un)?resolveReviewThread)$/;

/**
 * Whether a GraphQL document is there, plain, and only reads or does something
 * quiet. One read from elsewhere, or with an escape in it, isn't plain.
 */
const quietDocument = (document: string | undefined) => {
  if (document === undefined || /^\s*[@$]|\\[un]|%/.test(document))
    return false;

  // Without its strings, comments and commas, which name nothing
  const bare = document.replace(
    /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n\r])*"|#[^\n\r]*|,/g,
    " ",
  );

  if (!/\bmutation\b/.test(bare))
    return /^\s*(?:query\b|fragment\b|\{)/.test(bare);

  // Every mutation takes `input`, so that's what names one
  const names = [...bare.matchAll(/(\w+)\s*\(\s*input\s*:/g)];

  return (
    names.length > 0 && names.every(([, name = ""]) => quietMutation.test(name))
  );
};

/** An address's owner and repository name, which may each be a variable. */
const repositoryAddress =
  /^((?:https:\/\/api\.github\.com)?\/?repos\/)(?:\$\w+|\$\{\w+\}|[^/$`]+)\/(?:\$\w+|\$\{\w+\}|[^/$`]+)(?=\/|$)/;

/**
 * Whether a write to this address may post one: `%`, and a variable anywhere
 * but the owner or the repository's name, can't be read.
 */
const mayTakeComment = (address: string) =>
  postingEndpoint.test(address) ||
  /[%$`]/.test(address.replace(repositoryAddress, "$1o/r"));

/** Whether a call to GitHub's API is the user's, from the shell or a tool. */
const apiPosts = (
  addresses: ReadonlyArray<string>,
  writes: boolean,
  document: string | undefined,
) =>
  addresses.some((address) => graphqlAddress.test(address))
    ? !quietDocument(document)
    : writes && addresses.some(mayTakeComment);

/** `gh api`'s flags that take the next word, after its one short switch or alone. */
const ghValued =
  /^(?:-i*[XfFHqtpR]|--(?:method|field|raw-field|header|input|jq|template|hostname|cache|preview|repo))$/;

/** Whether `gh api` with these words is the user's. */
const ghApiPosts = (
  args: ReadonlyArray<string>,
  expanded: ReadonlySet<string>,
) => {
  const methods = args.flatMap((word, at) => {
    const [, joined] =
      /^(?:-[a-zA-Z]*X|--method)=?([A-Za-z]+)$/.exec(word) ?? [];

    if (joined !== undefined) return joined;

    return /^(?:-[a-zA-Z]*X|--method)$/.test(word) ? (args[at + 1] ?? "") : [];
  });

  const sends = args.some((word) =>
    /^(?:-[a-zA-Z]*[fF]|--field|--raw-field|--input)/.test(word),
  );

  const writes =
    methods.length === 0
      ? sends
      : methods.some((method) => !/^(?:GET|HEAD|DELETE)$/i.test(method));

  const documents = args.some((word) => word.startsWith("--input"))
    ? []
    : args.flatMap((word) => {
        const document =
          /^(?:-[a-zA-Z]*[fF]=?|--(?:raw-)?field=)?query=(.*)$/s.exec(
            word,
          )?.[1];

        // What the shell still fills in isn't there to read
        return document === undefined
          ? []
          : [expanded.has(word) ? "" : document];
      });

  return apiPosts(
    args.filter(
      (word, at) => !word.startsWith("-") && !ghValued.test(args[at - 1] ?? ""),
    ),
    writes,
    documents.length === 1 ? documents[0] : undefined,
  );
};

/** `gh`'s own commands: any other word is an alias or an extension, which can run anything. */
const ghGroups =
  /^(?:|pr|issue|discussion|api|repo|run|workflow|release|gist|label|search|status|auth|browse|cache|secret|variable|ruleset|project|codespace|org|ssh-key|gpg-key|attestation|completion|config|help|version|stack)$/;

/** What could be a comment, a reply, a review or a GraphQL mutation, when only the text can be read. */
const couldComment =
  /comment|repl(?:y|ies)|review|dismissal|mutation|query=\s*[@$]|graphql[^\n]*--input|--input[^\n]*graphql|(?<![\w-])(?:close|reopen)(?![\w-])[^\n;&|]*(?<!\S)-[a-zA-Z]*c/i;

/** Whether `gh` with these words posts a comment, a reply or a review. */
const ghWordsPost = (
  args: ReadonlyArray<string>,
  expanded: ReadonlySet<string>,
) => {
  const [group = "", verb = ""] = args.filter(
    (word, at) =>
      !word.startsWith("-") &&
      !/^(?:-R|--repo|--hostname)$/.test(args[at - 1] ?? ""),
  );

  if (group === "api") return ghApiPosts(args, expanded);

  if (!ghGroups.test(group)) return couldComment.test(args.join(" "));

  if (!/^(?:pr|issue|discussion)$/.test(group)) return false;

  if (verb === "comment" || (group === "pr" && verb === "review")) return true;

  return (
    /^(?:close|reopen)$/.test(verb) &&
    args.some((word) => /^(?:-[a-zA-Z]*c|--comment)/.test(word))
  );
};

// `curl` and `wget` to GitHub's API or Home Assistant's web API, which are the
// user's unless they plainly only read

const apiAddress =
  /(?:api|uploads)\.github\.com|github\.com\/api\/|(?::8123|homeassistant[\w.-]*(?::\d+)?)\/api(?![\w-])|\/api\/(?:services|events|states|webhook|intent|conversation|hassio|template|config\/[\w-]+\/config)(?![\w-])/i;

const serviceCall = /\/api\/services\/(\w+)\/(\w+)\/?(?:\?return_response)?$/;

/** Each one's options that only read: alone, or with a value after. */
const readOptions = {
  // `curl`'s others that only read, which no lasting answer is offered for
  fuller: {
    alone:
      /^(?:-[sSfLiIvkgNG46On]+|--(?:silent|show-error|fail|fail-with-body|location|include|head|verbose|insecure|compressed|globoff|no-buffer|no-progress-meter|get|http1\.1|http2|remote-name|netrc|retry-all-errors))$/,
    valued:
      /^(?:-[sSfLiIvkgNG46On]*([HAmuoweXdD])|--(header|user-agent|max-time|user|output|write-out|referer|request|connect-timeout|retry|retry-delay|max-redirs|url|data|data-raw|data-binary|json|data-urlencode|dump-header|oauth2-bearer|etag-compare)(?![\w-]))(=?)(.*)$/s,
  },
  curl: {
    alone:
      /^(?:-[sSfLiIvkgNG46]+|--(?:silent|show-error|fail|fail-with-body|location|include|head|verbose|insecure|compressed|globoff|no-buffer|no-progress-meter|get|http1\.1|http2))$/,
    valued:
      /^(?:-[sSfLiIvkgNG46]*([HAmuoweXd])|--(header|user-agent|max-time|user|output|write-out|referer|request|connect-timeout|retry|retry-delay|max-redirs|url|data|data-raw|data-binary|json)(?![\w-]))(=?)(.*)$/s,
  },
  wget: {
    alone:
      /^(?:-[qSnv46]+|--(?:quiet|no-verbose|server-response|spider|no-check-certificate|content-on-error))$/,
    valued:
      /^(?:-[qSnv46]*([OTtUPo])|--(output-document|header|user-agent|timeout|tries|method|user|password|post-data|body-data)(?![\w-]))(=?)(.*)$/s,
  },
};

const dataOption = /^(?:d|data|data-raw|data-binary|json|post-data|body-data)$/;

/**
 * Whether it's given only options that are known to read, none reading a file.
 * `calls` lets it send too, as a harmless service call does.
 */
const onlyReads = (
  program: "curl" | "wget",
  args: ReadonlyArray<string>,
  calls: boolean,
  excused: boolean,
) => {
  const fuller = excused && program === "curl";
  const { alone, valued } = readOptions[fuller ? "fuller" : program];

  for (let at = 0; at < args.length; at++) {
    const word = args[at] ?? "";

    // A bare variable, substitution or brace could be any option
    if (!word.startsWith("-")) {
      if (/^(?:\{|\$(?!\{?\w+\}?\/))/.test(word)) return false;

      continue;
    }

    if (alone.test(word)) continue;

    const [, short, long, equals, joined] = valued.exec(word) ?? [];
    const name = short ?? long;

    if (name === undefined) return false;

    // After `=` the value is there, even when it's empty
    const value = joined || equals ? (joined ?? "") : (args[++at] ?? "");

    const fits = /^(?:X|request|method)$/.test(name)
      ? (calls ? /^(?:GET|HEAD|POST)$/i : /^(?:GET|HEAD)$/i).test(value)
      : dataOption.test(name)
        ? calls
        : name !== "data-urlencode" && (calls || !value.startsWith("@"));

    if (!fits) return false;
  }

  return true;
};

const fetchAsks = (
  program: "curl" | "wget",
  args: ReadonlyArray<string>,
  excused: boolean,
) => {
  const addresses = args.filter((word) =>
    apiAddress.test(
      word.replace(/%([0-9a-f]{2})/gi, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 16)),
      ),
    ),
  );

  if (addresses.length === 0) return false;

  // A `%` in an address could spell anything, which matters less when it only gets
  if (addresses.some((word) => word.includes("%")))
    return !(excused && onlyReads(program, args, false, excused));

  const calls = addresses.every((word) => {
    const [, domain, service] = serviceCall.exec(word) ?? [];

    return harmlessAction.test(`${domain}.${service}`);
  });

  return !onlyReads(program, args, calls, excused);
};

/** The programs whose own words say whether they're the user's. */
const judged = /^(?:gh|curl|wget|ha-bridge)$/;

/** The line a command is on, and whether what only reads is excused. */
interface Line {
  readonly text: string;
  readonly excused: boolean;
}

/** Whether one of them with these words is. */
const programAsks = (
  program: string,
  args: ReadonlyArray<string>,
  { text, excused }: Line,
  expanded: ReadonlySet<string>,
) => {
  if (program === "gh") return ghWordsPost(args, expanded);

  if (program === "curl" || program === "wget")
    return fetchAsks(program, args, excused);

  return program === "ha-bridge" && !bridgeHarmless(args.join(" "), text);
};

/** A command inside another: `$(…)` or in backticks. */
const substituted = /\$\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)|`([^`]*)`/g;

/** What runs the words after its own, so any of them may be the program run. */
const runsItsWords = /^(?:flock|stdbuf|ionice|taskset|systemd-run|coproc)$/;

/** Whether one command is, or hands on to one that is. */
const wordsAsk = (
  { words, heredocs, expanded }: Command,
  line: Line,
  depth: number,
): boolean => {
  const [first = "", ...args] = unwrap(words);
  const program = programOf(first) ?? "";

  const asks = (text: string, filled = false) =>
    commandAsks(text, line.excused, depth + 1, filled);

  if (judged.test(program)) return programAsks(program, args, line, expanded);

  // Their own options are many, so each word after is tried as the program
  if (runsItsWords.test(program))
    return args.some((word, at) =>
      program === "flock" && /^(?:-[a-zA-Z]*c|--command)$/.test(word)
        ? asks(args[at + 1] ?? "")
        : !runsItsWords.test(programOf(word) ?? "") &&
          wordsAsk({ words: args.slice(at), heredocs, expanded }, line, depth),
    );

  if (!/^(?:sh|bash|zsh|dash|ssh|eval|xargs|watch)$/.test(program))
    return false;

  return (
    args.some((word, at) => {
      const handed = programOf(word) ?? "";

      return (
        judged.test(handed) &&
        programAsks(handed, args.slice(at + 1), line, expanded)
      );
    }) ||
    args.some((word) => /\s/.test(word) && asks(word, expanded.has(word))) ||
    // These join their words into a line, which may hold several commands
    (/^(?:eval|watch|ssh)$/.test(program) &&
      args.length > 1 &&
      asks(
        args.join(" "),
        args.some((word) => expanded.has(word)),
      )) ||
    heredocs.some((script) => asks(script, expanded.has(script)))
  );
};

/**
 * Whether a command line runs one that is, here, inside or handed on to another
 * shell. `filled` says the shell outside already put something into it.
 */
const commandAsks = (
  text: string,
  excused: boolean,
  depth = 0,
  filled = false,
): boolean =>
  depth < 4 &&
  (commandsOf(text).some((command) => {
    if (filled)
      for (const word of [...command.words, ...command.heredocs])
        if (/[$`]/.test(word)) command.expanded.add(word);

    return wordsAsk(command, { text, excused }, depth);
  }) ||
    // A line that's read whole holds none: its quoted words only say something
    (readWhole(text) === undefined &&
      [...text.replace(saidHeredoc, said).matchAll(substituted)].some(
        ([, inner, ticked]) =>
          commandAsks(inner ?? ticked ?? "", excused, depth + 1, filled),
      )));

// What a line runs
//
// A line that touches GitHub's comments or Home Assistant stays with a
// coordinator only when it's read whole and plainly harmless, so what isn't a
// plain command is judged by all of its text.

/** The text as it runs: quoting taken off, and a program looked up by its name. */
const flattened = (text: string) =>
  unquoted(text).replace(
    /\$\(\s*(?:mise which|which|command -v|type -p) +([\w.+-]+)\s*\)/g,
    "$1",
  );

/** A title or body given as a quoted heredoc, which only says something. */
const saidHeredoc =
  /(?<=(?:--(?:body|title|message|notes)|(?<!\S)-[bmt])[ =])"\$\(cat <<'(\w+)'\n(?:(?!\1\n)[^\n]*\n)*\1\n[ \t]*\)"/g;

/** What stands for one, as a word. */
const said = "__said__";

/** Programs that only read or print the words they're given, running none. */
const readers =
  /^(?:echo|printf|grep|rg|cat|head|tail|wc|ls|cd|pwd|which|type|mkdir|test|jq|sort|uniq|true|sleep|journalctl|systemctl|pgrep)$/;

/** Git's commands that run nothing they're given. */
const gitReaders =
  /^(?:status|log|show|diff|grep|add|commit|branch|fetch|pull|push|switch|checkout)$/;

const saysOnly = ([first = "", ...args]: ReadonlyArray<string>) => {
  const program = programOf(first) ?? "";

  if (program === "git")
    return gitReaders.test((args[0] === "-C" ? args[2] : args[0]) ?? "");

  if (program === "dot" && args[0] === "git")
    return gitReaders.test(args[1] ?? "");

  return readers.test(program);
};

/**
 * The commands of a line that's read whole, without those that only say
 * something when nothing in the line could run what they print; none when it
 * isn't read whole.
 */
const readWhole = (text: string) => {
  const commands = plainCommands(text.replace(saidHeredoc, said))?.map(unwrap);

  if (
    commands === undefined ||
    commands.some(
      (words) =>
        words.includes(said) &&
        !/^(?:gh|git|dot)$/.test(programOf(words[0] ?? "") ?? ""),
    )
  )
    return undefined;

  const known = (words: ReadonlyArray<string>) =>
    saysOnly(words) ||
    /^(?:gh|curl|wget|ha-bridge)$/.test(programOf(words[0] ?? "") ?? "");

  return !/(?<!\|)\|(?!\|)/.test(text) || commands.every(known)
    ? commands.filter((words) => !saysOnly(words))
    : commands;
};

/** What reaches GitHub. */
const namesGitHub = /(?<![\w-])(?:gh|curl|wget)(?![\w-])|api\.github\.com/i;

/** Whether its words say all it does to GitHub: `curl` told to read more of them doesn't. */
const judgedByWords = ([first = "", ...args]: ReadonlyArray<string>) => {
  const program = programOf(first) ?? "";

  return (
    program === "gh" ||
    ((program === "curl" || program === "wget") &&
      !args.some((word) =>
        /^(?:-[a-zA-Z]*K|--config|-i$|--input-file)/.test(word),
      ))
  );
};

/** Whether a line may post one in a way its words don't show. */
const mayPost = (text: string) => {
  const commands = readWhole(text);

  const unread =
    commands === undefined
      ? namesGitHub.test(flattened(text))
      : commands.some(
          (words) => !judgedByWords(words) && namesGitHub.test(words.join(" ")),
        );

  return unread && couldComment.test(flattened(text));
};

/**
 * Whether a request posts or changes a comment, a reply or a review, which
 * only the user says in their name or the bot's. Replies to bots can't be told
 * apart, so they count.
 */
const postsComment = (request: KindRequest) => {
  const { action, resources, command, input } = request;

  if (isShell(action)) return [command ?? "", ...resources].some(mayPost);

  const [, namespace, , tool = "", rest = ""] = toolAction.exec(action) ?? [];

  if (namespace !== "gh") return false;

  if (ghPosts.test(tool)) return true;

  if (ghCloses.test(tool))
    return (
      rest.startsWith("comment ") || fieldsOf(input)?.["comment"] !== undefined
    );

  const [first = "", second = ""] = rest.split(" ");
  const fields = fieldsOf(input);

  if (tool === "api") {
    const method = first || spoken(fields?.["method"] ?? "");
    const document = (fieldsOf(fields?.["body"]) ?? fields)?.["query"];

    return (
      method === "" ||
      apiPosts(
        [second, spoken(fields?.["endpoint"] ?? "")],
        !/^(?:GET|HEAD|DELETE)$/.test(method),
        Predicate.isString(document) ? document : undefined,
      )
    );
  }

  if (tool !== "graphql") return false;

  if (
    first === "mutation" &&
    !second.split(",").every((name) => quietMutation.test(name))
  )
    return true;

  const query = fields?.["query"];

  // With no query to read and nothing said of it, it could be anything
  return Predicate.isString(query) ? !quietDocument(query) : first === "";
};

// What a run of `alwaysTheirs` excuses, which no lasting answer is given for

/** Options that make a program that reads run something instead. */
const runningOption =
  /^--(?:pre|hostname-bin|compress-program|open-files-in-pager|ext-diff|textconv|output)(?:=|$)/;

/** A command that only reads or prints its words, whatever they say. */
const onlySaid = (words: ReadonlyArray<string>) => {
  const program = programOf(words[0] ?? "") ?? "";

  return (
    saysOnly(words) &&
    !/^(?:systemctl|dot)$/.test(program) &&
    !words.some(
      (word) =>
        runningOption.test(word) ||
        (program === "git" && /^-[a-zA-Z]*O/.test(word)) ||
        (program === "sort" && /^-[a-zA-Z]*o/.test(word)),
    )
  );
};

/** A redirect to another stream, to nowhere or to a plain scratch path, which it gives. */
const scratchRedirect =
  />(?:&\d+|[>|&]?[ \t]*(?:\/dev\/null|(\/tmp\/opencode\/(?![^ \t\n;&|<>()]*\.\.)[\w./@%+=:,-]+)))(?=[ \t\n;&|<>()]|$)/g;

/** Whether nothing on a line is excused: it has a backtick, or writes with `>`, `--output` or `sort -o`. */
const unexcused = (text: string) =>
  text.includes("`") ||
  text.replace(scratchRedirect, "").includes(">") ||
  /(?<![^\s'"])--output(?![\w-])|(?<![\w-])sort(?![\w-])(?:'[^']*'|"[^"]*"|\\[\s\S]|[^\n;&|'"\\])*?[ \t]["']?(?:-[a-zA-Z]*o|--o)/.test(
    text,
  );

/** Whether a path's own name, its last part, is hidden: a folder's `$` isn't. */
const nameHidden = (word: string) =>
  /[$`]/.test(word.replace(/^(?:(?:\$\w+|\$\{\w+\}|[\w.~@+-])*\/)+/, ""));

/** Which word after the program names a script or a task; -1 when none does. */
const scriptAt = (program: string, args: ReadonlyArray<string>) => {
  if (/^(?:bun|mise)$/.test(program) && args[0] === "run") return 1;

  if (!/^(?:sh|bash|zsh|dash|python\d?|node|deno)$/.test(program)) return -1;

  const at = args.findIndex((word) => !word.startsWith("-"));

  // `node` and `deno` evaluate, so a `$` counts in their script's name too
  return args
    .slice(0, at)
    .some((word) => /^-[a-z]*[cem]$|^--eval/.test(word)) ||
    (/^(?:node|deno)$/.test(program) && args[at]?.includes("$"))
    ? -1
    : at;
};

/**
 * Whether a variable set here can't change what runs or where it goes. One set
 * for a command can be read by it, so only a few are.
 */
const harmlessSetting = (word: string, alone: boolean) => {
  const [, name = ""] = /^([A-Za-z_]\w*)\+?=/.exec(word) ?? [];

  return alone
    ? name !== "" &&
        !/^(?:PATH|IFS|ENV|BASH_ENV|LD_\w+)$|HOST|URL|SERVER|SOCK/.test(name)
    : /^(?:PYTHONPATH|\w*TOKEN)$/.test(name);
};

/** A `$(…)` with quotes or brackets inside, whose end isn't surely found. */
const tangled = /\$\([^)]*["'(\\]/;

/**
 * Whether a `$` in a line hides what runs or where it goes. A command inside
 * `$(…)` is judged as one of its own.
 */
const hides = (text: string, depth = 0): boolean => {
  // The first word inside `<(…)` isn't read, so any `$` counts there
  if (depth > 3 || /[<>]\(/.test(text)) return text.includes("$");

  const line = text.replace(saidHeredoc, said);

  if (tangled.test(line)) return true;

  const commands = commandsOf(line);

  // What's printed counts too when the line could go on to run it
  const passedOn =
    /(?<!\|)\|(?!\|)|>(?!&\d|[ \t]*\/dev\/null)/.test(line) &&
    !commands.every(({ words }) => {
      const run = unwrap(words);

      return run.length === 0 || onlySaid(run);
    });

  return (
    commands.some(({ words, heredocs }) => {
      const run = unwrap(words);
      const from = words.length - run.length;

      if (run.some((word, at) => word !== words[from + at]))
        return words.some((word) => word.includes("$"));

      if (
        words
          .slice(0, from)
          .some(
            (word) =>
              word.includes("$") && !harmlessSetting(word, run.length === 0),
          )
      )
        return true;

      const [first = "", ...args] = run;
      const program = programOf(first) ?? "";

      // Where a command goes does nothing by itself
      if (/^(?:cd|pushd)$/.test(program) || run.length === 0) return false;

      if (onlySaid(run) && !passedOn) return false;

      const script = scriptAt(program, args);

      return (
        /[$`]/.test(first) ||
        args.some((word, at) =>
          at === script ? nameHidden(word) : word.includes("$"),
        ) ||
        heredocs.some((body) => body.includes("$"))
      );
    }) ||
    [...line.matchAll(substituted)].some(([, inner, ticked]) =>
      hides(inner ?? ticked ?? "", depth + 1),
    )
  );
};

/** Whether `pytest` or `bun test` is only told which tests to run and how to say so. */
const runsChosenTests = (program: string, args: ReadonlyArray<string>) => {
  const rest =
    program === "pytest"
      ? args
      : /^python\d?$/.test(program) && args[0] === "-m" && args[1] === "pytest"
        ? args.slice(2)
        : program === "bun" && args[0] === "test"
          ? args.slice(1)
          : undefined;

  let chosen = false;

  for (let at = 0; at < (rest?.length ?? 0); at++) {
    const word = rest?.[at] ?? "";

    if (!word.startsWith("-")) chosen = true;
    else if (/^(?:-[kmt]|--test-name-pattern)$/.test(word)) {
      chosen = true;
      at++;
    } else if (/^(?:-[nW]|--(?:deselect|ignore|timeout))$/.test(word)) at++;
    else if (
      !/^(?:-[qvxs]+|-r[a-zA-Z]+|--(?:no-header|lf|ff|co|collect-only|exitfirst|quiet|verbose|only|bail)|--(?:tb|show-capture|durations|maxfail|color|timeout|bail)=[\w-]+)$/.test(
        word,
      )
    )
      return false;
  }

  return chosen;
};

/** Whether `gh api` with these words only gets. */
const ghApiReads = (
  args: ReadonlyArray<string>,
  expanded: ReadonlySet<string>,
) => {
  const addresses: Array<string> = [];
  const fields: Array<string> = [];
  let method = "";

  for (let at = 0; at < args.length; at++) {
    const word = args[at] ?? "";

    if (!word.startsWith("-")) {
      addresses.push(word);
      continue;
    }

    if (/^(?:--(?:paginate|slurp|silent|include|verbose)|-i)$/.test(word))
      continue;

    const [, option, joined] =
      /^(-[qHtpXfF]|--(?:jq|header|template|preview|cache|method|field|raw-field))(?:=(.*))?$/s.exec(
        word,
      ) ?? [];

    if (option === undefined) return false;

    const value = joined ?? args[++at] ?? "";

    if (/^(?:-X|--method)$/.test(option)) method = value;

    if (/^(?:-[fF]|--(?:raw-)?field)$/.test(option)) {
      // The shell fills in a document, and `@` reads a file
      if (value.startsWith("query=") && expanded.has(args[at] ?? ""))
        return false;

      fields.push(value);
    }
  }

  // A field whose name isn't written could be a second query
  if (
    addresses.length !== 1 ||
    fields.some((field) => !/^[\w[\]]+=(?!@)/.test(field))
  )
    return false;

  if (!graphqlAddress.test(addresses[0] ?? ""))
    return method === "GET" || (method === "" && fields.length === 0);

  const documents = fields.filter((field) => field.startsWith("query="));
  const [document = ""] = documents;

  return (
    method === "" &&
    documents.length === 1 &&
    quietDocument(document.slice("query=".length)) &&
    !/\bmutation\b/.test(document)
  );
};

/** Whether one command only reads. `written` says the line writes a file. */
const commandReads = (
  words: ReadonlyArray<string>,
  expanded: ReadonlySet<string>,
  written: boolean,
) => {
  const [first = "", ...args] = words;
  const program = first === "[" ? "[" : (programOf(first) ?? "");

  if (runsChosenTests(program, args)) return true;

  if (args.some((word) => runningOption.test(word))) return false;

  if (program === "git") {
    const [verb = "", ...rest] = args[0] === "-C" ? args.slice(2) : args;

    return (
      /^(?:show|log|diff|grep|status)$/.test(verb) &&
      !rest.some((word) => /^-[a-zA-Z]*O/.test(word))
    );
  }

  if (program === "gh") {
    const [group = "", verb = ""] = args;

    if (group === "api") return ghApiReads(args.slice(1), expanded);

    return (
      group === "search" ||
      (/^(?:pr|issue|run|release|repo|workflow|discussion|label)$/.test(
        group,
      ) &&
        /^(?:view|list|diff|checks|status)$/.test(verb))
    );
  }

  // Writing what they're given would make a file, not read one
  if (program === "echo" || program === "printf")
    return !written && args[0] !== "-v";

  if (program === "sort")
    return !args.some((word) => /^-[a-zA-Z]*o/.test(word));

  // A second name is where `uniq` writes
  if (program === "uniq")
    return args.filter((word) => !word.startsWith("-")).length < 2;

  return /^(?:rg|grep|head|tail|wc|jq|cut|tr|cat|ls|cd|pwd|test|\[|true|false|sleep|for|done|fi)$/.test(
    program,
  );
};

/** What may come before a command that reads: a keyword, a timer or a setting that only tunes it. */
const readingPrefix =
  /^(?:do|then|else|if|elif|while|until|!|\{|time|timeout|env|nice|\d+[smh]?|-[a-z]+|(?:(?![a-z_]*proxy)[a-z_]\w*|PYTHONPATH|PYTHONDONTWRITEBYTECODE|NO_COLOR|FORCE_COLOR|CI)=.*)$/s;

/** Whether every command on a line only reads, whatever it looks for. */
const readsOnly = (text: string, depth = 0): boolean => {
  if (depth > 3 || /[<>]\(/.test(text) || tangled.test(text) || unexcused(text))
    return false;

  const commands = commandsOf(text);

  const targets = [...text.matchAll(scratchRedirect)].flatMap(
    ([, path]) => path ?? [],
  );

  // Tests run the project's files, so beside them only a log is written
  const tested = commands.some(({ words }) => {
    const [first = "", ...args] = unwrap(words);

    return runsChosenTests(programOf(first) ?? "", args);
  });

  if (tested && targets.some((target) => !/\.(?:log|txt|out)$/.test(target)))
    return false;

  return (
    commands.length > 0 &&
    commands.every(({ words, heredocs, expanded }) => {
      const run = unwrap(words);
      const from = words.length - run.length;

      return (
        heredocs.length === 0 &&
        run.every((word, at) => word === words[from + at]) &&
        words.slice(0, from).every((word) => readingPrefix.test(word)) &&
        (run.length === 0 || commandReads(run, expanded, targets.length > 0))
      );
    }) &&
    [...text.matchAll(substituted)].every(([, inner = ""]) =>
      readsOnly(inner, depth + 1),
    )
  );
};

/** Whether every command on a line is `ha-bridge` doing something the harmless list allows. */
const onlyBridge = (text: string) => {
  const commands = plainCommands(text)?.map(unwrap) ?? [];

  return (
    !unexcused(text) &&
    commands.length > 0 &&
    commands.every(
      ([first = "", ...args]) =>
        programOf(first) === "ha-bridge" &&
        !/(?<![\w-])(?:-h|--help)(?![\w-])/.test(args.join(" ")) &&
        bridgeHarmless(args.join(" "), text),
    )
  );
};

/**
 * `gh.pr_create` and `gh.pr_edit`, as their actions and resources name them:
 * each puts a title and text up in the user's name.
 */
const writesPull = /^gh(?:[._]|\.(?:write|bot) )pr_(?:create|edit)(?![\w-])/;

/** A line without what `alwaysTheirs` excuses. */
const spared = (text: string) => {
  if (readsOnly(text) || onlyBridge(text)) return "";

  // A body given by a quoted heredoc is only said, like one in quotes
  return readWhole(text) === undefined ? text : text.replace(saidHeredoc, said);
};

/** Which of the things that might bring something down it is. */
const downReason = ({
  action,
  command,
  resources,
  input,
  directory,
  workdir,
  repository,
}: KindRequest): TheirReason => {
  const said = unquoted(
    [
      action,
      withoutSayings(command ?? "", directory ?? ""),
      ...resources.map((each) => withoutSayings(each, directory ?? "")),
      spoken(input ?? ""),
    ].join("\n"),
  );

  if (
    namesHomeAssistant(said) ||
    restApi.test(said) ||
    runsOnHomeAssistant.test(said) ||
    [directory, workdir].some(
      (folder) => folder !== undefined && isHomeAssistantFolder(folder),
    ) ||
    (repository !== undefined && isHomeAssistantRepository(repository))
  )
    return "home-assistant";

  return hasPowerWord(wordsIn(said)) ? "machine" : "stops";
};

/** A version of a package asked for, such as `homeassistant==2026.1`. */
const pinned = /^[\w.[\]-]+(?:==|>=|<=|~=|!=)[\w.*+!-]+$/;

/** A script by its path, whose arguments are its own. */
const scriptFile = /\/[^/]*\.(?:py|[cm]?[jt]s|sh)$/;

/** Programs whose arguments are files. */
const filePrograms =
  /^(?:rm|rmdir|mkdir|touch|cp|mv|ln|ls|cat|chmod|chown|stat|du)$/;

/** Home Assistant's own programs, by whatever path they're run. */
const homeAssistantPrograms =
  /^(?:ha|hass|hassio|haos|ha-bridge|homeassistant|supervisor)$/;

/** Programs that run what follows them, so any of their words may be one. */
const runsWhatFollows =
  /^(?:ssh|mosh|sh|bash|zsh|dash|eval|source|\.|xargs|watch|flock|stdbuf|ionice|taskset|systemd-run|find|coproc|su|doas|runuser|parallel|chroot|nsenter|strace)$/;

/**
 * A file or folder that only has Home Assistant's name in its own. Where a
 * program is run, one of Home Assistant's is more than a name.
 */
const onlyNamed = (word: string, runs: boolean, tested: boolean) =>
  word.includes("/") &&
  // An address, or a place on another machine, says where it reaches
  !/^(?!file:)[^/]*[@:]/.test(word) &&
  // A test run only reads its folders, Home Assistant's included
  (tested || !isHomeAssistantFolder(word)) &&
  !(runs && homeAssistantPrograms.test(basename(word)));

/**
 * A line without the names that can't be what goes down: a package's version,
 * a file or folder, and a script's argument. Beside a word that stops something
 * only a file tool's files are taken out.
 */
const withoutNames = (text: string) =>
  text.split(/[;&|()<>`\n]+/).map((segment) => {
    const words = segment.split(/\s+/).filter((word) => word !== "");
    let run = unwrap(words);

    // A program held in a variable may only wrap the next
    while (run.length > 1 && /^(?:\$[={]?\w+\}?$|-)/.test(run[0] ?? ""))
      run = unwrap(run.slice(1));

    const first = words.indexOf(run[0] ?? "");
    const program = programOf(run[0] ?? "") ?? "";
    const calm = !hasStopWord(wordsIn(segment));

    if (!calm && !filePrograms.test(program)) return segment;

    const tested = runsChosenTests(program, run.slice(1));
    const anywhere = first < 0 || runsWhatFollows.test(program);

    const script = words.findIndex(
      (word) => scriptFile.test(word) && !namesHomeAssistant(basename(word)),
    );

    return words
      .filter(
        (word, at) =>
          !onlyNamed(word, anywhere || at <= first, tested && at > first) &&
          !(calm && pinned.test(word)) &&
          !(
            calm &&
            script >= 0 &&
            at > script &&
            /^(?:hassio|homeassistant|ha[-_][\w.-]+)$/.test(word)
          ),
      )
      .join(" ");
  });

/**
 * Whether what might bring something down plainly does: a machine's power, or
 * Home Assistant by more than a name. What the check only can't tell is for a
 * coordinator, who reads the whole of it.
 */
const plainlyDown = (request: KindRequest, reason: TheirReason) => {
  if (reason === "machine") return true;

  if (!isShell(request.action)) {
    const [, namespace, , tool = ""] = toolAction.exec(request.action) ?? [];

    // `dot`'s are for a checkout's own dev servers, never the real one
    if (namespace === "dot" && tool.startsWith("homeassistant_")) return false;

    return reason === "home-assistant";
  }

  const { command, resources, directory, workdir, repository } = request;

  if (
    [directory, workdir].some(
      (folder) => folder !== undefined && isHomeAssistantFolder(folder),
    ) ||
    (repository !== undefined && isHomeAssistantRepository(repository))
  )
    return true;

  return [command ?? "", ...resources].some((raw) => {
    const flat = unquoted(withoutSayings(raw, directory ?? ""));

    // Where a command goes does nothing by itself, whatever it's called
    const said = flat.replace(/(?<![\w-])cd [^\s;&|]+/g, "cd");

    return (
      restApi.test(flat) ||
      runsOnHomeAssistant.test(said) ||
      goesTo(flat, workdir ?? directory ?? "").some(isHomeAssistantFolder) ||
      withoutNames(said).some(namesHomeAssistant)
    );
  });
};

/**
 * Why a request is the user's alone, reading all of it; nothing when it isn't.
 * `excused` leaves out what only reads or can't be Home Assistant, and what
 * only can't be told, which mustn't widen what lasts.
 */
const readTheirs = (
  asked: KindRequest,
  excused: boolean,
): TheirReason | undefined => {
  if (reloadLine(asked)) return undefined;

  const request =
    excused && isShell(asked.action)
      ? {
          ...asked,
          command:
            asked.command === undefined ? undefined : spared(asked.command),
          resources: asked.resources.map(spared),
        }
      : asked;

  const { action, command, resources, input } = request;
  const saves = savesConfig(request);

  // The harmless list is the one way past what might bring Home Assistant down.
  // What's saved runs later, so it's judged by all it would do
  const harmless = saves
    ? harmlessConfig(request) && !stopsHomeAssistant.test(spoken(input ?? ""))
    : plainlyHarmless(request) || organises(request);

  if (!harmless && (saves || mayBringDown(request, excused))) {
    if (saves) return "home-assistant";

    const reason = downReason(request);

    // What goes on may still post in the user's name
    if (!excused || plainlyDown(request, reason)) return reason;
  }

  if (isShell(action)) {
    const lines = [command ?? "", ...resources];

    if (lines.some(asksHomeAssistant)) return "home-assistant";

    const asking = lines.find((text) => commandAsks(text, excused));

    if (asking !== undefined)
      return /github\.com|(?<![\w./-])gh(?![\w-])/.test(flattened(asking))
        ? "comment"
        : "home-assistant";
  }

  if (postsComment(request)) return "comment";

  return opensPull(request) ? "pull-request" : undefined;
};

const opensPull = ({ action, resources }: KindRequest) =>
  [action, ...resources].some((each) => writesPull.test(each));

/**
 * Whether a request is the user's alone, however it's asked: no coordinator is
 * asked, no agent answers it and no answer to it lasts. The server says so from
 * the whole request as it arrives: when it can't tell, it says yes.
 */
export const alwaysTheirs = (request: KindRequest) =>
  readTheirs(request, true) !== undefined;

/** Why it's the user's alone, for the card to say; nothing when it isn't. */
export const whyTheirs = (request: KindRequest): TheirReason | undefined => {
  const read = readTheirs(request, true);

  if (request.required !== true) return read;

  // A worker marks a pull request call as it does the user's list
  if (opensPull(request)) return "pull-request";

  // What it is tells them more than that it's on their list
  return read ?? "listed";
};

/**
 * Whether any lasting answer may be offered or matched for a request, the exact
 * one included. Not for what's the user's alone, nor for what might bring Home
 * Assistant down, nor for a push that may go elsewhere: when it can't tell, it
 * says no.
 */
export const mayLast = (request: KindRequest) => {
  const { action, resources } = request;

  if (request.required === true || action === "shell.listed") return false;

  // It says it always asks, so no answer to it may last
  if (request.save?.length === 0) return false;

  if (readTheirs(request, false) !== undefined || pushesElsewhere(request))
    return false;

  // A folder's answer is for whatever reaches into it, so no kind, no answer
  if (action === "external_directory")
    return resources.every((path) => lastingFolder(path) !== undefined);

  return reloadLine(request) || !mayBringDown(request);
};

/** Said when there's too little of a request to check a lasting answer on. */
export const unread =
  "Upkeep didn't get enough of this request to check what it would do. Allow it once if you're happy with it, or deny it";

/**
 * Why a request that isn't the user's alone has no lasting answer, as a card
 * finishes "there's no …:".
 */
export const whyNoLasting = (request: KindRequest) => {
  const { action } = request;

  if (request.save?.length === 0) return "it's set to ask every time";

  if (pushesElsewhere(request))
    return "it might push somewhere other than this project";

  if (action === "external_directory")
    return mayLast(request)
      ? unread
      : "that folder holds sign-ins, or takes in too much of the computer";

  if (!mayLast(request))
    return "Upkeep can't rule out that it stops Home Assistant, or does something that always needs you";

  return action === "edit" || action === "write" || action === "patch"
    ? "the answer would name the file, not what gets written in it"
    : unread;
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
export const plainCommands = (
  text: string,
): Array<Array<string>> | undefined => {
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
   * task's name, a remote and its refs, or `origin` and its refs, which must be
   * named.
   */
  readonly operands?: "paths" | "task" | "remote" | "origin";
  /** Whether `--` may end the flags. */
  readonly separator?: boolean;
}

const force = { "-f": "--force", "--force": "--force" };
const paths = { operands: "paths", separator: true } as const;

/**
 * The shell commands a saved answer may cover: git's everyday work and the
 * project's own tasks, with `cd` and `echo` beside them. A flag that isn't
 * named here, however harmless, means no kind.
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
    "git log": {
      flags:
        "--oneline --stat --numstat --shortstat --name-only --name-status " +
        "--graph --all --decorate --no-decorate --merges --no-merges " +
        "--first-parent --reverse -p --patch --follow --abbrev-commit " +
        "--no-color --no-ext-diff -s --no-patch",
      valued:
        "-n --max-count --format --pretty --since --until --author --grep " +
        "--date -S -G --color --diff-filter",
      numeric: true,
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
      // The label names the project, which is `origin`: a fork's `upstream`
      // is somebody else's
      operands: "origin",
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
      // What it brings in is run or merged here, and the label names the
      // project: `origin`, not a fork's `upstream`
      operands: "origin",
    },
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
  }),
);

const isWithin = (folder: string, path: string) =>
  path === folder || path.startsWith(`${folder}/`);

/** Whether a path may point out of the project. */
const leaves = (path: string, project: string) =>
  path.startsWith("~") ||
  path.split("/").includes("..") ||
  (path.startsWith("/") && !isWithin(project, path));

/** A path under a folder of the project, or nothing when it may leave it. */
const resolved = (path: string, from: string, project: string) => {
  if (leaves(path, project)) return undefined;

  const parts = (path.startsWith("/") ? path : `${from}/${path}`)
    .split("/")
    .filter((part) => part !== "" && part !== ".");

  const found = `/${parts.join("/")}`;

  return isWithin(project, found) ? found : undefined;
};

const taskName = /^[a-z][a-z0-9_:-]*$/;

/** What the operands add to the name, or nothing when they aren't allowed. */
const operandMarks = (
  usage: Usage,
  operands: ReadonlyArray<string>,
  project: string,
): Array<string> | undefined => {
  const [first = "", ...more] = operands;

  // The task is the name, and nothing is passed to it
  if (usage.operands === "task")
    return more.length === 0 && taskName.test(first) ? [first] : undefined;

  if (usage.operands === "origin" && first !== "origin") return undefined;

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
  project: string,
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
  /** The session's folder. */
  readonly project: string;
  /** Where the next command runs. */
  cwd: string;
}

/** The folder a command may be judged in, or nothing when it has no project. */
export const placeOf = (request: KindRequest): Place | undefined => {
  const project = request.directory?.replace(/(?<=.)\/+$/, "");

  // Everything is inside a home folder or `/`, so neither is a project
  if (
    project === undefined ||
    !project.startsWith("/") ||
    project === "/" ||
    homePath.exec(project)?.[0] === project
  )
    return undefined;

  if (request.workdir === undefined) return { project, cwd: project };

  const cwd = resolved(request.workdir, project, project);

  return cwd === undefined ? undefined : { project, cwd };
};

export const lastingCommand = (words: ReadonlyArray<string>, place: Place) => {
  const [program = "", ...args] = words;
  const { project } = place;

  if (program === "cd") {
    const [target = "-", ...more] = args;

    if (target.startsWith("-") || more.length > 0) return undefined;

    const cwd = resolved(target, place.cwd, project);

    if (cwd === undefined) return undefined;

    place.cwd = cwd;

    return "shell cd";
  }

  // It prints whatever it's given, and can do no more
  if (program === "echo") return "shell echo";

  // The longest name the list knows, so `git -C` and any other flag first has none
  for (let length = 3; length > 0; length--) {
    const parts = words.slice(0, length);
    const name = parts.join(" ");
    const usage = lastingShell.get(name);

    // A quoted "dot git" is one word, not two
    if (usage === undefined || parts.some((part) => part.includes(" ")))
      continue;

    const marks = usageMarks(usage, words.slice(length), project);

    return marks && ["shell", name, ...unique(marks)].join(" ");
  }

  return undefined;
};

const lastingShellKinds = (request: KindRequest) => {
  const place = placeOf(request);

  // Without the folder and the text there's no telling what it does
  if (place === undefined || request.command === undefined) return undefined;

  const commands = plainCommands(request.command);
  const asked = request.resources.map(plainCommands);

  if (commands === undefined || asked.some((each) => each === undefined))
    return undefined;

  const written = new Set(commands.map((words) => JSON.stringify(words)));
  const fromResources = asked.flatMap((each) => each ?? []);

  if (fromResources.some((words) => !written.has(JSON.stringify(words))))
    return undefined;

  return commands.map((words) => lastingCommand(words, place));
};

/** Folders that hold sign-ins, as they are under a home folder. */
const signIns = (
  ".ssh .gnupg .config .local/share .local/state .password-store .aws .azure " +
  ".kube .docker .claude .codex .mozilla"
).split(" ");

export const lastingFolder = (path: string) => {
  const folder = path.replace(/\/\*$/, "");

  if (!folder.startsWith("/") || /[*?[\]{}$]/.test(folder)) return undefined;

  const parts = folder.slice(1).split("/");

  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return undefined;

  // Anything holding every home, and what gives away a process's secrets
  if (/^\/(?:home|Users)(?:\/[^/]+)?$|^\/(?:proc|run|etc)(?:\/|$)/.test(folder))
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
 * The Code Mode tools whose name and repository say enough, each with the
 * input that adds nothing to them: which thing it acts on and its words. Each
 * creates, changes, opens, closes, merges or restarts something, or works
 * inside the project's git. One that runs what it's given, posts words as the
 * user, or deletes something outside the project's git isn't here, and any
 * other input but an empty one means no kind: `deleteBranch`, `args`,
 * `inputs`, a file to upload.
 */
const lastingTools = new Map(
  Object.entries({
    "gh.pr_ready": "repo number",
    "gh.pr_reopen": "repo number",
    "gh.pr_checkout": "number branch",
    "gh.pr_merge": "repo number method headSha auto",
    "gh.pr_close": "repo number",
    "gh.issue_create": "repo title body labels type parent blockedBy blocking",
    "gh.issue_edit":
      "repo number title body addLabels removeLabels addAssignees " +
      "removeAssignees milestone type removeType parent removeParent " +
      "addSubIssues removeSubIssues addBlockedBy removeBlockedBy " +
      "addBlocking removeBlocking",
    "gh.issue_reopen": "repo number",
    "gh.label_create": "repo name color description",
    "gh.label_edit": "repo name newName color description",
    "gh.label_clone": "repo source",
    "gh.release_create":
      "repo tag title notes target draft prerelease generateNotes " +
      "notesStartTag verifyTag",
    "gh.release_edit": "repo tag title notes target draft prerelease",
    "gh.repo_clone": "repository depth",
    "gh.repo_create":
      "name description homepage readme gitignore license template " +
      "disableIssues disableWiki",
    "gh.repo_fork": "repo organization name defaultBranchOnly",
    "gh.repo_sync": "repo branch",
    "gh.run_rerun": "repo runId failedOnly job",
    "gh.run_cancel": "repo runId",
    "gh.workflow_dispatch": "repo workflow ref",
    "gh.review_thread_resolve": "threadId",
    "gh.review_thread_unresolve": "threadId",
    "gh.stack_add": "branch message stage",
    "gh.stack_checkout": "target",
    "gh.stack_init": "branches base",
    "gh.stack_link": "items stack base open atomic",
    "gh.stack_push": "atomic",
    "gh.stack_rebase": "action branch scope trunk acceptBaseChange",
    "gh.stack_submit": "open atomic",
    "gh.stack_sync": "acceptBaseChange atomic",
    "git.add": "",
    "git.branch_delete": "branch",
    "git.cherry_pick": "revs strategyOptions allowEmpty empty action",
    "git.clone": "source depth",
    "git.fetch": "all prune tags",
    "git.merge": "rev ffOnly noFf action",
    "git.pull": "branch rebase",
    "git.push_with_lease": "refs",
    "git.rebase": "upstream onto autostash action",
    "git.restore": "staged both source",
    "git.stash_apply": "stash",
    "git.stash_drop": "stash",
    "git.stash_pop": "stash",
    "git.stash_push": "message untracked staged",
    "git.submodule_update": "init recursive",
    "git.switch": "branch create startPoint",
    "git.worktree_add": "rev detach branch",
    "git.worktree_remove": "",
    "dot.git_commit": "message dryRun",
    "dot.overlay_open": "target maximised by",
    "dot.overlay_camera": "camera hide by",
    "dot.overlay_place": "place",
    "dot.overlay_view": "view",
    "dot.overlay_close": "window",
    "dot.services_start": "unit",
    "dot.updates_refresh": "timeout scheduled quick",
    "dot.up": "repo pull stow app check checkRepos checkAll noReload",
    "dot.up_agents": "repo",
    "dot.up_herdr": "repo",
    "dot.up_plugins": "repo",
    "dot.up_shell": "repo",
    "dot.up_stow": "repo",
    "dot.agent_browser_on": "",
    "dot.agent_browser_off": "",
    "mise.upgrade": "tools",
    "bun.test": "",
    "bun.install": "frozen",
    "npm.install": "frozen",
    "pnpm.install": "frozen",
    "aube.install": "frozen",
    "systemd.unit_start": "unit",
    "systemd.unit_restart": "unit",
    "systemd.daemon_reload": "",
    "pitchfork.start": "ids",
    "pitchfork.restart": "ids",
    "triage.set_issue_status": "issue status note",
    "triage.add_issue_note": "issue text",
    "triage.label_issue": "issue label",
    "notes.create": "name content description kind",
    "notes.priority": "path value",
    "opencode2.service_restart": "delaySeconds",
    "skill-maintenance.consumers_sync": "repository dryRun",
    "skill-maintenance.skill_reviews_mark": "skill",
    "ha-bridge.create_label": "name icon color description",
    "ha-bridge.create_category": "scope name icon",
    "ha-bridge.update_label": "label name icon color description",
    "ha-bridge.update_category": "scope category name icon",
    "ha-bridge.set_category": "entity_id scope category",
    "ha-bridge.set_device_area": "device_id area",
    "ha-bridge.set_entity_area": "entity_id area",
    "ha-bridge.change_labels": "entity_id device_id area_id add remove",
  }).map(([tool, keys]) => [tool, new Set(keys.split(" "))]),
);

/**
 * MCP tools with a lasting kind: disabling or renaming an entity has none. A
 * reload is here for one entry alone, as `mayLast` turns the rest away.
 */
const lastingMcpTools = new Map([
  ...["home-assistant", "homeassistant"].map(
    (server) =>
      [`${server}.config__reload_config_entry`, new Set(["entry_id"])] as const,
  ),
  [
    "home-assistant.config__update_entity_settings",
    new Set(
      (
        "entity_id aliases area_id device_class display_precision icon " +
        "labels name unit_of_measurement"
      ).split(" "),
    ),
  ],
]);

const repositoryName = /^(?:[\w.-]+\/)?[A-Za-z0-9][\w-]*\/[\w.-]+$/;

/** Tools whose call can name a folder of its own, which the request leaves out. */
const inFolder = /^(?:git|mise|bun|npm|pnpm|aube)\.|^dot\.git_commit$/;

/** Words of a tool's target that change what it does. */
const toolMarks = new Map([
  ["gh.repo_create", /^(?:public|private|internal)$/],
  ["gh.pr_ready", /^draft$/],
  ["gh.pr_merge", /^downstack$/],
]);

/** Input the kind's name may carry, and the word it carries it as. */
const marked = new Map<string, (value: Schema.Json) => Schema.Json>([
  ["force", () => "--force"],
  ["amend", () => "--amend"],
  ["push", () => "--push"],
  ["draft", () => "draft"],
  ["includeDownstack", () => "downstack"],
  ["visibility", (value) => value],
]);

/** Input that names files or folders, which must stay in the project. */
const pathKeys = new Set([
  "directory",
  "path",
  "paths",
  "destination",
  "filters",
]);

/** Tools that send commits to a remote, which the call has to name. */
const pushes = /^(?:git\.push_with_lease|gh\.stack_(?:push|submit|sync|link))$/;

const listOf = (value: Schema.Json): ReadonlyArray<Schema.Json> =>
  Array.isArray(value) ? value : [value];

/** Whether an input value asks for nothing. */
const nothing = (value: Schema.Json) => {
  if (value === null || value === false || value === "") return true;

  if (Array.isArray(value)) return value.length === 0;

  const fields = fieldsOf(value);

  return fields !== undefined && Object.keys(fields).length === 0;
};

/** The input that names a tool's repository. */
const repositoryInput = (name: string, input: Schema.Json | undefined) => {
  const fields = fieldsOf(input) ?? {};

  if (name === "gh.repo_create") return fields["name"];

  if (name === "git.clone") return fields["source"];

  return fields["repo"] ?? fields["repository"];
};

/** The repository a tool's target names. */
const repositoryWritten = (name: string, words: ReadonlyArray<string>) =>
  name === "gh.repo_create"
    ? words[0]
    : words.find((word) => repositoryName.test(word));

/**
 * The repository a tool's call names, which is the one an answer to it is
 * about: by its input, else by its target.
 */
export const namedRepository = (request: KindRequest): string | undefined => {
  const [, namespace, access, tool, rest] =
    toolAction.exec(request.action) ?? [];

  const name = `${namespace}.${tool}`;

  if (access !== "write" || !/^(?:gh\.|git\.clone$|skill-maint)/.test(name))
    return undefined;

  const words = rest?.split(" ").filter((word) => word !== "") ?? [];
  const given = repositoryInput(name, request.input);

  return Predicate.isString(given) && given !== ""
    ? given
    : repositoryWritten(name, words);
};

/** Whether a call's input asks for no more than its kind says. */
const sameAsNamed = (
  request: KindRequest,
  name: string,
  keys: ReadonlySet<string>,
  marks: ReadonlyArray<string>,
) => {
  const input = fieldsOf(request.input);

  if (input === undefined) return false;

  // A pull brings in what's then run here, so it's from `origin` as a push is
  if (
    (pushes.test(name) || name === "git.pull") &&
    input["remote"] !== "origin"
  )
    return false;

  const project = placeOf(request)?.project;

  return Object.entries(input).every(([key, value]) => {
    if (nothing(value)) return true;

    // A vault's paths aren't the project's
    if (pathKeys.has(key) && !name.startsWith("notes."))
      return (
        project !== undefined &&
        listOf(value).every(
          (path) => Predicate.isString(path) && !leaves(path, project),
        )
      );

    // A URL or a path for a remote would reach somewhere else
    if (key === "remote")
      return Predicate.isString(value) && /^[A-Za-z0-9][\w.-]*$/.test(value);

    // A leading `:` deletes and `+` forces
    if (key === "refs")
      return listOf(value).every(
        (ref) => Predicate.isString(ref) && !/^[+:]|:\/\//.test(ref),
      );

    if (keys.has(key)) return true;

    const mark = marked.get(key)?.(value);

    return Predicate.isString(mark) && marks.includes(mark);
  });
};

const lastingTool = (request: KindRequest) => {
  const [, server, mcp] = mcpAction.exec(request.action) ?? [];

  if (server !== undefined) {
    const name = `${server}.${mcp}`;
    const keys = lastingMcpTools.get(name);

    return keys && sameAsNamed(request, name, keys, []) ? name : undefined;
  }

  const [, namespace = "", access, tool, rest] =
    toolAction.exec(request.action) ?? [];

  const name = `${namespace}.${tool}`;
  const target = rest === undefined ? tool : `${tool} ${rest}`;

  if (access !== "write") return undefined;

  // A task or script by name is the same kind however it's run
  const task = /^(?:mise|bun)\.run$/.test(name) && taskName.test(rest ?? "");
  const keys = lastingTools.get(name);

  if (!task && keys === undefined) return undefined;

  // What it asks for must be what it says it does
  if (
    request.resources.length !== 1 ||
    request.resources[0] !== `${namespace}_${target}`
  )
    return undefined;

  const words = rest?.split(" ").filter((word) => word !== "") ?? [];
  const place = placeOf(request);

  if (
    inFolder.test(name) &&
    (request.workdir === undefined || place === undefined)
  )
    return undefined;

  if (task) {
    const input = fieldsOf(request.input);

    // The one task or script, and nothing passed to it
    const only =
      name === "mise.run"
        ? JSON.stringify(listOf(input?.["tasks"] ?? [])) ===
          JSON.stringify([rest])
        : input?.["script"] === rest;

    return only && sameAsNamed(request, name, new Set(["tasks", "script"]), [])
      ? `shell ${namespace} run ${rest}`
      : undefined;
  }

  // A stack tool's target is a folder, and `bun test` is given files
  if (
    /^(?:bun\.test|gh\.stack_)/.test(name) &&
    (place === undefined || words.some((word) => leaves(word, place.project)))
  )
    return undefined;

  // A comment posted with a close or a reopen is words as the user
  if (namespace === "gh" && words.includes("comment")) return undefined;

  const named = namedRepository(request);

  const written = repositoryWritten(name, words);

  // What the call names and what its target says must agree
  if (
    named !== undefined &&
    (!repositoryName.test(named) ||
      (written !== undefined &&
        repositoryName.test(written) &&
        written !== named))
  )
    return undefined;

  const marks = words.filter(
    (word) =>
      word !== named &&
      (/^--[a-z-]+$/.test(word) || toolMarks.get(name)?.test(word) === true),
  );

  if (!keys || !sameAsNamed(request, name, keys, marks)) return undefined;

  return [name, ...(named ? [named] : []), ...unique(marks)].join(" ");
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
