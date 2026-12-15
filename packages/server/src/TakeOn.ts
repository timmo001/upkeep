/**
 * Taking a session or pane on as a worker: the catch-up a coordinator reads
 * once, built from the session's history so it never has to read the whole of
 * it, and the one place that decides what can be taken on.
 */
import type { Api } from "@upkeep/api";

/** How many of the person's latest requests the catch-up shows. */
const requestsShown = 3;

/** The longest a request, a reply or a tool line gets, in characters. */
const requestLength = 300;
const replyLength = 1200;
const lineLength = 160;

/** The most pane lines the catch-up shows. */
const paneLines = 30;

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

const textOf = (message: Api.ChatMessage) =>
  message.parts.flatMap((part) => (part.kind === "text" ? [part.text] : []));

/** The tool calls of a message, newest last. */
const toolsOf = (message: Api.ChatMessage) =>
  message.parts.flatMap((part) => (part.kind === "tool" ? [part] : []));

const toolLine = (tool: Api.ChatToolPart) =>
  clip(
    `${tool.name}${tool.summary === null ? "" : `: ${tool.summary}`}`,
    lineLength,
  );

/** Why a session can't be taken on, or null when it can. */
export const refusalOf = (chat: Api.Chat): string | null => {
  const session = chat.session;

  if (session === null) return "There's no such session or pane there";

  return session.isCoordinator
    ? "That's a coordinator's own session, and a coordinator is never a worker"
    : null;
};

/**
 * A session's history in compact form: what it is, where it is, the person's
 * latest requests, the agent's last words, what it was doing last, and what it
 * is waiting on. A pane agent has no history, so it gets the end of its pane.
 */
export const catchUpOf = (chat: Api.Chat): string => {
  const session = chat.session;

  if (session === null) return "";

  const lines: Array<string> = [
    `${session.title} (${session.kind ?? "opencode"}${session.machine === "" ? "" : ` on ${session.machine}`}), ${session.state}`,
  ];

  if (session.directory !== null) lines.push(`In ${session.directory}`);

  if (session.branch !== null) lines.push(`On branch ${session.branch}`);

  if (session.pane !== undefined) {
    const text = chat.messages.flatMap(textOf).join("\n");

    const tail = text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-paneLines);

    lines.push(
      "",
      tail.length === 0
        ? "Nothing on its screen."
        : `The end of its pane:\n${tail.join("\n")}`,
    );

    return lines.join("\n");
  }

  const messages = chat.messages;

  const requests = messages
    .filter((message) => message.role === "user")
    .flatMap(textOf)
    .slice(-requestsShown);

  if (requests.length > 0) {
    lines.push("", "Latest requests:");

    for (const request of requests)
      lines.push(`- ${clip(request, requestLength)}`);
  }

  const assistant = messages.filter((message) => message.role === "assistant");
  const reply = assistant.flatMap(textOf).at(-1);

  if (reply !== undefined)
    lines.push("", `Last said: ${clip(reply, replyLength)}`);

  const last = assistant.flatMap(toolsOf).at(-1);

  if (last !== undefined) lines.push("", `Last doing: ${toolLine(last)}`);

  const waiting = assistant
    .flatMap(toolsOf)
    .filter((tool) => tool.status === "running" || tool.status === "streaming");

  if (session.state === "blocked")
    lines.push(
      "",
      waiting.length === 0
        ? "Waiting on a question or permission prompt, not shown here."
        : `Waiting on: ${waiting.map(toolLine).join("; ")}`,
    );

  if (messages.length === 0) lines.push("", "No messages yet.");

  return lines.join("\n");
};
