/**
 * What an assistant message's `parts` hold, read for the transcript: the
 * reasoning and tool parts OpenCode gives (text parts are already the
 * message's text), each as a plain value the view draws without looking at
 * JSON again. A tool gets a one-line summary ("Read packages/api/index.ts"),
 * its icon, state and duration, and, when its row is opened, the sections it
 * shows: Input, Output and Error as text, an edit as a diff. Nothing here
 * draws; it is pure so it can be property-tested.
 */
import { Option, Predicate, Schema } from "effect";

const Time = Schema.Struct({
  created: Schema.Number,
  ran: Schema.optionalKey(Schema.Number),
  completed: Schema.optionalKey(Schema.Number),
});

const ReasoningPart = Schema.Struct({
  type: Schema.Literal("reasoning"),
  text: Schema.String,
  time: Schema.optionalKey(Time),
});

const ToolPart = Schema.Struct({
  type: Schema.Literal("tool"),
  id: Schema.String,
  name: Schema.String,
  state: Schema.Struct({
    status: Schema.String,
    input: Schema.optionalKey(Schema.Json),
    metadata: Schema.optionalKey(Schema.Json),
    content: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
  }),
  time: Schema.optionalKey(Time),
});

/** What a tool was given: named values, each as JSON. */
const Input = Schema.Record(Schema.String, Schema.Json);

/** The parts of a tool's metadata the rows read: the files an edit changed, and the calls a script made. */
const Metadata = Schema.Struct({
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        file: Schema.optionalKey(Schema.String),
        patch: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  toolCalls: Schema.optionalKey(
    Schema.Array(Schema.Struct({ tool: Schema.String })),
  ),
});

const Content = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    text: Schema.optionalKey(Schema.String),
    uri: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    size: Schema.optionalKey(Schema.Number),
  }),
);

const Failure = Schema.Union([
  Schema.String,
  Schema.Struct({ message: Schema.String }),
]);

const Todos = Schema.Array(
  Schema.Struct({
    content: Schema.String,
    status: Schema.optionalKey(Schema.String),
  }),
);

const decodeReasoning = Schema.decodeUnknownOption(ReasoningPart);
const decodeTool = Schema.decodeUnknownOption(ToolPart);
const decodeInput = Schema.decodeUnknownOption(Input);
const isMap = Schema.is(Input);
const decodeMetadata = Schema.decodeUnknownOption(Metadata);
const decodeContent = Schema.decodeUnknownOption(Content);
const decodeFailure = Schema.decodeUnknownOption(Failure);
const decodeTodos = Schema.decodeUnknownOption(Todos);

export type Inputs = typeof Input.Type;

type Meta = typeof Metadata.Type;

export type ToolState = "pending" | "running" | "done" | "failed";

/** Which glyph a tool row gets; the view maps each to an icon. */
export type ToolKind =
  | "shell"
  | "read"
  | "edit"
  | "search"
  | "skill"
  | "agent"
  | "todo"
  | "code"
  | "web"
  | "ask"
  | "other";

export interface Thought {
  readonly kind: "thought";
  readonly key: string;
  readonly text: string;
  readonly startedAt: number | undefined;
  /** Missing while the model is still thinking. */
  readonly endedAt: number | undefined;
}

export interface Output {
  readonly text: string;
  readonly images: ReadonlyArray<{
    readonly uri: string;
    readonly name: string;
  }>;
}

export interface Tool {
  readonly kind: "tool";
  readonly key: string;
  readonly name: string;
  readonly tool: ToolKind;
  readonly state: ToolState;
  /** One line: "Read index.ts", "Ran mise run check", "Edited 3 files". */
  readonly summary: string;
  /** The folder a summary that names a file leads away from, shown after it ("packages/api"), or empty. */
  readonly place: string;
  /** What the edit changed, when it did, as `+added` and `-removed` line counts. */
  readonly changes:
    { readonly added: number; readonly removed: number } | undefined;
  readonly startedAt: number | undefined;
  readonly endedAt: number | undefined;
  readonly input: Inputs;
  readonly meta: Meta;
  readonly output: Output;
  readonly error: string | undefined;
  /** Part of what it was given or gave back was left out, to be read when it's opened. */
  readonly cut: boolean;
}

