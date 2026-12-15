/**
 * Pure client-side chat merge and streaming promotion helpers. Keeps exact
 * object identity for unchanged messages, sessions and projects across reloads
 * so Lit guards and memoised markdown never re-render untouched turns, and
 * promotes finished streamed parts directly into the transcript without
 * reloading from the server.
 */
import type { Api } from "@upkeep/api";

/** A part still streaming in the current assistant turn before it settles into the transcript. */
export type ChatLivePart =
  | {
      readonly kind: "text";
      readonly key: string;
      readonly text: string;
    }
  | {
      readonly kind: "reasoning";
      readonly key: string;
      readonly text: string;
      readonly startedAt: number;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly name: string;
      readonly status: Api.ChatToolStatus;
      readonly summary: string | null;
      readonly input?: string;
      readonly output?: string;
      readonly error?: string;
      readonly startedAt: number;
      readonly completedAt?: number;
    };

const samePart = (a: Api.ChatPart, b: Api.ChatPart): boolean => {
  if (a === b) return true;

  if (a.kind !== b.kind || a.id !== b.id) return false;

  if (a.kind === "text" && b.kind === "text") return a.text === b.text;

  if (a.kind === "reasoning" && b.kind === "reasoning")
    return (
      a.text === b.text &&
      a.startedAt === b.startedAt &&
      a.completedAt === b.completedAt
    );

  if (a.kind === "tool" && b.kind === "tool")
    return (
      a.name === b.name &&
      a.status === b.status &&
      a.summary === b.summary &&
      a.input === b.input &&
      a.output === b.output &&
      a.error === b.error &&
      a.startedAt === b.startedAt &&
      a.completedAt === b.completedAt
    );

  return false;
};

const sameMessage = (a: Api.ChatMessage, b: Api.ChatMessage): boolean => {
  if (a === b) return true;

  if (
    a.id !== b.id ||
    a.role !== b.role ||
    a.time !== b.time ||
    a.parts.length !== b.parts.length ||
    (a.files?.length ?? 0) !== (b.files?.length ?? 0)
  )
    return false;

  for (let i = 0; i < a.parts.length; i++) {
    const ap = a.parts[i];
    const bp = b.parts[i];

    if (ap === undefined || bp === undefined || !samePart(ap, bp)) return false;
  }

  return true;
};

/**
 * Merge a freshly loaded transcript with the previous one, keeping exact
 * object identity for every unchanged message so Lit guards and memoised
 * markdown never re-render untouched turns.
 */
export const mergeMessages = (
  prev: ReadonlyArray<Api.ChatMessage>,
  next: ReadonlyArray<Api.ChatMessage>,
): ReadonlyArray<Api.ChatMessage> => {
  if (prev.length === 0) return next.length === 0 ? prev : next;

  const byId = new Map(prev.map((m) => [m.id, m]));
  let allSame = prev.length === next.length;

  const merged = next.map((item, i) => {
    const existing = byId.get(item.id);

    const chosen =
      existing !== undefined && sameMessage(existing, item) ? existing : item;

    if (allSame && prev[i] !== chosen) allSame = false;

    return chosen;
  });

  return allSame ? prev : merged;
};

const sameModelRef = (
  a: Api.ChatModelRef | undefined,
  b: Api.ChatModelRef | undefined,
) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.providerID === b.providerID &&
    a.id === b.id &&
    a.variant === b.variant);

const sameSessionContext = (a: Api.SessionContext, b: Api.SessionContext) =>
  a === b ||
  (a.usedTokens === b.usedTokens &&
    a.inputTokens === b.inputTokens &&
    a.windowTokens === b.windowTokens &&
    a.inputLimitTokens === b.inputLimitTokens &&
    a.percent === b.percent &&
    a.inputPercent === b.inputPercent &&
    a.pressurePercent === b.pressurePercent &&
    a.limitingBudget === b.limitingBudget &&
    a.pressure === b.pressure &&
    a.reason === b.reason);

const sameCheckIn = (
  a: Api.ChatSessionSummary["checkIn"],
  b: Api.ChatSessionSummary["checkIn"],
) =>
  (a ?? null) === (b ?? null) ||
  (a !== undefined &&
    a !== null &&
    b !== undefined &&
    b !== null &&
    a.at === b.at &&
    a.status === b.status &&
    a.stuck === b.stuck &&
    a.needsYou === b.needsYou);

