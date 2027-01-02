/**
 * Pure: a permission prompt as facts a person can decide on. It reads the
 * prompt, the tool call that raised it and the session's newest messages,
 * and writes the card and the notification. Nothing here is guessed: what
 * isn't in those is left out.
 */
import { Option, Schema } from "effect";
import { cardReasonOf, parseAskedBy, redactAskedBy } from "./asked-by.ts";
import { lastingFolder, mcpScriptTool } from "./kinds.ts";
import { codeSpans } from "./code-spans.ts";
import { linked, remoteChat, threadLinks } from "./links.ts";
import { redactSecrets } from "./redact.ts";
import {
  PermissionCall,
  type PermissionContext,
  type PermissionRefs,
  type PermissionScript,
} from "./Schema.ts";
import {
  basename,
  commandsOf,
  lookupOf,
  onlySets,
  programOf,
  type Script,
  scriptsOf,
  unwrap,
} from "./shell.ts";

type Json = Schema.Json;

/** A permission as OpenCode lists it. */
export interface Prompt {
  readonly id: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly message?: string | null | undefined;
  /** The patterns an "always" answer saves. */
  readonly save?: ReadonlyArray<string> | null | undefined;
  readonly metadata?: Readonly<Record<string, Json>> | null | undefined;
  readonly source?:
    | {
        readonly messageID?: string | undefined;
        readonly id?: string | undefined;
      }
    | null
    | undefined;
}

/** A message of the session, as OpenCode keeps it. */
export interface Spoken {
  readonly id: string;
  readonly type: string;
  readonly text?: string | undefined;
  readonly content?: ReadonlyArray<Json> | undefined;
}

/** The most code and script a permission keeps. */
export const codeCap = 65_536;

/** A block longer than either is folded on the card. */
const openLines = 12;
const openChars = 600;

const Part = Schema.Struct({
  type: Schema.Literal("tool"),
  id: Schema.String,
  name: Schema.String,
  state: Schema.Struct({
    status: Schema.String,
    input: Schema.optionalKey(Schema.Json),
    metadata: Schema.optionalKey(Schema.Json),
  }),
});

type Part = typeof Part.Type;

const Text = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const Fields = Schema.Record(Schema.String, Schema.Json);

type Fields = typeof Fields.Type;

const Calls = Schema.Struct({
  toolCalls: Schema.Array(
    Schema.Struct({
      tool: Schema.String,
      status: Schema.String,
      input: Schema.optionalKey(Schema.Json),
    }),
  ),
});

