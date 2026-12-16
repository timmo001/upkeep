/**
 * What a permission prompt says about the call behind it, read from the
 * request and the agent's messages without a model: why the agent asks, what
 * the call runs, where it acts or lands, and how far it reaches (this
 * machine, somewhere else, or out in public), so you can answer it from a
 * phone without opening the session. Nothing is guessed: what can't be told
 * from the call is left out.
 */
import { Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import type * as Watch from "./workers/Watch";

/** The longest reason shown. */
const reasonLimit = 240;

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

/** Words, or nothing for a field that holds anything else. */
const Words = Schema.optionalKey(
  Schema.String.pipe(Schema.catchDecoding(() => Effect.succeedNone)),
);

/**
 * What a tool call's input or a request's metadata says about the call, as
 * far as a prompt reads it: its words, such as its command line, the folder
 * it runs in, a Code Mode program, the files or URL it touches and where an
 * artifact is published. A field holding anything else is left out, and
 * anything that isn't an object reads as nothing, such as a call's input
 * while it streams in.
 */
export const CallFields = Schema.Struct({
  description: Words,
  command: Words,
  workdir: Words,
  cwd: Words,
  code: Words,
  filePath: Words,
  filepath: Words,
  path: Words,
  root: Words,
  url: Words,
  query: Words,
  title: Words,
  provider: Words,
  destination: Words,
  visibility: Words,
  audience: Words,
  files: Schema.optionalKey(
    Schema.Array(Schema.Struct({ file: Words })).pipe(
      Schema.catchDecoding(() => Effect.succeedNone),
    ),
  ),
}).pipe(Schema.catchDecoding(() => Effect.succeedSome({})));

export type CallFields = typeof CallFields.Type;

/** A part of an OpenCode message: its text, reasoning or a tool call. */
const Part = Schema.Struct({
  type: Schema.String,
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ input: Schema.optionalKey(CallFields) })),
  ),
});

export type Part = typeof Part.Type;

/** The assistant message a request's tool call is in. */
export const AskingMessage = Schema.Struct({
  data: Schema.Struct({
    content: Schema.optionalKey(Schema.Array(Part)),
  }),
});

/** A session's latest messages, newest first. */
export const RecentMessages = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.String,
      content: Schema.optionalKey(Schema.NullOr(Schema.Array(Part))),
    }),
  ),
});

/**
 * The parts of the messages before the asking one in the same turn, nearest
 * first, from a session's latest messages: back to the message you sent.
 */
export const turnBefore = (
  messages: (typeof RecentMessages.Type)["data"],
  asking: string,
): ReadonlyArray<ReadonlyArray<Part>> => {
  const at = messages.findIndex((message) => message.id === asking);

  if (at < 0) return [];

  const after = messages.slice(at + 1);
  const user = after.findIndex((message) => message.type === "user");

  return (user < 0 ? after : after.slice(0, user))
    .filter((message) => message.type === "assistant")
    .map((message) => message.content ?? []);
};

/** The fields of `CallFields` that hold words. */
type WordField = Exclude<keyof CallFields, "files">;

/** The first of `keys` holding words, trimmed. */
const textOf = (fields: CallFields, ...keys: ReadonlyArray<WordField>) =>
  keys.map((key) => fields[key]?.trim() ?? "").find((value) => value !== "") ??
  null;

/** A line's words, so one line that only repeats another is found. */
const wordsOf = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[\s._:,]+/)
      .filter((word) => word !== ""),
  );

/** Whether every word of `text` is already in `said`. */
const repeats = (text: string, said: string) => {
  const known = wordsOf(said);

  return [...wordsOf(text)].every((word) => known.has(word));
};

/** The tool call that asked, among its message's parts. */
const callAt = (
  request: Pick<Watch.PermissionRequest, "source">,
  parts: ReadonlyArray<Part>,
) =>
  request.source === undefined
    ? -1
    : parts.findIndex(
        (part) => part.type === "tool" && part.id === request.source?.id,
      );

/**
 * Why an agent asks, in a line and without a model: the request's own
 * message when a plugin or policy set one that says more than the action,
 * else the tool call's description, else what the agent last said before the
 * call in this turn, even a message or two back, as when it retried the call
 * without a word, else its last reasoning. None rather than repeating the
 * action back.
 */
