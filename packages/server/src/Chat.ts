/**
 * The chat with the general agent, the dashboard's main view, plus resolving
 * linked OpenCode sessions for tasks. The general agent is an OpenCode
 * session whose agent is `coordinator`, on OpenCode's background service on
 * a machine, the server's own by default, reached through `OpenCodes`. The
 * session is the one `$UPKEEP_COORDINATOR_SESSION` names, else the most
 * recently updated unarchived top-level one with that agent; with none, the
 * first message starts one in the home directory. Messages carry structured
 * text, reasoning and tool parts plus user file attachments, and the
 * service's event stream is followed so replies, thinking and tool calls
 * stream as they arrive.
 */
import { Api, Channel, Domain } from "@upkeep/api";
import {
  Cache,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  PubSub,
  RcRef,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as Machines from "./Machines.ts";
import { OpenCodes } from "./OpenCodes.ts";
import { listPaneAgents, promptPaneAgent, readPaneAgent } from "./Panes.ts";
import { Store } from "./Store.ts";

/** Prefix on `ChatSessionSummary.id` for a non-OpenCode agent in an hc terminal. */
const paneIdPrefix = "pane:";

const paneIdOf = (session?: string) =>
  session !== undefined && session.startsWith(paneIdPrefix)
    ? session.slice(paneIdPrefix.length)
    : null;

const paneKindLabel = (kind: Channel.PaneAgentKind) =>
  Match.value(kind).pipe(
    Match.when("claude", () => "Claude Code"),
    Match.when("pi", () => "Pi"),
    Match.when("codex", () => "Codex"),
    Match.exhaustive,
  );

const paneSessionState = (
  state: Channel.PaneAgent["state"],
): Api.ChatSessionState =>
  Match.value(state).pipe(
    Match.when("working", () => "working" as const),
    Match.when("blocked", () => "blocked" as const),
    Match.orElse(() => "idle" as const),
  );

const paneSummaryOf = (
  machine: string,
  paneAgent: Channel.PaneAgent,
  home: string,
  now: number,
  workerLink?: WorkerLink,
): Api.ChatSessionSummary => {
  const project = projectLabelOf(paneAgent.directory ?? undefined, home);

  const title =
    paneAgent.title !== null && paneAgent.title.trim() !== ""
      ? paneAgent.title.trim()
      : paneAgent.name !== null && paneAgent.name.trim() !== ""
        ? paneAgent.name.trim()
        : `${paneKindLabel(paneAgent.kind)} (${paneAgent.pane})`;

  return {
    id: `${paneIdPrefix}${paneAgent.pane}`,
    machine,
    kind: paneAgent.kind,
    pane: paneAgent.pane,
    parentID: null,
    workerOf: workerLink?.coordinatorId ?? null,
    taskId: workerLink?.taskId ?? null,
    taskTitle: workerLink?.taskTitle ?? null,
    title,
    agent: paneKindLabel(paneAgent.kind),
    directory: paneAgent.directory,
    branch: null,
    projectID: null,
    project,
    repo: null,
    state: paneSessionState(paneAgent.state),
    stateSince: now,
    working: paneAgent.state === "working",
    archived: false,
    isCoordinator: false,
    modelName: null,
    createdAt: now,
    updatedAt: now,
    costUsd: null,
    messageCount: null,
    context: emptySessionContext,
  };
};

/** The agent the general agent's session runs. */
const agent = "coordinator";

/** How many chat messages the chat shows. */
const shown = 100;

/** How many of the agent's own messages are read, each a step of a turn. */
const assistantPage = 200;

/** How many of the person's messages are read. */
const userPage = 60;

/** How many pages of sessions are looked through for the agent's. */
const sessionPages = 5;

/** Cap tool input, output and error payloads so chat loads stay fast. */
const maxToolText = 4096;

/** Max length of a single-line tool input summary. */
const maxSummary = 120;

/** Max inline base64 length carried back to the dashboard for images / other files. */
const maxImageBase64 = 8 * 1024 * 1024;

const maxFileBase64 = 256 * 1024;

/** Ordered keys inspected on a tool's input object for its one-line summary. */
const summaryKeys: ReadonlyArray<string> = [
  "description",
  "query",
  "url",
  "path",
  "pattern",
  "name",
  "command",
];

const RawModelRef = Schema.Struct({
  providerID: Schema.String,
  id: Schema.String,
  variant: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const normalizeModelRef = (
  ref: Schema.Schema.Type<typeof RawModelRef> | null | undefined,
): Api.ChatModelRef | undefined =>
  ref === undefined || ref === null
    ? undefined
    : {
        providerID: ref.providerID,
        id: ref.id,
        ...(ref.variant !== undefined &&
          ref.variant !== null &&
          ref.variant !== "" && { variant: ref.variant }),
      };

const SessionInfo = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projectID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(RawModelRef)),
  cost: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  revert: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        messageID: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  outcome: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["succeeded", "failed", "interrupted"])),
  ),
  location: Schema.optionalKey(
    Schema.Struct({ directory: Schema.optionalKey(Schema.String) }),
  ),
  time: Schema.optionalKey(
    Schema.Struct({
      created: Schema.optionalKey(Schema.Number),
      updated: Schema.optionalKey(Schema.Number),
      busy: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      idle: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      archived: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    }),
  ),
  metadata: Schema.optionalKey(Schema.Unknown),
});

interface SessionInfo extends Schema.Schema.Type<typeof SessionInfo> {}

const ProjectEntry = Schema.Struct({
  id: Schema.String,
  canonical: Schema.String,
  vcs: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(
    Schema.Struct({ active: Schema.optionalKey(Schema.Number) }),
  ),
});

const ProjectList = Schema.Array(Schema.Unknown);

const decodeProjectEntry = Schema.decodeUnknownOption(ProjectEntry);

/** What a machine's worker answers `remote` with. */
const decodeRemoteAnswer = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok: Channel.RemoteRepo }),
      Schema.Struct({ failed: Schema.String }),
    ]),
  ),
);

/** A folder Upkeep made for an agent, or one inside it. */
const agentFolderOf = /\/upkeep-agent-[a-z0-9-]+(?:\/|$)/;

const SessionPage = Schema.Struct({
  data: Schema.Array(SessionInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
});

const OneSession = Schema.Struct({ data: SessionInfo });

const Active = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Json),
});

type ActiveMap = Schema.Schema.Type<typeof Active>["data"];

const ModelEntry = Schema.Struct({
  id: Schema.String,
  providerID: Schema.String,
  name: Schema.String,
  enabled: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.String),
  variants: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String })),
  ),
  limit: Schema.optionalKey(
    Schema.Struct({
      context: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      input: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      output: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    }),
  ),
});

interface ModelEntry extends Schema.Schema.Type<typeof ModelEntry> {}

const TokenUsage = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  reasoning: Schema.Number,
  cache: Schema.Struct({
    read: Schema.Number,
    write: Schema.Number,
  }),
});

export interface TokenUsage extends Schema.Schema.Type<typeof TokenUsage> {}

const MetaMessage = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(RawModelRef)),
  tokens: Schema.optionalKey(Schema.NullOr(TokenUsage)),
  time: Schema.Struct({
    created: Schema.Number,
    completed: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  }),
});

const decodeMetaMessage = Schema.decodeUnknownOption(MetaMessage);

/** Open questions or pending permission requests; only the count is read. */
const FormList = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
});

const ModelList = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
});

const decodeModelEntry = Schema.decodeUnknownOption(ModelEntry);

const ProviderEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

const ProviderList = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
});

const decodeProviderEntry = Schema.decodeUnknownOption(ProviderEntry);

const ModelStateEntry = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
});

/** OpenCode's saved model picker state from `$XDG_STATE_HOME/opencode/model.json`. */
export const OpenCodeModelState = Schema.Struct({
  recent: Schema.optionalKey(Schema.Array(ModelStateEntry)),
  favorite: Schema.optionalKey(Schema.Array(ModelStateEntry)),
  variant: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export interface OpenCodeModelState extends Schema.Schema.Type<
  typeof OpenCodeModelState
> {}

const decodeModelState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OpenCodeModelState),
);

const emptyModelState: OpenCodeModelState = {};

const knownProviders = new Map<string, string>([
  ["github-copilot", "GitHub Copilot"],
  ["claude-agent", "Claude Agent"],
  ["opencode", "OpenCode"],
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["xai", "xAI"],
  ["mistral", "Mistral"],
  ["groq", "Groq"],
  ["openrouter", "OpenRouter"],
]);

/** Resolve a clean human-readable provider name from OpenCode's provider list or slug fallbacks. */
export const formatProviderName = (
  providerID: string,
  providerNames: ReadonlyMap<string, string>,
): string => {
  const fromApi = providerNames.get(providerID)?.trim();

  if (fromApi !== undefined && fromApi !== "") return fromApi;

  const known = knownProviders.get(providerID.toLowerCase());

  if (known !== undefined) return known;

  return providerID
    .split(/[-_]+/)
    .values()
    .filter((word) => word !== "")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .toArray()
    .join(" ");
};

const modelKey = (providerID: string, modelID: string) =>
  `${providerID}/${modelID}`;

/**
 * Enrich and order available chat models using OpenCode's provider names and
 * saved picker state: Favorites first (in saved order), then Recent (excluding
 * favorites, in saved order), then remaining models grouped by `providerName`
 * and sorted alphabetically by `name`.
 */
export const rankChatModels = (
  entries: ReadonlyArray<ModelEntry>,
  providerNames: ReadonlyMap<string, string>,
  state: OpenCodeModelState,
): ReadonlyArray<Api.ChatModelInfo> => {
  const favoriteOrder = new Map<string, number>();

  for (const [index, entry] of (state.favorite ?? []).entries()) {
    const key = modelKey(entry.providerID, entry.modelID);

    if (!favoriteOrder.has(key)) favoriteOrder.set(key, index);
  }

  const recentOrder = new Map<string, number>();

  for (const [index, entry] of (state.recent ?? []).entries()) {
    const key = modelKey(entry.providerID, entry.modelID);

    if (!recentOrder.has(key)) recentOrder.set(key, index);
  }

  const savedVariants = state.variant ?? {};

  const enriched = entries
    .values()
    .filter((entry) => entry.enabled !== false && entry.status !== "deprecated")
    .map((entry) => {
      const key = modelKey(entry.providerID, entry.id);
      const variants = (entry.variants ?? []).map((variant) => variant.id);
      const saved = savedVariants[key];

      const preferredVariant =
        saved !== undefined && saved.trim() !== "" && variants.includes(saved)
          ? saved
          : null;

      const favIndex = favoriteOrder.get(key);
      const recIndex = recentOrder.get(key);

      const info: Api.ChatModelInfo = {
        providerID: entry.providerID,
        providerName: formatProviderName(entry.providerID, providerNames),
        id: entry.id,
        name: entry.name,
        variants,
        favorite: favIndex !== undefined,
        recent: recIndex !== undefined,
        preferredVariant,
      };

      const bucket =
        favIndex !== undefined ? 0 : recIndex !== undefined ? 1 : 2;

      const rank =
        favIndex !== undefined
          ? favIndex
          : recIndex !== undefined
            ? recIndex
            : 0;

      return { info, bucket, rank };
    })
    .toArray();

  return enriched
    .toSorted(
      (a, b) =>
        a.bucket - b.bucket ||
        (a.bucket < 2
          ? a.rank - b.rank
          : a.info.providerName.localeCompare(b.info.providerName, undefined, {
              sensitivity: "base",
            }) ||
            a.info.name.localeCompare(b.info.name, undefined, {
              sensitivity: "base",
            })),
    )
    .map(({ info }) => info);
};

/** A page of messages, each read on its own so an unknown kind is skipped. */
const MessagePage = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  cursor: Schema.optionalKey(
    Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
});

const Time = Schema.Struct({ created: Schema.Number });

const UserFile = Schema.Struct({
  data: Schema.String,
  mime: Schema.String,
  name: Schema.optionalKey(Schema.String),
});

const decodeUserFile = Schema.decodeUnknownOption(UserFile);

const UserMessage = Schema.Struct({
  type: Schema.Literal("user"),
  id: Schema.String,
  text: Schema.String,
  files: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  time: Time,
});

const AssistantMessage = Schema.Struct({
  type: Schema.Literal("assistant"),
  id: Schema.String,
  time: Time,
  content: Schema.Array(Schema.Unknown),
});

const Message = Schema.Union([UserMessage, AssistantMessage]);

type Message = Schema.Schema.Type<typeof Message>;

const decodeMessage = Schema.decodeUnknownOption(Message);

const ToolContentItem = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("file"),
    uri: Schema.String,
    mime: Schema.String,
    name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
]);

type ToolContentItem = Schema.Schema.Type<typeof ToolContentItem>;