/** A message OpenCode put into the session itself, such as rules it loaded or a background result. */
export interface Note {
  readonly kind: "note";
  /** The message's id. */
  readonly key: string;
  /** One line saying what it is. */
  readonly summary: string;
  readonly text: string;
  /** It says a background command failed. */
  readonly failed: boolean;
  /** A note takes no time, so it never stretches or holds open the work around it. */
  readonly startedAt: undefined;
  readonly endedAt: undefined;
}

export type Work = Thought | Tool | Note;

/** What a row shows when it's opened, in order. */
export interface Section {
  readonly label: "Input" | "Output" | "Error" | "Changes";
  readonly text: string;
  readonly diff: boolean;
}

type Json = typeof Schema.Json.Type;

type Value = Json | undefined;

const textOf = (value: Value) => (Predicate.isString(value) ? value : "");

/** A value that isn't a list or an object, as the text it'd read as. */
const scalar = (value: Json) =>
  Predicate.isString(value) ? value : (JSON.stringify(value) ?? "");

const lineOf = (text: string) => (text.split("\n")[0] ?? "").trim();

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;

/** The path a tool names, whichever field it uses. */
const pathOf = (input: Inputs) =>
  textOf(input["path"]) || textOf(input["filePath"]);

/** A path as it reads in a row: the home folder is `~`, and a repository's own folder leads. */
export const shortPath = (path: string) => {
  const repo = /^\/home\/[^/]+\/repos\/(.+)$/.exec(path);

  if (repo?.[1] !== undefined) return repo[1];

  const home = /^\/home\/[^/]+\/(.+)$/.exec(path);

  return home?.[1] === undefined ? path : `~/${home[1]}`;
};

/** A path as its name and the folder it's in, which a row shows after the name. */
export const splitPath = (path: string) => {
  const short = shortPath(path).replace(/(?<=.)\/+$/, "");
  const cut = short.lastIndexOf("/");

  if (cut < 0) return { name: short, place: "" };

  return { name: short.slice(cut + 1), place: short.slice(0, cut) || "/" };
};

/** Elapsed time as `0.4s`, `12s`, `1m 12s`, `1h 02m`. */
export const duration = (ms: number) => {
  const total = Math.max(0, ms);

  if (total < 100) return "<0.1s";

  if (total < 10_000) return `${(total / 1000).toFixed(1)}s`;

  const seconds = Math.round(total / 1000);

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60)
    return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;

  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};

const toolKind = (name: string): ToolKind => {
  switch (name) {
    case "shell":
    case "bash":
      return "shell";
    case "read":
      return "read";
    case "edit":
    case "write":
    case "apply_patch":
    case "patch":
      return "edit";
    case "grep":
    case "glob":
    case "list":
      return "search";
    case "skill":
      return "skill";
    case "task":
    case "subagent":
      return "agent";
    case "todo":
    case "todowrite":
      return "todo";
    case "execute":
      return "code";
    case "webfetch":
    case "websearch":
    case "codesearch":
      return "web";
    case "question":
      return "ask";
    default:
      return "other";
  }
};

const stateOf = (status: string): ToolState => {
  if (status === "completed") return "done";

  if (status === "error") return "failed";

  return status === "running" ? "running" : "pending";
};

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Added and removed lines of a unified diff, ignoring the file headers. */
export const diffCounts = (patch: string) => {
  let added = 0;
  let removed = 0;

  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;

    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }

  return { added, removed };
};