const sameSessionSummary = (
  a: Api.ChatSessionSummary,
  b: Api.ChatSessionSummary,
) =>
  a === b ||
  (a.id === b.id &&
    a.parentID === b.parentID &&
    a.workerOf === b.workerOf &&
    a.taskId === b.taskId &&
    a.taskTitle === b.taskTitle &&
    a.title === b.title &&
    a.agent === b.agent &&
    a.directory === b.directory &&
    a.branch === b.branch &&
    a.projectID === b.projectID &&
    a.project === b.project &&
    a.state === b.state &&
    a.stateSince === b.stateSince &&
    a.working === b.working &&
    a.archived === b.archived &&
    a.isCoordinator === b.isCoordinator &&
    sameModelRef(a.model, b.model) &&
    a.modelName === b.modelName &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.costUsd === b.costUsd &&
    a.messageCount === b.messageCount &&
    sameSessionContext(a.context, b.context) &&
    sameCheckIn(a.checkIn, b.checkIn));

const mergeSessionSummaries = (
  prev: ReadonlyArray<Api.ChatSessionSummary>,
  next: ReadonlyArray<Api.ChatSessionSummary>,
): ReadonlyArray<Api.ChatSessionSummary> => {
  if (prev.length === 0) return next.length === 0 ? prev : next;

  const byId = new Map(prev.map((s) => [s.id, s]));
  let allSame = prev.length === next.length;

  const merged = next.map((item, i) => {
    const existing = byId.get(item.id);

    const chosen =
      existing !== undefined && sameSessionSummary(existing, item)
        ? existing
        : item;

    if (allSame && prev[i] !== chosen) allSame = false;

    return chosen;
  });

  return allSame ? prev : merged;
};

const mergeProjects = (
  prev: ReadonlyArray<Api.ChatProject>,
  next: ReadonlyArray<Api.ChatProject>,
): ReadonlyArray<Api.ChatProject> => {
  if (prev.length === next.length) {
    let allSame = true;

    for (let i = 0; i < prev.length; i++) {
      const a = prev[i];
      const b = next[i];

      if (
        a === undefined ||
        b === undefined ||
        a.id !== b.id ||
        a.name !== b.name ||
        a.directory !== b.directory
      ) {
        allSame = false;
        break;
      }
    }

    if (allSame) return prev;
  }

  return next;
};

const sameActiveSession = (
  a: Api.Chat["session"],
  b: Api.Chat["session"],
): boolean => {
  if (a === b) return true;

  if (a === null || b === null) return false;

  return (
    a.id === b.id &&
    a.parentID === b.parentID &&
    a.workerOf === b.workerOf &&
    a.taskId === b.taskId &&
    a.taskTitle === b.taskTitle &&
    a.title === b.title &&
    a.agent === b.agent &&
    a.directory === b.directory &&
    a.branch === b.branch &&
    a.projectID === b.projectID &&
    a.project === b.project &&
    a.state === b.state &&
    a.stateSince === b.stateSince &&
    a.archived === b.archived &&
    a.isCoordinator === b.isCoordinator &&
    sameModelRef(a.model, b.model) &&
    a.modelName === b.modelName &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.costUsd === b.costUsd &&
    a.messageCount === b.messageCount &&
    sameSessionContext(a.context, b.context)
  );
};

/** Merge a freshly loaded `Api.Chat` with the cached one, preserving identity for unchanged slices. */
export const mergeChat = (prev: Api.Chat | null, next: Api.Chat): Api.Chat => {
  if (prev === null) return next;

  const session = sameActiveSession(prev.session, next.session)
    ? prev.session
    : next.session;

  const messages = mergeMessages(prev.messages, next.messages);
  const sessions = mergeSessionSummaries(prev.sessions, next.sessions);
  const projects = mergeProjects(prev.projects, next.projects);

  if (
    session === prev.session &&
    prev.working === next.working &&
    messages === prev.messages &&
    sessions === prev.sessions &&
    projects === prev.projects
  )
    return prev;

  return {
    session,
    working: next.working,
    messages,
    sessions,
    projects,
  };
};

