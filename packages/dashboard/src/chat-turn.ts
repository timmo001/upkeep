/**
 * How a chat's turns draw, shared by the main chat and the worker previews in
 * the task drawer: mention linking, grouping parts into prose, reasoning and
 * tool blocks, the `WorkHoldController` that holds finished work open and
 * animates it closed, the `TurnRenderer` that draws messages with it,
 * and the two live leaves (`upkeep-chat-live` for streamed parts,
 * `upkeep-chat-status` for the working lane) that wake only on their own
 * context, whoever provides it.
 */
import { ContextConsumer, createContext } from "@lit/context";
import { type Api, Domain } from "@upkeep/api";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  chatLiveContext,
  chatSettingsContext,
  chatStatusContext,
  emptyLinker,
  emptyStatus,
  linkerContext,
  type MentionLinker,
} from "./contexts.ts";
import {
  phBrain,
  phCaretDown,
  phCaretRight,
  phCheckCircle,
  phWrench,
  phXCircle,
} from "./icons.ts";
import { icon, shared, written } from "./ui.ts";
import type { ChatLivePart } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";

/** A task's ID, a ULID, as the agent prints it. */
export const ulid = "[0-9A-HJKMNP-TV-Z]{26}";

/** An Inbox thread's ID, as the agent prints it. */
const thread = `msg_${ulid}`;

/** A whole inline code span holding one ID, or a bare ID in text. */
const codeId = new RegExp(`^\`((?:tasks/)?${ulid}|${thread})\`$`);

const bareId = new RegExp(
  `(?<![\\w/=#\\[(.-])((?:tasks/)?${ulid}|${thread})(?![\\w/-])`,
  "g",
);

/** Where an ID mentioned in a reply leads, if anywhere. */
type Linker = (id: string) => string | undefined;

/**
 * A reply's markdown with the tasks and Inbox threads it names as links,
 * leaving code blocks, and code spans holding anything else, as they are.
 */
export const linkMentions = (text: string, link: Linker) => {
  let fenced = false;

  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;

        return line;
      }

      if (fenced) return line;

      return line
        .split(/(`[^`]*`)/)
        .map((piece) => {
          const code = codeId.exec(piece)?.[1];

          if (code !== undefined) {
            const href = link(code);

            return href === undefined ? piece : `[${piece}](${href})`;
          }

          if (piece.startsWith("`")) return piece;

          return piece.replace(bareId, (match: string) => {
            const href = link(match);

            return href === undefined ? match : `[${match}](${href})`;
          });
        })
        .join("");
    })
    .join("\n");
};

const mentionCache = new Map<string, string>();
const maxMentionCache = 500;

/** Memoised mention linking, keyed by linker version + source text. */
const memoLinkMentions = (text: string, linker: MentionLinker) => {
  const key = `${linker.key}\0${text}`;
  const cached = mentionCache.get(key);

  if (cached !== undefined) return cached;

  const linked = linkMentions(text, linker.link);

  if (mentionCache.size >= maxMentionCache) {
    const oldest = mentionCache.keys().next().value;

    if (oldest !== undefined) mentionCache.delete(oldest);
  }

  mentionCache.set(key, linked);

  return linked;
};

/** Display block inside an assistant turn: prose, reasoning, or a group of tools. */
export type TurnBlock =
  | { readonly kind: "text"; readonly id: string; readonly text: string }
  | {
      readonly kind: "reasoning";
      readonly id: string;
      readonly text: string;
      readonly startedAt?: number;
      readonly completedAt?: number;
      readonly streaming: boolean;
    }
  | {
      readonly kind: "tools";
      readonly id: string;
      readonly tools: ReadonlyArray<Api.ChatToolPart>;
    };