/** A diff drawn from what an edit replaced, for one that carries no patch of its own. */
const replaced = (path: string, before: string, after: string) => {
  const removed = before === "" ? [] : before.split("\n");
  const added = after === "" ? [] : after.split("\n");

  const span = (lines: ReadonlyArray<string>) =>
    lines.length === 0 ? "0,0" : `1,${lines.length}`;

  return [
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -${span(removed)} +${span(added)} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
};

/** The unified diff an edit made, from the patch OpenCode kept or from what it replaced. */
const patchOf = (name: string, input: Inputs, meta: Meta) => {
  const patches = (meta.files ?? []).flatMap((file) =>
    file.patch === undefined || file.patch === "" ? [] : [file.patch],
  );

  if (patches.length > 0)
    return patches
      .join("\n")
      .split("\n")
      .filter((line) => !line.startsWith("Index: ") && !/^={20,}$/.test(line))
      .join("\n");

  const path = pathOf(input);
  const before = textOf(input["oldString"]);
  const after = textOf(input["newString"]);

  if (name === "edit" && path !== "" && (before !== "" || after !== ""))
    return replaced(path, before, after);

  return undefined;
};

/** A row's one line, and the folder to show after it in a muted tone when it names a path. */
interface Summary {
  readonly text: string;
  readonly place: string;
}

const plain = (text: string): Summary => ({ text, place: "" });

const named = (lead: string, path: string): Summary => {
  const { name, place } = splitPath(path);

  return { text: `${lead} ${name}`, place };
};

/** What an `execute` row says of the calls its script made: the distinct tools, and how many calls there were. */
export const codeSummary = (calls: ReadonlyArray<string>) => {
  const distinct = [...new Set(calls)];
  const names = distinct.slice(0, 3).join(", ");
  const more = distinct.length > 3 ? ` and ${distinct.length - 3} more` : "";

  const times =
    calls.length > distinct.length ? ` · ${calls.length} calls` : "";

  return calls.length === 0
    ? "Ran code"
    : `Ran code: ${clip(names, 80)}${more}${times}`;
};

const summaryOf = (name: string, input: Inputs, meta: Meta): Summary => {
  const path = pathOf(input);
  const edited = meta.files ?? [];

  switch (name) {
    case "read":
      return path === "" ? plain("Read a file") : named("Read", path);
    case "edit":
    case "apply_patch":
    case "patch": {
      if (edited.length > 1)
        return plain(`Edited ${count(edited.length, "file")}`);

      const only = path === "" ? (edited[0]?.file ?? "") : path;

      return only === "" ? plain("Edited a file") : named("Edited", only);
    }

    case "write":
      return path === "" ? plain("Wrote a file") : named("Wrote", path);

    case "shell":
    case "bash": {
      const command = lineOf(textOf(input["command"]));

      return plain(
        command === "" ? "Ran a command" : `Ran ${clip(command, 110)}`,
      );
    }

    case "grep": {
      const searched = `Searched for ${clip(textOf(input["pattern"]), 60)}`;

      return path === "" ? plain(searched) : named(`${searched} in`, path);
    }

    case "glob":
      return plain(
        `Listed files matching ${clip(textOf(input["pattern"]), 60)}`,
      );

    case "list":
      return path === "" ? plain("Listed files") : named("Listed", path);
    case "skill":
      return plain(
        `Loaded skill ${textOf(input["id"]) || textOf(input["name"])}`.trim(),
      );
    case "webfetch":
      return plain(`Fetched ${clip(textOf(input["url"]), 90)}`);
    case "websearch":
    case "codesearch":
      return plain(`Searched the web for ${clip(textOf(input["query"]), 80)}`);
    case "question":
      return plain("Asked a question");
    case "task":
    case "subagent": {
      const about = textOf(input["description"]) || textOf(input["title"]);

      return plain(
        about === "" ? "Ran a subagent" : `Ran a subagent: ${clip(about, 80)}`,
      );
    }

    case "todo":
    case "todowrite": {
      const todos = Option.getOrElse(decodeTodos(input["todos"]), () => []);
      const done = todos.filter((todo) => todo.status === "completed");

      return plain(
        todos.length === 0
          ? "Updated the todo list"
          : `Updated todos, ${done.length} of ${todos.length} done`,
      );
    }

    case "execute":
      return plain(
        codeSummary((meta.toolCalls ?? []).map((call) => call.tool)),
      );

    default: {
      const hint = Object.values(input).find(
        (value): value is string => Predicate.isString(value) && value !== "",
      );

      return plain(
        hint === undefined
          ? `Ran ${name}`
          : `Ran ${name}: ${clip(lineOf(hint), 70)}`,
      );
    }
  }
};

const outputOf = (content: Value): Output => {
  const parts = Option.getOrElse(decodeContent(content), () => []);

  const images = parts.flatMap((part) => {
    const uri = part.uri ?? "";

    // Only raster pictures: an SVG is a page of its own
    return part.type === "file" &&
      /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/i.test(uri)
      ? [{ uri, name: part.name ?? "" }]
      : [];
  });

  const text = parts
    .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
    .join("\n");

  return { text, images };
};

/** Whether a result came with something left out: each says the `size` of the whole. */
const leftOut = (content: Value) =>
  Option.getOrElse(decodeContent(content), () => []).some(
    (part) => part.size !== undefined,
  );

const encoder = new TextEncoder();

/**
 * Whether a value holds a text that `brief` cut to its ends, which nothing
 * else says: about 1 KB of each, with an ellipsis line between.
 */
const looksCut = (value: Value): boolean => {
  if (Predicate.isString(value)) {
    if (value.length > 2060 || !value.includes("\n…\n")) return false;

    const bytes = encoder.encode(value).length;

    return bytes >= 2040 && bytes <= 2060;
  }

  return Predicate.isObject(value) || Array.isArray(value)
    ? Object.values(value).some(looksCut)
    : false;
};

const errorOf = (error: Value) =>
  Option.match(decodeFailure(error), {
    onNone: () => undefined,
    onSome: (found) => (Predicate.isString(found) ? found : found.message),
  });

/** The reasoning part, when `part` is one. */
export const thoughtOf = (part: Json, key: string): Option.Option<Thought> =>
  Option.map(decodeReasoning(part), (decoded) => ({
    kind: "thought",
    key,
    text: decoded.text,
    startedAt: decoded.time?.created,
    endedAt: decoded.time?.completed,
  }));

/** The tool part, when `part` is one. */
export const toolOf = (part: Json): Option.Option<Tool> =>
  Option.map(decodeTool(part), (decoded) => {
    const input = Option.getOrElse(
      decodeInput(decoded.state.input),
      () => ({}),
    );

    const meta = Option.getOrElse(
      decodeMetadata(decoded.state.metadata),
      () => ({}),
    );

    const patch = patchOf(decoded.name, input, meta);
    const line = summaryOf(decoded.name, input, meta);

    return {
      kind: "tool",
      key: decoded.id,
      name: decoded.name,
      tool: toolKind(decoded.name),
      state: stateOf(decoded.state.status),
      summary: line.text,
      place: line.place,
      changes: patch === undefined ? undefined : diffCounts(patch),
      startedAt: decoded.time?.ran ?? decoded.time?.created,
      endedAt: decoded.time?.completed,
      input,
      meta,
      output: outputOf(decoded.state.content),
      error: errorOf(decoded.state.error),
      cut:
        leftOut(decoded.state.content) ||
        looksCut(decoded.state.input) ||
        looksCut(decoded.state.metadata),
    };
  });

const resultStart = /^<background-result kind="(shell|subagent)"([^\n]*)/;

const stateIn = / state="([^"]+)"/;