export const reasonOf = (
  request: Pick<
    Watch.PermissionRequest,
    "message" | "source" | "action" | "resources"
  >,
  parts: ReadonlyArray<Part>,
  earlier: ReadonlyArray<ReadonlyArray<Part>> = [],
): string | null => {
  const given = request.message?.trim() ?? "";

  if (
    given !== "" &&
    !repeats(given, [request.action, ...request.resources].join(" "))
  )
    return clip(given, reasonLimit);

  const at = callAt(request, parts);
  const input = parts[at]?.state?.input ?? {};
  const description = at < 0 ? null : textOf(input, "description");

  if (description !== null) return clip(description, reasonLimit);

  const turn = [parts.slice(0, Math.max(at, 0)), ...earlier];

  const last = (type: string) =>
    turn
      .map((each) =>
        each.findLast(
          (part) => part.type === type && (part.text ?? "").trim() !== "",
        ),
      )
      .find((part) => part !== undefined);

  const said = last("text") ?? last("reasoning");

  return said === undefined ? null : clip(said.text ?? "", reasonLimit);
};

/** The longest command shown. */
const commandLimit = 200;

/** A command's words, quotes taken off, with `;` standing between its commands. */
const tokensOf = (command: string) => {
  const out: Array<string> = [];
  let word = "";
  let quoted = false;
  let quote: string | null = null;

  const end = () => {
    if (word !== "" || quoted) out.push(word);

    word = "";
    quoted = false;
  };

  for (let at = 0; at < command.length; at += 1) {
    const char = command[at] ?? "";

    if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (/\s/.test(char) && char !== "\n") {
      end();
    } else if (char === "\n" || char === ";" || char === "|" || char === "&") {
      end();

      if (command[at + 1] === char) at += 1;

      out.push(";");
    } else {
      word += char;
    }
  }

  end();

  return out;
};

/** The commands of a command line, each its words. */
const commandsOf = (command: string) =>
  tokensOf(command)
    .reduce<Array<Array<string>>>(
      (all, token) => {
        if (token === ";") all.push([]);
        else all.at(-1)?.push(token);

        return all;
      },
      [[]],
    )
    .filter((words) => words.length > 0);

/** Words that run the command after them, such as `sudo`. */
const runners = new Set([
  "sudo",
  "pkexec",
  "doas",
  "env",
  "nice",
  "nohup",
  "command",
  "exec",
  "time",
]);

/** A command without what runs it, such as `sudo`, `FOO=1` or `timeout 5`. */
const bare = (words: ReadonlyArray<string>) => {
  let at = 0;

  while (at < words.length) {
    const word = words[at] ?? "";

    if (runners.has(word) || /^\w+=/.test(word)) at += 1;
    else if (word === "timeout") at += 2;
    else break;
  }

  return words.slice(at);
};

/** A path made absolute against `cwd`, or as given when it starts at `~`. */
const resolve = (cwd: string, target: string) => {
  if (target.startsWith("~")) return target;

  const joined = target.startsWith("/") ? target : `${cwd}/${target}`;

  const parts = joined.split("/").reduce<Array<string>>((all, part) => {
    if (part === "..") all.pop();
    else if (part !== "" && part !== ".") all.push(part);

    return all;
  }, []);

  return `/${parts.join("/")}`;
};

/** Whether an absolute path is in `directory`; one from `~` can't be told. */
const inside = (path: string, directory: string) =>
  !path.startsWith("/") ||
  path === directory ||
  path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

/** A local path, saying so when it's outside the session's folder. */
const placed = (path: string, directory: string) =>
  inside(path, directory) ? path : `${path} (outside ${directory})`;