export const formatDurationMs = (ms: number) => {
  const safe = Math.max(0, ms);

  if (safe < 1000) return `${Math.round(safe)}ms`;

  const seconds = Math.round(safe / 1000);

  if (seconds < 60) return `${seconds}s`;

  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/** Group consecutive tool parts into work groups while keeping text & reasoning in order. */
export const buildBlocks = (
  parts: ReadonlyArray<Api.ChatPart>,
  liveParts: ReadonlyArray<ChatLivePart>,
): ReadonlyArray<TurnBlock> => {
  const seenToolIds = new Set<string>();
  const combined: Array<Api.ChatPart & { readonly streaming?: boolean }> = [];

  for (const part of parts) {
    if (part.kind === "tool") seenToolIds.add(part.id);

    combined.push(part);
  }

  for (const livePart of liveParts) {
    if (livePart.kind === "text") {
      if (livePart.text.trim() !== "") {
        combined.push({
          kind: "text",
          id: livePart.key,
          text: livePart.text,
        });
      }
    } else if (livePart.kind === "reasoning") {
      combined.push({
        kind: "reasoning",
        id: livePart.key,
        text: livePart.text,
        startedAt: livePart.startedAt,
        streaming: true,
      });
    } else if (!seenToolIds.has(livePart.id)) {
      seenToolIds.add(livePart.id);
      combined.push({
        kind: "tool",
        id: livePart.id,
        name: livePart.name,
        status: livePart.status,
        summary: livePart.summary,
        ...(livePart.input !== undefined && { input: livePart.input }),
        ...(livePart.output !== undefined && { output: livePart.output }),
        ...(livePart.error !== undefined && { error: livePart.error }),
        startedAt: livePart.startedAt,
        ...(livePart.completedAt !== undefined && {
          completedAt: livePart.completedAt,
        }),
      });
    }
  }

  const blocks: Array<TurnBlock> = [];

  for (const part of combined) {
    if (part.kind === "text") {
      blocks.push({ kind: "text", id: part.id, text: part.text });
      continue;
    }

    if (part.kind === "reasoning") {
      blocks.push({
        kind: "reasoning",
        id: part.id,
        text: part.text,
        ...(part.startedAt !== undefined && { startedAt: part.startedAt }),
        ...(part.completedAt !== undefined && {
          completedAt: part.completedAt,
        }),
        streaming: part.streaming === true || part.completedAt === undefined,
      });
      continue;
    }

    const prev = blocks.at(-1);

    if (prev?.kind === "tools") {
      blocks[blocks.length - 1] = {
        ...prev,
        tools: [...prev.tools, part],
      };
    } else {
      blocks.push({ kind: "tools", id: part.id, tools: [part] });
    }
  }

  return blocks;
};

const blocksCache = new WeakMap<
  ReadonlyArray<Api.ChatPart>,
  ReadonlyArray<TurnBlock>
>();

/** Memoised turn block grouping for settled transcript messages. */
const memoBuildBlocks = (parts: ReadonlyArray<Api.ChatPart>) => {
  const cached = blocksCache.get(parts);

  if (cached !== undefined) return cached;

  const built = buildBlocks(parts, []);

  blocksCache.set(parts, built);

  return built;
};

const reducedMotionQuery = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
);

/** Resolved display state for one collapsible work block (thinking, tool group or tool row). */
export interface WorkDisclosureState {
  readonly open: boolean;
  readonly mounted: boolean;
  readonly closing: boolean;
}

/**
 * Shared hold-and-close timer for collapsible work blocks (thinking blocks,
 * tool groups and tool rows) across both the live streaming turn and the
 * settled transcript. Uses a single `setTimeout` scheduled for the next
 * earliest deadline (no per-row intervals).
 */
export class WorkHoldController {
  /** Manual user toggles (always win over running/hold state). */
  readonly #manual = new Map<string, boolean>();

  /** Items that were auto-opened while active. */
  readonly #autoOpened = new Set<string>();

  /** Timestamp when an auto-opened item finished (waiting out `holdSeconds`). */
  readonly #finishedAt = new Map<string, number>();

  /** Deadline when a closing animation finishes and its body can unmount. */
  readonly #closingUntil = new Map<string, number>();

  /** Settled message ID owning each item, so expiration only wakes that message. */
  readonly #owners = new Map<string, string>();

  readonly #liveListeners = new Set<() => void>();

  #holdMs = Domain.defaultChatSettings.holdSeconds * 1000;
  #closeMs = Domain.defaultChatSettings.closeMs;
  #timer: number | undefined;