/** A background command's end that means it failed, rather than was stopped or is still going. */
const commandFailed = (text: string) => {
  const result = resultStart.exec(text);
  const state = stateIn.exec(result?.[2] ?? "")?.[1];

  return result?.[1] === "shell" && (state === "error" || state === "failed");
};

/** What a note is, told from how OpenCode and Upkeep word it, or its first line. */
const noteSummary = (text: string) => {
  if (text.startsWith("Instructions from: ")) {
    const [first = "", ...more] = [
      ...text.matchAll(/^Instructions from: (\/.+)$/gm),
    ].map((found) => (found[1] ?? "").trim().split("/").slice(-2).join("/"));

    if (first !== "")
      return `Loaded rules from ${first}${more.length === 0 ? "" : ` and ${more.length} more`}`;
  }

  const result = resultStart.exec(text);

  if (result?.[1] === "subagent") return "Agent reported back";

  if (result !== null) {
    if (commandFailed(text)) return "Background command failed";

    const state = stateIn.exec(result[2] ?? "")?.[1];

    return `Background command ${state === undefined || state === "completed" ? "finished" : state}`;
  }

  if (/^# .+ \([a-z0-9][a-z0-9-]*\)\n/.test(text)) return "Loaded its brief";

  if (text.startsWith("The following skills have changed"))
    return "Skills changed";

  if (text.startsWith("Today's date is now")) return "New date";

  return clip(lineOf(text), 100);
};

/** A system message as an item of work, unless it says nothing. */
export const noteOf = (message: string, text: string): ReadonlyArray<Note> => {
  const said = text.trim();

  return said === ""
    ? []
    : [
        {
          kind: "note",
          key: message,
          summary: noteSummary(said),
          text: said,
          failed: commandFailed(said),
          startedAt: undefined,
          endedAt: undefined,
        },
      ];
};

/**
 * The work in a message's parts, in order: its reasoning and tool calls. Parts
 * of any other kind, such as the question a message asked, are left to the
 * view that knows them.
 */
export const workOf = (
  message: string,
  parts: Json | undefined,
): ReadonlyArray<Work> =>
  (Array.isArray(parts) ? parts : []).flatMap(
    (part, index): ReadonlyArray<Work> => {
      const tool = toolOf(part);

      if (Option.isSome(tool)) return [tool.value];

      const thought = thoughtOf(part, `${message}:${index}`);

      return Option.isSome(thought) ? [thought.value] : [];
    },
  );

/** How long a thought or tool call took, once it has ended. */
export const took = (work: Work) =>
  work.startedAt === undefined || work.endedAt === undefined
    ? undefined
    : Math.max(0, work.endedAt - work.startedAt);

const isBlock = (value: Json) =>
  Predicate.isObject(value) ||
  (Predicate.isString(value) && value.includes("\n"));

/** A value as indented plain text: no braces or quotes, so it reads as a form, not a dump. */
const formLines = (value: Json, indent: string): ReadonlyArray<string> => {
  if (Array.isArray(value))
    return value.flatMap((each) =>
      isBlock(each)
        ? [`${indent}-`, ...formLines(each, `${indent}  `)]
        : [`${indent}- ${scalar(each)}`],
    );

  if (isMap(value))
    return Object.entries(value).flatMap(([key, each]) =>
      isBlock(each)
        ? [`${indent}${key}:`, ...formLines(each, `${indent}  `)]
        : [`${indent}${key}: ${scalar(each)}`],
    );

  return scalar(value)
    .split("\n")
    .map((line) => `${indent}${line}`);
};

const longest = 20_000;

/** Text kept to a size a row can hold, saying how much was left out. */
export const capped = (text: string) =>
  text.length <= longest
    ? text
    : `${text.slice(0, longest)}\n… ${text.length - longest} more characters`;

const inputText = (tool: Tool) => {
  const { input } = tool;

  switch (tool.name) {
    case "shell":
    case "bash": {
      const where = textOf(input["workdir"]);
      const command = textOf(input["command"]);

      return where === "" ? command : `${command}\n\n# in ${where}`;
    }

    case "read": {
      const offset = input["offset"];
      const limit = input["limit"];

      return [
        pathOf(input),
        Predicate.isNumber(offset) ? `from line ${offset}` : "",
        Predicate.isNumber(limit) ? `${limit} lines` : "",
      ]
        .filter((line) => line !== "")
        .join("\n");
    }

    case "write":
      return `${pathOf(input)}\n\n${textOf(input["content"])}`;

    case "execute":
      return textOf(input["code"]);

    case "todo":
    case "todowrite": {
      const todos = Option.getOrElse(decodeTodos(input["todos"]), () => []);

      return todos
        .map(
          (todo) =>
            `[${todo.status === "completed" ? "x" : " "}] ${todo.content}`,
        )
        .join("\n");
    }

    default:
      return formLines(input, "").join("\n");
  }
};

/** The sections a tool row shows when opened: what it was given, what came back, and what went wrong. */
export const sectionsOf = (tool: Tool): ReadonlyArray<Section> => {
  const patch = patchOf(tool.name, tool.input, tool.meta);

  const given: ReadonlyArray<Section> =
    patch === undefined
      ? Object.keys(tool.input).length === 0
        ? []
        : [{ label: "Input", text: capped(inputText(tool)), diff: false }]
      : [{ label: "Changes", text: capped(patch), diff: true }];

  const back: ReadonlyArray<Section> =
    tool.output.text.trim() === "" || patch !== undefined
      ? []
      : [{ label: "Output", text: capped(tool.output.text), diff: false }];

  const failed: ReadonlyArray<Section> =
    tool.error === undefined
      ? []
      : [{ label: "Error", text: capped(tool.error), diff: false }];

  return [...given, ...back, ...failed].filter(
    (section) => section.text.trim() !== "",
  );
};

/** The files an edit changed, when it finished: the paths it names, or the one it was given. */
export const editedBy = (work: Work): ReadonlyArray<string> => {
  if (work.kind !== "tool" || work.tool !== "edit" || work.state !== "done")
    return [];

  const listed = (work.meta.files ?? []).flatMap((file) =>
    file.file === undefined || file.file === "" ? [] : [file.file],
  );

  const own = pathOf(work.input);

  return listed.length > 0 ? listed : own === "" ? [] : [own];
};

/** Whether a row has anything to open to. */
export const hasDetail = (work: Work) =>
  work.kind === "tool"
    ? sectionsOf(work).length > 0 || work.output.images.length > 0 || work.cut
    : work.text.trim() !== "";