const Files = Schema.Struct({
  files: Schema.NonEmptyArray(
    Schema.Struct({
      patch: Schema.String,
      status: Schema.optionalKey(Schema.String),
      additions: Schema.optionalKey(Schema.Finite),
      deletions: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

const partOf = Schema.decodeUnknownOption(Part);
const textOf = Schema.decodeUnknownOption(Text);
const isFields = Schema.is(Fields);
const isString = Schema.is(Schema.String);
const isText = Schema.is(Schema.NonEmptyString);
const isInt = Schema.is(Schema.Int);
const callsOf = Schema.decodeUnknownOption(Calls);
const filesOf = Schema.decodeUnknownOption(Files);
const decodeCall = Schema.decodeUnknownOption(PermissionCall);

const fields = (value: Json | undefined): Fields =>
  isFields(value) ? value : {};

const string = (value: Json | undefined) => (isText(value) ? value : undefined);

const integer = (value: Json | undefined) => (isInt(value) ? value : undefined);

const partsOf = (message: Spoken) =>
  (message.content ?? []).flatMap((part) => Option.toArray(partOf(part)));

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Cut to `max` characters, at the end of a word where there's one near. */
const clip = (text: string, max: number) => {
  if (text.length <= max) return text;

  const head = text.slice(0, max - 1);
  const at = head.lastIndexOf(" ");

  return `${(at > max / 2 ? head.slice(0, at) : head).trimEnd()}\u2026`;
};

/** A name, path or command as a code span. */
const span = (text: string) => `\`${oneLine(text).replaceAll("`", "'")}\``;

/** OpenCode's and Upkeep's ids mean nothing to a person. */
const withoutIds = (text: string) =>
  text.replace(
    /\b(?:per|ses|held|msg|work|run|toolu|call)_[A-Za-z0-9_]{16,}/g,
    "\u2026",
  );

export const plainSentence = (sentence: string) => sentence.replaceAll("`", "");

/** A value as it would be written in the script, its long strings on their own lines. */
const written = (value: Json, indent: string): string => {
  const deeper = `${indent}  `;

  if (isString(value))
    return value.includes("\n")
      ? `\`${value.replace(/[\\`]|\$\{/g, "\\$&")}\``
      : JSON.stringify(value);

  if (Array.isArray(value)) {
    const items = value.map(
      (each: Json) => `${deeper}${written(each, deeper)},\n`,
    );

    return items.length === 0 ? "[]" : `[\n${items.join("")}${indent}]`;
  }

  if (!isFields(value)) return JSON.stringify(value);

  const entries = Object.entries(value).map(
    ([key, each]) =>
      `${deeper}${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${written(each, deeper)},\n`,
  );

  return entries.length === 0 ? "{}" : `{\n${entries.join("")}${indent}}`;
};

const replaced = (path: string, before: string, after: string) => {
  const from = before.split("\n");
  const to = after.split("\n");

  return [
    `--- ${path}`,
    `+++ ${path}`,
    "@@",
    ...from.map((line) => `-${line}`),
    ...to.map((line) => `+${line}`),
  ].join("\n");
};

const programsKnown = new Set([
  "git",
  "gh",
  "dot",
  "npm",
  "pnpm",
  "bun",
  "mise",
  "docker",
  "systemctl",
  "upkeep",
  "cargo",
  "pacman",
  "kubectl",
  "go",
  "uv",
  "aube",
  "omarchy",
  "hc",
]);

const interpreters = /^(?:sh|bash|zsh|python3?|node|bun)$/;

/**
 * A command in a few words: its program, with a subcommand or the script it
 * runs. Empty when it only sets variables, nothing when the program can't be told.
 */
const nameOf = (command: string) => {
  const words = commandsOf(command)[0]?.words ?? [];

  // `dot run` and `mise exec` are the programs asked for, whatever they run
  const [first, second] =
    (words[0] === "dot" && words[1] === "run") ||
    (words[0] === "mise" && words[1] === "exec")
      ? words
      : unwrap(words);

  if (first === undefined) {
    if (!onlySets(words)) return oneLine(command).split(" ")[0] ?? "";

    return /\$\(|`/.test(command) ? undefined : "";
  }

  const program = programOf(first);

  if (program === undefined) return undefined;

  if (programsKnown.has(program) && /^[a-z][a-z0-9_-]+$/.test(second ?? ""))
    return `${program} ${second}`;

  const script =
    interpreters.test(program) && /^[^-].*\.\w+$/.test(second ?? "")
      ? programOf(second ?? "")
      : undefined;

  return script === undefined ? program : `${program} ${script}`;
};

/** A shell command on the user's list arrives under `shell.listed`, and is `shell`. */
const shownAction = (action: string) =>
  action === "shell.listed" ? "shell" : action;

/** The commands that name something that runs: not one that only finds another's program. */
const namedCommands = (commands: ReadonlyArray<string>) => {
  const lookups = new Set(
    commands.flatMap((command) => {
      const [first] = unwrap(commandsOf(command)[0]?.words ?? []);

      return lookupOf(first ?? "")?.command ?? [];
    }),
  );

  return commands.flatMap((command) => {
    if (lookups.has(commandsOf(command)[0]?.words.join(" ") ?? "")) return [];

    const name = nameOf(command);

    return name === "" ? [] : [{ name }];
  });
};

const languages: Readonly<Record<Script["language"], string>> = {
  python: "Python",
  js: "JavaScript",
  ts: "TypeScript",
  bash: "shell",
};

const counted = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

const lines = (code: string) => code.replace(/\n$/, "").split("\n").length;

interface Asked {
  readonly tool: string;
  readonly sentence: string;
  readonly code: string;
  readonly language: string;
  readonly detail?: string;
  readonly workdir?: string;
  readonly scripts?: ReadonlyArray<PermissionScript>;
}

const shellAsked = (
  request: Prompt,
  command: string,
  workdir: string | undefined,
): Asked => {
  const found = scriptsOf(command);

  const commands = namedCommands(
    request.resources.length > 0
      ? request.resources
      : commandsOf(command).map((each) => each.words.join(" ")),
  );

  const [script] = found;
  const others = Math.max(0, commands.length - found.length);

  const scripted =
    found.length === 1 && script !== undefined
      ? `a ${languages[script.language]} script`
      : `${found.length} scripts`;

  const unnamed = "a program it doesn't name";

  const unique = [
    ...new Set(
      commands.map(({ name }) => (name === undefined ? unnamed : span(name))),
    ),
  ];

  const several = unique.every((each) => each === unnamed)
    ? ""
    : ` (${unique.slice(0, 4).join(", ")}${unique.length > 4 ? ", \u2026" : ""})`;

  const sentence =
    found.length > 0
      ? `Run ${scripted}${others > 0 ? ` and ${counted(others, "command")}` : ""}${script?.host === undefined ? "" : ` over SSH on ${span(script.host)}`}`
      : commands.length <= 1
        ? `Run ${unique[0] ?? "a shell command"}`
        : `Run ${commands.length} commands${several}`;

  return {
    tool: "shell",
    sentence,
    code: command,
    language: "bash",
    ...(workdir !== undefined && { workdir }),
    ...(found.length > 0 && {
      scripts: found.map((each) => ({
        language: each.language,
        code: each.code,
        label: `${languages[each.language].replace(/^s/, "S")} script (${counted(lines(each.code), "line")})`,
      })),
    }),
  };
};

/** The running call an `execute` script is waiting on, only when one is plainly it. */
const runningCall = (request: Prompt, part: Part) => {
  const running = Option.match(callsOf(part.state.metadata), {
    onNone: () => [],
    onSome: (found) =>
      found.toolCalls.filter((call) => call.status === "running"),
  });

  if (running.length <= 1) return running[0];

  const words = new Set(
    [request.action, ...request.resources].join(" ").split(/[\s.]+/),
  );

  const named = running.filter((call) =>
    call.tool.split(".").every((word) => words.has(word)),
  );

  return named.length === 1 ? named[0] : undefined;
};

type Verb = (on: string | undefined, input: Fields) => string;

const verbs = new Map<string, Verb>([
  [
    "gh.pr_create",
    (on) =>
      on === undefined ? "Open a pull request" : `Open a pull request on ${on}`,
  ],
  [
    "gh.issue_create",
    (on) => (on === undefined ? "Open an issue" : `Open an issue on ${on}`),
  ],
  [
    "gh.pr_merge",
    (on) => (on === undefined ? "Merge a pull request" : `Merge ${on}`),
  ],
  [
    "gh.pr_comment",
    (on) =>
      on === undefined ? "Comment on a pull request" : `Comment on ${on}`,
  ],
  [
    "gh.issue_comment",
    (on) => (on === undefined ? "Comment on an issue" : `Comment on ${on}`),
  ],
  [
    "gh.release_create",
    (on, input) => {
      const tag = string(input.tag);

      return [
        "Create release",
        tag === undefined ? "" : ` ${span(tag)}`,
        on === undefined ? "" : ` on ${on}`,
      ].join("");
    },
  ],
]);

const callAsked = (tool: string, input: Json | undefined): Asked => {
  const given = fields(input);
  const repo = string(given.repo);
  const number = integer(given.number);

  const on =
    repo === undefined
      ? undefined
      : span(number === undefined ? repo : `${repo}#${number}`);

  const title = string(given.title);
  const head = string(given.head);
  const base = string(given.base);

  const detail = [
    ...(title === undefined ? [] : [`"${oneLine(title)}"`]),
    ...(head === undefined || base === undefined
      ? []
      : [`from ${head} into ${base}`]),
  ].join(", ");

  return {
    tool,
    sentence:
      verbs.get(tool)?.(on, given) ??
      `Run ${span(tool)}${on === undefined ? "" : ` on ${on}`}`,
    code: `await tools.${tool}(${input === undefined ? "" : written(input, "")});`,
    language: "js",
    ...(detail !== "" && { detail }),
  };
};

const editAsked = (
  request: Prompt,
  part: Part | undefined,
  directory: string,
): Asked | undefined => {
  const given = fields(part?.state.input);
  const path = request.resources[0] ?? string(given.path);

  const files = Option.getOrUndefined(
    Option.orElse(filesOf(request.metadata), () =>
      filesOf(part?.state.metadata),
    ),
  )?.files;

  const tool = part?.name ?? request.action;

  const shown =
    path === undefined
      ? undefined
      : path.startsWith(`${directory}/`)
        ? path.slice(directory.length + 1)
        : path;

  const content = string(given.content);

  const oldString = given.oldString;
  const newString = given.newString;

  const code =
    files?.map((file) => file.patch.replace(/\n$/, "")).join("\n") ??
    (isString(oldString) && isString(newString)
      ? replaced(shown ?? "", oldString, newString)
      : content);

  if (code === undefined || shown === undefined) return undefined;

  const added = files?.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const gone = files?.reduce((sum, file) => sum + (file.deletions ?? 0), 0);

  const verb =
    files?.[0]?.status === "added"
      ? "Create"
      : tool === "write"
        ? "Write"
        : "Edit";

  return {
    tool,
    sentence: `${verb} ${span(shown)}${files !== undefined && files.length > 1 ? ` and ${counted(files.length - 1, "other file")}` : ""}`,
    code,
    language: files === undefined && content !== undefined ? "text" : "diff",
    ...(files !== undefined && { detail: `+${added} / -${gone} lines` }),
  };
};

/** The call behind a prompt: the part its source names, else the one running now. */
const pendingPart = (request: Prompt, messages: ReadonlyArray<Spoken>) => {
  if (request.source?.id !== undefined)
    return messages
      .filter(
        (message) =>
          request.source?.messageID === undefined ||
          message.id === request.source.messageID,
      )
      .flatMap(partsOf)
      .find((part) => part.id === request.source?.id);

  const newest = messages.find((message) => message.type === "assistant");

  const running = (newest === undefined ? [] : partsOf(newest)).filter(
    (part) => part.state.status === "running",
  );

  return running.length === 1 ? running[0] : undefined;
};

/** Whether a running call is the tool a request's action names. */
export const isNamed = (action: string, tool: string) => {
  const [, namespace, name] =
    /^([a-z0-9-]+)\.(?:write|bot) ([a-z0-9_]+)/.exec(action) ?? [];

  const flat = tool.replace(".", "_");

  return namespace === undefined
    ? flat === action
    : flat === `${namespace}_${name}`;
};

/** A call whose card carries the pull request, so none of its text is copied into the prompt's words. */
export const pullCallOf = (request: Pick<Prompt, "action" | "metadata">) =>
  Option.getOrUndefined(
    decodeCall(request.metadata?.call).pipe(
      Option.filter((call) => isNamed(request.action, `gh.${call.tool}`)),
    ),
  );

const pullAsked = (call: PermissionCall): Found => {
  const changes = (part: "title" | "base") => {
    const value = call[part];

    return value !== undefined &&
      (call.tool === "pr_create" || value !== call.before[part])
      ? { [part]: value }
      : {};
  };

  const input = {
    repo: call.repo,
    ...(call.tool === "pr_create"
      ? { head: call.branch, draft: call.draft }
      : { number: call.number }),
    ...changes("title"),
    ...changes("base"),
  };

  return { asked: callAsked(`gh.${call.tool}`, input), input };
};

/** How OpenCode ends a long string in what a script records of its calls. */
const cut = /\u2026 \[\d+ more chars\]"/;

/**
 * The one call a request itself says it's for, with its whole input, as
 * OpenCode sends for MCP tools. A script's record of its calls is written late,
 * capped and doesn't say which asked, so it never stands in for this.
 */
const sentCall = (request: Prompt) => {
  const tool = mcpScriptTool(request.action);
  const input = request.metadata?.input;

  return tool === undefined ||
    input === undefined ||
    request.resources.length !== 1 ||
    request.resources[0] !== "*"
    ? undefined
    : { tool, input };
};

/** The call a script's request is from: its own word first. */
const scriptCall = (request: Prompt, part: Part) =>
  sentCall(request) ?? runningCall(request, part);

/**
 * What an answer for the rest of a script needs, only when the script is still
 * running and the request has all of its own input.
 */
export const scriptedCall = (
  request: Prompt,
  messages: ReadonlyArray<Spoken>,
) => {
  const part = pendingPart(request, messages);

  if (part?.name !== "execute" || part.state.status !== "running")
    return undefined;

  const call = sentCall(request);

  return call === undefined || cut.test(JSON.stringify(call.input))
    ? undefined
    : call;
};

/** What `calledWith` found. */
export interface Called {
  readonly workdir: string;
  readonly command?: string;
  readonly input?: Json;
}

/**
 * What a request's lasting answers are named from: a shell command's whole
 * text or a tool call's whole input, and the folder it acts in. Nothing of
 * the call when it can't be told which one asked, or it's another tool's.
 */
export const calledWith = (
  request: Prompt,
  messages: ReadonlyArray<Spoken>,
  directory: string,
): Called => {
  const part = pendingPart(request, messages);
  const given = fields(part?.state.input);

  if (part?.name === "shell" || part?.name === "bash") {
    const command = string(given.command);

    return {
      workdir: string(given.workdir) ?? directory,
      ...(command !== undefined && { command }),
    };
  }

  const running =
    part?.name === "execute" ? scriptCall(request, part) : undefined;

  const tool = part?.name === "execute" ? running?.tool : part?.name;

  if (tool === undefined || !isNamed(request.action, tool))
    return { workdir: directory };

  const input = part?.name === "execute" ? running?.input : part?.state.input;

  // Half a call names nothing: another one could start the same way
  if (input !== undefined && cut.test(JSON.stringify(input)))
    return { workdir: directory };

  const fieldsGiven = fields(input);

  return {
    workdir:
      string(fieldsGiven.directory) ?? string(fieldsGiven.workdir) ?? directory,
    ...(input !== undefined && { input }),
  };
};

interface Found {
  readonly asked: Asked;
  /** What the call was given, which names its branch and repository. */
  readonly input: Json | undefined;
}

const asked = (
  request: Prompt,
  part: Part | undefined,
  directory: string,
): Found => {
  const given = fields(part?.state.input);
  const summary = string(request.metadata?.command);

  if (part?.name === "shell" || part?.name === "bash") {
    const command = string(given.command);

    if (command !== undefined)
      return {
        asked: shellAsked(request, command, string(given.workdir)),
        input: given,
      };
  }

  if (part?.name === "execute") {
    const call = scriptCall(request, part);
    const source = string(given.code);

    if (call !== undefined)
      return {
        asked: {
          ...callAsked(call.tool, call.input),
          ...(source !== undefined && {
            scripts: [
              {
                language: "js",
                code: source,
                label: `Script (${counted(lines(source), "line")})`,
              },
            ],
          }),
        },
        input: call.input,
      };

    const script = summary ?? source;

    if (script !== undefined)
      return {
        asked: {
          tool: "execute",
          sentence: "Run a script of tool calls",
          code: script,
          language: "js",
        },
        input: given,
      };
  }

  const edit = editAsked(request, part, directory);

  if (edit !== undefined && (request.action === "edit" || part !== undefined))
    return { asked: edit, input: given };

  if (part !== undefined)
    return { asked: callAsked(part.name, part.state.input), input: given };

  // The call couldn't be read: the prompt's own words are all there is
  const own =
    summary ??
    (request.resources.length > 0
      ? request.resources.join("\n")
      : (string(request.message) ?? request.action));

  return {
    asked: {
      tool: shownAction(request.action),
      sentence: `Allow ${span(shownAction(request.action))}`,
      code: own,
      language: "text",
    },
    input: undefined,
  };
};

const quiet = new Set(["read", "glob", "grep", "skill", "list"]);

/** A finished call in a line. */
const stepOf = (part: Part) => {
  const given = fields(part.state.input);
  const metadata = fields(part.state.metadata);
  const failed = part.state.status === "error" ? " (failed)" : "";

  if (part.name === "shell" || part.name === "bash") {
    const command = string(given.command);

    if (command === undefined) return undefined;

    const code = integer(metadata.exit);
    const exit = code === undefined ? failed : ` (exit ${code})`;

    return `Ran ${span(clip(redactSecrets(command).split("\n")[0] ?? "", 70))}${exit}`;
  }

  if (part.name === "edit" || part.name === "write") {
    const path = string(given.path);

    return path === undefined
      ? undefined
      : `${part.name === "edit" ? "Edited" : "Wrote"} ${span(basename(path))}${failed}`;
  }

  if (part.name === "execute") {
    const calls = Option.match(callsOf(part.state.metadata), {
      onNone: () => [],
      onSome: (found) => found.toolCalls.map((call) => call.tool),
    });

    const names = [...new Set(calls)];

    return names.length === 0
      ? undefined
      : `Ran ${names.slice(0, 4).map(span).join(", ")}${names.length > 4 ? ", \u2026" : ""}${failed}`;
  }

  return `Used ${span(part.name)}${failed}`;
};

const recentOf = (messages: ReadonlyArray<Spoken>, pending: string) =>
  messages
    .toReversed()
    .flatMap(partsOf)
    .filter(
      (part) =>
        part.id !== pending &&
        !quiet.has(part.name) &&
        (part.state.status === "completed" || part.state.status === "error"),
    )
    .flatMap((part) => {
      const step = stepOf(part);

      return step === undefined ? [] : [step];
    })
    .slice(-3);

const saidOf = (messages: ReadonlyArray<Spoken>) => {
  for (const message of messages) {
    if (message.type !== "assistant") continue;

    const said = (message.content ?? [])
      .flatMap((part) => Option.toArray(textOf(part)))
      .findLast((part) => part.text.trim() !== "");

    if (said !== undefined) return said.text;
  }

  return undefined;
};

const worktree =
  /\/(?:upkeep-worktrees|\.herdr\/worktrees\/[^/\s]+)\/([A-Za-z0-9._-]+)/g;

const pushed =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:push(?:\s+-\S+)*\s+[\w.-]+|checkout(?:\s+-[bB])?|switch(?:\s+-c)?|rebase)\s+([A-Za-z0-9][\w./-]*)/g;

const trunks = new Set(["main", "master", "dev"]);

/** What the call and the turn name, for finding the piece of work. */
const refsOf = (
  input: Json | undefined,
  code: string,
  directory: string,
  messages: ReadonlyArray<Spoken>,
): PermissionRefs => {
  const given = fields(input);
  const workdir = string(given.workdir) ?? directory;

  const mention = /\b([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)#(\d+)\b/.exec(
    code,
  );

  const repo =
    string(given.repo) ??
    mention?.[1] ??
    /--repo[ =]([\w.-]+\/[\w.-]+)/.exec(code)?.[1];

  const branches = [
    string(given.head)?.replace(/^[^:]*:/, ""),
    string(given.branch),
    ...[...`${workdir}\n${code}`.matchAll(worktree)].map((match) => match[1]),
    ...[...code.matchAll(pushed)].map((match) => match[1]),
  ].filter(
    (branch): branch is string => branch !== undefined && !trunks.has(branch),
  );

  const numbers = [
    integer(given.number),
    mention === null ? undefined : Number(mention[2]),
  ].filter((number) => number !== undefined);

  const woke = messages.find((message) => message.type === "user")?.text;
  const threads = woke?.match(/\bmsg_[0-9A-Z]{20,}\b/g) ?? [];

  return {
    ...(repo !== undefined && { repo }),
    ...(branches.length > 0 && { branches: [...new Set(branches)] }),
    ...(numbers.length > 0 && { numbers: [...new Set(numbers)] }),
    ...(threads.length > 0 && { threads: [...new Set(threads)] }),
  };
};

/** Hides secrets in everything a person is shown, and says when it did. */
export const hideSecrets = (
  context: typeof PermissionContext.Type,
): typeof PermissionContext.Type => {
  let hidden = context.hidden === true;

  const hide = (text: string) => {
    const made = redactSecrets(text);

    if (made !== text) hidden = true;

    return made;
  };

  const made: typeof PermissionContext.Type = {
    ...context,
    sentence: hide(context.sentence),
    ...(context.action !== undefined && { action: hide(context.action) }),
    ...(context.resources !== undefined && {
      resources: context.resources.map(hide),
    }),
    ...(context.save !== undefined && { save: context.save.map(hide) }),
    ...(context.askedBy !== undefined && {
      askedBy: redactAskedBy(context.askedBy, hide),
    }),
    code: hide(context.code),
    sessionTitle: hide(context.sessionTitle),
    ...(context.detail !== undefined && { detail: hide(context.detail) }),
    ...(context.workdir !== undefined && { workdir: hide(context.workdir) }),
    ...(context.why !== undefined && { why: hide(context.why) }),
    ...(context.said !== undefined && { said: hide(context.said) }),
    ...(context.recent !== undefined && { recent: context.recent.map(hide) }),
    ...(context.scripts !== undefined && {
      scripts: context.scripts.map((script) => ({
        ...script,
        code: hide(script.code),
      })),
    }),
  };

  return hidden ? { ...made, hidden } : made;
};

/** What a command keeps of the cap however long its scripts are. */
const commandRoom = 2000;

/**
 * How many of a command's characters are read in neither its start nor a
 * script, which is a part of it and not counted again.
 */
const leftOut = (
  command: string,
  start: number,
  scripts: ReadonlyArray<{ readonly whole: string; readonly shown: number }>,
) => {
  let read = start;
  let until = start;
  let from = 0;

  for (const script of scripts) {
    const at = command.indexOf(script.whole, from);

    // One the shell unquoted isn't found as written, so only its length counts
    if (at === -1) {
      read += script.shown;
      continue;
    }

    read += Math.max(0, at + script.shown - Math.max(at, until));
    until = Math.max(until, at + script.shown);
    from = at + script.whole.length;
  }

  return Math.max(0, command.length - read);
};

export interface Read {
  readonly request: Prompt;
  /** Newest first, holding the message the prompt names. */
  readonly messages: ReadonlyArray<Spoken>;
  readonly sessionTitle: string;
  readonly machine: string;
  /** The session's folder. */
  readonly directory: string;
}

/** A folder as its lasting answers name it, where it may have one. */
const folderSpan = (path: string) =>
  span(
    (lastingFolder(path) ?? path).replace(/^external_directory |\/\*$/g, ""),
  );

export const permissionContext = (read: Read): PermissionContext => {
  const part = pendingPart(read.request, read.messages);
  const call = pullCallOf(read.request);

  const { asked: what, input } =
    call === undefined
      ? asked(read.request, part, read.directory)
      : pullAsked(call);

  const said = saidOf(read.messages);
  const recent = recentOf(read.messages, part?.id ?? "");
  const refs = refsOf(input, what.code, read.directory, read.messages);

  const outside = read.request.action === "external_directory";

  const own = string(read.request.message);

  const askedBy =
    what.tool === "shell" ? parseAskedBy(read.request.message) : undefined;

  const detail =
    what.detail ??
    (what.tool === "shell" || own === undefined ? undefined : oneLine(own));

  const whole = hideSecrets({
    id: read.request.id,
    sentence: outside
      ? `Reach outside the project folder: ${read.request.resources.slice(0, 3).map(folderSpan).join(", ")}`
      : what.sentence,
    tool: what.tool,
    code: what.code,
    language: what.language,
    sessionTitle: read.sessionTitle,
    machine: read.machine,
    ...(detail !== undefined && { detail }),
    ...(askedBy !== undefined && { askedBy }),
    ...(what.workdir !== undefined && { workdir: what.workdir }),
    ...(what.scripts !== undefined && { scripts: what.scripts }),
    ...(said !== undefined && { said }),
    ...(recent.length > 0 && { recent }),
    ...(Object.keys(refs).length > 0 && { refs }),
    action: read.request.action,
    resources: read.request.resources,
    ...(read.request.save != null && { save: read.request.save }),
    ...((call !== undefined || read.request.metadata?.required === true) && {
      required: true,
    }),
  });

  // Cut after the secrets are hidden, so a cut never splits one. The scripts
  // are what gets read, so the command has what they leave, and never nothing
  let room = codeCap - Math.min(whole.code.length, commandRoom);

  const scripts = whole.scripts?.flatMap((script) => {
    const kept = script.code.slice(0, room);

    room -= kept.length;

    return kept === "" ? [] : [{ ...script, code: kept }];
  });

  const code = whole.code.slice(
    0,
    codeCap - (scripts ?? []).reduce((sum, each) => sum + each.code.length, 0),
  );

  // A shell command's scripts are parts of it; a tool call's script isn't
  const over =
    what.tool === "shell"
      ? leftOut(
          whole.code,
          code.length,
          (scripts ?? []).map((script, index) => ({
            whole: whole.scripts?.[index]?.code ?? "",
            shown: script.code.length,
          })),
        )
      : whole.code.length -
        code.length +
        (whole.scripts ?? []).reduce(
          (sum, script, index) =>
            sum + script.code.length - (scripts?.[index]?.code.length ?? 0),
          0,
        );

  return {
    ...whole,
    code,
    ...(scripts !== undefined && { scripts }),
    ...(whole.said !== undefined && {
      said: clip(withoutIds(oneLine(whole.said)), 300),
    }),
    ...(whole.recent !== undefined && {
      recent: whole.recent.map(withoutIds),
    }),
    ...(over > 0 && {
      truncated: `Cut at ${codeCap} characters: ${over} more aren't shown here.`,
    }),
  };
};

export const permissionTitle = (context: PermissionContext) =>
  clip(`${context.sessionTitle} asks: ${plainSentence(context.sentence)}`, 200);

/** The command on one line, which the list and the card show first, then what it does. */
export const permissionSummary = (context: PermissionContext) =>
  [
    context.language === "diff" || context.language === "text"
      ? plainSentence(context.sentence)
      : clip(context.code.trim().replace(/\s*\n\s*/g, " \u23ce "), 2000),
    plainSentence(context.sentence),
  ].join("\n");

export const permissionNotification = (context: PermissionContext) => ({
  title: clip(
    `${context.sessionTitle}: ${plainSentence(context.sentence)}`,
    100,
  ),
  body: clip(
    [
      context.workTitle ?? context.repo ?? context.machine,
      context.language === "bash"
        ? oneLine(context.code.trim().split("\n")[0] ?? "")
        : (context.detail ?? plainSentence(context.sentence)),
    ].join(" \u00b7 "),
    200,
  ),
});

const wordJoiner = "\u2060";

/** `:::` opens and closes a card, so its colons are kept apart. */
const unfenced = (text: string) =>
  text.replaceAll(":::", `:${wordJoiner}:${wordJoiner}:`);

/**
 * What the Inbox links by itself: an address's `://`, `www.`, a domain's or a
 * file's ending, an `@name` and a `#1` or `!1`. A word joiner after each
 * mark reads the same and links nothing.
 */
export const unlinked = (text: string) =>
  text.replace(
    /:(?=\/\/)|(?<=www)\.|\.(?=\p{L})|@(?=\p{L})|[#!](?=\d)/giu,
    `$&${wordJoiner}`,
  );

/** What may follow a file's name to the end of its span: a line, a range or a column, and an anchor. */
const place = "(?::\\d+(?:-\\d+|:\\d+)?)?(?:#[^`]*)? *`+$";

/** A file's ending, or the name of one that has none. */
const fileName = new RegExp(
  `\\.(?=[a-z][a-z0-9]*${place})|(?<=docker|make|rake|gem|proc|vagrant|brew|just)(?=file${place})`,
  "gi",
);

/** A code span of one word that names a file opens it, and nothing else in code links. */
const unopened = (code: string) =>
  /^`+ *[^\s`]+ *`+$/.test(code)
    ? code.replace(fileName, `$&${wordJoiner}`)
    : code;

/**
 * The Inbox matches a link's brackets through code spans too, so a span with
 * an unpaired one would break the link around it.
 */
const unpaired = (code: string) => {
  let open = 0;

  for (const [mark] of code.matchAll(/\\.|[[\]]/g)) {
    if (mark === "[") open++;

    if (mark === "]" && --open < 0) return true;
  }

  return open !== 0;
};

/**
 * Someone else's words on the card: their code spans stay, and nothing else in
 * them means anything. Only in a table does a code span's pipe need its
 * backslash; anywhere else it would show.
 */
export const literal = (text: string, inTable = false) => {
  const flat = oneLine(text);

  const tame = (plain: string) =>
    unlinked(plain.replace(/[\\`*_[\]|]/g, "\\$&").replaceAll("<", "&lt;"));

  let made = "";
  let read = 0;

  for (const match of flat.matchAll(codeSpans)) {
    // Left in with the words around it, which are escaped
    if (unpaired(match[0])) continue;

    const code = unopened(match[0]);

    made +=
      tame(flat.slice(read, match.index)) +
      (inTable ? code.replaceAll("|", "\\|") : code);
    read = match.index + match[0].length;
  }

  return unfenced(made + tame(flat.slice(read))).replace(
    /^(?=[#>=]|[+-](?:\s|$)|~~~)/,
    "\\",
  );
};

/** A fence longer than any run of backticks inside. */
export const fenced = (code: string, language: string) => {
  const longest = Math.max(
    2,
    ...[...code.matchAll(/`+/g)].map((run) => run[0].length),
  );

  const fence = "`".repeat(longest + 1);

  return `${fence}${language}\n${code.replace(/\n$/, "")}\n${fence}`;
};

/** A line the Inbox reads as the card's own even in a code block: its end, a choice or the recommendation. */
const cardLine =
  /^\s*(?::::\s*$|(?:[-*+]|\d+[.)])\s+\[[ xX]?\]|recommended:)/im;

/**
 * A code block on the card. One with such a line goes in a quote, where the
 * Inbox reads none of them and the block copies as it was written.
 */
const onCard = (code: string, language: string) => {
  const block = fenced(code, language);

  return cardLine.test(code) ? block.replace(/^/gm, "> ") : block;
};

/** Whether a block is short enough to show without a press. */
const short = (code: string, [most, long]: readonly [number, number]) =>
  lines(code) <= most && code.length <= long;

/** A script or a diff is read line by line, so longer lines don't fold it as soon. */
const limits = {
  command: [openLines, openChars],
  script: [openLines, openChars * 2],
  diff: [openLines * 2, openChars * 3],
} as const;

/** A block that's never folded. */
const unfolded = [Infinity, Infinity] as const;

/** What the whole block is called when it's folded. */
const wholeNames = new Map([
  ["bash", "Full command"],
  ["diff", "Full diff"],
  ["js", "Full call"],
]);

export interface Card {
  /** The choices' own lines, without their boxes. */
  readonly choices: ReadonlyArray<string>;
  readonly recommended?: string | undefined;
  /** What the choices put at risk, said above them. */
  readonly stakes?: string | undefined;
  /** The scripts are shown whole, to be read before answering for the rest of one. */
  readonly scriptOpen?: boolean | undefined;
}

const inboxAskedBy = (askedBy: NonNullable<PermissionContext["askedBy"]>) => {
  const [only] = askedBy.parts;

  if (
    askedBy.parts.length === 1 &&
    only !== undefined &&
    askedBy.text === undefined
  ) {
    const why = cardReasonOf(only);

    return [
      `Asked because of ${span(only.part)}${why === undefined ? "" : `: ${literal(why)}`}`,
      "",
    ];
  }

  if (askedBy.parts.length === 0 && askedBy.text !== undefined)
    return [`Asked because of: ${literal(askedBy.text)}`, ""];

  return [
    "Asked because of:",
    ...askedBy.parts.map((part) => {
      const why = cardReasonOf(part);

      return `- ${span(part.part)}${why === undefined ? "" : `: ${literal(why)}`}`;
    }),
    ...(askedBy.text === undefined ? [] : [`- ${literal(askedBy.text)}`]),
    "",
  ];
};

/** The Inbox card: all of it inside the question, since a card is often shown alone. */
export const permissionCard = (context: PermissionContext, card: Card) => {
  const { asker, upkeepUrl } = context;

  /** A name linked to a chat in Upkeep, the only address of it that opens from the Inbox. */
  const toChat = (name: string, session?: string) =>
    linked(
      literal(name, true),
      asker === undefined || upkeepUrl === undefined
        ? undefined
        : remoteChat(upkeepUrl, asker.coordinator, session),
    );

  const work =
    context.workTitle === undefined
      ? context.unsure
      : context.workThread === undefined
        ? literal(context.workTitle, true)
        : threadLinks(
            literal(context.workTitle, true),
            context.workThread,
            context.inboxUrl,
          );

  const rows = [
    [
      "Asked by",
      `${toChat(context.sessionTitle, asker?.session)} (${[
        context.coordinator === undefined
          ? undefined
          : toChat(context.coordinator),
        context.machine === undefined
          ? undefined
          : literal(context.machine, true),
      ]
        .filter((each) => each !== undefined)
        .join(", ")})`,
    ],
    ["Work", work],
    ["Repository", context.repo === undefined ? undefined : context.repo],
    [
      "Working directory",
      context.workdir === undefined
        ? undefined
        : span(context.workdir).replaceAll("|", "\\|"),
    ],
    [
      "Why",
      context.why === undefined
        ? undefined
        : literal(clip(withoutIds(oneLine(context.why)), 200), true),
    ],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : [`| ${name} | ${value} |`],
  );

  const scripts = (context.scripts ?? []).map((script) => ({
    label: script.label,
    name: script.label,
    code: script.code,
    language: script.language,
    limit: card.scriptOpen === true ? unfolded : limits.script,
  }));

  const own = {
    label: context.language === "bash" ? "Command" : undefined,
    name: `${wholeNames.get(context.language) ?? "All of it"} (${counted(lines(context.code), "line")})`,
    code: context.code,
    language: context.language,
    limit: context.language === "diff" ? limits.diff : limits.command,
  };

  // A command's scripts are read before it; a script's call is what's asking
  const blocks =
    context.language === "bash" ? [...scripts, own] : [own, ...scripts];

  const shown = blocks.filter((block) => short(block.code, block.limit));
  const folded = blocks.filter((block) => !short(block.code, block.limit));
  const recent = context.recent ?? [];

  const headings = [
    ...folded.map((block) => block.name),
    ...(recent.length === 0
      ? []
      : [`what just happened (${counted(recent.length, "step")})`]),
  ];

  const details =
    headings.length === 0
      ? []
      : [
          `Details: ${headings.join(", ").replace(/^w/, "W")}`,
          "",
          ...folded.flatMap((block) => [
            `${block.name}:`,
            "",
            onCard(block.code, block.language),
            "",
          ]),
          ...(recent.length === 0
            ? []
            : [
                ...(folded.length === 0 ? [] : ["Before this:", ""]),
                ...recent.map(
                  (step, index) => `${index + 1}. ${unfenced(step)}`,
                ),
                "",
              ]),
        ];

  return [
    ":::question",
    `${context.sentence}?`,
    "",
    ...(context.detail === undefined ? [] : [literal(context.detail), ""]),
    ...(context.hidden === true
      ? ["A secret in this command is hidden.", ""]
      : []),
    "| | |",
    "| --- | --- |",
    ...rows,
    "",
    ...(context.said === undefined
      ? []
      : [`Last said: ${literal(context.said)}`, ""]),
    ...(context.askedBy === undefined ? [] : inboxAskedBy(context.askedBy)),
    ...shown.flatMap((block) => [
      ...(context.scripts === undefined || block.label === undefined
        ? []
        : [`${block.label}:`, ""]),
      onCard(block.code, block.language),
      "",
    ]),
    ...(context.truncated === undefined ? [] : [context.truncated, ""]),
    `Stopped: ${literal(context.sessionTitle)} is waiting on this permission`,
    ...(card.stakes === undefined ? [] : [`Stakes: ${card.stakes}`]),
    ...(context.noLasting === undefined ? [] : ["", context.noLasting]),
    "",
    ...details,
    ...card.choices.map((choice) => `- [ ] ${choice}`),
    "",
    ...(card.recommended === undefined
      ? []
      : [`Recommended: ${card.recommended}`]),
    ":::",
  ].join("\n");
};