/** Promote one or more finished streamed parts directly into the transcript without reloading. */
export const promotePartsToMessages = (
  messages: ReadonlyArray<Api.ChatMessage>,
  parts: ReadonlyArray<Api.ChatPart>,
  messageId: string,
  now: number,
): ReadonlyArray<Api.ChatMessage> => {
  if (parts.length === 0) return messages;

  const last = messages.at(-1);

  if (last?.role === "assistant") {
    const nextParts = [...last.parts];

    for (const part of parts) {
      const idx = nextParts.findIndex(
        (existing) => existing.kind === part.kind && existing.id === part.id,
      );

      if (idx >= 0) nextParts[idx] = part;
      else nextParts.push(part);
    }

    return [
      ...messages.slice(0, -1),
      {
        id: last.id,
        role: last.role,
        time: last.time,
        parts: nextParts,
        ...(last.files !== undefined && { files: last.files }),
      },
    ];
  }

  return [
    ...messages,
    {
      id: messageId,
      role: "assistant",
      time: now,
      parts: [...parts],
    },
  ];
};

export const livePartToChatPart = (
  part: ChatLivePart,
  now: number,
): Api.ChatPart | null => {
  if (part.kind === "text") {
    if (part.text.trim() === "") return null;

    return { kind: "text", id: part.key, text: part.text };
  }

  if (part.kind === "reasoning") {
    if (part.text.trim() === "") return null;

    return {
      kind: "reasoning",
      id: part.key,
      text: part.text,
      startedAt: part.startedAt,
      completedAt: now,
    };
  }

  return {
    kind: "tool",
    id: part.id,
    name: part.name,
    status: part.status,
    summary: part.summary,
    ...(part.input !== undefined && { input: part.input }),
    ...(part.output !== undefined && { output: part.output }),
    ...(part.error !== undefined && { error: part.error }),
    startedAt: part.startedAt,
    ...(part.completedAt !== undefined && { completedAt: part.completedAt }),
  };
};

export const upsertText = (
  parts: ReadonlyArray<ChatLivePart>,
  key: string,
  delta: string,
): ReadonlyArray<ChatLivePart> => {
  const found = parts.some((part) => part.kind === "text" && part.key === key);

  return found
    ? parts.map((part) =>
        part.kind === "text" && part.key === key
          ? { ...part, text: part.text + delta }
          : part,
      )
    : [...parts, { kind: "text", key, text: delta }];
};

export const upsertReasoning = (
  parts: ReadonlyArray<ChatLivePart>,
  key: string,
  delta: string,
): ReadonlyArray<ChatLivePart> => {
  const found = parts.some(
    (part) => part.kind === "reasoning" && part.key === key,
  );

  return found
    ? parts.map((part) =>
        part.kind === "reasoning" && part.key === key
          ? { ...part, text: part.text + delta }
          : part,
      )
    : [
        ...parts,
        {
          kind: "reasoning",
          key,
          text: delta,
          startedAt: Date.now(),
        },
      ];
};

export const upsertTool = (
  parts: ReadonlyArray<ChatLivePart>,
  update: typeof Api.ChatToolUpdate.Type,
): ReadonlyArray<ChatLivePart> => {
  const existing = parts.find(
    (part) => part.kind === "tool" && part.id === update.id,
  );

  const finished = update.status === "completed" || update.status === "error";

  if (existing?.kind === "tool") {
    const nextInput = update.input ?? existing.input;
    const nextOutput = update.output ?? existing.output;
    const nextError = update.error ?? existing.error;
    const nextCompleted = finished ? update.at : existing.completedAt;

    return parts.map((part) =>
      part.kind === "tool" && part.id === update.id
        ? {
            kind: "tool",
            id: part.id,
            name: update.name ?? part.name,
            status: update.status,
            summary:
              update.summary !== undefined ? update.summary : part.summary,
            ...(nextInput !== undefined && { input: nextInput }),
            ...(nextOutput !== undefined && { output: nextOutput }),
            ...(nextError !== undefined && { error: nextError }),
            startedAt: part.startedAt,
            ...(nextCompleted !== undefined && {
              completedAt: nextCompleted,
            }),
          }
        : part,
    );
  }

  return [
    ...parts,
    {
      kind: "tool",
      id: update.id,
      name: update.name ?? "tool",
      status: update.status,
      summary: update.summary ?? null,
      ...(update.input !== undefined && { input: update.input }),
      ...(update.output !== undefined && { output: update.output }),
      ...(update.error !== undefined && { error: update.error }),
      startedAt: update.at,
      ...(finished && { completedAt: update.at }),
    },
  ];
};

export const activeToolOf = (
  parts: ReadonlyArray<ChatLivePart>,
): string | null => {
  const running = parts.findLast(
    (each) =>
      each.kind === "tool" &&
      (each.status === "streaming" || each.status === "running"),
  );

  return running?.kind === "tool" ? running.name : null;
};