  readonly #onExpire: (
    messageIds: ReadonlySet<string>,
    liveAffected: boolean,
  ) => void;

  constructor(
    onExpire: (messageIds: ReadonlySet<string>, liveAffected: boolean) => void,
  ) {
    this.#onExpire = onExpire;
  }

  /** Subscribe a live-turn view to hold/close expirations. */
  subscribeLive(listener: () => void): () => void {
    this.#liveListeners.add(listener);

    return () => {
      this.#liveListeners.delete(listener);
    };
  }

  /** Update timing settings from `chatSettingsContext` and reschedule the single timer. */
  configure(holdSeconds: number, closeMs: number) {
    const nextHold = Math.max(0, holdSeconds * 1000);
    const nextClose = Math.max(0, closeMs);

    if (nextHold === this.#holdMs && nextClose === this.#closeMs) return;

    this.#holdMs = nextHold;
    this.#closeMs = nextClose;
    this.#tick();
  }

  /**
   * Resolve whether a work item is open and whether its body should stay
   * mounted (open or mid-close animation).
   */
  resolve(
    key: string,
    active: boolean,
    autoOpen: boolean,
    messageId: string | null,
  ): WorkDisclosureState {
    if (messageId !== null) this.#owners.set(key, messageId);

    const now = Date.now();
    const manual = this.#manual.get(key);

    if (manual !== undefined) {
      if (manual) {
        this.#closingUntil.delete(key);

        return { open: true, mounted: true, closing: false };
      }

      const closing = this.#isClosing(key, now);

      return { open: false, mounted: closing, closing };
    }

    if (!autoOpen) {
      const wasOpen =
        this.#autoOpened.delete(key) || this.#finishedAt.delete(key);

      if (wasOpen) this.#startClosing(key, now);

      const closing = this.#isClosing(key, now);

      return { open: false, mounted: closing, closing };
    }

    if (active) {
      this.#autoOpened.add(key);
      this.#finishedAt.delete(key);
      this.#closingUntil.delete(key);

      return { open: true, mounted: true, closing: false };
    }

    if (this.#autoOpened.has(key)) {
      if (!this.#finishedAt.has(key)) {
        if (this.#holdMs <= 0) {
          this.#autoOpened.delete(key);
          this.#startClosing(key, now);
          const closing = this.#isClosing(key, now);

          return { open: false, mounted: closing, closing };
        }

        this.#finishedAt.set(key, now);
        this.#schedule();

        return { open: true, mounted: true, closing: false };
      }

      const started = this.#finishedAt.get(key) ?? now;

      if (now < started + this.#holdMs) {
        this.#schedule();

        return { open: true, mounted: true, closing: false };
      }

      this.#finishedAt.delete(key);
      this.#autoOpened.delete(key);
      this.#startClosing(key, now);
      const closing = this.#isClosing(key, now);

      return { open: false, mounted: closing, closing };
    }

    const closing = this.#isClosing(key, now);

    return { open: false, mounted: closing, closing };
  }

  /** Record an explicit user toggle; cancels any pending auto-close hold. */
  toggle(key: string, currentlyOpen: boolean, messageId: string | null) {
    if (messageId !== null) this.#owners.set(key, messageId);

    const next = !currentlyOpen;

    this.#manual.set(key, next);
    this.#autoOpened.delete(key);
    this.#finishedAt.delete(key);

    if (next) {
      this.#closingUntil.delete(key);
    } else {
      this.#startClosing(key, Date.now());
    }

    this.#schedule();
  }

  /** Clear all state and pending timer (on disconnect or session switch). */
  clear() {
    if (this.#timer !== undefined) {
      window.clearTimeout(this.#timer);
      this.#timer = undefined;
    }

    this.#manual.clear();
    this.#autoOpened.clear();
    this.#finishedAt.clear();
    this.#closingUntil.clear();
    this.#owners.clear();
  }

  #effectiveCloseMs(): number {
    return reducedMotionQuery.matches ? 0 : this.#closeMs;
  }

  #startClosing(key: string, now: number) {
    const duration = this.#effectiveCloseMs();

    if (duration <= 0) {
      this.#closingUntil.delete(key);

      return;
    }

    this.#closingUntil.set(key, now + duration);
    this.#schedule();
  }

  #isClosing(key: string, now: number): boolean {
    const until = this.#closingUntil.get(key);

    if (until === undefined) return false;

    if (now >= until) {
      this.#closingUntil.delete(key);

      return false;
    }

    return true;
  }

  #tick() {
    const now = Date.now();
    const affectedMessages = new Set<string>();
    let liveAffected = false;

    const markAffected = (key: string) => {
      const owner = this.#owners.get(key);

      if (owner === undefined) liveAffected = true;
      else affectedMessages.add(owner);
    };

    for (const [key, finishedAt] of this.#finishedAt) {
      if (now >= finishedAt + this.#holdMs) {
        this.#finishedAt.delete(key);
        this.#autoOpened.delete(key);
        this.#startClosing(key, now);
        markAffected(key);
      }
    }

    for (const [key, until] of this.#closingUntil) {
      if (now >= until) {
        this.#closingUntil.delete(key);
        markAffected(key);
      }
    }

    this.#schedule();

    if (liveAffected) {
      for (const listener of this.#liveListeners) listener();
    }

    if (affectedMessages.size > 0 || liveAffected) {
      this.#onExpire(affectedMessages, liveAffected);
    }
  }

  #schedule() {
    if (this.#timer !== undefined) {
      window.clearTimeout(this.#timer);
      this.#timer = undefined;
    }

    let earliest = Number.POSITIVE_INFINITY;

    for (const finishedAt of this.#finishedAt.values()) {
      const deadline = finishedAt + this.#holdMs;

      if (deadline < earliest) earliest = deadline;
    }

    for (const until of this.#closingUntil.values()) {
      if (until < earliest) earliest = until;
    }

    if (!Number.isFinite(earliest)) return;

    const delay = Math.max(0, earliest - Date.now());

    this.#timer = window.setTimeout(() => {
      this.#timer = undefined;
      this.#tick();
    }, delay);
  }
}