const ToolMetadata = Schema.Struct({
  toolCalls: Schema.optionalKey(
    Schema.Array(Schema.Struct({ tool: Schema.String })),
  ),
});

type ToolMetadata = Schema.Schema.Type<typeof ToolMetadata>;

const ToolInput = Schema.Union([Schema.String, Schema.JsonObject]);

type ToolInput = Schema.Schema.Type<typeof ToolInput>;

const isString = Schema.is(Schema.String);

const isJsonObject = Schema.is(Schema.JsonObject);

const ToolError = Schema.Struct({
  message: Schema.String,
});

const ToolState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("streaming"),
    input: Schema.optionalKey(ToolInput),
  }),
  Schema.Struct({
    status: Schema.Literal("running"),
    input: Schema.optionalKey(ToolInput),
    metadata: Schema.optionalKey(ToolMetadata),
  }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    input: Schema.optionalKey(ToolInput),
    content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    metadata: Schema.optionalKey(ToolMetadata),
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    input: Schema.optionalKey(ToolInput),
    error: ToolError,
    content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    metadata: Schema.optionalKey(ToolMetadata),
  }),
]);

const decodeToolContentItem = Schema.decodeUnknownOption(ToolContentItem);

/** A reply's part, of the kinds the chat shows. */
const Part = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    time: Schema.optionalKey(
      Schema.Struct({
        created: Schema.Number,
        completed: Schema.optionalKey(Schema.Number),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("tool"),
    id: Schema.String,
    name: Schema.String,
    state: ToolState,
    time: Schema.Struct({
      created: Schema.Number,
      ran: Schema.optionalKey(Schema.Number),
      completed: Schema.optionalKey(Schema.Number),
    }),
  }),
]);

const decodePart = Schema.decodeUnknownOption(Part);

const SessionRef = Schema.Struct({ sessionID: Schema.String });

const MessageRef = Schema.Struct({
  sessionID: Schema.String,
  assistantMessageID: Schema.String,
});

/** The service's events the chat follows, by the `types` it asks for. */
const Incoming = Schema.Union([
  Schema.Struct({ type: Schema.Literal("server.connected") }),
  Schema.Struct({
    type: Schema.Literal("session.text.delta"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      ordinal: Schema.Number,
      delta: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.text.ended"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({ ...MessageRef.fields, ordinal: Schema.Number }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.reasoning.delta"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      ordinal: Schema.Number,
      delta: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.reasoning.ended"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({ ...MessageRef.fields, ordinal: Schema.Number }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.tool.input.started"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      id: Schema.String,
      name: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.tool.called"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      id: Schema.String,
      input: Schema.optionalKey(ToolInput),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.tool.success"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      id: Schema.String,
      content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      metadata: Schema.optionalKey(ToolMetadata),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.tool.failed"),
    created: Schema.optionalKey(Schema.Number),
    data: Schema.Struct({
      ...MessageRef.fields,
      id: Schema.String,
      error: ToolError,
      content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      metadata: Schema.optionalKey(ToolMetadata),
    }),
  }),
  Schema.Struct({
    type: Schema.Literals([
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.inbox.delivered",
    ]),
    created: Schema.optionalKey(Schema.Number),
    data: SessionRef,
  }),
]);

type Incoming = Schema.Schema.Type<typeof Incoming>;

const decodeIncoming = Schema.decodeUnknownOption(
  Schema.fromJsonString(Incoming),
);

const followed: ReadonlyArray<string> = [
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.delivered",
];

/** Clip a string to `max` characters, noting truncation cleanly. */
const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const singleLine = (text: string) =>
  clip(text.replace(/\s+/g, " ").trim(), maxSummary);

/** Summarize Code Mode `execute` metadata toolCalls, e.g. `git.status, git.log ×2`. */
const calledToolsSummary = (
  metadata: ToolMetadata | undefined,
): string | null => {
  const calls = metadata?.toolCalls ?? [];

  if (calls.length === 0) return null;

  const counts = new Map<string, number>();

  for (const call of calls)
    counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);

  return singleLine(
    [...counts]
      .map(([name, count]) => (count === 1 ? name : `${name} ×${count}`))
      .join(", "),
  );
};

/** Extract a concise one-line summary from a tool's input and/or metadata. */
export const toolSummary = (
  name: string | undefined,
  input: ToolInput | undefined,
  metadata?: ToolMetadata,
): string | null => {
  const fromCalls = calledToolsSummary(metadata);

  if (fromCalls !== null) return fromCalls;

  if (isJsonObject(input)) {
    for (const key of summaryKeys) {
      const value = input[key];

      if (isString(value) && value.trim() !== "") return singleLine(value);
    }

    const code = input["code"];

    if (name === "execute" && isString(code)) {
      const firstLine = code
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line !== "");

      if (firstLine !== undefined) return singleLine(firstLine);
    }
  }

  return null;
};

/** Format a tool's input payload for expandable inspection, capped. */
const formatToolInput = (input: ToolInput | undefined): string | undefined => {
  if (input === undefined) return undefined;

  if (isString(input))
    return input.trim() === "" ? undefined : clip(input, maxToolText);

  if (Object.keys(input).length === 0) return undefined;

  try {
    return clip(JSON.stringify(input, null, 2), maxToolText);
  } catch {
    return undefined;
  }
};

/** Extract readable text from a tool's content items, capped. */
const formatToolOutput = (
  content: ReadonlyArray<unknown> | undefined,
): string | undefined => {
  if (content === undefined || content.length === 0) return undefined;

  const parts = content
    .flatMap((raw) => Option.toArray(decodeToolContentItem(raw)))
    .map((item: ToolContentItem) =>
      item.type === "text" ? item.text : `[file: ${item.name ?? item.mime}]`,
    )
    .filter((text) => text.trim() !== "");

  if (parts.length === 0) return undefined;

  return clip(parts.join("\n"), maxToolText);
};

/** Decode user message file attachments into dashboard-ready shapes. */
const decodeAttachments = (
  files: ReadonlyArray<unknown> | undefined,
): ReadonlyArray<Api.ChatAttachment> => {
  if (files === undefined || files.length === 0) return [];

  return files.flatMap((raw) => {
    const decoded = decodeUserFile(raw);

    if (Option.isNone(decoded)) return [];

    const { data, mime, name } = decoded.value;
    const limit = mime.startsWith("image/") ? maxImageBase64 : maxFileBase64;
    const includeData = data.length > 0 && data.length <= limit;

    return [
      {
        mime,
        ...(name !== undefined && { name }),
        ...(includeData && { dataUrl: `data:${mime};base64,${data}` }),
      },
    ];
  });
};

interface Turn {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly time: number;
  readonly parts: Array<Api.ChatPart>;
  readonly files?: ReadonlyArray<Api.ChatAttachment>;
}

/**
 * The chat's messages from the session's, oldest first: each of the
 * person's (with any attachments), and each turn of the agent's steps joined
 * into one with structured text, reasoning and tool parts in order.
 */
export const chatMessages = (
  messages: ReadonlyArray<Message>,
): ReadonlyArray<Api.ChatMessage> => {
  const turns: Array<Turn> = [];

  for (const message of messages.toSorted(
    (a, b) => a.time.created - b.time.created,
  )) {
    if (message.type === "user") {
      const files = decodeAttachments(message.files);

      turns.push({
        id: message.id,
        role: "user",
        time: message.time.created,
        parts:
          message.text.trim() === ""
            ? []
            : [{ kind: "text", id: `${message.id}:text`, text: message.text }],
        ...(files.length > 0 && { files }),
      });

      continue;
    }

    const last = turns.at(-1);

    const turn: Turn =
      last?.role === "assistant"
        ? last
        : {
            id: message.id,
            role: "assistant",
            time: message.time.created,
            parts: [],
          };

    if (turn !== last) turns.push(turn);

    message.content.forEach((raw, index) => {
      const decoded = decodePart(raw);

      if (Option.isNone(decoded)) return;

      const part = decoded.value;

      if (part.type === "text") {
        if (part.text.trim() !== "") {
          turn.parts.push({
            kind: "text",
            id: `${message.id}:text:${index}`,
            text: part.text,
          });
        }

        return;
      }

      if (part.type === "reasoning") {
        if (part.text.trim() === "" && part.time?.completed !== undefined)
          return;

        turn.parts.push({
          kind: "reasoning",
          id: `${message.id}:reasoning:${index}`,
          text: part.text,
          ...(part.time?.created !== undefined && {
            startedAt: part.time.created,
          }),
          ...(part.time?.completed !== undefined && {
            completedAt: part.time.completed,
          }),
        });

        return;
      }

      const metadata =
        "metadata" in part.state ? part.state.metadata : undefined;

      const output =
        "content" in part.state
          ? formatToolOutput(part.state.content)
          : undefined;

      const error =
        part.state.status === "error"
          ? clip(part.state.error.message, maxToolText)
          : undefined;

      const input = formatToolInput(part.state.input);

      turn.parts.push({
        kind: "tool",
        id: part.id,
        name: part.name,
        status: part.state.status,
        summary: toolSummary(part.name, part.state.input, metadata),
        ...(input !== undefined && { input }),
        ...(output !== undefined && { output }),
        ...(error !== undefined && { error }),
        startedAt: part.time.ran ?? part.time.created,
        ...(part.time.completed !== undefined && {
          completedAt: part.time.completed,
        }),
      });
    });
  }

  return turns
    .filter((turn) => turn.parts.length > 0 || (turn.files?.length ?? 0) > 0)
    .slice(-shown)
    .map((turn) => ({
      id: turn.id,
      role: turn.role,
      time: turn.time,
      parts: turn.parts,
      ...(turn.files !== undefined &&
        turn.files.length > 0 && { files: turn.files }),
    }));
};

/** What one of the service's events means for the chat, if anything. */
export const frameOf = (
  event: Incoming,
  session: Option.Option<string>,
): Option.Option<Api.ChatEvent> => {
  if (event.type === "server.connected")
    return Option.some(Api.ChatChanged.make({}));

  if (Option.isNone(session) || event.data.sessionID !== session.value)
    return Option.none();

  const at = event.created ?? Date.now();

  switch (event.type) {
    case "session.text.delta":
      return Option.some(
        Api.ChatDelta.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
          text: event.data.delta,
        }),
      );
    case "session.text.ended":
      return Option.some(
        Api.ChatEnded.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
        }),
      );
    case "session.reasoning.delta":
      return Option.some(
        Api.ChatReasoningDelta.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
          text: event.data.delta,
        }),
      );
    case "session.reasoning.ended":
      return Option.some(
        Api.ChatReasoningEnded.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
        }),
      );
    case "session.tool.input.started":
      return Option.some(
        Api.ChatToolUpdate.make({
          message: event.data.assistantMessageID,
          id: event.data.id,
          name: event.data.name,
          status: "streaming",
          at,
        }),
      );
    case "session.tool.called": {
      const summary = toolSummary(undefined, event.data.input);
      const input = formatToolInput(event.data.input);

      return Option.some(
        Api.ChatToolUpdate.make({
          message: event.data.assistantMessageID,
          id: event.data.id,
          status: "running",
          summary,
          ...(input !== undefined && { input }),
          at,
        }),
      );
    }

    case "session.tool.success": {
      const summary = calledToolsSummary(event.data.metadata);
      const output = formatToolOutput(event.data.content);

      return Option.some(
        Api.ChatToolUpdate.make({
          message: event.data.assistantMessageID,
          id: event.data.id,
          status: "completed",
          ...(summary !== null && { summary }),
          ...(output !== undefined && { output }),
          at,
        }),
      );
    }

    case "session.tool.failed": {
      const output = formatToolOutput(event.data.content);

      return Option.some(
        Api.ChatToolUpdate.make({
          message: event.data.assistantMessageID,
          id: event.data.id,
          status: "error",
          error: clip(event.data.error.message, maxToolText),
          ...(output !== undefined && { output }),
          at,
        }),
      );
    }

    case "session.execution.started":
      return Option.some(Api.ChatWorking.make({ working: true }));
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
      return Option.some(Api.ChatWorking.make({ working: false }));
    case "session.inbox.delivered":
      return Option.some(Api.ChatChanged.make({}));
    default:
      return Option.none();
  }
};

/** Derive a short project label from a directory, or null for the home directory. */
export const projectLabelOf = (
  directory: string | null | undefined,
  home: string,
): string | null => {
  if (directory === undefined || directory === null) return null;

  const clean = directory.replace(/\/+$/, "");
  const cleanHome = home.replace(/\/+$/, "");

  if (clean === "" || (cleanHome !== "" && clean === cleanHome)) return null;

  const worktree = /\/\.herdr\/worktrees\/([^/]+)\/[^/]+$/.exec(clean);

  if (worktree?.[1] !== undefined && worktree[1].trim() !== "")
    return worktree[1].trim();

  const last = clean.split("/").at(-1)?.trim() ?? "";

  return last === "" ? null : last;
};

