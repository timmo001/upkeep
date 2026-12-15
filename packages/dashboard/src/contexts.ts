/**
 * Fine-grained Lit contexts for the one-page chat dashboard. Provided once by
 * `upkeep-chat` from the memoised Effect atoms and consumed with
 * `ContextConsumer(..., { subscribe: true })` by the rail, task sheet, live
 * streaming area, status lane and message components so each slice only wakes
 * the elements that render it and nothing duplicates atom subscriptions.
 */
import { createContext } from "@lit/context";
import type { Api, Domain } from "@upkeep/api";
import type { ChatLivePart } from "./upkeep.ts";

/** Where a task or Inbox thread ID mentioned in a reply leads, with a stable key for memoisation. */
export interface MentionLinker {
  readonly key: string;
  readonly link: (id: string) => string | undefined;
}

/** The active turn's working indicator slice, separate from the transcript and live parts. */
export interface ChatStatusSlice {
  readonly working: boolean;
  readonly workingSince: number | null;
  readonly activeTool: string | null;
  readonly streamingText: boolean;
}

/** Session metadata slice (active session header, session list, projects, availability). */
export interface ChatMetaSlice {
  readonly session: Api.Chat["session"];
  readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
  readonly projects: ReadonlyArray<Api.ChatProject>;
  readonly unavailable: string | null;
}

/** Merged sessions across every machine, with per-machine reachability and loading states. */
export interface ChatSessionsSlice {
  readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
  readonly machines: ReadonlyArray<Api.ChatMachineState>;
  readonly loadingMachines: ReadonlyArray<string>;
}

/** Open and all coordinator tasks, provided once and shared by the rail and linker. */
export interface TasksSlice {
  readonly open: ReadonlyArray<Domain.Task>;
  readonly all: ReadonlyArray<Domain.Task>;
}

/** Current selected session ID (empty string = default coordinator session). */
export const sessionIdContext = createContext<string>(
  Symbol("upkeep:session-id"),
);

/** Live streaming parts for the active turn, batched per animation frame. */
export const chatLiveContext = createContext<ReadonlyArray<ChatLivePart>>(
  Symbol("upkeep:chat-live"),
);

/** Working state and active tool name for the status lane and composer. */
export const chatStatusContext = createContext<ChatStatusSlice>(
  Symbol("upkeep:chat-status"),
);

/** Active session metadata, open sessions list and known projects. */
export const chatMetaContext = createContext<ChatMetaSlice>(
  Symbol("upkeep:chat-meta"),
);

/** Active session's own metadata (context pressure, model, state, branch, cost, messages). */
export const sessionMetaContext = createContext<Api.Chat["session"]>(
  Symbol("upkeep:session-meta"),
);

/** Merged multi-machine sessions list, offline machine states, and machines still loading. */
export const chatSessionsContext = createContext<ChatSessionsSlice>(
  Symbol("upkeep:chat-sessions"),
);

/** Open and complete coordinator task lists, or null while they first load. */
export const tasksContext = createContext<TasksSlice | null>(
  Symbol("upkeep:tasks"),
);

/** Resolved OpenCode worker sessions indexed by session ID. */
export const taskSessionsContext = createContext<
  ReadonlyMap<string, Api.TaskSession>
>(Symbol("upkeep:task-sessions"));

/** Live Upkeep workers and their configured agents. */
export const workersContext = createContext<ReadonlyArray<Domain.WorkerAgents>>(
  Symbol("upkeep:workers"),
);

/** Connected Plannotator Inbox pairings, or null while they first load. */
export const inboxPairingsContext =
  createContext<ReadonlyArray<Api.InboxPairing> | null>(
    Symbol("upkeep:inbox-pairings"),
  );

/** Tracked repositories across Upkeep. */
export const reposContext = createContext<ReadonlyArray<Domain.TrackedRepo>>(
  Symbol("upkeep:repos"),
);

/** How the chat shows the agent's work, as the one settings atom has it. */
export const chatSettingsContext = createContext<Domain.ChatSettings>(
  Symbol("upkeep:chat-settings"),
);

/** Memoised mention linker for task and Inbox thread IDs in chat prose. */
export const linkerContext = createContext<MentionLinker>(
  Symbol("upkeep:linker"),
);

export const emptyStatus: ChatStatusSlice = {
  working: false,
  workingSince: null,
  activeTool: null,
  streamingText: false,
};

export const emptyMeta: ChatMetaSlice = {
  session: null,
  sessions: [],
  projects: [],
  unavailable: null,
};

export const emptyChatSessions: ChatSessionsSlice = {
  sessions: [],
  machines: [],
  loadingMachines: [],
};

export const emptyTasks: TasksSlice = { open: [], all: [] };

export const emptyTaskSessions: ReadonlyMap<string, Api.TaskSession> =
  new Map();

/**
 * Whether a task's session link is a coordinator's own (a top-level session
 * of the coordinator agent), which `worker_start` adds beside the worker's.
 * It makes that session the task's coordinator, never one of its workers.
 */
export const isCoordinatorTaskSession = (
  session: Api.TaskSession | undefined,
) =>
  session !== undefined &&
  session.agent === "coordinator" &&
  session.parentID === null;

export const emptyLinker: MentionLinker = {
  key: "",
  link: () => undefined,
};