/** The hold-and-close timer a chat shares with the live turn inside it. */
export const workHoldContext = createContext<WorkHoldController>(
  Symbol("upkeep:work-hold"),
);

/** Render a collapsible work body with a smooth grid-row + opacity transition. */
const renderWorkCollapse = (
  state: WorkDisclosureState,
  content: TemplateResult,
) =>
  state.mounted
    ? html`<div
        class="work-collapse ${state.open ? "open" : ""}"
        ?data-closing=${state.closing}
        aria-hidden=${state.open ? nothing : "true"}
      >
        <div class="work-collapse-inner">${content}</div>
      </div>`
    : nothing;

/** Smooth CSS grid-row + opacity collapse shared by live and settled work blocks. */
export const workCollapseStyles = css`
  .work-collapse {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transition:
      grid-template-rows var(--work-close-ms, 500ms)
        var(--gw-motion-easing, ease),
      opacity var(--work-close-ms, 500ms) var(--gw-motion-easing, ease);
  }

  .work-collapse.open {
    grid-template-rows: 1fr;
    opacity: 1;
    transition:
      grid-template-rows var(--gw-motion-fast, 160ms)
        var(--gw-motion-easing, ease),
      opacity var(--gw-motion-fast, 160ms) var(--gw-motion-easing, ease);
  }

  .work-collapse-inner {
    overflow: hidden;
    min-block-size: 0;
  }

  @media (prefers-reduced-motion: reduce) {
    .work-collapse,
    .work-collapse.open {
      transition: none;
    }
  }
`;

/** One-line label for a folded group of tool calls, e.g. `Used 3 tools · 4s`. */
const toolGroupSummary = (tools: ReadonlyArray<Api.ChatToolPart>) => {
  const running = tools.findLast(
    (tool) => tool.status === "streaming" || tool.status === "running",
  );

  if (running !== undefined) {
    const detail = running.summary === null ? "" : ` · ${running.summary}`;

    return `Using ${running.name}${detail}…`;
  }

  const firstStart = Math.min(...tools.map((t) => t.startedAt));
  const lastEnd = Math.max(...tools.map((t) => t.completedAt ?? t.startedAt));

  const elapsed =
    lastEnd > firstStart ? formatDurationMs(lastEnd - firstStart) : "";

  const hasError = tools.some((t) => t.status === "error");

  if (tools.length === 1) {
    const only = tools[0];

    if (only === undefined) return "Used 1 tool";

    const parts = [
      only.name,
      ...(only.summary === null ? [] : [only.summary]),
      ...(elapsed === "" ? [] : [elapsed]),
      ...(hasError ? ["failed"] : []),
    ];

    return parts.join(" · ");
  }

  const uniqueNames = [...new Set(tools.map((t) => t.name))];

  const names =
    uniqueNames.length <= 3 ? uniqueNames.join(", ") : `${tools.length} tools`;

  return [
    `Used ${tools.length} tools (${names})`,
    ...(elapsed === "" ? [] : [elapsed]),
    ...(hasError ? ["with errors"] : []),
  ].join(" · ");
};

/** A message's prose alone, for copying and prompt history. */
export const plainTextOfMessage = (message: Api.ChatMessage) =>
  message.parts
    .flatMap((part) => (part.kind === "text" ? [part.text] : []))
    .join("\n\n");

const isLongUserMessage = (text: string) =>
  text.length > 420 || text.split("\n").length > 8;

/**
 * What a message's disclosures depend on in the settings, so a change
 * redraws only the messages that hold reasoning or tools.
 */
export const displayKey = (
  message: Api.ChatMessage,
  display: Domain.ChatSettings,
) =>
  message.parts.some(
    (part) => part.kind === "reasoning" || part.kind === "tool",
  )
    ? `${display.openThinking}:${display.openTools}:${display.holdSeconds}:${display.closeMs}`
    : "";