/** How a top-level worker session relates to its coordinator through a shared task. */
export interface WorkerLink {
  readonly coordinatorId: string;
  readonly taskId: string;
  readonly taskTitle: string;
}

/** Model display name and token limits from OpenCode's catalogue. */
export interface ModelCatalogEntry {
  readonly name: string;
  readonly context: number | null;
  readonly input: number | null;
}

/** Per-session dynamic metadata sampled from OpenCode's recent messages and forms. */
export interface SessionUsageSample {
  readonly latestAssistant: {
    readonly model: Api.ChatModelRef;
    readonly tokens: TokenUsage;
    readonly created: number;
  } | null;
  readonly afterCompaction: boolean;
  readonly messageCount: number | null;
  readonly waiting: boolean;
}

/** Warning threshold for context pressure, matching `dot session status`. */
export const contextWarnPercent = 70;

export const emptySessionContext: Api.SessionContext = {
  usedTokens: null,
  inputTokens: null,
  windowTokens: null,
  inputLimitTokens: null,
  percent: null,
  inputPercent: null,
  pressurePercent: null,
  limitingBudget: null,
  pressure: "unknown",
  reason: null,
};

const round1 = (value: number) => Math.round(value * 10) / 10;

const sameModelRef = (
  a: Api.ChatModelRef | undefined,
  b: Api.ChatModelRef | undefined,
) =>
  a !== undefined &&
  b !== undefined &&
  a.providerID === b.providerID &&
  a.id === b.id &&
  (a.variant ?? "default") === (b.variant ?? "default");

/**
 * Compute context window pressure from a session's selected model, latest
 * completed assistant usage and compaction/revert state, matching
 * `dot session status`.
 */
export const computeSessionContext = (input: {
  readonly model: Api.ChatModelRef | undefined;
  readonly reverted: boolean;
  readonly sample: SessionUsageSample | undefined;
  readonly catalog: ReadonlyMap<string, ModelCatalogEntry>;
  readonly warnAt?: number;
}): Api.SessionContext => {
  const warnAt = input.warnAt ?? contextWarnPercent;

  const selected =
    input.model !== undefined
      ? input.catalog.get(modelKey(input.model.providerID, input.model.id))
      : undefined;

  const windowTokens =
    selected !== undefined &&
    selected.context !== null &&
    Number.isFinite(selected.context) &&
    selected.context > 0
      ? selected.context
      : null;

  const inputLimitTokens =
    selected !== undefined &&
    selected.input !== null &&
    Number.isFinite(selected.input) &&
    selected.input > 0
      ? selected.input
      : null;

  if (input.sample === undefined) {
    return {
      usedTokens: null,
      inputTokens: null,
      windowTokens,
      inputLimitTokens,
      percent: null,
      inputPercent: null,
      pressurePercent: null,
      limitingBudget: null,
      pressure: "unknown",
      reason: null,
    };
  }

  const latest = input.sample.latestAssistant;

  const inputTokens =
    latest !== null
      ? latest.tokens.input +
        latest.tokens.cache.read +
        latest.tokens.cache.write
      : null;

  const usedTokens =
    latest !== null && inputTokens !== null
      ? inputTokens + latest.tokens.output + latest.tokens.reasoning
      : null;

  const sameModel = sameModelRef(input.model, latest?.model);

  const usable =
    input.sample.afterCompaction &&
    sameModel &&
    !input.reverted &&
    usedTokens !== null &&
    usedTokens > 0;

  const percent =
    usable && windowTokens !== null
      ? round1((usedTokens / windowTokens) * 100)
      : null;

  const inputPercent =
    usable && inputTokens !== null && inputLimitTokens !== null
      ? round1((inputTokens / inputLimitTokens) * 100)
      : null;

  const pressurePercent =
    percent === null && inputPercent === null
      ? null
      : Math.max(percent ?? 0, inputPercent ?? 0);

  const pressure: Api.SessionContext["pressure"] =
    pressurePercent === null
      ? "unknown"
      : pressurePercent >= 100
        ? "at-limit"
        : pressurePercent >= warnAt
          ? "review"
          : "below-threshold";

  const limitingBudget: Api.SessionContext["limitingBudget"] =
    pressurePercent === null
      ? null
      : (inputPercent ?? 0) > (percent ?? 0)
        ? "input"
        : "context";

  const reason =
    pressure !== "unknown"
      ? null
      : input.reverted
        ? "Staged revert"
        : !input.sample.afterCompaction
          ? "Compacted"
          : latest === null
            ? "No completed turns yet"
            : !sameModel
              ? "Model changed"
              : windowTokens === null && inputLimitTokens === null
                ? "Model limits unavailable"
                : null;

  return {
    usedTokens: usable ? usedTokens : null,
    inputTokens: usable ? inputTokens : null,
    windowTokens,
    inputLimitTokens,
    percent,
    inputPercent,
    pressurePercent,
    limitingBudget,
    pressure,
    reason,
  };
};

/** Extract latest completed assistant usage, compaction status and message count from newest-first messages. */
const sampleUsageFromMessages = (
  rawMessages: ReadonlyArray<unknown>,
  waiting: boolean,
): SessionUsageSample => {
  let latestAssistant: SessionUsageSample["latestAssistant"] = null;
  let sawCompactionBeforeAssistant = false;
  let messageCount = 0;

  for (const raw of rawMessages) {
    const decoded = decodeMetaMessage(raw);

    if (Option.isNone(decoded)) continue;

    const msg = decoded.value;

    if (msg.type === "user" || msg.type === "assistant") messageCount += 1;

    if (
      latestAssistant === null &&
      msg.type === "compaction" &&
      msg.status === "completed"
    ) {
      sawCompactionBeforeAssistant = true;
    }

    if (
      latestAssistant === null &&
      msg.type === "assistant" &&
      msg.time.completed !== undefined &&
      msg.time.completed !== null &&
      msg.tokens !== undefined &&
      msg.tokens !== null
    ) {
      const normalizedModel = normalizeModelRef(msg.model);

      if (normalizedModel !== undefined) {
        latestAssistant = {
          model: normalizedModel,
          tokens: msg.tokens,
          created: msg.time.created,
        };
      }
    }
  }

  return {
    latestAssistant,
    afterCompaction: !sawCompactionBeforeAssistant,
    messageCount,
    waiting,
  };
};

const modelCatalogOf = (
  entries: ReadonlyArray<ModelEntry>,
): ReadonlyMap<string, ModelCatalogEntry> => {
  const map = new Map<string, ModelCatalogEntry>();

  for (const entry of entries) {
    map.set(modelKey(entry.providerID, entry.id), {
      name: entry.name,
      context: entry.limit?.context ?? null,
      input: entry.limit?.input ?? null,
    });
  }

  return map;
};

const modelDisplayNameOf = (
  model: Api.ChatModelRef | undefined,
  catalog: ReadonlyMap<string, ModelCatalogEntry>,
): string | null => {
  if (model === undefined) return null;

  return catalog.get(modelKey(model.providerID, model.id))?.name ?? model.id;
};

const costOf = (info: SessionInfo): number | null =>
  info.cost !== undefined &&
  info.cost !== null &&
  Number.isFinite(info.cost) &&
  info.cost > 0
    ? info.cost
    : null;

interface ChatSessionStateInfo {
  readonly state: Api.ChatSessionState;
  readonly stateSince: number;
}

const chatSessionStateOf = (
  info: SessionInfo,
  active: ActiveMap,
  waiting: boolean,
): ChatSessionStateInfo => {
  const created = info.time?.created ?? info.time?.updated ?? 0;

  if (info.time?.archived !== undefined && info.time.archived !== null) {
    return {
      state: "finished",
      stateSince: info.time.archived,
    };
  }

  if (waiting) {
    return {
      state: "blocked",
      stateSince: info.time?.busy ?? info.time?.updated ?? created,
    };
  }

  if (Object.hasOwn(active, info.id)) {
    return {
      state: "working",
      stateSince: info.time?.busy ?? info.time?.updated ?? created,
    };
  }

  if (info.outcome !== undefined && info.outcome !== null) {
    return {
      state: "finished",
      stateSince: info.time?.idle ?? info.time?.updated ?? created,
    };
  }

  return {
    state: "idle",
    stateSince: info.time?.idle ?? info.time?.updated ?? created,
  };
};

/**
 * Derive which top-level worker sessions belong to a coordinator session from
 * shared Upkeep tasks. Within each task's linked sessions, the first linked
 * top-level coordinator session is the parent for the task's other
 * non-coordinator top-level sessions. Tasks are expected newest-first so the
 * most recently updated task wins if a session appears on more than one.
 *
 * `sessions` are one machine's: `here`, or the server's own when null. A
 * link belongs to it when it names `here`, or names no machine and its
 * session is among them. On another machine, a worker a coordinator on the
 * server's machine started there belongs to the task's first session link on
 * the server's machine, its coordinator, which isn't among `sessions` to ask.
 */
export const workerLinksOf = (
  tasks: ReadonlyArray<Domain.Task>,
  sessions: ReadonlyArray<{
    readonly id: string;
    readonly parentID?: string | null;
    readonly agent?: string | null;
  }>,
  here: string | null = null,
): ReadonlyMap<string, WorkerLink> => {
  const byId = new Map(sessions.map((item) => [item.id, item]));
  const result = new Map<string, WorkerLink>();

  const isCoordinatorSession = (id: string) => {
    const info = byId.get(id);

    return (
      info !== undefined &&
      info.agent === agent &&
      (info.parentID === undefined || info.parentID === null)
    );
  };

  const isHere = (link: Domain.TaskLink) =>
    here !== null && link.machine === here
      ? true
      : link.machine === null && (here === null || byId.has(link.ref));

  for (const task of tasks) {
    const links = task.links.filter((link) => link.kind === "session");

    if (links.length < 2) continue;

    const sessionIds = links.filter(isHere).map((link) => link.ref);

    // A coordinator here, else on another machine one on the server's
    const coordinatorId =
      sessionIds.find(isCoordinatorSession) ??
      (here === null
        ? undefined
        : links.find((link) => link.machine === null && !isHere(link))?.ref);

    if (coordinatorId === undefined) continue;

    for (const id of sessionIds) {
      if (id === coordinatorId || result.has(id) || isCoordinatorSession(id))
        continue;

      const info = byId.get(id);

      if (
        info !== undefined &&
        info.parentID !== undefined &&
        info.parentID !== null
      )
        continue;

      result.set(id, {
        coordinatorId,
        taskId: task.id,
        taskTitle: task.title,
      });
    }
  }

  return result;
};

const projectNamesOf = (
  rawProjects: ReadonlyArray<Schema.Schema.Type<typeof ProjectEntry>>,
  home: string,
): ReadonlyMap<string, string> => {
  const map = new Map<string, string>();

  for (const entry of rawProjects) {
    const label = projectLabelOf(entry.canonical, home);

    if (label !== null) map.set(entry.id, label);
  }

  return map;
};

const sessionProjectOf = (
  info: SessionInfo,
  home: string,
  projectNames: ReadonlyMap<string, string>,
): string | null => {
  const fromProject =
    info.projectID !== undefined && info.projectID !== null
      ? projectNames.get(info.projectID)
      : undefined;

  if (fromProject !== undefined) return fromProject;

  return projectLabelOf(info.location?.directory, home);
};

/**
 * Pick a standard, easily known session title (`Coordinator` for general
 * coordinator, `Coordinator · <project>` for a project coordinator, or
 * `<project>` for a self-contained project session), avoiding duplicates
 * among open sessions with a `(2)`, `(3)` suffix.
 */
export const standardSessionTitle = (
  project: string | null,
  existingTitles: ReadonlyArray<string>,
  sessionAgent = agent,
): string => {
  const base =
    sessionAgent === agent
      ? project === null
        ? "Coordinator"
        : `Coordinator · ${project}`
      : (project ?? "Session");

  const taken = new Set(
    existingTitles.map((title) => title.trim().toLowerCase()),
  );

  if (!taken.has(base.toLowerCase())) return base;

  for (let n = 2; n < 100; n++) {
    const candidate = `${base} (${n})`;

    if (!taken.has(candidate.toLowerCase())) return candidate;
  }

  return base;
};

const sessionDisplayTitle = (info: SessionInfo, home: string) => {
  const raw = info.title?.trim() ?? "";

  if (raw !== "") return raw;

  const project = projectLabelOf(info.location?.directory, home);

  if (info.agent === agent)
    return project === null ? "Coordinator" : `Coordinator · ${project}`;

  return project ?? "Session";
};