/** The `owner/repo` in a GitHub address or a word such as `owner/repo#12`. */
export const repoIn = (text: string) => {
  const url = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(
    text,
  );

  if (url?.[1] !== undefined) return url[1];

  return /^([\w.-]+\/[\w.-]+?)(?:#\d+)?[,.:;]?$/.exec(text)?.[1] ?? null;
};

/** What GitHub says about a repository a prompt reaches. */
export interface RepoFacts {
  readonly private: boolean;
  /** Its size in KB, as GitHub counts it. */
  readonly size: number;
}

/**
 * Something a call does that says how far it reaches: cloning a repository,
 * writing to one on GitHub, pushing to a remote, touching local paths, or a
 * reach told from the call alone.
 */
type Act =
  | { readonly kind: "clone"; readonly repo: string | null }
  | {
      readonly kind: "github";
      readonly repo: string | null;
      readonly verb: string;
      readonly bot: boolean;
      readonly where: string | null;
    }
  | {
      readonly kind: "push";
      readonly remote: string;
      readonly cwd: string;
      readonly url: string | null;
    }
  | {
      readonly kind: "local";
      readonly paths: ReadonlyArray<string>;
      /** What it does there; a checkout's change says nothing was pushed. */
      readonly does: "reads" | "changes" | "checkout";
    }
  | {
      readonly kind: "fixed";
      readonly reach: Domain.PromptReach;
      readonly text: string;
      readonly where: string | null;
    };

const fixed = (
  reach: Domain.PromptReach,
  text: string,
  where: string | null = null,
): Act => ({ kind: "fixed", reach, text, where });

/** What a GitHub write does, by its tool or `gh <noun> <verb>`. */
const githubVerbs = new Map([
  ["pr_comment", "comments on"],
  ["pr_create", "opens a pull request in"],
  ["pr_merge", "merges a pull request in"],
  ["pr_edit", "edits a pull request in"],
  ["pr_close", "closes a pull request in"],
  ["pr_review", "reviews a pull request in"],
  ["issue_create", "opens an issue in"],
  ["issue_comment", "comments on"],
  ["issue_edit", "edits an issue in"],
  ["issue_close", "closes an issue in"],
  ["comment_edit", "edits a comment in"],
  ["release_create", "publishes a release in"],
  ["release_edit", "edits a release in"],
  ["repo_edit", "changes the settings of"],
  ["repo_delete", "deletes"],
  ["label_create", "adds a label to"],
]);

/** What a GitHub write by `tool` does, in a few words. */
const githubVerb = (tool: string) => githubVerbs.get(tool) ?? "writes to";

/** `gh` subcommands that only read. */
const githubReads = new Set([
  "view",
  "list",
  "status",
  "diff",
  "checks",
  "watch",
  "browse",
  "search",
]);

/** `git` subcommands that stay in this machine's checkout. */
const gitLocal = new Set([
  "status",
  "diff",
  "log",
  "show",
  "add",
  "commit",
  "checkout",
  "switch",
  "branch",
  "merge",
  "rebase",
  "reset",
  "restore",
  "stash",
  "tag",
  "rm",
  "mv",
  "worktree",
  "cherry-pick",
  "revert",
  "clean",
  "init",
  "config",
  "blame",
  "grep",
]);

/** Commands that only touch this machine's files and processes. */
const localCommands = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "ln",
  "ls",
  "cat",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "sed",
  "awk",
  "grep",
  "rg",
  "find",
  "fd",
  "jq",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "diff",
  "tar",
  "unzip",
  "zip",
  "kill",
  "pkill",
  "pgrep",
  "ps",
  "sleep",
  "date",
  "pwd",
  "which",
  "export",
]);

/** The arguments that aren't flags. */
const operands = (words: ReadonlyArray<string>) =>
  words.filter((word) => !word.startsWith("-"));

/** The value of a flag such as `--repo x`, `--repo=x` or `-R x`. */
const flag = (
  words: ReadonlyArray<string>,
  ...names: ReadonlyArray<string>
) => {
  for (const [at, word] of words.entries()) {
    const [name, value] = word.split("=", 2);

    if (name !== undefined && names.includes(name))
      return value ?? words[at + 1] ?? null;
  }

  return null;
};

/** Listening on every network interface, with its port when it's given. */
const listening = (words: ReadonlyArray<string>): Act | null => {
  const open = words.find((word) =>
    /(^|[=:/])(0\.0\.0\.0|\[?::\]?)(:|$)/.test(word),
  );

  if (open === undefined) return null;

  const port =
    /:(\d+)$/.exec(open)?.[1] ?? flag(words, "--port", "-p", "--listen-port");

  return fixed(
    "external",
    `External: listens on every network interface${port === null ? "" : ` at port ${port}`}`,
  );
};

/** A clone of `source` into `into`, or a folder named after it in `cwd`. */
const cloneOf = (
  source: string,
  into: string | undefined,
  cwd: string,
): ReadonlyArray<Act> => {
  const name = (source.split(/[/:]/).at(-1) ?? source).replace(/\.git$/, "");

  return [
    { kind: "clone", repo: repoIn(source) },
    { kind: "local", paths: [resolve(cwd, into ?? name)], does: "changes" },
  ];
};