/** Styles for assistant work blocks (reasoning, tool groups and streaming prose). */
export const workBlockStyles = css`
  .blocks {
    display: flex;
    flex-direction: column;
  }

  .block-work + .block-work {
    margin-block-start: var(--gw-space-2);
  }

  .block-work + .block-prose,
  .block-prose + .block-work,
  .block-prose + .block-prose {
    margin-block-start: var(--gw-space-4);
  }

  .streaming-prose {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.5;
  }

  .work-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--gw-space-1);
    min-block-size: var(--gw-space-7);
    max-inline-size: 100%;
    padding: var(--gw-space-0-5) var(--gw-space-2) var(--gw-space-0-5)
      var(--gw-space-1);
    border: 0;
    border-radius: var(--gw-radius-control);
    background: transparent;
    color: var(--gw-color-text-secondary);
    font: inherit;
    font-size: var(--gw-font-size-s);
    cursor: pointer;
    text-align: start;
    transition:
      background var(--gw-motion-instant) var(--gw-motion-easing),
      color var(--gw-motion-instant) var(--gw-motion-easing);
  }

  .work-toggle:hover {
    background: var(--gw-color-fill-neutral-resting);
    color: var(--gw-color-text-primary);
  }

  .work-toggle .work-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .work-toggle .icon {
    flex: none;
    inline-size: var(--gw-space-4);
    block-size: var(--gw-space-4);
  }

  .work-toggle gw-spinner,
  .tool-status gw-spinner {
    flex: none;
    aspect-ratio: 1 / 1;
  }

  .shimmer {
    animation: pulse-text 1.6s var(--gw-motion-easing) infinite;
  }

  @keyframes pulse-text {
    0%,
    100% {
      opacity: 0.55;
    }
    50% {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .shimmer {
      animation: none;
      opacity: 1;
    }
  }

  .work-rail {
    margin-inline-start: var(--gw-space-3);
    margin-block-start: var(--gw-space-1);
    padding-inline-start: var(--gw-space-3);
    border-inline-start: var(--gw-border-width) solid
      var(--gw-color-border-quiet);
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-1);
  }

  /* An open thought grows to its full height; only the transcript scrolls */
  .reasoning-body {
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-secondary);
    white-space: pre-wrap;
    line-height: 1.5;
  }

  .tool-item {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    content-visibility: auto;
    contain-intrinsic-size: auto 1.75rem;
  }

  .tool-row {
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--gw-space-2);
    min-block-size: 1.75rem;
    padding: 0.125rem var(--gw-space-2);
    border: 0;
    border-radius: var(--gw-radius-control);
    background: transparent;
    color: var(--gw-color-text-primary);
    font: inherit;
    font-size: var(--gw-font-size-xs);
    cursor: pointer;
    text-align: start;
  }

  .tool-row:hover {
    background: var(--gw-color-fill-neutral-resting);
  }

  .tool-status {
    display: inline-flex;
    align-items: center;
  }

  .tool-status.completed {
    color: var(--gw-color-success);
  }

  .tool-status.error {
    color: var(--gw-color-danger);
  }

  .tool-name {
    font-family: var(--gw-font-mono);
    color: var(--gw-color-text-secondary);
    white-space: nowrap;
  }

  .tool-summary {
    color: var(--gw-color-text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tool-duration {
    color: var(--gw-color-text-secondary);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .tool-detail {
    margin-inline-start: var(--gw-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2);
  }

  .tool-detail-label {
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
    margin: 0 0 0.25rem;
  }

  .tool-detail pre {
    margin: 0;
    padding: var(--gw-space-2);
    max-block-size: 14rem;
    overflow: auto;
    font-size: var(--gw-font-size-xs);
    line-height: 1.45;
    background: var(
      --gw-color-surface-lower,
      var(--gw-color-fill-neutral-resting)
    );
    border: var(--gw-border-width) solid var(--gw-color-border-quiet);
    border-radius: var(--gw-radius-control);
    white-space: pre-wrap;
    word-break: break-word;
  }

  .tool-detail pre.error {
    border-color: var(--gw-color-danger);
    color: var(--gw-color-danger);
  }
`;