const emptyProjects: ReadonlyMap<string, string> = new Map();
const emptyWorkerLinks: ReadonlyMap<string, WorkerLink> = new Map();
const emptyCatalog: ReadonlyMap<string, ModelCatalogEntry> = new Map();
const emptyBranches: ReadonlyMap<string, string | null> = new Map();
const emptyUsageSamples: ReadonlyMap<string, SessionUsageSample> = new Map();

const emptyCheckIns: ReadonlyMap<string, Domain.CheckIn> = new Map();
const emptyRemotes: ReadonlyMap<string, string | null> = new Map();

const sessionSummaryOf = (
  machine: string,
  info: SessionInfo,
  active: ActiveMap,
  home: string,
  projectNames: ReadonlyMap<string, string> = emptyProjects,
  workerLinks: ReadonlyMap<string, WorkerLink> = emptyWorkerLinks,
  catalog: ReadonlyMap<string, ModelCatalogEntry> = emptyCatalog,
  branches: ReadonlyMap<string, string | null> = emptyBranches,
  usageSamples: ReadonlyMap<string, SessionUsageSample> = emptyUsageSamples,
  checkIns: ReadonlyMap<string, Domain.CheckIn> = emptyCheckIns,
  remotes: ReadonlyMap<string, string | null> = emptyRemotes,
): Api.ChatSessionSummary => {
  const directory = info.location?.directory ?? null;
  const worker = workerLinks.get(info.id);
  const sample = usageSamples.get(info.id);

  // A check-in on a session linked to a task shows as the task's summary
  const checkIn = checkIns.get(info.id);

  const { state, stateSince } = chatSessionStateOf(
    info,
    active,
    sample?.waiting ?? false,
  );

  const createdAt = info.time?.created ?? info.time?.updated ?? 0;

  const effectiveModel =
    normalizeModelRef(info.model) ?? sample?.latestAssistant?.model;

  return {
    id: info.id,
    machine,
    parentID: info.parentID ?? null,
    workerOf: worker?.coordinatorId ?? null,
    taskId: worker?.taskId ?? null,
    taskTitle: worker?.taskTitle ?? null,
    title: sessionDisplayTitle(info, home),
    agent: info.agent ?? null,
    directory,
    branch: directory === null ? null : (branches.get(directory) ?? null),
    projectID: info.projectID ?? null,
    project: sessionProjectOf(info, home, projectNames),
    repo:
      info.projectID === undefined || info.projectID === null
        ? null
        : (remotes.get(info.projectID) ?? null),
    state,
    stateSince,
    working: state === "working" || state === "blocked",
    archived: info.time?.archived !== undefined && info.time.archived !== null,
    isCoordinator: info.agent === agent,
    ...(effectiveModel !== undefined && { model: effectiveModel }),
    modelName: modelDisplayNameOf(effectiveModel, catalog),
    createdAt,
    updatedAt: info.time?.updated ?? createdAt,
    costUsd: costOf(info),
    messageCount: sample?.messageCount ?? null,
    context: computeSessionContext({
      model: effectiveModel,
      reverted: info.revert !== undefined && info.revert !== null,
      sample,
      catalog,
    }),
    ...(checkIn !== undefined && checkIn.task === null && { checkIn }),
  };
};

/** Resolve an OpenCode session record into the dashboard's worker shape. */
const resolvedSession = (
  machine: string,
  info: SessionInfo,
  active: ActiveMap,
  home: string,
  projectNames: ReadonlyMap<string, string> = emptyProjects,
  catalog: ReadonlyMap<string, ModelCatalogEntry> = emptyCatalog,
  branches: ReadonlyMap<string, string | null> = emptyBranches,
  usageSamples: ReadonlyMap<string, SessionUsageSample> = emptyUsageSamples,
): Api.TaskSession => {
  const sample = usageSamples.get(info.id);
  const isWaiting = sample?.waiting ?? false;
  const isRunning = Object.hasOwn(active, info.id);

  const isArchived =
    info.time?.archived !== undefined && info.time.archived !== null;

  const state: Api.TaskSessionState = isArchived
    ? "archived"
    : isWaiting
      ? "blocked"
      : isRunning
        ? "running"
        : (info.outcome ?? "idle");

  const createdAt = info.time?.created ?? info.time?.updated ?? 0;
  const startedAt = info.time?.busy ?? createdAt;
  const updatedAt = info.time?.updated ?? startedAt;

  const endedAt =
    state === "running" || state === "blocked"
      ? null
      : (info.time?.idle ?? info.time?.archived ?? info.time?.updated ?? null);

  const stateSince =
    state === "running" || state === "blocked"
      ? startedAt
      : (endedAt ?? updatedAt);

  const effectiveModel =
    normalizeModelRef(info.model) ?? sample?.latestAssistant?.model;

  const modelName = modelDisplayNameOf(effectiveModel, catalog);

  const model =
    effectiveModel === undefined
      ? null
      : effectiveModel.variant === undefined
        ? (modelName ?? effectiveModel.id)
        : `${modelName ?? effectiveModel.id} (${effectiveModel.variant})`;

  const title = info.title?.trim() ?? "";
  const directory = info.location?.directory ?? null;

  return {
    id: info.id,
    machine,
    title: title === "" ? "Worker session" : title,
    agent: info.agent ?? null,
    model,
    modelName,
    ...(effectiveModel !== undefined && { modelRef: effectiveModel }),
    parentID: info.parentID ?? null,
    directory,
    project: sessionProjectOf(info, home, projectNames),
    branch: directory === null ? null : (branches.get(directory) ?? null),
    state,
    stateSince,
    createdAt,
    startedAt,
    endedAt,
    updatedAt,
    costUsd: costOf(info),
    messageCount: sample?.messageCount ?? null,
    context: computeSessionContext({
      model: effectiveModel,
      reverted: info.revert !== undefined && info.revert !== null,
      sample,
      catalog,
    }),
  };
};

/** A failure to reach the service, as the chat says it. */
const unreachable = (what: string) => (cause: { readonly message: string }) =>
  new Api.ChatUnavailable({ message: `${what}: ${cause.message}` });

/** The chat on one machine's OpenCode. */
type ChatService = Chat["Service"];

export class Chat extends Context.Service<
  Chat,
  {
    /**
     * The active session, whether it's working, its latest messages, open
     * sessions and projects. With `limit`, only the latest `limit` of each kind
     * of the session's messages, with no session details, sessions or projects.
     */
    readonly get: (
      session?: string,
      limit?: number,
    ) => Effect.Effect<Api.Chat, Api.ChatUnavailable>;
    /**
     * List sessions (top-level and child subagents) filtered by project,
     * search text, or including archived ones, and whether OpenCode had more
     * than one list holds.
     */
    readonly listSessions: (filter: {
      readonly project?: string;
      readonly includeArchived?: boolean;
      readonly search?: string;
    }) => Effect.Effect<
      {
        readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
        readonly capped: boolean;
      },
      Api.ChatUnavailable
    >;
    /** Start a new general or project-scoped session with a standard title. */
    readonly createSession: (
      input: Api.ChatSessionCreate,
    ) => Effect.Effect<Api.ChatSessionSummary, Api.ChatUnavailable>;
    /** Rename a coordinator session. */
    readonly renameSession: (
      id: string,
      title: string,
    ) => Effect.Effect<void, Api.ChatUnavailable>;
    /** Archive a session and every subagent under it. */
    readonly archiveSession: (
      id: string,
    ) => Effect.Effect<void, Api.ChatUnavailable>;
    /** The chat models OpenCode's service offers. */
    readonly models: Effect.Effect<
      ReadonlyArray<Api.ChatModelInfo>,
      Api.ChatUnavailable
    >;
    /** Send the agent a message (with optional files and delivery), starting its session when there's none; returns the session ID. */
    readonly send: (
      input: Api.ChatSendInput,
    ) => Effect.Effect<string, Api.ChatUnavailable>;
    /** Switch the model and optional variant a session uses. */
    readonly setModel: (
      model: Api.ChatModelRef,
      session?: string,
    ) => Effect.Effect<void, Api.ChatUnavailable>;
    /** Queue a compaction summary of the session's history. */
    readonly compact: (
      session?: string,
    ) => Effect.Effect<void, Api.ChatUnavailable>;
    /** Stop what the agent is doing in the session. */
    readonly stop: (
      session?: string,
    ) => Effect.Effect<void, Api.ChatUnavailable>;
    /**
     * Resolve linked task sessions against OpenCode's service. Returns an
     * empty list when OpenCode isn't running or reachable.
     */
    readonly resolveSessions: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Api.TaskSession>>;
    /**
     * What happens in each of `sessions` (`""` for the current coordinator
     * session), until it's interrupted, from the machine's one connection to
     * OpenCode's events. Each session's first `Changed` comes once that
     * connection is open; a later one says it reconnected, so something may
     * have been missed. It never fails.
     */
    readonly events: (sessions: ReadonlyArray<string>) => Stream.Stream<{
      readonly session: string;
      readonly event: Api.ChatEvent;
    }>;
  }
>()("@upkeep/server/Chat") {
  /** The chat on the server's own machine. */
  static readonly layer = Layer.effect(
    Chat,
    Effect.gen(function* () {
      const opencodes = yield* OpenCodes;

      return yield* make(opencodes.local);
    }),
  );
}

/**
 * Archives a session and every session under it, its subagents' subagents
 * too, since OpenCode's archive doesn't reach them. The deepest go first, so
 * one that fails leaves its parent there to be archived again. Ones already
 * archived are walked through, for the subagents left under them, but not
 * archived again. Returns the IDs it archived.
 */
export const archiveTree = Effect.fnUntraced(function* <E>(
  root: string,
  children: (id: string) => Effect.Effect<
    ReadonlyArray<{
      readonly id: string;
      readonly archived: boolean;
    }>,
    E
  >,
  archive: (id: string) => Effect.Effect<void, E>,
) {
  const tree: Array<{ readonly id: string; readonly archived: boolean }> = [
    { id: root, archived: false },
  ];

  const seen = new Set([root]);

  for (let index = 0; index < tree.length; index += 1) {
    const parent = tree[index];

    if (parent === undefined) continue;

    for (const child of yield* children(parent.id)) {
      if (seen.has(child.id)) continue;

      seen.add(child.id);
      tree.push(child);
    }
  }

  const doomed = tree.filter((each) => !each.archived).toReversed();

  for (const each of doomed) yield* archive(each.id);

  return doomed.map((each) => each.id);
});

/**
 * Archives each session once, by its machine (`local` when it names none)
 * and ID, however often it's named, at most a few at a time. One that fails
 * is reported with why, and never stops the rest.
 */
export const archiveEach = Effect.fnUntraced(function* (
  sessions: ReadonlyArray<Api.ChatSessionRef>,
  local: string,
  archive: (
    machine: string,
    id: string,
  ) => Effect.Effect<void, Api.ChatUnavailable>,
) {
  const unique = [
    ...new Map(
      sessions.map((each) => {
        const machine =
          each.machine === undefined || each.machine === ""
            ? local
            : each.machine;

        return [`${machine}\0${each.id}`, { id: each.id, machine }] as const;
      }),
    ).values(),
  ];

  const results = yield* Effect.forEach(
    unique,
    (each) =>
      archive(each.machine, each.id).pipe(
        Effect.result,
        Effect.map((result) => ({ ...each, result })),
      ),
    { concurrency: 4 },
  );

  return {
    archived: results.flatMap(({ id, machine, result }) =>
      Result.isSuccess(result) ? [{ id, machine }] : [],
    ),
    failed: results.flatMap(({ id, machine, result }) =>
      Result.isFailure(result)
        ? [{ id, machine, error: result.failure.message }]
        : [],
    ),
  } satisfies Api.ChatArchived;
});

/**
 * The chat for any machine, by name. The server's own is `Chat` itself; each
 * other machine's is built the first time it's asked for, with caches and a
 * current session of its own.
 */
export class Chats extends Context.Service<
  Chats,
  {
    readonly on: (
      machine?: string,
    ) => Effect.Effect<ChatService, Api.ChatUnavailable>;
    /**
     * List sessions across every known machine (or `filter.machine` alone when
     * given), including non-OpenCode agents in hc terminals and offline machine
     * states. Offline machines never fail the response or delay online ones.
     */
    readonly listAllSessions: (filter: {
      readonly machine?: string;
      readonly project?: string;
      readonly includeArchived?: boolean;
      readonly search?: string;
    }) => Effect.Effect<Api.ChatSessionsResponse>;
    /**
     * Archive each session once on its machine, however often it's named,
     * with every subagent under it, reporting the ones that couldn't be beside
     * the rest.
     */
    readonly archiveSessions: (
      sessions: ReadonlyArray<Api.ChatSessionRef>,
    ) => Effect.Effect<Api.ChatArchived>;
    /**
     * Every target's events on one stream, each tagged with its target as it
     * was asked for, from one OpenCode connection per machine. A machine that
     * can't be reached sends each of its targets one `Changed`, so the page
     * reads them and finds out why.
     */
    readonly events: (
      targets: ReadonlyArray<Api.ChatTarget>,
    ) => Stream.Stream<Api.ChatStreamEvent>;
  }