/** What a `git` command does, run from `cwd`. */
const gitEffects = (
  args: ReadonlyArray<string>,
  cwd: string,
): ReadonlyArray<Act> | null => {
  // `-C <dir>` and `-c <setting>` come before the subcommand
  let at = 0;
  let here = cwd;

  while (args[at] === "-C" || args[at] === "-c") {
    if (args[at] === "-C") here = resolve(here, args[at + 1] ?? "");

    at += 2;
  }

  const sub = args[at] ?? "";
  const rest = args.slice(at + 1);
  const given = operands(rest);

  if (sub === "clone") {
    const source = given.find((word) => /[:/@]/.test(word)) ?? "";

    return cloneOf(source, given[given.indexOf(source) + 1], here);
  }

  if (sub === "push")
    return [
      {
        kind: "push",
        remote: given[0] ?? "origin",
        cwd: here,
        url: given[0]?.includes(":") === true ? given[0] : null,
      },
    ];

  if (sub === "fetch" || sub === "pull")
    return [
      fixed(
        "local",
        "Local only: fetches from the remote into this checkout; nothing pushed",
      ),
    ];

  return gitLocal.has(sub)
    ? [{ kind: "local", paths: [here], does: "checkout" }]
    : null;
};

const githubRead = fixed(
  "external",
  "Network read: reads from GitHub; nothing written",
);