/** Styles for whole messages: user bubbles, assistant turns and their meta bar. */
export const messageStyles = css`
  .message {
    display: flex;
    flex-direction: column;
    position: relative;
  }

  .message.user {
    align-self: flex-end;
    align-items: flex-end;
    max-inline-size: min(36rem, 88%);
  }

  .message + .message.user {
    margin-block-start: var(--gw-space-7);
  }

  .message + .message.assistant {
    margin-block-start: var(--gw-space-4);
  }

  .message.assistant {
    inline-size: 100%;
  }

  .message.pending {
    opacity: 0.65;
  }

  .bubble {
    padding: var(--gw-space-2) var(--gw-space-3);
    background: var(--gw-color-fill-neutral-resting);
    border-radius: var(--gw-radius-panel);
    max-inline-size: 100%;
    box-sizing: border-box;
  }

  .bubble-text.clamped {
    position: relative;
    max-block-size: 9.5rem;
    overflow: hidden;
  }

  .bubble-text.clamped::after {
    content: "";
    position: absolute;
    inset-inline: 0;
    inset-block-end: 0;
    block-size: 2.5rem;
    background: linear-gradient(
      to bottom,
      transparent,
      var(--gw-color-fill-neutral-resting)
    );
    pointer-events: none;
  }

  .fold-btn {
    margin-block-start: var(--gw-space-1);
    padding: 0;
    border: 0;
    background: none;
    color: var(--gw-color-link);
    font: inherit;
    font-size: var(--gw-font-size-xs);
    cursor: pointer;
  }

  /* Quiet hover/focus metadata bar (timestamp + copy) */
  .msg-meta {
    display: inline-flex;
    align-items: center;
    gap: var(--gw-space-1);
    margin-block-start: var(--gw-space-1);
    min-block-size: var(--gw-space-6);
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
    opacity: 0;
    transition: opacity var(--gw-motion-instant) var(--gw-motion-easing);
  }

  .message:hover .msg-meta,
  .message:focus-within .msg-meta {
    opacity: 1;
  }

  @media (hover: none) and (pointer: coarse) {
    .msg-meta {
      opacity: 0.75;
    }
  }
`;

/** What a host adds around a message: its attachments and its meta bar. */
export interface MessageExtras {
  readonly attachments?: (
    files: ReadonlyArray<Api.ChatAttachment> | undefined,
  ) => TemplateResult | typeof nothing;
  readonly meta?: (
    message: Api.ChatMessage,
    copyText: string,
  ) => TemplateResult | typeof nothing;
}

/**
 * Draws messages and turn blocks for one host. Thinking, tool groups and tool
 * rows open, hold and close through the host's `WorkHoldController`; long
 * user messages fold here. A block belongs to its settled message, or to no
 * message (`null`) in the live turn, and `changed` is told which one a
 * toggle touched, so the host redraws only that.
 */
export class TurnRenderer {
  readonly #display: () => Domain.ChatSettings;
  readonly #hold: () => WorkHoldController;
  readonly #changed: (messageId: string | null) => void;
  readonly #expandedUser = new Set<string>();

  constructor(
    display: () => Domain.ChatSettings,
    hold: () => WorkHoldController,
    changed: (messageId: string | null) => void,
  ) {
    this.#display = display;
    this.#hold = hold;
    this.#changed = changed;
  }