>()("@upkeep/server/Chats") {
  static readonly layer = Layer.effect(
    Chats,
    Effect.gen(function* () {
      const own = yield* Chat;
      const opencodes = yield* OpenCodes;
      const store = yield* Store;
      const context = yield* Effect.context<ChatDependencies>();
      // Each machine's chat holds its OpenCode events connection for as long as the server runs
      const scope = yield* Scope.Scope;
      const built = yield* Ref.make(new Map<string, ChatService>());
      const lock = yield* Semaphore.make(1);

      const on = (machine?: string) => {
        if (machine === undefined || machine === opencodes.local)
          return Effect.succeed(own);

        return lock.withPermits(1)(
          Effect.gen(function* () {
            const found = (yield* Ref.get(built)).get(machine);

            if (found !== undefined) return found;

            const made = yield* make(machine).pipe(
              Scope.provide(scope),
              Effect.provideContext(context),
              Effect.orDie,
            );

            yield* Ref.update(built, (map) => new Map(map).set(machine, made));

            return made;
          }),
        );
      };

      const knownMachines = Effect.gen(function* () {
        const [online, registered] = yield* Effect.all(
          [
            opencodes.online,
            store.agents().pipe(
              Effect.map((list) => list.map((each) => each.worker)),
              Effect.orElseSucceed((): ReadonlyArray<string> => []),
            ),
          ],
          { concurrency: 2 },
        );

        const others = [
          ...new Set(
            [...online, ...registered].filter((m) => m !== opencodes.local),
          ),
        ].toSorted((a, b) => a.localeCompare(b));

        return [opencodes.local, ...others];
      });

      const listAllSessions = Effect.fn("Chats.listAllSessions")(
        function* (filter: {
          readonly machine?: string;
          readonly project?: string;
          readonly includeArchived?: boolean;
          readonly search?: string;
        }) {
          const targets =
            filter.machine !== undefined && filter.machine !== ""
              ? [filter.machine]
              : yield* knownMachines;

          const perMachine = yield* Effect.forEach(
            targets,
            (machine) =>
              on(machine).pipe(
                Effect.flatMap((chat) =>
                  chat.listSessions({
                    ...(filter.project !== undefined && {
                      project: filter.project,
                    }),
                    ...(filter.includeArchived !== undefined && {
                      includeArchived: filter.includeArchived,
                    }),
                    ...(filter.search !== undefined && {
                      search: filter.search,
                    }),
                  }),
                ),
                Effect.map(({ sessions, capped }) => ({
                  state: {
                    machine,
                    online: true,
                    error: null,
                    capped,
                  } satisfies Api.ChatMachineState,
                  sessions,
                })),
                Effect.catchTag("ChatUnavailable", (error) => {
                  const empty: ReadonlyArray<Api.ChatSessionSummary> = [];

                  return Effect.succeed({
                    state: {
                      machine,
                      online: false,
                      error: error.message,
                      capped: false,
                    } satisfies Api.ChatMachineState,
                    sessions: empty,
                  });
                }),
              ),
            { concurrency: "unbounded" },
          );

          const sessions = perMachine
            .flatMap((each) => each.sessions)
            .toSorted(
              (a, b) =>
                Number(b.isCoordinator && !b.archived) -
                  Number(a.isCoordinator && !a.archived) ||
                b.updatedAt - a.updatedAt,
            );

          return {
            sessions,
            machines: perMachine.map((each) => each.state),
          } satisfies Api.ChatSessionsResponse;
        },
      );

      const events = (
        targets: ReadonlyArray<Api.ChatTarget>,
      ): Stream.Stream<Api.ChatStreamEvent> => {
        const byMachine = new Map<string, Array<string>>();

        for (const { machine, session } of targets)
          byMachine.set(machine, [...(byMachine.get(machine) ?? []), session]);

        return Stream.mergeAll(
          [...byMachine].map(([machine, sessions]) =>
            Stream.unwrap(
              Effect.map(on(machine === "" ? undefined : machine), (chat) =>
                chat.events(sessions),
              ),
            ).pipe(
              Stream.catch(() =>
                Stream.fromIterable(
                  sessions.map((session) => ({
                    session,
                    event: Api.ChatChanged.make({}),
                  })),
                ),
              ),
              Stream.map(({ session, event }) => ({ session, machine, event })),
            ),
          ),
          { concurrency: "unbounded" },
        );
      };

      const archiveSessions = Effect.fn("Chats.archiveSessions")(function* (
        sessions: ReadonlyArray<Api.ChatSessionRef>,
      ) {
        return yield* archiveEach(sessions, opencodes.local, (machine, id) =>
          Effect.flatMap(on(machine), (chat) => chat.archiveSession(id)),
        );
      });

      return Chats.of({ on, listAllSessions, archiveSessions, events });
    }),
  );
}

type ChatDependencies =
  | FileSystem.FileSystem
  | Path.Path
  | Store
  | OpenCodes
  | ChildProcessSpawner.ChildProcessSpawner;

