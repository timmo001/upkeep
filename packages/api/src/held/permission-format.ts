/**
 * Pure: a permission prompt as facts a person can decide on. It reads the
 * prompt, the tool call that raised it and the session's newest messages,
 * and writes the card and the notification. Nothing here is guessed: what
 * isn't in those is left out.
 */
import { Option, Schema } from "effect";
import { redactSecrets } from "./redact.ts";
import type {
  PermissionContext,
  PermissionRefs,
  PermissionScript,
} from "./Schema.ts";
import {
  basename,
  commandsOf,
  type Script,
  scriptsOf,
  unwrap,
} from "./shell.ts";

/** A permission as OpenCode lists it. */
export interface Prompt {
  readonly id: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly message?: string | null | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | null | undefined;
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
  readonly content?: ReadonlyArray<unknown> | undefined;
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
    input: Schema.optionalKey(Schema.Unknown),
    metadata: Schema.optionalKey(Schema.Unknown),
  }),
});

type Part = typeof Part.Type;

const Text = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const Fields = Schema.Record(Schema.String, Schema.Unknown);

const Calls = Schema.Struct({
  toolCalls: Schema.Array(
    Schema.Struct({
      tool: Schema.String,
      status: Schema.String,
      input: Schema.optionalKey(Schema.Unknown),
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
const fieldsOf = Schema.decodeUnknownOption(Fields);
const callsOf = Schema.decodeUnknownOption(Calls);
const filesOf = Schema.decodeUnknownOption(Files);

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  Option.getOrElse(fieldsOf(value), () => ({}));

const string = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;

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

export const plainSentence = (sentence: string) =>
  sentence.replaceAll("`", "");

/** A value as it would be written in the script, its long strings on their own lines. */
const written = (value: unknown, indent: string): string => {
  const deeper = `${indent}  `;

  if (typeof value === "string")
    return value.includes("\n")
      ? `\`${value.replace(/[\\`]|\$\{/g, "\\$&")}\``
      : JSON.stringify(value);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";

    return `[\n${value.map((each) => `${deeper}${written(each, deeper)},\n`).join("")}${indent}]`;
  }

  if (typeof value !== "object" || value === null)
    return String(JSON.stringify(value));

  const entries = Object.entries(value);

  if (entries.length === 0) return "{}";

  return `{\n${entries
    .map(
      ([key, each]) =>
        `${deeper}${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${written(each, deeper)},\n`,
    )
    .join("")}${indent}}`;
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

/** A command in a few words: its program, with a subcommand or the script it runs. */
const nameOf = (command: string) => {
  const [first, second] = unwrap(commandsOf(command)[0]?.words ?? []);

  if (first === undefined) return oneLine(command).split(" ")[0] ?? "";

  const program = basename(first);

  if (programsKnown.has(program) && /^[a-z][a-z0-9_-]+$/.test(second ?? ""))
    return `${program} ${second}`;

  if (interpreters.test(program) && /^[^-].*\.\w+$/.test(second ?? ""))
    return `${program} ${basename(second ?? "")}`;

  return program;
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

  const commands =
    request.resources.length > 0
      ? request.resources
      : commandsOf(command).map((each) => each.words.join(" "));

  const names = commands.map(nameOf).filter((name) => name !== "");
  const [script] = found;
  const others = Math.max(0, commands.length - found.length);

  const scripted =
    found.length === 1 && script !== undefined
      ? `a ${languages[script.language]} script`
      : `${found.length} scripts`;

  const unique = [...new Set(names)];

  const sentence =
    found.length > 0
      ? `Run ${scripted}${others > 0 ? ` and ${counted(others, "command")}` : ""}${script?.host === undefined ? "" : ` over SSH on ${span(script.host)}`}`
      : commands.length <= 1
        ? `Run ${span(names[0] ?? command)}`
        : `Run ${commands.length} commands (${unique.slice(0, 4).map(span).join(", ")}${unique.length > 4 ? ", \u2026" : ""})`;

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

const verbs: Readonly<
  Record<
    string,
    (on: string | undefined, input: Readonly<Record<string, unknown>>) => string
  >
> = {
  "gh.pr_create": (on) =>
    on === undefined ? "Open a pull request" : `Open a pull request on ${on}`,
  "gh.issue_create": (on) =>
    on === undefined ? "Open an issue" : `Open an issue on ${on}`,
  "gh.pr_merge": (on) =>
    on === undefined ? "Merge a pull request" : `Merge ${on}`,
  "gh.pr_comment": (on) =>
    on === undefined ? "Comment on a pull request" : `Comment on ${on}`,
  "gh.issue_comment": (on) =>
    on === undefined ? "Comment on an issue" : `Comment on ${on}`,
  "gh.release_create": (on, input) =>
    [
      "Create release",
      string(input.tag) === undefined ? undefined : span(String(input.tag)),
      on === undefined ? undefined : `on ${on}`,
    ]
      .filter((word) => word !== undefined)
      .join(" "),
};

const callAsked = (tool: string, input: unknown): Asked => {
  const given = fields(input);
  const repo = string(given.repo);

  const on =
    repo === undefined
      ? undefined
      : span(
          typeof given.number === "number" ? `${repo}#${given.number}` : repo,
        );

  const title = string(given.title);
  const head = string(given.head);
  const base = string(given.base);

  const detail = [
    title === undefined ? undefined : `"${oneLine(title)}"`,
    head === undefined || base === undefined
      ? undefined
      : `from ${head} into ${base}`,
  ]
    .filter((each) => each !== undefined)
    .join(", ");

  return {
    tool,
    sentence:
      verbs[tool]?.(on, given) ??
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

  const code =
    files?.map((file) => file.patch.replace(/\n$/, "")).join("\n") ??
    (typeof given.oldString === "string" && typeof given.newString === "string"
      ? replaced(shown ?? "", given.oldString, given.newString)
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

const asked = (
  request: Prompt,
  part: Part | undefined,
  directory: string,
): { readonly asked: Asked; readonly input: unknown } => {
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
    const call = runningCall(request, part);

    if (call !== undefined)
      return {
        asked: callAsked(call.tool, call.input),
        input: call.input,
      };

    const script = summary ?? string(given.code);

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
      tool: request.action,
      sentence: `Allow ${span(request.action)}`,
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

    const exit =
      typeof metadata.exit === "number" ? ` (exit ${metadata.exit})` : failed;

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
  input: unknown,
  code: string,
  directory: string,
  messages: ReadonlyArray<Spoken>,
): PermissionRefs => {
  const given = fields(input);
  const workdir = string(given.workdir) ?? directory;

  const mention =
    /\b([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)#(\d+)\b/.exec(code);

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
    typeof given.number === "number" && Number.isInteger(given.number)
      ? given.number
      : undefined,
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
export const hideSecrets = (context: PermissionContext): PermissionContext => {
  let hidden = context.hidden === true;

  const hide = (text: string) => {
    const made = redactSecrets(text);

    if (made !== text) hidden = true;

    return made;
  };

  const made: PermissionContext = {
    ...context,
    sentence: hide(context.sentence),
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

export interface Read {
  readonly request: Prompt;
  /** Newest first, holding the message the prompt names. */
  readonly messages: ReadonlyArray<Spoken>;
  readonly sessionTitle: string;
  readonly machine: string;
  /** The session's folder. */
  readonly directory: string;
}

export const permissionContext = (read: Read): PermissionContext => {
  const part = pendingPart(read.request, read.messages);
  const { asked: what, input } = asked(read.request, part, read.directory);
  const said = saidOf(read.messages);
  const recent = recentOf(read.messages, part?.id ?? "");
  const refs = refsOf(input, what.code, read.directory, read.messages);

  const outside = read.request.action === "external_directory";

  const own = string(read.request.message);

  const detail =
    what.detail ??
    (what.tool === "shell" || own === undefined ? undefined : oneLine(own));

  const whole = hideSecrets({
    id: read.request.id,
    sentence: outside
      ? `Reach outside the project folder: ${read.request.resources.slice(0, 3).map(span).join(", ")}`
      : what.sentence,
    tool: what.tool,
    code: what.code,
    language: what.language,
    sessionTitle: read.sessionTitle,
    machine: read.machine,
    ...(detail !== undefined && { detail }),
    ...(what.workdir !== undefined && { workdir: what.workdir }),
    ...(what.scripts !== undefined && { scripts: what.scripts }),
    ...(said !== undefined && { said }),
    ...(recent.length > 0 && { recent }),
    ...(Object.keys(refs).length > 0 && { refs }),
  });

  // Cut after the secrets are hidden, so a cut never splits one
  let room = codeCap;
  let over = 0;

  const cut = (code: string) => {
    const kept = code.slice(0, room);

    room -= kept.length;
    over += code.length - kept.length;

    return kept;
  };

  const code = cut(whole.code);

  const scripts = whole.scripts?.map((script) => ({
    ...script,
    code: cut(script.code),
  }));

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
  clip(
    `${context.sessionTitle} asks: ${plainSentence(context.sentence)}`,
    200,
  );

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

/** Someone else's words as literal text on the card. */
const literal = (text: string) =>
  oneLine(text)
    .replace(/[\\`*_[\]|]/g, "\\$&")
    .replaceAll("<", "&lt;")
    .replaceAll(":::", `:${wordJoiner}:${wordJoiner}:`)
    .replace(/^(?=[#>+\-=]|~~~)/, "\\");

/** A fence longer than any run of backticks inside. */
export const fenced = (code: string, language: string) => {
  const longest = Math.max(
    2,
    ...[...code.matchAll(/`+/g)].map((run) => run[0].length),
  );

  const fence = "`".repeat(longest + 1);

  return `${fence}${language}\n${code.replace(/\n$/, "")}\n${fence}`;
};

const short = (code: string) =>
  lines(code) <= openLines && code.length <= openChars;

export interface Card {
  /** The choices' own lines, without their boxes. */
  readonly choices: ReadonlyArray<string>;
  readonly recommended?: string | undefined;
}

/** The Inbox card: all of it inside the question, since a card is often shown alone. */
export const permissionCard = (context: PermissionContext, card: Card) => {
  const work =
    context.workTitle === undefined
      ? context.unsure
      : context.workThread === undefined
        ? literal(context.workTitle)
        : `[${literal(context.workTitle)}](#thread=${context.workThread})`;

  const rows = [
    [
      "Asked by",
      `${literal(context.sessionTitle)} (${[context.coordinator, context.machine]
        .filter((each) => each !== undefined)
        .map(literal)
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
        : literal(clip(withoutIds(oneLine(context.why)), 200)),
    ],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : [`| ${name} | ${value} |`],
  );

  const blocks = [
    ...(context.scripts ?? []).map((script) => ({
      label: script.label,
      name: script.label,
      code: script.code,
      language: script.language,
    })),
    {
      label: context.language === "bash" ? "Command" : undefined,
      name: `${context.language === "bash" ? "Full command" : "All of it"} (${counted(lines(context.code), "line")})`,
      code: context.code,
      language: context.language,
    },
  ];

  const shown = blocks.filter((block) => short(block.code));
  const folded = blocks.filter((block) => !short(block.code));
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
            fenced(block.code, block.language),
            "",
          ]),
          ...(recent.length === 0
            ? []
            : [
                "Before this:",
                "",
                ...recent.map(
                  (step, index) =>
                    `${index + 1}. ${step.replaceAll(":::", `:${wordJoiner}:${wordJoiner}:`)}`,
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
    ...shown.flatMap((block) => [
      ...(context.scripts === undefined || block.label === undefined
        ? []
        : [`${block.label}:`, ""]),
      fenced(block.code, block.language),
      "",
    ]),
    ...(context.truncated === undefined ? [] : [context.truncated, ""]),
    `Stopped: ${literal(context.sessionTitle)} is waiting on this permission`,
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