  #toggle(key: string, open: boolean, owner: string | null) {
    this.#hold().toggle(key, open, owner);
    this.#changed(owner);
  }

  #reasoning(
    owner: string | null,
    block: Extract<TurnBlock, { readonly kind: "reasoning" }>,
  ) {
    const key = `reasoning:${block.id}`;

    const state = this.#hold().resolve(
      key,
      block.streaming,
      this.#display().openThinking,
      owner,
    );

    const seconds =
      block.startedAt !== undefined && block.completedAt !== undefined
        ? Math.max(1, Math.round((block.completedAt - block.startedAt) / 1000))
        : null;

    const label = block.streaming
      ? "Thinking…"
      : seconds === null
        ? "Thought"
        : `Thought ${seconds}s`;

    return html`<div class="block-work">
      <button
        type="button"
        class="work-toggle"
        aria-expanded=${String(state.open)}
        @click=${() => this.#toggle(key, state.open, owner)}
      >
        ${icon(state.open ? phCaretDown : phCaretRight)} ${icon(phBrain)}
        <span class="work-label ${block.streaming ? "shimmer" : ""}"
          >${label}</span
        >
      </button>
      ${
        block.text.trim() !== ""
          ? renderWorkCollapse(
              state,
              html`<div class="work-rail">
                <div class="reasoning-body">${block.text}</div>
              </div>`,
            )
          : nothing
      }
    </div>`;
  }

  #toolRow(owner: string | null, tool: Api.ChatToolPart) {
    const running = tool.status === "streaming" || tool.status === "running";
    const key = `tool:${tool.id}`;

    const state = this.#hold().resolve(
      key,
      running,
      this.#display().openTools,
      owner,
    );

    const elapsed =
      tool.completedAt !== undefined
        ? formatDurationMs(tool.completedAt - tool.startedAt)
        : running
          ? formatDurationMs(Date.now() - tool.startedAt)
          : "";

    const hasDetails =
      tool.input !== undefined ||
      tool.output !== undefined ||
      tool.error !== undefined;

    return html`<div class="tool-item">
      <button
        type="button"
        class="tool-row"
        aria-expanded=${String(state.open)}
        ?disabled=${!hasDetails}
        @click=${() => {
          if (hasDetails) this.#toggle(key, state.open, owner);
        }}
      >
        <span class="tool-status ${tool.status}">
          ${
            running
              ? html`<gw-spinner size="xs" label="Running"></gw-spinner>`
              : icon(tool.status === "error" ? phXCircle : phCheckCircle)
          }
        </span>
        <span class="tool-name">${tool.name}</span>
        <span class="tool-summary" title=${tool.summary ?? ""}
          >${tool.summary ?? ""}</span
        >
        <span class="tool-duration">${elapsed}</span>
      </button>
      ${
        hasDetails
          ? renderWorkCollapse(
              state,
              html`<div class="tool-detail">
                ${
                  tool.input === undefined
                    ? nothing
                    : html`<div>
                        <p class="tool-detail-label">Input</p>
                        <pre>${tool.input}</pre>
                      </div>`
                }
                ${
                  tool.error === undefined
                    ? nothing
                    : html`<div>
                        <p class="tool-detail-label">Error</p>
                        <pre class="error">${tool.error}</pre>
                      </div>`
                }
                ${
                  tool.output === undefined
                    ? nothing
                    : html`<div>
                        <p class="tool-detail-label">Output</p>
                        <pre>${tool.output}</pre>
                      </div>`
                }
              </div>`,
            )
          : nothing
      }
    </div>`;
  }

  #toolGroup(
    owner: string | null,
    block: Extract<TurnBlock, { readonly kind: "tools" }>,
  ) {
    const active = block.tools.some(
      (tool) => tool.status === "streaming" || tool.status === "running",
    );

    const key = `group:${block.id}`;

    const state = this.#hold().resolve(
      key,
      active,
      this.#display().openTools,
      owner,
    );

    return html`<div class="block-work">
      <button
        type="button"
        class="work-toggle"
        aria-expanded=${String(state.open)}
        @click=${() => this.#toggle(key, state.open, owner)}
      >
        ${icon(state.open ? phCaretDown : phCaretRight)}
        ${
          active
            ? html`<gw-spinner size="xs" label="Running tool"></gw-spinner>`
            : icon(phWrench)
        }
        <span class="work-label ${active ? "shimmer" : ""}"
          >${toolGroupSummary(block.tools)}</span
        >
      </button>
      ${renderWorkCollapse(
        state,
        html`<div class="work-rail">
          ${repeat(
            block.tools,
            (tool) => tool.id,
            (tool) => this.#toolRow(owner, tool),
          )}
        </div>`,
      )}
    </div>`;
  }

  /**
   * One turn's blocks, owned by `owner` (null for the live turn). While
   * `streaming`, prose past 1800 characters draws plain, since gw-markdown
   * defers that behind skeleton lines; the settled message draws it as
   * markdown once.
   */
  blocks(
    owner: string | null,
    blocks: ReadonlyArray<TurnBlock>,
    linker: MentionLinker,
    streaming = false,
  ): TemplateResult {
    return html`<div class="blocks">
      ${repeat(
        blocks,
        (block) => block.id,
        (block) => {
          switch (block.kind) {
            case "text":
              return html`<div class="block-prose">
                ${
                  streaming && block.text.length > 1800
                    ? html`<div class="streaming-prose">${block.text}</div>`
                    : written(memoLinkMentions(block.text, linker))
                }
              </div>`;
            case "reasoning":
              return this.#reasoning(owner, block);
            case "tools":
              return this.#toolGroup(owner, block);
          }
        },
      )}
    </div>`;
  }

  /** One settled message: a user bubble or an assistant turn, with the host's extras. */
  message(
    message: Api.ChatMessage,
    linker: MentionLinker,
    extras: MessageExtras = {},
  ) {
    const copyText = plainTextOfMessage(message);
    const meta = extras.meta?.(message, copyText) ?? nothing;

    if (message.role === "user") {
      const long = isLongUserMessage(copyText);
      const expanded = this.#expandedUser.has(message.id);

      return html`<article class="message user">
        <div class="bubble">
          ${extras.attachments?.(message.files) ?? nothing}
          ${
            copyText === ""
              ? nothing
              : html`<div
                    class="bubble-text ${long && !expanded ? "clamped" : ""}"
                  >
                    ${written(copyText)}
                  </div>
                  ${
                    long
                      ? html`<button
                          type="button"
                          class="fold-btn"
                          @click=${() => {
                            if (expanded) this.#expandedUser.delete(message.id);
                            else this.#expandedUser.add(message.id);

                            this.#changed(message.id);
                          }}
                        >
                          ${expanded ? "Show less" : "Show more"}
                        </button>`
                      : nothing
                  }`
          }
        </div>
        ${meta}
      </article>`;
    }

    return html`<article class="message assistant">
      ${this.blocks(message.id, memoBuildBlocks(message.parts), linker)} ${meta}
    </article>`;
  }
}