/** What a `gh` command does, run from `cwd`. */
const ghEffects = (
  args: ReadonlyArray<string>,
  cwd: string,
): ReadonlyArray<Act> => {
  const [noun = "", verb = "", ...rest] = operands(args);
  const named = rest[0] ?? "";

  if (noun === "repo" && verb === "clone") return cloneOf(named, rest[1], cwd);

  if (noun === "repo" && verb === "create")
    return [
      args.includes("--public")
        ? fixed("public", `Public: creates a public GitHub repo ${named}`)
        : fixed(
            "external",
            `External (private): creates a private GitHub repo ${named}`,
          ),
    ];

  if (noun === "gist" && verb === "create")
    return [
      args.includes("--public") || args.includes("-p")
        ? fixed("public", "Public: creates a public gist")
        : fixed(
            "external",
            "External: creates a secret gist, readable by anyone with its link",
          ),
    ];

  if (noun === "api") {
    const method = flag(args, "-X", "--method")?.toUpperCase() ?? null;
    const endpoint = verb.replace(/^\//, "").split("/");

    const writes =
      method === null
        ? args.some((word) =>
            ["-f", "-F", "--field", "--raw-field", "--input"].includes(
              word.split("=")[0] ?? "",
            ),
          )
        : method !== "GET";

    if (!writes) return [githubRead];

    return [
      {
        kind: "github",
        repo:
          endpoint[0] === "repos"
            ? repoIn(endpoint.slice(1, 3).join("/"))
            : null,
        verb: "writes to",
        bot: false,
        where: null,
      },
    ];
  }

  if (githubReads.has(verb)) return [githubRead];

  return [
    {
      kind: "github",
      repo:
        flag(args, "--repo", "-R") ??
        rest.map(repoIn).find((each) => each !== null) ??
        null,
      verb: githubVerb(`${noun}_${verb}`),
      bot: false,
      where: null,
    },
  ];
};

const publishes = fixed(
  "public",
  "Public: publishes a package to its registry",
);

/** What a command that reaches beyond the machine does, by its program. */
const networkEffects = (
  name: string,
  args: ReadonlyArray<string>,
  cwd: string,
): ReadonlyArray<Act> | null => {
  const [sub = ""] = args;

  if (
    ["npm", "pnpm", "yarn", "bun", "deno", "cargo", "poetry", "uv"].includes(
      name,
    ) &&
    sub === "publish"
  )
    return [publishes];

  if (
    ((name === "npx" || name === "bunx") && args.includes("publish")) ||
    (name === "twine" && sub === "upload") ||
    (name === "gem" && sub === "push")
  )
    return [publishes];

  if ((name === "docker" || name === "podman") && sub === "push")
    return [fixed("external", "External: pushes an image to its registry")];

  if (name === "tailscale" && sub === "funnel")
    return [
      fixed(
        "public",
        "Public: opens a port to the internet through Tailscale Funnel",
      ),
    ];

  if (name === "tailscale" && sub === "serve")
    return [fixed("external", "External: serves a port to the tailnet")];

  if (name === "cloudflared" || name === "ngrok")
    return [
      fixed(
        "public",
        `Public: opens a tunnel to the internet through ${name === "ngrok" ? "ngrok" : "Cloudflare"}`,
      ),
    ];

  if (name === "ssh") {
    const valued = new Set(["-p", "-i", "-l", "-o", "-J", "-F", "-L", "-R"]);

    const host = args.find(
      (word, at) => !word.startsWith("-") && !valued.has(args[at - 1] ?? ""),
    );

    return host === undefined
      ? null
      : [fixed("external", `External: runs a command on ${host}`, host)];
  }

  if (name === "scp" || name === "rsync") {
    const remote = args.find(
      (word) => /^[\w.@-]+:/.test(word) && !/^\w+:\/\//.test(word),
    );

    return remote === undefined
      ? [
          {
            kind: "local",
            paths: operands(args).map((each) => resolve(cwd, each)),
            does: "changes",
          },
        ]
      : [
          fixed(
            "external",
            `External: copies files to or from ${remote.split(":")[0] ?? remote}`,
            remote,
          ),
        ];
  }

  if (["curl", "wget", "http", "https", "xh"].includes(name)) {
    const url = args.find((word) => /^https?:\/\//.test(word)) ?? null;
    const host = hostOf(url);

    const method =
      flag(args, "-X", "--request", "--method")?.toUpperCase() ?? null;

    const sends =
      (method !== null && method !== "GET" && method !== "HEAD") ||
      args.some((word) =>
        /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|--post-data|--post-file|--body-data|--body-file)$/.test(
          word.split("=")[0] ?? "",
        ),
      );

    return [
      sends
        ? fixed("external", `External: sends data to ${host}`, url)
        : fixed(
            "external",
            `Network read: fetches ${host}; sends nothing but the request`,
            url,
          ),
    ];
  }

  return null;
};

/** A URL's host, or `the web` when it has none. */
const hostOf = (url: string | null) =>
  url !== null && URL.canParse(url) ? new URL(url).host : "the web";

/** What a command this machine runs on its own files does, or none for another. */
const localEffects = (
  name: string,
  args: ReadonlyArray<string>,
  cwd: string,
): ReadonlyArray<Act> | null =>
  localCommands.has(name)
    ? [
        {
          kind: "local",
          paths: [
            ...operands(args)
              .filter((word) => /^[~./]|\//.test(word))
              .map((word) => resolve(cwd, word)),
            cwd,
          ],
          does: "changes",
        },
      ]
    : null;

/** What one command does, run from `cwd`, or none when it can't be told. */
const commandEffects = (
  words: ReadonlyArray<string>,
  cwd: string,
): ReadonlyArray<Act> | null => {
  const [program = "", ...args] = words;
  const name = program.split("/").at(-1) ?? program;
  const open = listening(words);

  let own: ReadonlyArray<Act> | null;

  if (name === "git") own = gitEffects(args, cwd);
  else if (name === "gh") own = ghEffects(args, cwd);
  else own = networkEffects(name, args, cwd) ?? localEffects(name, args, cwd);

  return open === null ? own : [...(own ?? []), open];
};

/**
 * What a command line does, command by command, following `cd`. None when
 * any part of it can't be told and nothing in it reaches beyond the machine,
 * so an unknown command is never called local.
 */
const lineEffects = (
  command: string,
  cwd: string,
): ReadonlyArray<Act> | null => {
  let here = cwd;
  let unknown = false;
  const found: Array<Act> = [];

  for (const words of commandsOf(command).map(bare)) {
    if (words[0] === "cd") {
      here = resolve(here, words[1] ?? "~");

      continue;
    }

    const effects = commandEffects(words, here);

    if (effects === null) unknown = true;
    else found.push(...effects);
  }

  const reaches = found.some(
    (effect) =>
      effect.kind === "github" ||
      effect.kind === "push" ||
      (effect.kind === "fixed" && effect.reach !== "local"),
  );

  return unknown && !reaches ? null : found;
};

/**
 * A cli-tools action, `<namespace>.<access> <tool> <target>`, such as
 * `gh.write repo_clone owner/repo`.
 */
const toolAction = (action: string) => {
  const match = /^([\w-]+)\.(\w+)\s+(\S+)(?:\s+(.*))?$/.exec(action);

  return match === null
    ? null
    : {
        namespace: match[1] ?? "",
        access: match[2] ?? "",
        tool: match[3] ?? "",
        target: match[4] ?? "",
      };
};

/** A Code Mode program's call to `tools.<namespace>.<tool>(...)`, in a line. */
export const codeCall = (code: string, namespace: string, tool: string) => {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const key = (name: string) =>
    `(?:\\.${escape(name)}|\\[\\s*["'\`]${escape(name)}["'\`]\\s*\\])`;

  const match = new RegExp(`tools${key(namespace)}${key(tool)}\\s*\\(`).exec(
    code,
  );

  if (match === null) return null;

  let depth = 0;
  let quote: string | null = null;

  for (let at = match.index + match[0].length - 1; at < code.length; at += 1) {
    const char = code[at] ?? "";

    if (quote !== null) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;

      if (depth === 0)
        return clip(code.slice(match.index, at + 1), commandLimit);
    }
  }

  return clip(code.slice(match.index), commandLimit);
};

/** Where a request's local paths are: its files, folders or the path it reads. */
const requestPaths = (
  request: Pick<Watch.PermissionRequest, "action" | "resources" | "metadata">,
  input: CallFields,
) => {
  const metadata = request.metadata ?? {};

  const files = (metadata.files ?? []).flatMap(
    (file) => file.file?.trim() ?? [],
  );

  const named =
    textOf(metadata, "filepath", "path", "root")?.split(",") ??
    [textOf(input, "filePath", "path")].flatMap((path) => path ?? []);

  // A search's resources are its pattern, not where it looks
  const searches = request.action === "glob" || request.action === "grep";

  let given: ReadonlyArray<string> = request.resources;

  if (files.length > 0) given = files;
  else if (named.length > 0 || searches) given = named;

  return given
    .map((path) => path.trim().replace(/\/?\*+$/, ""))
    .filter((path) => path !== "");
};

/** A request and the message it came from, as far as the detail needs them. */
export type Asking = Pick<
  Watch.PermissionRequest,
  "action" | "resources" | "metadata" | "save" | "source"
> & { readonly directory: string };

/** What a request does, before GitHub is asked about the repositories it reaches. */
export interface Target {
  readonly command: string | null;
  readonly cwd: string;
  readonly effects: ReadonlyArray<Act>;
}

/** What a call runs, where it runs and what it does, from the request and its tool call. */
export const targetOf = (
  request: Asking,
  parts: ReadonlyArray<Part>,
): Target => {
  const metadata = request.metadata ?? {};
  const at = callAt(request, parts);
  const input = parts[at]?.state?.input ?? {};
  const tool = toolAction(request.action);
  const given = textOf(metadata, "command");
  const ran = /^(.*) \(in (\/[^()]*)\)$/s.exec(given ?? "");
  const shell = ran?.[1] ?? given ?? textOf(input, "command");

  const cwd = resolve(
    request.directory,
    ran?.[2] ?? textOf(input, "workdir", "cwd") ?? request.directory,
  );

  const code = textOf(input, "code");

  const command =
    shell ??
    (code === null || tool === null
      ? null
      : codeCall(code, tool.namespace, tool.tool));

  const fromLine = shell === null ? null : lineEffects(shell, cwd);

  return {
    command:
      command === null || repeats(command, Domain.promptWants(request))
        ? null
        : clip(command, commandLimit),
    cwd,
    effects: [
      ...(fromLine ?? []),
      ...actionEffects(request, tool, cwd, metadata, input, shell),
    ],
  };
};

/** What the action says the call does, for a tool without a command line to read. */
const actionEffects = (
  request: Asking,
  tool: ReturnType<typeof toolAction>,
  cwd: string,
  metadata: CallFields,
  input: CallFields,
  shell: string | null,
): ReadonlyArray<Act> => {
  const { action } = request;
  const named = action.toLowerCase();

  if (tool?.namespace === "gh") {
    const [first = ""] = tool.target.split(/\s+/);
    const repo = repoIn(first);

    if (tool.tool === "repo_clone") return [{ kind: "clone", repo }];

    return [
      {
        kind: "github",
        repo,
        verb: githubVerb(tool.tool),
        bot: tool.access === "bot" || /\bbot\b/.test(shell ?? ""),
        where: repo === null ? null : `${first} on GitHub`,
      },
    ];
  }

  if (tool?.namespace === "git")
    return tool.tool === "push"
      ? [{ kind: "push", remote: "origin", cwd, url: null }]
      : [{ kind: "local", paths: [cwd], does: "checkout" }];

  if (tool?.namespace === "files") {
    const key = [tool.target, ...request.resources, shell ?? ""]
      .join(" ")
      .match(/\b(public|private)\/\S*/)?.[0];

    if (key === undefined) return [];

    const verb = /delete|remove/.test(tool.tool) ? "removes" : "puts";

    return key.startsWith("public/")
      ? [
          fixed(
            "public",
            `Public: ${verb} ${key} in the bucket's public/ folder, served on the web`,
            key,
          ),
        ]
      : [
          fixed(
            "external",
            `External (private): ${verb} ${key} in the bucket's private/ folder; not public`,
            key,
          ),
        ];
  }

  if (/^(ha-bridge|home-?assistant)[._]/.test(named))
    return [
      fixed(
        "external",
        "External: acts on Home Assistant, which runs the home",
      ),
    ];

  if (/^system-bridge[._]/.test(named))
    return [
      fixed("local", "Local only: acts on this machine through System Bridge"),
    ];

  const paths = (does: "reads" | "changes"): ReadonlyArray<Act> => [
    {
      kind: "local",
      paths: requestPaths(request, input).map((path) => resolve(cwd, path)),
      does,
    },
  ];

  switch (action) {
    case "edit":
    case "write":
      return paths("changes");

    case "read":
    case "glob":
    case "grep":
    case "external_directory":
      return paths("reads");

    case "webfetch": {
      const url = textOf(metadata, "url") ?? request.resources[0] ?? null;

      return [
        fixed(
          "external",
          `Network read: fetches ${hostOf(url)}; sends nothing but the request`,
          url,
        ),
      ];
    }

    case "websearch":
      return [
        fixed(
          "external",
          `External: sends the search "${clip(textOf(metadata, "query") ?? request.resources.join(" "), 80)}" to a search provider`,
        ),
      ];

    case "artifact_publish": {
      const visibility = textOf(metadata, "visibility", "audience") ?? "";
      const destination = textOf(metadata, "destination", "provider");
      const title = textOf(metadata, "title");
      const what = title === null ? "an artifact" : `"${clip(title, 60)}"`;
      const to = destination === null ? "" : ` to ${destination}`;

      if (visibility === "public")
        return [
          fixed(
            "public",
            `Public: publishes ${what}${to}, where anyone can see it`,
            destination,
          ),
        ];

      if (visibility === "local")
        return [
          fixed(
            "local",
            `Local only: keeps ${what} on this machine`,
            destination,
          ),
        ];

      return [
        fixed(
          "external",
          `External${visibility === "private" ? " (private)" : ""}: publishes ${what}${to}`,
          destination,
        ),
      ];
    }

    case "machine_forward":
      return [
        fixed(
          "external",
          "External: forwards a port between machines",
          request.resources[0] ?? null,
        ),
      ];

    case "subagent":
    case "skill":
    case "todowrite":
    case "question":
      return [fixed("local", "Local only: stays in this session")];

    default:
      return [];
  }
};

const rank: Readonly<Record<Domain.PromptReach, number>> = {
  local: 0,
  external: 1,
  public: 2,
};

/** A size in KB, as `512 KB`, `1.2 MB` or `3.4 GB`. */
const sizeOf = (kb: number) =>
  kb < 1024
    ? `${kb} KB`
    : kb < 1024 * 1024
      ? `${(kb / 1024).toFixed(1)} MB`
      : `${(kb / 1024 / 1024).toFixed(1)} GB`;

/** The detail a prompt shows besides its action and reason. */
export type Detail = Pick<
  Domain.PermissionPrompt,
  "command" | "where" | "exposure" | "reach" | "savesAlways"
>;

/** How far one thing a call does reaches, in a line, and where. */
interface Shown {
  readonly reach: Domain.PromptReach;
  readonly text: string;
  readonly where: string | null;
}

/**
 * How far a call reaches and where, from what it does and what GitHub said
 * about its repositories: the furthest-reaching thing it does, never a guess,
 * so a call whose reach can't be told has none.
 */
export const detailOf = (
  request: Asking,
  target: Target,
  facts: ReadonlyMap<string, RepoFacts>,
  remotes: ReadonlyMap<string, string> = new Map(),
): Detail => {
  const { directory } = request;

  const factsOf = (repo: string | null) =>
    repo === null ? undefined : facts.get(repo.toLowerCase());

  const repoLine = (repo: string, known: RepoFacts | undefined) =>
    known === undefined
      ? `GitHub repo ${repo}`
      : `${known.private ? "private" : "public"} GitHub repo ${repo}`;

  /** A write to a repository: public when GitHub says anyone can read it. */
  const writes = (repo: string, what: string, as = ""): Shown => {
    const known = factsOf(repo);

    return {
      reach: known === undefined || known.private ? "external" : "public",
      text: `External${known === undefined ? "" : known.private ? " (private)" : " (public)"}: ${what} ${repoLine(repo, known)}${as}`,
      where: `${repo} on GitHub`,
    };
  };

  const shown = target.effects.map((effect): Shown => {
    switch (effect.kind) {
      case "clone": {
        const known = factsOf(effect.repo);
        const size = known === undefined ? "" : ` (${sizeOf(known.size)})`;

        return {
          reach: "local",
          text: `Local only: clones ${effect.repo === null ? "a repo" : repoLine(effect.repo, known)}${size} to disk; nothing pushed or published`,
          where: null,
        };
      }

      case "github": {
        const as = effect.bot ? ", as the bot account" : "";

        if (effect.repo === null)
          return {
            reach: "external",
            text: `External: ${effect.verb} GitHub${as}`,
            where: effect.where,
          };

        const write = writes(effect.repo, effect.verb, as);

        return { ...write, where: effect.where ?? write.where };
      }

      case "push": {
        const repo =
          (effect.url === null ? null : repoIn(effect.url)) ??
          remotes.get(`${effect.cwd}\n${effect.remote}`) ??
          null;

        return repo === null
          ? {
              reach: "external",
              text: `External: pushes commits to the ${effect.remote} remote`,
              where: placed(effect.cwd, directory),
            }
          : writes(repo, "pushes commits to");
      }

      case "local": {
        const outside = effect.paths.filter((path) => !inside(path, directory));

        // The folder it runs in counts towards outside, but isn't one more path
        const named = outside.filter((path) => path !== target.cwd);

        const where =
          named[0] ??
          outside[0] ??
          effect.paths.find((path) => path !== target.cwd) ??
          null;

        const more = named.length > 1 ? ` and ${named.length - 1} more` : "";

        const place =
          outside.length > 0
            ? "outside the session folder"
            : "inside the session folder";

        return {
          reach: "local",
          text:
            effect.does === "checkout"
              ? `Local only: changes the git checkout ${place}; nothing pushed`
              : `Local only: ${effect.does} files ${place}; nothing leaves this machine`,
          where: where === null ? null : `${placed(where, directory)}${more}`,
        };
      }

      case "fixed":
        return effect;
    }
  });

  const furthest = shown.reduce<Shown | undefined>(
    (best, each) =>
      best === undefined || rank[each.reach] > rank[best.reach] ? each : best,
    undefined,
  );

  const where =
    furthest?.where ??
    shown.find((each) => each.where !== null)?.where ??
    (target.cwd === directory ? null : placed(target.cwd, directory));

  return {
    command: target.command,
    where,
    exposure: furthest?.text ?? null,
    reach: furthest?.reach ?? null,
    savesAlways: (request.save?.length ?? 0) > 0,
  };
};

/** The GitHub repositories a call reaches, to ask GitHub about once. */
export const reposOfTarget = (
  target: Target,
  remotes: ReadonlyMap<string, string> = new Map(),
) =>
  new Set(
    target.effects.flatMap((effect) => {
      const repo =
        effect.kind === "clone" || effect.kind === "github"
          ? effect.repo
          : effect.kind === "push"
            ? ((effect.url === null ? null : repoIn(effect.url)) ??
              remotes.get(`${effect.cwd}\n${effect.remote}`) ??
              null)
            : null;

      return repo === null ? [] : [repo.toLowerCase()];
    }),
  );

/** The remotes a call pushes to, to read their addresses. */
export const pushesOf = (target: Target) =>
  target.effects.flatMap((effect) =>
    effect.kind === "push" && effect.url === null
      ? [{ cwd: effect.cwd, remote: effect.remote }]
      : [],
  );