const make = (machine: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const opencodes = yield* OpenCodes;
    const store = yield* Store;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

    const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
      Config.withDefault(path.join(home, ".local", "state")),
    );

    const named = yield* Config.option(
      Config.String("UPKEEP_COORDINATOR_SESSION"),
    );

    const modelStateFile = path.join(stateHome, "opencode", "model.json");

    /** The session last found, which the event stream follows. */
    const current = yield* Ref.make(Option.none<string>());

    /** The machine's OpenCode, reached as `OpenCodes` says. */
    const service = opencodes.client(machine);

    /** This machine as task links name it: null for the server's own. */
    const here = machine === opencodes.local ? null : machine;

    const getJson = <S extends Schema.Constraint>(
      client: HttpClient.HttpClient,
      schema: S,
      url: string,
      params: ReadonlyArray<readonly [string, string]> = [],
    ) =>
      client
        .get(url, { urlParams: params })
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.mapError(unreachable("OpenCode's service didn't answer")),
        );

    const postJson = <S extends Schema.Constraint>(
      client: HttpClient.HttpClient,
      schema: S,
      url: string,
      body: Schema.JsonObject,
    ) =>
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
        client.execute,
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.mapError(unreachable("OpenCode's service didn't answer")),
      );

    const postEmpty = (
      client: HttpClient.HttpClient,
      url: string,
      body: Schema.JsonObject,
    ) =>
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
        client.execute,
        Effect.asVoid,
        Effect.mapError(unreachable("OpenCode's service didn't answer")),
      );

    const patchEmpty = (
      client: HttpClient.HttpClient,
      url: string,
      body: Schema.JsonObject,
    ) =>
      HttpClientRequest.patch(url).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
        client.execute,
        Effect.asVoid,
        Effect.mapError(unreachable("OpenCode's service didn't answer")),
      );

    /** Known OpenCode projects on this machine, excluding temporary folders and worktrees. */
    const listProjects = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
    ) {
      const raw = yield* getJson(client, ProjectList, "/api/project").pipe(
        Effect.orElseSucceed(() => []),
      );

      const cleanHome = home.replace(/\/+$/, "");

      return raw
        .flatMap((item) => Option.toArray(decodeProjectEntry(item)))
        .filter(
          (entry) =>
            !entry.canonical.includes("/.herdr/worktrees/") &&
            entry.canonical !== "/tmp" &&
            !entry.canonical.startsWith("/tmp/") &&
            entry.canonical.replace(/\/+$/, "") !== cleanHome,
        )
        .toSorted((a, b) => (b.time?.active ?? 0) - (a.time?.active ?? 0));
    });

    /** Top-level and child subagent sessions (active, or also archived when `includeArchived` is true). */
    const listAllSessions = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      filter: {
        readonly project?: string;
        readonly includeArchived?: boolean;
        readonly search?: string;
      } = {},
    ) {
      const params: Array<readonly [string, string]> = [
        ["limit", "100"],
        ["order", "desc"],
      ];

      if (filter.includeArchived !== true) params.push(["archived", "false"]);

      if (filter.project !== undefined && filter.project.trim() !== "")
        params.push(["project", filter.project.trim()]);

      if (filter.search !== undefined && filter.search.trim() !== "")
        params.push(["search", filter.search.trim()]);

      const found: Schema.Schema.Type<typeof SessionPage> = yield* getJson(
        client,
        SessionPage,
        "/api/session",
        params,
      );

      const isRootCoordinator = (item: SessionInfo) =>
        item.agent === agent &&
        (item.parentID === undefined || item.parentID === null) &&
        item.time?.archived === undefined;

      // The watcher's throwaway check-in sessions are never listed
      return {
        sessions: found.data
          .filter((item) => !Domain.isCheckInSession(item.metadata))
          .toSorted(
            (a, b) =>
              Number(isRootCoordinator(b)) - Number(isRootCoordinator(a)) ||
              (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
          ),
        // A next page means there were more than the one page holds
        capped:
          found.cursor?.next !== undefined &&
          found.cursor.next !== null &&
          found.cursor.next !== "",
      };
    });

    /** Find the newest unarchived top-level coordinator session across pages. */
    const findCoordinator = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      firstPage?: ReadonlyArray<SessionInfo>,
    ) {
      const fromFirst = firstPage?.find(
        (item) =>
          item.agent === agent &&
          (item.parentID === undefined || item.parentID === null) &&
          item.time?.archived === undefined,
      );

      if (fromFirst !== undefined) return Option.some(fromFirst);

      let cursor: string | undefined;

      for (let page = 0; page < sessionPages; page++) {
        const found: Schema.Schema.Type<typeof SessionPage> = yield* getJson(
          client,
          SessionPage,
          "/api/session",
          cursor === undefined
            ? [
                ["limit", "100"],
                ["order", "desc"],
                ["archived", "false"],
                ["parentID", "null"],
              ]
            : [["cursor", cursor]],
        );

        const ours = found.data
          .filter(
            (item) =>
              item.agent === agent &&
              (item.parentID === undefined || item.parentID === null) &&
              item.time?.archived === undefined,
          )
          .toSorted(
            (a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
          )[0];

        if (ours !== undefined) return Option.some(ours);

        cursor = found.cursor?.next ?? undefined;

        if (cursor === undefined || found.data.length === 0) break;
      }

      return Option.none<SessionInfo>();
    });

    /** Resolve a requested session ID, env-named session, or the default coordinator session. */
    const resolveTarget = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      requested: string | undefined,
      existing?: ReadonlyArray<SessionInfo>,
    ) {
      const explicit =
        requested !== undefined && requested.trim() !== ""
          ? requested.trim()
          : Option.getOrUndefined(named);

      if (explicit !== undefined) {
        const fromList = existing?.find((item) => item.id === explicit);

        if (fromList !== undefined) {
          yield* Ref.set(current, Option.some(fromList.id));

          return Option.some(fromList);
        }

        const fetched = yield* getJson(
          client,
          OneSession,
          `/api/session/${encodeURIComponent(explicit)}`,
        ).pipe(
          Effect.map(({ data }) => Option.some(data)),
          Effect.orElseSucceed(() => Option.none<SessionInfo>()),
        );

        if (Option.isSome(fetched)) {
          yield* Ref.set(current, Option.some(fetched.value.id));

          return fetched;
        }
      }

      const coordinator = yield* findCoordinator(client, existing);

      yield* Ref.set(
        current,
        Option.map(coordinator, (each) => each.id),
      );

      return coordinator;
    });

    /** Match a repository slug (`owner/name`) to a known OpenCode project checkout directory. */
    const resolveDirectory = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      input: Api.ChatSessionCreate,
    ) {
      const explicit = input.directory?.trim() ?? "";

      if (explicit !== "") return explicit;

      const repo = input.repo?.trim() ?? "";

      if (repo !== "") {
        const shortName = (repo.split("/")[1] ?? repo).toLowerCase();
        const fullSuffix = `/${repo.toLowerCase()}`;
        const shortSuffix = `/${shortName}`;

        const projects = yield* getJson(
          client,
          ProjectList,
          "/api/project",
        ).pipe(
          Effect.map((items) =>
            items
              .flatMap((raw) => Option.toArray(decodeProjectEntry(raw)))
              .filter(
                (entry) =>
                  !entry.canonical.includes("/.herdr/worktrees/") &&
                  !entry.canonical.startsWith("/tmp/"),
              )
              .toSorted(
                (a, b) => (b.time?.active ?? 0) - (a.time?.active ?? 0),
              ),
          ),
          Effect.orElseSucceed(() => []),
        );

        const matched =
          projects.find((entry) =>
            entry.canonical.toLowerCase().endsWith(fullSuffix),
          ) ??
          projects.find(
            (entry) =>
              entry.vcs === "git" &&
              entry.canonical.toLowerCase().endsWith(shortSuffix),
          ) ??
          projects.find((entry) =>
            entry.canonical.toLowerCase().endsWith(shortSuffix),
          );

        if (matched !== undefined) return matched.canonical;
      }

      return home;
    });

    /** Find or create a coordinator session, returning its ID. */
    const ensureSession = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      requested: string | undefined,
    ) {
      const found = yield* resolveTarget(client, requested);

      if (Option.isSome(found)) return found.value.id;

      const created = (yield* postJson(client, OneSession, "/api/session", {
        title: "Coordinator",
        agent,
        ...(home !== "" && { location: { directory: home } }),
      })).data;

      yield* Ref.set(current, Option.some(created.id));

      return created.id;
    });

    /** A session's latest messages: `limit` of each kind, or the chat's whole pages. */
    const messages = Effect.fnUntraced(function* (
      client: HttpClient.HttpClient,
      id: string,
      limit?: number,
    ) {
      const url = `/api/session/${encodeURIComponent(id)}/message`;

      const page = (type: "user" | "assistant", limit: number) =>
        getJson(client, MessagePage, url, [
          ["limit", String(limit)],
          ["order", "desc"],
          ["type", type],
        ]).pipe(
          Effect.map(({ data }) => ({
            full: data.length >= limit,
            messages: data.flatMap((raw) => Option.toArray(decodeMessage(raw))),
          })),
        );

      const [users, replies] = yield* Effect.all(
        [
          page("user", limit ?? userPage),
          page("assistant", limit ?? assistantPage),
        ],
        { concurrency: 2 },
      );

      // Where a page ran out, older messages of the other kind would show
      // without what came between, so the chat starts where both have it
      const oldest = (each: typeof users) =>
        each.full
          ? Math.min(...each.messages.map((message) => message.time.created))
          : 0;

      const from = Math.max(oldest(users), oldest(replies));

      return chatMessages(
        [...users.messages, ...replies.messages].filter(
          (message) => message.time.created >= from,
        ),
      );
    });

    const activeCache = yield* Cache.makeWith<
      string,
      ActiveMap,
      Api.ChatUnavailable
    >(
      () =>
        service.pipe(
          Effect.flatMap((client) =>
            getJson(client, Active, "/api/session/active"),
          ),
          Effect.map(({ data }) => data),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.seconds(2) : Duration.zero,
      },
    );

    /**
     * A session's latest few messages by `session\nlimit`, for previews. The
     * events connection forgets a session's whenever one of its messages
     * settles, and all of them when it reconnects, so a read is never staler
     * than what streamed.
     */
    const recentCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<Api.ChatMessage>,
      Api.ChatUnavailable
    >(
      (key) => {
        const [id = "", limit = ""] = key.split("\n");

        return service.pipe(
          Effect.flatMap((client) => messages(client, id, Number(limit))),
        );
      },
      {
        capacity: 64,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.minutes(5) : Duration.zero,
      },
    );

    /** The limits previews have asked for, so a session's every cached read can be forgotten. */
    const recentLimits = new Set<number>();

    const forgetRecent = (id: string) =>
      Effect.forEach(
        recentLimits,
        (limit) => Cache.invalidate(recentCache, `${id}\n${limit}`),
        { discard: true },
      );

    const projectsCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<Schema.Schema.Type<typeof ProjectEntry>>,
      Api.ChatUnavailable
    >(() => service.pipe(Effect.flatMap(listProjects)), {
      capacity: 1,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? Duration.seconds(30) : Duration.zero,
    });

    const sessionsCache = yield* Cache.makeWith<
      string,
      {
        readonly sessions: ReadonlyArray<SessionInfo>;
        readonly capped: boolean;
      },
      Api.ChatUnavailable
    >(
      (key) => {
        const [project = "", includeArchived = "", search = ""] =
          key.split("\n");

        return service.pipe(
          Effect.flatMap((client) =>
            listAllSessions(client, {
              ...(project !== "" && { project }),
              ...(includeArchived === "true" && { includeArchived: true }),
              ...(search !== "" && { search }),
            }),
          ),
        );
      },
      {
        capacity: 32,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.seconds(5) : Duration.zero,
      },
    );

    const sessionInfoCache = yield* Cache.makeWith<
      string,
      Option.Option<SessionInfo>,
      Api.ChatUnavailable
    >(
      (id) =>
        service.pipe(
          Effect.flatMap((client) =>
            getJson(
              client,
              OneSession,
              `/api/session/${encodeURIComponent(id)}`,
            ).pipe(
              Effect.map(({ data }) => Option.some(data)),
              Effect.orElseSucceed(() => Option.none<SessionInfo>()),
            ),
          ),
        ),
      {
        capacity: 256,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.seconds(5) : Duration.zero,
      },
    );

    const rawModelsCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<ModelEntry>,
      Api.ChatUnavailable
    >(
      () =>
        service.pipe(
          Effect.flatMap((client) => getJson(client, ModelList, "/api/model")),
          Effect.map((list) =>
            list.data.flatMap((raw) => Option.toArray(decodeModelEntry(raw))),
          ),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value.length > 0
            ? Duration.seconds(60)
            : Duration.zero,
      },
    );

    const readGitBranch = Effect.fnUntraced(function* (directory: string) {
      const dotGit = path.join(directory, ".git");

      const headFrom = (gitDir: string) =>
        fs.readFileString(path.join(gitDir, "HEAD")).pipe(
          Effect.map((content) => {
            const line = content.trim();

            if (line.startsWith("ref: ")) {
              const ref = line.slice(5).trim();

              return ref.startsWith("refs/heads/")
                ? ref.slice("refs/heads/".length)
                : ref;
            }

            return /^[0-9a-f]{7,40}$/i.test(line) ? line.slice(0, 7) : null;
          }),
          Effect.orElseSucceed(() => null),
        );

      const direct = yield* headFrom(dotGit);

      if (direct !== null) return direct;

      const pointer = yield* fs
        .readFileString(dotGit)
        .pipe(Effect.orElseSucceed(() => ""));

      const match = /^gitdir:\s*(.+)$/m.exec(pointer);

      if (match?.[1] === undefined) return null;

      return yield* headFrom(path.resolve(directory, match[1].trim()));
    });

    const branchCache = yield* Cache.makeWith<string, string | null>(
      (directory) => readGitBranch(directory),
      {
        capacity: 128,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.seconds(30) : Duration.zero,
      },
    );

    /** Upkeep's latest runs, for the repository a gone agent folder was for. */
    const agentRunsCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<Domain.Run>
    >(
      () =>
        store
          .runs({ limit: 500 })
          .pipe(Effect.orElseSucceed((): ReadonlyArray<Domain.Run> => [])),
      { capacity: 1, timeToLive: () => Duration.minutes(1) },
    );

    /**
     * The repository an Upkeep agent's folder was for once it's gone: its
     * run's one repository, or the one its changes went to.
     */
    const agentRunRepo = Effect.fnUntraced(function* (directory: string) {
      if (!agentFolderOf.test(directory)) return null;

      const run = (yield* Cache.get(agentRunsCache, "")).find(
        (each) =>
          each.worker === machine &&
          each.session !== undefined &&
          each.session !== null &&
          (each.session.directory === directory ||
            each.session.directory.startsWith(`${directory}/`)),
      );

      if (run === undefined) return null;

      if (run.repo !== undefined && run.repo !== null) return run.repo;

      const changed = new Set(run.changes.map((each) => each.repo));

      return changed.size === 1 ? ([...changed][0] ?? null) : null;
    });

    /**
     * The GitHub repository a project's folder is a checkout of, as the
     * machine's own Upkeep worker reads it, read once per folder: it's kept
     * until OpenCode's connection reopens or a session is made, which may be in
     * a new checkout. A worker too old to say is asked again after a while.
     */
    const remoteCache = yield* Cache.makeWith<
      string,
      { readonly repo: string | null; readonly settled: boolean },
      Api.MachineUnavailable
    >(
      (directory) =>
        Effect.gen(function* () {
          const answer = yield* Machines.call(
            machine,
            "remote",
            JSON.stringify({ directory }),
          ).pipe(
            Effect.flatMap(({ body }) => decodeRemoteAnswer(body)),
            Effect.map((decoded) =>
              "ok" in decoded ? decoded.ok.repo : undefined,
            ),
            Effect.catchTag("SchemaError", () => Effect.succeed(undefined)),
          );

          if (answer === undefined) return { repo: null, settled: false };

          return {
            repo: answer ?? (yield* agentRunRepo(directory)),
            settled: true,
          };
        }).pipe(Effect.provideService(OpenCodes, opencodes)),
      {
        capacity: 1024,
        timeToLive: (exit) =>
          Exit.isFailure(exit)
            ? Duration.zero
            : exit.value.settled
              ? Duration.infinity
              : Duration.minutes(5),
      },
    );

    /**
     * Each listed project's repository by project ID, read from its own
     * folder where OpenCode knows it, else from its newest session's.
     */
    const remotesOf = Effect.fnUntraced(function* (
      sessions: ReadonlyArray<SessionInfo>,
      projects: ReadonlyArray<Schema.Schema.Type<typeof ProjectEntry>>,
    ) {
      const folders = new Map<string, string>();

      for (const project of projects)
        folders.set(project.id, project.canonical);

      for (const session of sessions) {
        const directory = session.location?.directory;

        if (
          session.projectID !== undefined &&
          session.projectID !== null &&
          directory !== undefined &&
          directory.trim() !== "" &&
          !folders.has(session.projectID)
        )
          folders.set(session.projectID, directory);
      }

      const wanted = new Set(
        sessions.flatMap((each) =>
          each.projectID === undefined || each.projectID === null
            ? []
            : [each.projectID],
        ),
      );

      const entries = yield* Effect.forEach(
        [...wanted].flatMap((id) => {
          const directory = folders.get(id);

          return directory === undefined ? [] : [[id, directory] as const];
        }),
        ([id, directory]) =>
          Cache.get(remoteCache, directory).pipe(
            Effect.map(({ repo }) => [id, repo] as const),
            Effect.orElseSucceed(() => [id, null] as const),
          ),
        { concurrency: 8 },
      );

      return new Map<string, string | null>(entries);
    });

    const sessionMetaCache = yield* Cache.makeWith<
      string,
      SessionUsageSample,
      Api.ChatUnavailable
    >(
      (id) =>
        Effect.gen(function* () {
          const client = yield* service;
          const msgUrl = `/api/session/${encodeURIComponent(id)}/message`;

          // An open question or a pending permission prompt both block it
          const [page, forms, permissions] = yield* Effect.all(
            [
              getJson(client, MessagePage, msgUrl, [
                ["limit", "100"],
                ["order", "desc"],
              ]),
              getJson(
                client,
                FormList,
                `/api/session/${encodeURIComponent(id)}/form`,
              ).pipe(Effect.orElseSucceed(() => ({ data: [] }))),
              getJson(
                client,
                FormList,
                `/api/session/${encodeURIComponent(id)}/permission`,
              ).pipe(Effect.orElseSucceed(() => ({ data: [] }))),
            ],
            { concurrency: 3 },
          );

          const sample = sampleUsageFromMessages(
            page.data,
            forms.data.length > 0 || permissions.data.length > 0,
          );

          if (
            sample.latestAssistant === null &&
            sample.afterCompaction &&
            page.cursor?.next !== undefined &&
            page.cursor.next !== null
          ) {
            const fallback = yield* getJson(client, MessagePage, msgUrl, [
              ["type", "assistant"],
              ["limit", "10"],
              ["order", "desc"],
            ]).pipe(Effect.orElseSucceed(() => ({ data: [] })));

            const retry = sampleUsageFromMessages(
              fallback.data,
              sample.waiting,
            );

            if (retry.latestAssistant !== null) {
              return {
                ...sample,
                latestAssistant: retry.latestAssistant,
              };
            }
          }

          return sample;
        }),
      {
        capacity: 256,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value.latestAssistant !== null
            ? Duration.seconds(15)
            : Duration.zero,
      },
    );

    /** Fetch cached model catalog, git branches and per-session usage samples for a batch of sessions. */
    const loadMetadataFor = Effect.fnUntraced(function* (
      sessions: ReadonlyArray<SessionInfo>,
      priorityId?: string,
    ) {
      const rawModels = yield* Cache.get(rawModelsCache, "").pipe(
        Effect.orElseSucceed((): ReadonlyArray<ModelEntry> => []),
      );

      const catalog = modelCatalogOf(rawModels);

      // Cap dynamic per-session lookups to the newest 40 sessions plus any priority session.
      const sorted = sessions.toSorted(
        (a, b) =>
          (b.time?.updated ?? b.time?.created ?? 0) -
          (a.time?.updated ?? a.time?.created ?? 0),
      );

      const targetIds: Array<string> = [];
      const seenIds = new Set<string>();

      if (priorityId !== undefined) {
        seenIds.add(priorityId);
        targetIds.push(priorityId);
      }

      for (const item of sorted) {
        if (targetIds.length >= 40) break;

        if (seenIds.has(item.id)) continue;

        seenIds.add(item.id);
        targetIds.push(item.id);
      }

      const uniqueDirs = [
        ...new Set(
          sessions
            .values()
            .map((item) => item.location?.directory)
            .filter(
              (dir): dir is string => dir !== undefined && dir.trim() !== "",
            ),
        ),
      ];

      const [branchEntries, usageEntries] = yield* Effect.all(
        [
          Effect.forEach(
            uniqueDirs,
            (dir) =>
              Cache.get(branchCache, dir).pipe(
                Effect.map((branch) => [dir, branch] as const),
                Effect.orElseSucceed(() => [dir, null] as const),
              ),
            { concurrency: 8 },
          ),
          Effect.forEach(
            targetIds,
            (id) =>
              Cache.get(sessionMetaCache, id).pipe(
                Effect.map((sample) => Option.some([id, sample] as const)),
                Effect.orElseSucceed(() =>
                  Option.none<readonly [string, SessionUsageSample]>(),
                ),
              ),
            { concurrency: 6 },
          ),
        ],
        { concurrency: 2 },
      );

      return {
        catalog,
        branches: new Map(branchEntries),
        usageSamples: new Map(usageEntries.flatMap(Option.toArray)),
      };
    });

    const sessionListKey = (
      filter: {
        readonly project?: string;
        readonly includeArchived?: boolean;
        readonly search?: string;
      } = {},
    ) =>
      `${filter.project?.trim() ?? ""}\n${filter.includeArchived === true ? "true" : ""}\n${filter.search?.trim() ?? ""}`;

    const invalidateSessionCaches = (id?: string) =>
      Effect.all(
        [
          Cache.invalidateAll(sessionsCache),
          Cache.invalidateAll(activeCache),
          ...(id === undefined
            ? [Cache.invalidateAll(sessionMetaCache)]
            : [
                Cache.invalidate(sessionInfoCache, id),
                Cache.invalidate(sessionMetaCache, id),
              ]),
        ],
        { discard: true },
      );

    /** Load tasks, pull in any missing sessions linked to open tasks, and map workers to their coordinator. */
    const enrichSessions = Effect.fnUntraced(function* (
      listed: ReadonlyArray<SessionInfo>,
      filter: {
        readonly project?: string;
        readonly includeArchived?: boolean;
        readonly search?: string;
      } = {},
    ) {
      const tasks = yield* store
        .tasks(true)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<Domain.Task> => []));

      let all = listed;

      const unfiltered =
        (filter.project === undefined || filter.project.trim() === "") &&
        (filter.search === undefined || filter.search.trim() === "");

      if (unfiltered && tasks.length > 0) {
        const present = new Set(listed.map((item) => item.id));
        const missing: Array<string> = [];
        const seen = new Set<string>();

        for (const task of tasks) {
          if (task.state === "done" || task.state === "failed") continue;

          for (const link of task.links) {
            if (link.kind !== "session") continue;

            // A session on another machine isn't this one's to look up
            if (link.machine !== null && link.machine !== here) continue;

            if (present.has(link.ref) || seen.has(link.ref)) continue;

            seen.add(link.ref);
            missing.push(link.ref);

            if (missing.length >= 20) break;
          }

          if (missing.length >= 20) break;
        }

        if (missing.length > 0) {
          const fetched = yield* Effect.forEach(
            missing,
            (id) =>
              Cache.get(sessionInfoCache, id).pipe(
                Effect.orElseSucceed(() => Option.none<SessionInfo>()),
              ),
            { concurrency: 8 },
          );

          const extras = fetched
            .flatMap(Option.toArray)
            .filter(
              (item) =>
                filter.includeArchived === true ||
                item.time?.archived === undefined ||
                item.time.archived === null,
            );

          if (extras.length > 0) all = [...listed, ...extras];
        }
      }

      const workerLinks = workerLinksOf(tasks, all, here);

      return { sessions: all, workerLinks };
    });

    const panesCache = yield* Cache.make({
      capacity: 1,
      timeToLive: Duration.seconds(5),
      lookup: () =>
        listPaneAgents(machine).pipe(
          Effect.provideService(OpenCodes, opencodes),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        ),
    });

    const get = Effect.fn("Chat.get")(function* (
      requested?: string,
      limit?: number,
    ) {
      const pane = paneIdOf(requested);
      const id = requested?.trim() ?? "";

      // A preview's read: the session's latest few messages and nothing else
      if (limit !== undefined && pane === null && id !== "") {
        const size = Math.min(Math.max(1, limit), assistantPage);

        recentLimits.add(size);

        const [latest, activeData] = yield* Effect.all(
          [
            Cache.get(recentCache, `${id}\n${size}`),
            Cache.get(activeCache, ""),
          ],
          { concurrency: 2 },
        );

        return {
          session: null,
          working: Object.hasOwn(activeData, id),
          messages: latest,
          sessions: [],
          projects: [],
        } satisfies Api.Chat;
      }

      if (pane !== null) {
        const read = yield* readPaneAgent(machine, pane).pipe(
          Effect.provideService(OpenCodes, opencodes),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        );

        const now = Date.now();

        const paneAgent: Channel.PaneAgent = read.agent ?? {
          pane,
          name: null,
          kind: "claude",
          directory: null,
          title: null,
          state: "idle",
        };

        const summary = paneSummaryOf(machine, paneAgent, home, now);

        const paneMessages: ReadonlyArray<Api.ChatMessage> =
          read.text === ""
            ? []
            : [
                {
                  id: `pane:${pane}`,
                  role: "assistant",
                  time: now,
                  parts: [
                    {
                      kind: "text",
                      id: `pane:${pane}:0`,
                      text: read.text,
                    },
                  ],
                },
              ];

        return {
          session: {
            id: summary.id,
            machine: summary.machine,
            ...(summary.kind !== undefined && { kind: summary.kind }),
            ...(summary.pane !== undefined && { pane: summary.pane }),
            parentID: summary.parentID,
            workerOf: summary.workerOf,
            taskId: summary.taskId,
            taskTitle: summary.taskTitle,
            title: summary.title,
            agent: summary.agent,
            directory: summary.directory,
            branch: summary.branch,
            projectID: summary.projectID,
            project: summary.project,
            state: summary.state,
            stateSince: summary.stateSince,
            archived: summary.archived,
            isCoordinator: summary.isCoordinator,
            modelName: summary.modelName,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            costUsd: summary.costUsd,
            messageCount: summary.messageCount,
            context: summary.context,
          },
          working: summary.working,
          messages: paneMessages,
          sessions: [],
          projects: [],
        } satisfies Api.Chat;
      }

      const client = yield* service;

      const [listed, activeData, rawProjects] = yield* Effect.all(
        [
          Cache.get(sessionsCache, sessionListKey()),
          Cache.get(activeCache, ""),
          Cache.get(projectsCache, ""),
        ],
        { concurrency: 3 },
      );

      const projectNames = projectNamesOf(rawProjects, home);

      const projects: ReadonlyArray<Api.ChatProject> = rawProjects.map(
        (entry) => ({
          id: entry.id,
          name: projectLabelOf(entry.canonical, home) ?? entry.canonical,
          directory: entry.canonical,
        }),
      );

      const { sessions: enriched, workerLinks } = yield* enrichSessions(
        listed.sessions,
      );

      const found = yield* resolveTarget(client, requested, enriched);

      const allForMeta =
        Option.isSome(found) &&
        !enriched.some((each) => each.id === found.value.id)
          ? [found.value, ...enriched]
          : enriched;

      const [{ catalog, branches, usageSamples }, remotes] = yield* Effect.all(
        [
          loadMetadataFor(
            allForMeta,
            Option.isSome(found) ? found.value.id : undefined,
          ),
          remotesOf(allForMeta, rawProjects),
        ],
        { concurrency: 2 },
      );

      const summaries = enriched.map((item) =>
        sessionSummaryOf(
          machine,
          item,
          activeData,
          home,
          projectNames,
          workerLinks,
          catalog,
          branches,
          usageSamples,
          emptyCheckIns,
          remotes,
        ),
      );

      if (Option.isNone(found))
        return {
          session: null,
          working: false,
          messages: [],
          sessions: summaries,
          projects,
        };

      const info = found.value;
      const latest = yield* messages(client, info.id);

      const activeSummary =
        summaries.find((each) => each.id === info.id) ??
        sessionSummaryOf(
          machine,
          info,
          activeData,
          home,
          projectNames,
          workerLinks,
          catalog,
          branches,
          usageSamples,
          emptyCheckIns,
          remotes,
        );

      const sessions = summaries.some((each) => each.id === info.id)
        ? summaries
        : [activeSummary, ...summaries];

      return {
        session: {
          id: activeSummary.id,
          machine: activeSummary.machine,
          parentID: activeSummary.parentID,
          workerOf: activeSummary.workerOf,
          taskId: activeSummary.taskId,
          taskTitle: activeSummary.taskTitle,
          title: activeSummary.title,
          agent: activeSummary.agent,
          directory: activeSummary.directory,
          branch: activeSummary.branch,
          projectID: activeSummary.projectID,
          project: activeSummary.project,
          state: activeSummary.state,
          stateSince: activeSummary.stateSince,
          archived: activeSummary.archived,
          isCoordinator: activeSummary.isCoordinator,
          ...(activeSummary.model !== undefined && {
            model: activeSummary.model,
          }),
          modelName: activeSummary.modelName,
          createdAt: activeSummary.createdAt,
          updatedAt: activeSummary.updatedAt,
          costUsd: activeSummary.costUsd,
          messageCount: activeSummary.messageCount,
          context: activeSummary.context,
        },
        working: Object.hasOwn(activeData, info.id),
        messages: latest,
        sessions,
        projects,
      };
    });

    const listSessions = Effect.fn("Chat.listSessions")(function* (filter: {
      readonly project?: string;
      readonly includeArchived?: boolean;
      readonly search?: string;
    }) {
      const [listed, activeData, rawProjects, paneAgents, checkIns] =
        yield* Effect.all(
          [
            Cache.get(sessionsCache, sessionListKey(filter)),
            Cache.get(activeCache, ""),
            Cache.get(projectsCache, ""),
            Cache.get(panesCache, ""),
            store
              .checkIns()
              .pipe(
                Effect.orElseSucceed(
                  (): ReadonlyMap<string, Domain.CheckIn> => new Map(),
                ),
              ),
          ],
          { concurrency: 5 },
        );

      const projectNames = projectNamesOf(rawProjects, home);

      const { sessions: enriched, workerLinks } = yield* enrichSessions(
        listed.sessions,
        filter,
      );

      const [{ catalog, branches, usageSamples }, remotes] = yield* Effect.all(
        [loadMetadataFor(enriched), remotesOf(enriched, rawProjects)],
        { concurrency: 2 },
      );

      const opencodeSummaries = enriched.map((item) =>
        sessionSummaryOf(
          machine,
          item,
          activeData,
          home,
          projectNames,
          workerLinks,
          catalog,
          branches,
          usageSamples,
          checkIns,
          remotes,
        ),
      );

      const now = Date.now();
      const needle = filter.search?.trim().toLowerCase() ?? "";

      const paneSummaries =
        filter.project !== undefined && filter.project !== ""
          ? []
          : paneAgents
              .map((each) => paneSummaryOf(machine, each, home, now))
              .filter(
                (each) =>
                  needle === "" ||
                  each.title.toLowerCase().includes(needle) ||
                  (each.agent?.toLowerCase().includes(needle) ?? false) ||
                  (each.project?.toLowerCase().includes(needle) ?? false) ||
                  (each.pane?.toLowerCase().includes(needle) ?? false),
              );

      return {
        sessions: [...opencodeSummaries, ...paneSummaries],
        capped: listed.capped,
      };
    });

    const createSession = Effect.fn("Chat.createSession")(function* (
      input: Api.ChatSessionCreate,
    ) {
      const client = yield* service;

      const [existing, directory] = yield* Effect.all(
        [listAllSessions(client), resolveDirectory(client, input)],
        { concurrency: 2 },
      );

      const repoShort =
        input.repo !== undefined && input.repo.trim() !== ""
          ? (input.repo.trim().split("/")[1] ?? input.repo.trim())
          : null;

      const project = repoShort ?? projectLabelOf(directory, home);
      const explicitAgent = input.agent?.trim() ?? "";

      const sessionAgent =
        explicitAgent !== ""
          ? explicitAgent
          : project !== null
            ? "build"
            : agent;

      const customTitle = input.title?.trim() ?? "";

      const title =
        customTitle !== ""
          ? customTitle
          : standardSessionTitle(
              project,
              existing.sessions
                .filter(
                  (item) =>
                    item.parentID === undefined || item.parentID === null,
                )
                .map((item) => sessionDisplayTitle(item, home)),
              sessionAgent,
            );

      const order = [
        ...new Set(
          (input.machines ?? [])
            .map((each) => each.trim())
            .filter((each) => each !== ""),
        ),
      ];

      const created = (yield* postJson(client, OneSession, "/api/session", {
        title,
        agent: sessionAgent,
        ...(directory !== "" && { location: { directory } }),
        metadata: Channel.placementMetadata({
          machine,
          machines: order.length === 0 ? [machine] : order,
        }),
      })).data;

      yield* Ref.set(current, Option.some(created.id));
      yield* invalidateSessionCaches(created.id);

      // Its folder may be a checkout made or recloned since it was last read
      if (directory !== "") yield* Cache.invalidate(remoteCache, directory);

      return sessionSummaryOf(machine, created, {}, home);
    });

    const renameSession = Effect.fn("Chat.renameSession")(function* (
      id: string,
      title: string,
    ) {
      const client = yield* service;

      yield* patchEmpty(client, `/api/session/${encodeURIComponent(id)}`, {
        title: title.trim(),
      });
      yield* invalidateSessionCaches(id);
    });

    const archiveSession = Effect.fn("Chat.archiveSession")(function* (
      id: string,
    ) {
      const client = yield* service;

      const children = Effect.fnUntraced(function* (parent: string) {
        const found: Array<{ id: string; archived: boolean }> = [];
        let cursor: string | null = null;

        do {
          const page: Schema.Schema.Type<typeof SessionPage> = yield* getJson(
            client,
            SessionPage,
            "/api/session",
            [
              ["parentID", parent],
              ["limit", "200"],
              ...(cursor === null ? [] : [["cursor", cursor] as const]),
            ],
          );

          found.push(
            ...page.data.map((each) => ({
              id: each.id,
              archived:
                each.time?.archived !== undefined &&
                each.time.archived !== null,
            })),
          );
          cursor =
            page.data.length === 0 ||
            page.cursor?.next === undefined ||
            page.cursor.next === ""
              ? null
              : page.cursor.next;
        } while (cursor !== null);

        return found;
      });

      yield* archiveTree(id, children, (each) =>
        patchEmpty(client, `/api/session/${encodeURIComponent(each)}`, {
          archived: true,
        }),
      ).pipe(Effect.ensuring(invalidateSessionCaches()));
    });

    const readModelState = fs.readFileString(modelStateFile).pipe(
      Effect.flatMap(decodeModelState),
      Effect.orElseSucceed(() => emptyModelState),
    );

    const modelsCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<Api.ChatModelInfo>,
      Api.ChatUnavailable
    >(
      () =>
        Effect.gen(function* () {
          const client = yield* service;

          const [entries, providers, state] = yield* Effect.all(
            [
              Cache.get(rawModelsCache, ""),
              getJson(client, ProviderList, "/api/provider").pipe(
                Effect.orElseSucceed(() => ({ data: [] })),
              ),
              readModelState,
            ],
            { concurrency: 3 },
          );

          const providerNames = new Map(
            providers.data
              .flatMap((raw) => Option.toArray(decodeProviderEntry(raw)))
              .map((entry) => [entry.id, entry.name] as const),
          );

          return rankChatModels(entries, providerNames, state);
        }),
      {
        capacity: 1,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value.length > 0
            ? Duration.seconds(60)
            : Duration.zero,
      },
    );

    const models = Cache.get(modelsCache, "").pipe(
      Effect.withSpan("Chat.models"),
    );

    const send = Effect.fn("Chat.send")(function* (input: Api.ChatSendInput) {
      const pane = paneIdOf(input.session);

      if (pane !== null) {
        yield* promptPaneAgent(machine, pane, input.text).pipe(
          Effect.provideService(OpenCodes, opencodes),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        );

        return input.session ?? `${paneIdPrefix}${pane}`;
      }

      const client = yield* service;
      const id = yield* ensureSession(client, input.session);

      const files = input.files?.map((file) => ({
        uri: file.uri,
        source: { type: "inline" as const },
        ...(file.name !== undefined && { name: file.name }),
        ...(file.description !== undefined && {
          description: file.description,
        }),
      }));

      yield* postJson(
        client,
        Schema.Unknown,
        `/api/session/${encodeURIComponent(id)}/prompt`,
        {
          text: input.text,
          ...(files !== undefined && files.length > 0 && { files }),
          ...(input.delivery !== undefined && { delivery: input.delivery }),
        },
      );

      return id;
    });

    const setModel = Effect.fn("Chat.setModel")(function* (
      model: Api.ChatModelRef,
      requested?: string,
    ) {
      const client = yield* service;
      const id = yield* ensureSession(client, requested);

      yield* postEmpty(client, `/api/session/${encodeURIComponent(id)}/model`, {
        model,
      });
      yield* invalidateSessionCaches(id);
    });

    const compact = Effect.fn("Chat.compact")(function* (requested?: string) {
      const client = yield* service;
      const found = yield* resolveTarget(client, requested);

      if (Option.isNone(found)) return;

      yield* postEmpty(
        client,
        `/api/session/${encodeURIComponent(found.value.id)}/compact`,
        {},
      );
      yield* invalidateSessionCaches(found.value.id);
    });

    const stop = Effect.fn("Chat.stop")(function* (requested?: string) {
      const client = yield* service;
      const found = yield* resolveTarget(client, requested);

      if (Option.isNone(found)) return;

      yield* postEmpty(
        client,
        `/api/session/${encodeURIComponent(found.value.id)}/interrupt`,
        {},
      );
      yield* invalidateSessionCaches(found.value.id);
    });

    const resolveSessions = Effect.fn("Chat.resolveSessions")(function* (
      ids: ReadonlyArray<string>,
    ) {
      const unique = [...new Set(ids.filter((id) => id.trim() !== ""))];

      if (unique.length === 0) return [];

      return yield* Effect.gen(function* () {
        const [activeData, rawProjects, fetched] = yield* Effect.all(
          [
            Cache.get(activeCache, "").pipe(
              Effect.orElseSucceed((): ActiveMap => ({})),
            ),
            Cache.get(projectsCache, "").pipe(
              Effect.orElseSucceed(
                (): ReadonlyArray<
                  Schema.Schema.Type<typeof ProjectEntry>
                > => [],
              ),
            ),
            Effect.forEach(
              unique,
              (id) =>
                Cache.get(sessionInfoCache, id).pipe(
                  Effect.orElseSucceed(() => Option.none<SessionInfo>()),
                ),
              { concurrency: 8 },
            ),
          ],
          { concurrency: 3 },
        );

        const infos = fetched.flatMap(Option.toArray);

        if (infos.length === 0) return [];

        const projectNames = projectNamesOf(rawProjects, home);

        const { catalog, branches, usageSamples } =
          yield* loadMetadataFor(infos);

        return infos.map((data) =>
          resolvedSession(
            machine,
            data,
            activeData,
            home,
            projectNames,
            catalog,
            branches,
            usageSamples,
          ),
        );
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<Api.TaskSession> => []));
    });

    const lifecycleSessionId = (incoming: Incoming): string | undefined =>
      incoming.type === "session.execution.started" ||
      incoming.type === "session.execution.succeeded" ||
      incoming.type === "session.execution.failed" ||
      incoming.type === "session.execution.interrupted" ||
      incoming.type === "session.inbox.delivered"
        ? incoming.data.sessionID
        : undefined;

    /** A message settled into the session's history, so its cached reads are stale. */
    const settledSessionId = (incoming: Incoming): string | undefined =>
      incoming.type === "session.text.ended" ||
      incoming.type === "session.reasoning.ended" ||
      incoming.type === "session.tool.success" ||
      incoming.type === "session.tool.failed"
        ? incoming.data.sessionID
        : lifecycleSessionId(incoming);

    /**
     * What the machine's one OpenCode events connection hands each follower:
     * an event, or none when the connection has just opened.
     */
    type Upstream = Option.Option<Incoming>;

    /** Read OpenCode's events into `pubsub` until they stop, keeping the caches in step. */
    const readUpstream = (
      pubsub: PubSub.PubSub<Upstream>,
      open: Ref.Ref<boolean>,
      opening: Semaphore.Semaphore,
    ) =>
      Effect.gen(function* () {
        const client = yield* service;

        const response = yield* client
          .get("/api/event", {
            urlParams: followed.map((type) => ["types", type] as const),
          })
          .pipe(Effect.mapError(unreachable("OpenCode's events stopped")));

        yield* response.stream.pipe(
          Stream.decodeText(),
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              const decoded = decodeIncoming(event.data);

              if (Option.isNone(decoded)) return;

              const incoming = decoded.value;

              // Whatever happened while it was closed is unknown, so every cached read goes
              if (incoming.type === "server.connected") {
                yield* Cache.invalidateAll(recentCache);
                yield* Cache.invalidateAll(remoteCache);

                // Each follower hears it opened once: here, or when it subscribes
                yield* opening.withPermits(1)(
                  Effect.andThen(
                    Ref.set(open, true),
                    PubSub.publish(pubsub, Option.none()),
                  ),
                );

                return;
              }

              const lifecycleId = lifecycleSessionId(incoming);

              if (lifecycleId !== undefined)
                yield* invalidateSessionCaches(lifecycleId);

              // A session started or stopped working, so every list showing its state reads it again
              if (
                lifecycleId !== undefined &&
                incoming.type !== "session.inbox.delivered"
              )
                yield* store.announce({ topic: "sessions" });

              const settledId = settledSessionId(incoming);

              if (settledId !== undefined) yield* forgetRecent(settledId);

              yield* PubSub.publish(pubsub, Option.some(incoming));
            }),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logDebug("The chat's events from OpenCode stopped", cause),
        ),
        Effect.ensuring(Ref.set(open, false)),
        Effect.andThen(Effect.sleep("3 seconds")),
        Effect.forever,
      );

    /**
     * The machine's one connection to OpenCode's events, shared by every page
     * and session following it, opened by the first and closed a while after
     * the last lets go.
     */
    const upstream = yield* RcRef.make({
      acquire: Effect.gen(function* () {
        const pubsub = yield* PubSub.unbounded<Upstream>();
        const open = yield* Ref.make(false);
        const opening = yield* Semaphore.make(1);

        yield* Effect.forkScoped(readUpstream(pubsub, open, opening));

        return { pubsub, open, opening };
      }),
      idleTimeToLive: Duration.seconds(30),
    });

    // Held for as long as the chat lives, so a session's state changes reach
    // the dashboard's lists even when no page follows one of its chats
    yield* RcRef.get(upstream);

    const changedFor = (sessions: ReadonlyArray<string>) =>
      sessions.map((session) => ({
        session,
        event: Api.ChatChanged.make({}),
      }));

    const events = (sessions: ReadonlyArray<string>) => {
      // A pane agent has no events: its one `Changed` has the page read it
      const panes = sessions.filter((session) => paneIdOf(session) !== null);
      const chats = sessions.filter((session) => paneIdOf(session) === null);

      if (chats.length === 0)
        return Stream.fromIterable(changedFor(panes)).pipe(
          Stream.concat(Stream.never),
        );

      const live = Stream.unwrap(
        Effect.gen(function* () {
          const { pubsub, open, opening } = yield* RcRef.get(upstream);

          // Subscribed and looked at once, so it hears the connection open exactly once
          const [subscription, connected] = yield* opening.withPermits(1)(
            Effect.all([PubSub.subscribe(pubsub), Ref.get(open)]),
          );

          if (chats.includes("") && Option.isNone(yield* Ref.get(current)))
            yield* service.pipe(
              Effect.flatMap((client) => resolveTarget(client, undefined)),
              Effect.ignore,
            );

          const framesOf = (item: Upstream) =>
            Option.match(item, {
              onNone: () => Effect.succeed(changedFor(chats)),
              onSome: (incoming) =>
                Effect.map(Ref.get(current), (now) =>
                  chats.flatMap((session) =>
                    Option.toArray(
                      frameOf(
                        incoming,
                        session === "" ? now : Option.some(session),
                      ),
                    ).map((event) => ({ session, event })),
                  ),
                ),
            });

          return Stream.fromIterable(connected ? changedFor(chats) : []).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.mapEffect(framesOf),
                Stream.flatMap(Stream.fromIterable),
              ),
            ),
          );
        }),
      );

      return Stream.fromIterable(changedFor(panes)).pipe(Stream.concat(live));
    };

    return Chat.of({
      get,
      listSessions,
      createSession,
      renameSession,
      archiveSession,
      models,
      send,
      setModel,
      compact,
      stop,
      resolveSessions,
      events,
    });
  });