/**
 * Isolated live streaming turn area: consumes only `chatLiveContext`,
 * `linkerContext` and the host's `workHoldContext`, so streamed text,
 * reasoning and tool deltas re-render only this leaf at most once per
 * animation frame and never wake the transcript, rail or popovers.
 */
export class UpkeepChatLive extends LitElement {
  static override styles = [
    shared,
    workBlockStyles,
    workCollapseStyles,
    css`
      :host {
        display: block;
        inline-size: 100%;
      }

      .live-turn {
        margin-block-start: var(--gw-space-2);
      }
    `,
  ];

  readonly #live = new ContextConsumer(this, {
    context: chatLiveContext,
    subscribe: true,
  });

  readonly #linker = new ContextConsumer(this, {
    context: linkerContext,
    subscribe: true,
  });

  readonly #settings = new ContextConsumer(this, {
    context: chatSettingsContext,
    subscribe: true,
  });

  readonly #fallbackHold = new WorkHoldController(() => this.requestUpdate());

  #unsubscribeHold: (() => void) | undefined;

  readonly #holdConsumer = new ContextConsumer(this, {
    context: workHoldContext,
    subscribe: true,
    callback: (controller) => {
      this.#unsubscribeHold?.();
      this.#unsubscribeHold = controller.subscribeLive(() =>
        this.requestUpdate(),
      );
    },
  });

  readonly #turns = new TurnRenderer(
    () => this.#settings.value ?? Domain.defaultChatSettings,
    () => this.#holdConsumer.value ?? this.#fallbackHold,
    () => this.requestUpdate(),
  );

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsubscribeHold?.();
    this.#unsubscribeHold = undefined;
    this.#fallbackHold.clear();
  }

  override render() {
    const parts = this.#live.value ?? [];

    if (parts.length === 0) return nothing;

    return html`<article class="live-turn">
      ${this.#turns.blocks(
        null,
        buildBlocks([], parts),
        this.#linker.value ?? emptyLinker,
        true,
      )}
    </article>`;
  }
}

customElements.define("upkeep-chat-live", UpkeepChatLive);

/**
 * Isolated live status lane: consumes only `chatStatusContext` and owns the
 * 1-second elapsed timer so ticking never re-renders the chat shell or transcript.
 */
export class UpkeepChatStatus extends LitElement {
  static override styles = [
    shared,
    css`
      .status-lane gw-spinner {
        flex: none;
        aspect-ratio: 1 / 1;
      }

      /* The same gap above the message box as between the dock's rows */
      .status-lane {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        min-block-size: 1.5rem;
        margin-block-end: var(--gw-space-3);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        font-variant-numeric: tabular-nums;
      }

      .shimmer {
        animation: pulse-text 1.6s var(--gw-motion-easing) infinite;
      }

      @keyframes pulse-text {
        0%,
        100% {
          opacity: 0.55;
        }
        50% {
          opacity: 1;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .shimmer {
          animation: none;
          opacity: 1;
        }
      }
    `,
  ];

  readonly #status = new ContextConsumer(this, {
    context: chatStatusContext,
    subscribe: true,
  });

  #ticker: number | undefined;

  override connectedCallback() {
    super.connectedCallback();
    this.#ticker = window.setInterval(() => {
      const current = this.#status.value;

      if (current?.working === true && !current.streamingText)
        this.requestUpdate();
    }, 1000);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();

    if (this.#ticker !== undefined) {
      window.clearInterval(this.#ticker);
      this.#ticker = undefined;
    }
  }

  override render() {
    const state = this.#status.value ?? emptyStatus;

    if (!state.working || state.streamingText)
      return html`<div class="status-lane" aria-hidden="true"></div>`;

    const elapsed =
      state.workingSince === null
        ? ""
        : formatDurationMs(Date.now() - state.workingSince);

    const verb =
      state.activeTool === null ? "Thinking…" : `Using ${state.activeTool}…`;

    return html`<div class="status-lane" role="status">
      <gw-spinner size="xs" label="Working"></gw-spinner>
      <span class="shimmer">${verb}</span>
      ${elapsed === "" ? nothing : html`<span>· ${elapsed}</span>`}
    </div>`;
  }
}

customElements.define("upkeep-chat-status", UpkeepChatStatus);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-chat-live": UpkeepChatLive;
    "upkeep-chat-status": UpkeepChatStatus;
  }
}
