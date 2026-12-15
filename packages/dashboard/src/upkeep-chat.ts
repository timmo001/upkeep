/**
 * `upkeep-chat`: Upkeep's one-page dashboard at `/`. Centres the chat with
 * the general agent in a 46rem reading column with a full-featured composer
 * card (paste/drop/pick image and file attachments up to 20 MB, model and
 * variant picker, compaction, steer/queue delivery while working, and prompt
 * history), surrounded by a collapsible at-a-glance rail for Upkeep status,
 * open tasks with resolved live workers, and connected Plannotator Inboxes.
 * Tasks and Catch up open in sheets over the chat so nothing interrupts it.
 */
import { ContextConsumer, ContextProvider, createContext } from "@lit/context";
import { fillWindow } from "@timmo001/groundwork-ui/fill.ts";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import {
  GwOptionList,
  type OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { GwSortable } from "@timmo001/groundwork-ui/gw-sortable.ts";
import { type Api, Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  type TemplateResult,
} from "lit";
import { guard } from "lit/directives/guard.js";
import { live } from "lit/directives/live.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  captureLaunchedEvent,
  chatMachineKey as machineKey,
  chatSessionKey as sessionKey,
} from "./capture.ts";
import { chatSettings, followChatSettings } from "./chat-settings.ts";
import { hostLinkTabs, linkSheetRequest, linkTabCount } from "./link-tabs.ts";
import {
  chatLiveContext,
  chatMetaContext,
  chatSessionsContext,
  chatSettingsContext,
  chatStatusContext,
  emptyChatSessions,
  emptyLinker,
  emptyMeta,
  emptyStatus,
  emptyTasks,
  emptyTaskSessions,
  inboxPairingsContext,
  linkerContext,
  type MentionLinker,
  reposContext,
  sessionIdContext,
  sessionMetaContext,
  tasksContext,
  taskSessionsContext,
  workersContext,
} from "./contexts.ts";
import {
  contextTone,
  formatContextPercent,
  formatModelLabel,
  UpkeepSessionDetails,
} from "./session-meta.ts";
import {
  phArchive,
  phArrowDown,
  phArrowSquareOut,
  phArrowsInLineVertical,
  phArrowUp,
  phBrain,
  phBrowsers,
  phCaretDown,
  phCaretRight,
  phCpu,
  phCheck,
  phCheckCircle,
  phCopy,
  phDotsThreeVertical,
  phFile,
  phFolder,
  phGauge,
  phPaperclip,
  phPencilSimple,
  phPlus,
  phSidebar,
  phStar,
  phStop,
  phTerminalWindow,
  phWarningCircle,
  phWrench,
  phX,
  phXCircle,
} from "./icons.ts";
import { firstMachine, hereOf, liveMachines } from "./machines.ts";
import {
  buildSessionTreeOptions,
  decodeSessionOption,
  encodeSessionOption,
} from "./session-tree.ts";
import { attentionCounts, failuresWaiting } from "./summary.ts";
import {
  ago,
  capitalise,
  chosen,
  icon,
  readFileAsDataUrl,
  shared,
  time,
  view,
  written,
} from "./ui.ts";
import {
  agents,
  archiveChatSession,
  attention,
  chatHref,
  chatLive,
  type ChatLivePart,
  chatMeta,
  chatModels,
  chatSessions,
  chatSessionsKey,
  chatStatus,
  chatTargetKey,
  chatTranscript,
  compactChat,
  createChatSession,
  here,
  inboxPairings,
  issuesSheetRequest,
  navigate,
  openSession,
  renameChatSession,
  repos,
  sendChat,
  setChatModel,
  status,
  stopChat,
  taskHref,
  tasks,
  taskSessions,
  threadHref,
} from "./upkeep.ts";
import {
  type DraftFile,
  loadDraftFiles,
  saveDraftFiles,
} from "./draft-files.ts";
import { UpkeepChatSettings } from "./upkeep-chat-settings.ts";
import { UpkeepIssues } from "./upkeep-issues.ts";
import { inboxFor } from "./upkeep-tasks.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import "@timmo001/groundwork-ui/define/gw-sortable.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "./upkeep-catch-up.ts";
import "./upkeep-inbox-thread.ts";
import "./upkeep-issues.ts";
import "./upkeep-link-tabs.ts";
import { railGridMinRem } from "./upkeep-rail.ts";
import "./upkeep-tasks.ts";

/** A task's ID, a ULID, as the agent prints it. */
const ulid = "[0-9A-HJKMNP-TV-Z]{26}";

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

/** The task ID a link in a reply leads to, if it leads to one. */
const taskOfLink = (anchor: HTMLAnchorElement) => {
  const base = new URL(document.baseURI);

  if (
    anchor.origin !== base.origin ||
    !anchor.pathname.startsWith(base.pathname)
  )
    return undefined;

  const match = new RegExp(`^tasks/(${ulid})$`).exec(
    anchor.pathname.slice(base.pathname.length),
  );

  return match?.[1];
};

/** The Inbox thread ID a link in a reply leads to, if it leads to one. */
const threadOfLink = (anchor: HTMLAnchorElement) => {
  const base = new URL(document.baseURI);

  if (
    anchor.origin !== base.origin ||
    !anchor.pathname.startsWith(base.pathname)
  )
    return undefined;

  const match = /^threads\/([^/?#]+)$/.exec(
    anchor.pathname.slice(base.pathname.length),
  );

  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
};

/** How near the bottom counts as reading the newest, in pixels. */
const nearBottom = 32;

/** Whether a scroll container is at (or within tolerance of) its bottom. */
const isAtBottom = (element: HTMLElement): boolean =>
  element.scrollHeight - element.scrollTop - element.clientHeight <= nearBottom;

/** Maximum attachment size accepted by OpenCode's prompt endpoint (20 MB). */
const maxFileBytes = 20 * 1024 * 1024;

/** Post-stop cooldown in milliseconds so Stop can't accidentally trigger Send. */
const stopGuardMs = 500;

/** LocalStorage keys for unsent draft, selected session and rail collapse state. */
const draftKey = "upkeep.chat.draft";

const railKey = "upkeep.chat.railCollapsed";

/** The rail height the session block needs beside Status, Tasks and Inbox. */
const railRoomRem = 36;

/**
 * The rail width from which the session joins its sections' grid instead of
 * docking under them: the rail's two-column width plus its padding
 * (`--gw-space-4` each side).
 */
const railGridRem = railGridMinRem + 2;

/** A user message queued locally while waiting for server confirmation. */
interface PendingMessage {
  readonly text: string;
  readonly files: ReadonlyArray<Api.ChatAttachment>;
  readonly before: number;
}

/** Display block inside an assistant turn: prose, reasoning, or a group of tools. */
type TurnBlock =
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

const starterPrompts: ReadonlyArray<{
  readonly label: string;
  readonly text: string;
}> = [
  {
    label: "Make a change across repos…",
    text: "Make a change across ",
  },
  {
    label: "What needs my attention right now?",
    text: "What needs my attention right now?",
  },
  {
    label: "Summarise open tasks and running workers",
    text: "Summarise open tasks and running workers.",
  },
  {
    label: "Check recent CI failures and parked jobs",
    text: "Check recent CI failures and parked jobs.",
  },
];

const noPairings: ReadonlyArray<Api.InboxPairing> = [];

/**
 * The transcript while a session's chat is on its way: questions as bubbles
 * at the end and answers as paragraphs across the column, spaced as the real
 * turns are, so nothing moves when they land.
 */
const transcriptSkeleton = html`<div
  class="column messages transcript-skeleton"
  aria-busy="true"
  aria-label="Loading the conversation"
>
  <div class="message user">
    <gw-skeleton class="bubble-skeleton"></gw-skeleton>
  </div>
  <div class="message assistant">
    <gw-skeleton-lines lines="4"></gw-skeleton-lines>
  </div>
  <div class="message user">
    <gw-skeleton class="bubble-skeleton short"></gw-skeleton>
  </div>
  <div class="message assistant">
    <gw-skeleton-lines lines="3"></gw-skeleton-lines>
  </div>
</div>`;

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;

  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatDurationMs = (ms: number) => {
  const safe = Math.max(0, ms);

  if (safe < 1000) return `${Math.round(safe)}ms`;

  const seconds = Math.round(safe / 1000);

  if (seconds < 60) return `${seconds}s`;

  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/** Group consecutive tool parts into work groups while keeping text & reasoning in order. */
const buildBlocks = (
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

const reducedMotionQuery = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
);

/** Resolved display state for one collapsible work block (thinking, tool group or tool row). */
interface WorkDisclosureState {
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
class WorkHoldController {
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

const workHoldContext = createContext<WorkHoldController>(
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
const workCollapseStyles = css`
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

const plainTextOfMessage = (message: Api.ChatMessage) =>
  message.parts
    .flatMap((part) => (part.kind === "text" ? [part.text] : []))
    .join("\n\n");

const isLongUserMessage = (text: string) =>
  text.length > 420 || text.split("\n").length > 8;

const decodeIdDetail = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String }),
);

const decodeIssueLaunchedDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    taskId: Schema.String,
    sessionId: Schema.NullOr(Schema.String),
  }),
);

const decodeOpenThreadDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    threadId: Schema.String,
    pairingId: Schema.optionalKey(Schema.String),
    machine: Schema.optionalKey(Schema.NullOr(Schema.String)),
    title: Schema.optionalKey(Schema.String),
  }),
);

const decodeThreadLoadedDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.String,
    externalUrl: Schema.NullOr(Schema.String),
    pairingId: Schema.String,
  }),
);

const eventId = (event: Event) =>
  event instanceof CustomEvent
    ? Option.map(decodeIdDetail(event.detail), ({ id }) => id)
    : Option.none<string>();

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

const sessionTreeCache = new WeakMap<
  ReadonlyArray<Api.ChatSessionSummary>,
  {
    readonly machines: ReadonlyArray<Api.ChatMachineState>;
    readonly options: ReadonlyArray<OptionItem>;
  }
>();

/** Memoised session tree options, rebuilt only when sessions or machine states change. */
const memoSessionTreeOptions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  machines: ReadonlyArray<Api.ChatMachineState>,
) => {
  const cached = sessionTreeCache.get(sessions);

  if (cached !== undefined && cached.machines === machines)
    return cached.options;

  const options = buildSessionTreeOptions(sessions, ago, machines);

  sessionTreeCache.set(sessions, { machines, options });

  return options;
};

const modelOptionsCache = new WeakMap<
  ReadonlyArray<Api.ChatModelInfo>,
  ReadonlyArray<OptionItem>
>();

/** Memoised model picker options, rebuilt only when the models list reference changes. */
const memoModelOptions = (
  list: ReadonlyArray<Api.ChatModelInfo>,
): ReadonlyArray<OptionItem> => {
  const cached = modelOptionsCache.get(list);

  if (cached !== undefined) return cached;

  const built: ReadonlyArray<OptionItem> = list.map((model) => {
    const group = model.favorite
      ? "Favorites"
      : model.recent
        ? "Recent"
        : model.providerName;

    const description =
      model.favorite || model.recent ? model.providerName : model.id;

    return {
      value: `${model.providerID}/${model.id}`,
      label: model.name,
      description,
      group,
      keywords: [model.id, model.providerID, model.providerName],
      ...(model.favorite && { icon: phStar }),
      ...(model.preferredVariant !== null && {
        chip: model.preferredVariant,
        chipTone: "neutral" as const,
      }),
    };
  });

  modelOptionsCache.set(list, built);

  return built;
};

/** Shared styles for assistant work blocks (reasoning, tool groups and streaming prose). */
const workBlockStyles = css`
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

/**
 * Isolated live streaming turn area: consumes only `chatLiveContext` and
 * `linkerContext`, so streamed text, reasoning and tool deltas re-render only
 * this leaf at most once per animation frame and never wake the transcript,
 * rail or popovers.
 */
class UpkeepChatLive extends LitElement {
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

  get #hold() {
    return this.#holdConsumer.value ?? this.#fallbackHold;
  }

  get #display() {
    return this.#settings.value ?? Domain.defaultChatSettings;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsubscribeHold?.();
    this.#unsubscribeHold = undefined;
    this.#fallbackHold.clear();
  }

  #renderReasoning(block: Extract<TurnBlock, { readonly kind: "reasoning" }>) {
    const key = `reasoning:${block.id}`;

    const state = this.#hold.resolve(
      key,
      block.streaming,
      this.#display.openThinking,
      null,
    );

    return html`<div class="block-work">
      <button
        type="button"
        class="work-toggle"
        aria-expanded=${String(state.open)}
        @click=${() => {
          this.#hold.toggle(key, state.open, null);
          this.requestUpdate();
        }}
      >
        ${icon(state.open ? phCaretDown : phCaretRight)} ${icon(phBrain)}
        <span class="work-label shimmer">Thinking…</span>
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

  #renderToolRow(tool: Api.ChatToolPart) {
    const running = tool.status === "streaming" || tool.status === "running";
    const key = `tool:${tool.id}`;

    const state = this.#hold.resolve(
      key,
      running,
      this.#display.openTools,
      null,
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
          if (!hasDetails) return;

          this.#hold.toggle(key, state.open, null);
          this.requestUpdate();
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

  #renderToolGroup(block: Extract<TurnBlock, { readonly kind: "tools" }>) {
    const active = block.tools.some(
      (tool) => tool.status === "streaming" || tool.status === "running",
    );

    const key = `group:${block.id}`;

    const state = this.#hold.resolve(
      key,
      active,
      this.#display.openTools,
      null,
    );

    return html`<div class="block-work">
      <button
        type="button"
        class="work-toggle"
        aria-expanded=${String(state.open)}
        @click=${() => {
          this.#hold.toggle(key, state.open, null);
          this.requestUpdate();
        }}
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
            (tool) => this.#renderToolRow(tool),
          )}
        </div>`,
      )}
    </div>`;
  }

  override render() {
    const parts = this.#live.value ?? [];

    if (parts.length === 0) return nothing;

    const linker = this.#linker.value ?? emptyLinker;
    const blocks = buildBlocks([], parts);

    return html`<article class="live-turn">
      <div class="blocks">
        ${repeat(
          blocks,
          (block) => block.id,
          (block) => {
            switch (block.kind) {
              case "text":
                // Above 1800 chars gw-markdown defers behind skeleton lines;
                // render plain streaming prose until Ended promotes it once.
                return html`<div class="block-prose">
                  ${
                    block.text.length > 1800
                      ? html`<div class="streaming-prose">${block.text}</div>`
                      : written(memoLinkMentions(block.text, linker))
                  }
                </div>`;
              case "reasoning":
                return this.#renderReasoning(block);
              case "tools":
                return this.#renderToolGroup(block);
            }
          },
        )}
      </div>
    </article>`;
  }
}

customElements.define("upkeep-chat-live", UpkeepChatLive);

/**
 * Isolated live status lane: consumes only `chatStatusContext` and owns the
 * 1-second elapsed timer so ticking never re-renders the chat shell or transcript.
 */
class UpkeepChatStatus extends LitElement {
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

export class UpkeepChat extends LitElement {
  static override properties = {
    taskId: { attribute: false },
    threadId: { attribute: false },
  };

  static override styles = [
    shared,
    workCollapseStyles,
    css`
      :host {
        display: block;
        block-size: calc(100dvh - var(--gw-fill-top, 0px));
        min-block-size: 18rem;
        max-inline-size: 100%;
        overflow-x: clip;
      }

      .shell {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        block-size: 100%;
        min-block-size: 0;
        max-inline-size: 100%;
        overflow-x: clip;
      }

      .rail-column {
        display: none;
      }

      /* Phone upright: tighten bar padding while keeping every action reachable */
      @media (max-width: 44rem) {
        .session-project-chip {
          display: none;
        }

        .chat-bar {
          padding-inline: var(--gw-space-2);
          gap: var(--gw-space-1);
        }
      }

      /* Desktop wide: chat + collapsible right rail. The chat grows to its
         reading width (the 46rem column, with room in its header for the
         session actions), and the rail takes every bit of width past that */
      @media (min-width: 68rem) {
        .shell.rail-open {
          grid-template-columns: minmax(0, 58rem) minmax(21rem, 1fr);
        }

        .shell.rail-open .rail-column {
          display: flex;
          flex-direction: column;
          min-block-size: 0;
          overflow: hidden;
          border-inline-start: var(--gw-border-width) solid
            var(--gw-color-border-quiet);
          background: var(
            --gw-color-surface-lower,
            var(--gw-color-surface-default)
          );
        }

        /* Each scroller is the containing block of what's inside it, so a
           Groundwork element's hidden label, placed absolutely where it
           falls, is clipped here rather than stretching the page under the
           window */
        .rail-scroll {
          position: relative;
          flex: 1 1 auto;
          min-block-size: 0;
          overflow-y: auto;
          overscroll-behavior: contain;
          padding: var(--gw-space-4);
        }

        /* The current session, docked under the rail's blocks while it has room */
        .rail-session {
          position: relative;
          flex: none;
          max-block-size: 50%;
          overflow-y: auto;
          overscroll-behavior: contain;
          padding: var(--gw-space-3) var(--gw-space-4) var(--gw-space-4);
          border-block-start: var(--gw-border-width) solid
            var(--gw-color-border-quiet);
        }
      }

      .conversation {
        display: flex;
        flex-direction: column;
        min-block-size: 0;
        min-inline-size: 0;
      }

      /* Slim top bar inside the chat column */
      .chat-bar {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        padding: var(--gw-space-2) var(--gw-space-4);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
        min-block-size: 2.75rem;
        box-sizing: border-box;
      }

      .chat-title {
        flex: 0 1 auto;
        min-inline-size: 0;
        display: flex;
        align-items: center;
        gap: var(--gw-space-1);
        overflow: hidden;
      }

      .session-switcher {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        min-inline-size: 0;
        max-inline-size: 100%;
        min-block-size: var(--gw-space-8);
        padding: var(--gw-space-0-5) var(--gw-space-2);
        border: 0;
        border-radius: var(--gw-radius-control);
        background: transparent;
        color: var(--gw-color-text-strong);
        font: inherit;
        font-size: var(--gw-font-size-m);
        font-weight: var(--gw-font-weight-strong);
        cursor: pointer;
        text-align: start;
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .session-switcher:hover {
        background: var(--gw-color-fill-neutral-resting);
      }

      .session-switcher-title {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .session-switcher .icon {
        flex: none;
        inline-size: 0.9rem;
        block-size: 0.9rem;
        color: var(--gw-color-text-secondary);
      }

      .session-meta-trigger {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
        flex: none;
        min-inline-size: 0;
        min-block-size: var(--gw-space-8);
        padding: var(--gw-space-0-5) var(--gw-space-2);
        border: 0;
        border-radius: var(--gw-radius-control);
        background: transparent;
        color: var(--gw-color-text-secondary);
        font: inherit;
        font-size: var(--gw-font-size-xs);
        cursor: pointer;
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .session-meta-trigger:hover {
        background: var(--gw-color-fill-neutral-resting);
        color: var(--gw-color-text);
      }

      .session-meta-model {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-inline-size: 14rem;
      }

      @media (max-width: 44rem) {
        .session-meta-model {
          display: none;
        }
      }

      /* Session switcher, model picker & new-session popovers */
      gw-popover.wide-popover {
        --gw-popover-width: min(29rem, 92vw);
      }

      .picker-list {
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        background: var(--gw-color-surface-default);
        overflow: hidden;
      }

      .picker-list gw-option-list {
        --gw-option-list-height: min(21rem, 52dvh);
      }

      .session-filters {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        padding: var(--gw-space-2) var(--gw-space-3);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .session-loading {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1-5);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .pane-output {
        margin: 0;
        padding: var(--gw-space-3);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-sunken, var(--gw-color-surface));
        color: var(--gw-color-text-primary);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-s);
        line-height: 1.45;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        overflow-x: auto;
      }

      .project-chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .new-session-form {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        inline-size: 100%;
        min-inline-size: 0;
      }

      .project-pick-list {
        display: flex;
        flex-direction: column;
        gap: 0.125rem;
        max-block-size: 11rem;
        overflow-y: auto;
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .project-pick-btn {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        inline-size: 100%;
        padding: var(--gw-space-1) var(--gw-space-2);
        border: 0;
        border-radius: var(--gw-radius-control);
        background: transparent;
        color: var(--gw-color-text-primary);
        font: inherit;
        font-size: var(--gw-font-size-s);
        cursor: pointer;
        text-align: start;
      }

      .project-pick-btn:hover,
      .project-pick-btn.selected {
        background: var(--gw-color-fill-neutral-resting);
      }

      .project-pick-btn .sub {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .bar-actions {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        flex: none;
        margin-inline-start: auto;
      }

      /* The session actions take the width the title leaves, never sizing
         the header themselves, so the count that fits settles in one pass
         and the rest move into ⋮ */
      .session-actions {
        flex: 1 1 0;
        contain: inline-size;
        min-inline-size: var(--gw-space-8);
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--gw-space-1);
      }

      gw-button.session-actions {
        flex: none;
      }

      .unavailable-wrap {
        max-inline-size: 46rem;
        inline-size: 100%;
        margin: var(--gw-space-3) auto 0;
        padding-inline: var(--gw-space-4);
        box-sizing: border-box;
      }

      /* Scrollable message timeline */
      .log-frame {
        position: relative;
        flex: 1;
        min-block-size: 0;
      }

      /* The containing block of what's inside it, like the rail's scrollers */
      .log {
        position: relative;
        block-size: 100%;
        overflow-y: auto;
        overscroll-behavior: contain;
        overflow-anchor: none;
        padding-block: var(--gw-space-5) var(--gw-space-4);
        box-sizing: border-box;
      }

      /* Shared 46rem reading column for messages AND composer */
      .column {
        max-inline-size: 46rem;
        inline-size: 100%;
        margin-inline: auto;
        padding-inline: max(var(--gw-space-4), env(safe-area-inset-left));
        padding-inline-end: max(var(--gw-space-4), env(safe-area-inset-right));
        box-sizing: border-box;
      }

      .messages {
        display: flex;
        flex-direction: column;
      }

      /* Empty state with starter prompts */
      .welcome {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: var(--gw-space-4);
        padding-block: min(14vh, 5rem) var(--gw-space-4);
      }

      .welcome-heading {
        margin: 0;
        font-size: var(--gw-font-size-xl);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
      }

      .welcome-sub {
        margin: 0;
        max-inline-size: 30rem;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
        line-height: 1.5;
      }

      .starters {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: var(--gw-space-2);
        max-inline-size: 38rem;
      }

      /* Tiered turn spacing */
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

      /* transcriptSkeleton: a question's bubble, sized like a short one */
      .bubble-skeleton {
        inline-size: 18rem;
        max-inline-size: 100%;
        block-size: 2.5rem;
        --gw-skeleton-radius: var(--gw-radius-panel);
      }

      .bubble-skeleton.short {
        inline-size: 11rem;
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

      /* User message attachments */
      .msg-attachments {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        margin-block-end: var(--gw-space-2);
      }

      .msg-attachments:last-child {
        margin-block-end: 0;
      }

      .msg-thumb-btn {
        padding: 0;
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        background: none;
        overflow: hidden;
        cursor: zoom-in;
        display: block;
      }

      .msg-thumb-btn img {
        display: block;
        max-inline-size: 14rem;
        max-block-size: 10rem;
        object-fit: cover;
      }

      .msg-file-chip {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        padding: 0.25rem var(--gw-space-2);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        background: var(--gw-color-surface-default);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-primary);
        max-inline-size: 16rem;
      }

      .msg-file-chip span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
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

      /* Assistant structured blocks & tiered spacing */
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

      /* Compact collapsible work rows (reasoning & tool groups) */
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

      /* Hairline left rail for expanded reasoning and tool rows */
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

      /* Dock at the bottom of the conversation */
      .dock {
        position: relative;
        padding-block: 0 max(var(--gw-space-3), env(safe-area-inset-bottom));
      }

      .jump-pill {
        position: absolute;
        inset-block-start: -2.5rem;
        inset-inline-start: 50%;
        translate: -50% 0;
        z-index: 2;
        border-radius: var(--gw-radius-control);
        background: var(--gw-color-surface-raised);
        box-shadow: var(--gw-shadow-m, var(--gw-shadow-s));
      }

      /* Integrated Groundwork composer panel */
      .composer-card {
        display: flex;
        flex-direction: column;
        border: var(--gw-border-width) solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-raised);
        box-shadow: var(--gw-shadow-s);
        transition:
          border-color var(--gw-motion-instant) var(--gw-motion-easing),
          box-shadow var(--gw-motion-instant) var(--gw-motion-easing);
        position: relative;
      }

      .composer-card:focus-within {
        border-color: var(--gw-color-focus);
        box-shadow: 0 0 0 var(--gw-border-width) var(--gw-color-focus);
      }

      .composer-card.dragging {
        border-style: dashed;
        border-color: var(--gw-color-border-accent);
        background: var(--gw-color-fill-accent-quiet);
      }

      .drop-banner {
        padding: var(--gw-space-2) var(--gw-space-3);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-accent);
        font-weight: var(--gw-font-weight-strong);
      }

      .draft-attachments {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3) var(--gw-space-3) 0;
      }

      .draft-thumb {
        position: relative;
        inline-size: var(--gw-space-15);
        block-size: var(--gw-space-15);
        border-radius: var(--gw-radius-control);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        overflow: hidden;
        background: var(--gw-color-fill-neutral-resting);
      }

      .draft-thumb img {
        inline-size: 100%;
        block-size: 100%;
        object-fit: cover;
        display: block;
      }

      .draft-file {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        max-inline-size: 15rem;
        padding: var(--gw-space-1) var(--gw-space-2);
        border-radius: var(--gw-radius-control);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        background: var(--gw-color-fill-neutral-resting);
        font-size: var(--gw-font-size-xs);
      }

      .draft-file-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--gw-color-text-primary);
      }

      .draft-file-size {
        flex: none;
        color: var(--gw-color-text-secondary);
        font-variant-numeric: tabular-nums;
      }

      .draft-thumb .remove-attach {
        position: absolute;
        inset-block-start: var(--gw-space-0-5);
        inset-inline-end: var(--gw-space-0-5);
      }

      .attach-error {
        margin: var(--gw-space-2) var(--gw-space-3) 0;
      }

      .composer-input {
        display: block;
        inline-size: 100%;
        box-sizing: border-box;
        padding: var(--gw-space-3) var(--gw-space-3) var(--gw-space-2);
        border: 0;
        background: transparent;
        color: var(--gw-color-text-primary);
        font: inherit;
        font-size: var(--gw-font-size-m);
        line-height: 1.5;
        resize: none;
        outline: none;
        min-block-size: var(--gw-space-13);
        max-block-size: 14rem;
        overflow-y: auto;
      }

      .composer-input::placeholder {
        color: var(--gw-color-text-secondary);
      }

      .composer-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        padding: 0 var(--gw-space-2) var(--gw-space-2);
      }

      .toolbar-left,
      .toolbar-right {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        min-inline-size: 0;
      }

      .model-btn {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        max-inline-size: 16rem;
        min-block-size: var(--gw-space-8);
        padding: 0 var(--gw-space-2);
        border: 0;
        border-radius: var(--gw-radius-control);
        background: transparent;
        color: var(--gw-color-text-secondary);
        font: inherit;
        font-size: var(--gw-font-size-xs);
        cursor: pointer;
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .model-btn:hover {
        background: var(--gw-color-fill-neutral-resting);
        color: var(--gw-color-text-primary);
      }

      .model-btn .model-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .model-btn .icon {
        flex: none;
        inline-size: 0.85rem;
        block-size: 0.85rem;
      }

      /* Model picker popover */
      .model-picker {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        inline-size: 100%;
        min-inline-size: 0;
      }

      .choice-section {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
      }

      .choice-label {
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-secondary);
      }

      .choice-hint {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .machine-add {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .hidden-file-input {
        display: none;
      }

      /* Sheets & lightbox */
      gw-sheet.task {
        --gw-sheet-width: min(38rem, 100vw);
      }

      gw-sheet.thread {
        --gw-sheet-width: min(46rem, 100vw);
      }

      gw-sheet.links {
        --gw-sheet-width: min(52rem, 100vw);
      }

      gw-sheet.issues {
        --gw-sheet-width: min(44rem, 100vw);
      }

      gw-sheet.catch-up {
        --gw-sheet-width: min(52rem, 100vw);
      }

      gw-sheet.rail-drawer {
        --gw-sheet-width: min(23rem, 92vw);
      }

      gw-dialog.lightbox {
        --gw-dialog-width: min(92vw, 60rem);
      }

      .lightbox-img {
        display: block;
        max-inline-size: 100%;
        max-block-size: 75dvh;
        margin-inline: auto;
        object-fit: contain;
        border-radius: var(--gw-radius-control);
      }

      /* Phone sideways: tighten vertical chrome so conversation keeps room */
      @media (max-height: 30rem) {
        .chat-bar {
          min-block-size: 2.25rem;
          padding-block: var(--gw-space-1);
        }

        .log {
          padding-block: var(--gw-space-2);
        }

        .composer-input {
          min-block-size: 2.25rem;
          max-block-size: 6rem;
          padding-block: var(--gw-space-2) var(--gw-space-1);
        }

        .welcome {
          padding-block: var(--gw-space-2);
          gap: var(--gw-space-2);
        }
      }

      /* Touch target clearance on coarse pointers */
      @media (pointer: coarse) {
        .toolbar-left,
        .toolbar-right {
          gap: var(--gw-space-2);
        }
      }
    `,
  ];

  /** Optional task ID from `/tasks/<id>` route, opened in a sheet over the chat. */
  declare taskId: string;

  declare threadId: string;

  constructor() {
    super();
    this.taskId = "";
    this.threadId = "";
    new ContextProvider(this, {
      context: workHoldContext,
      initialValue: this.#workHold,
    });
  }

  /** Selected session ID, persisted in localStorage (empty = Station's main coordinator). */
  #sessionId = localStorage.getItem(sessionKey) ?? "";

  /** Selected session's machine, persisted in localStorage (empty = Station). */
  #sessionMachine = localStorage.getItem(machineKey) ?? "";

  #targetKey() {
    return chatTargetKey(this.#sessionId, this.#sessionMachine);
  }

  #knownMachines(): ReadonlyArray<string> {
    const names = new Set<string>();
    const activeMachine = this.#meta.value.session?.machine;

    if (activeMachine !== undefined && activeMachine !== "")
      names.add(activeMachine);

    if (AsyncResult.isSuccess(this.#workers.value)) {
      for (const each of this.#workers.value.value) names.add(each.worker);
    }

    if (names.size === 0) return [];

    const hasStation = names.delete("station");
    const rest = [...names].toSorted((a, b) => a.localeCompare(b));

    return hasStation ? ["station", ...rest] : rest;
  }

  /** Filters inside the session switcher popover. */
  #sessionProject = "";

  #showArchived = false;

  /** New session popover state. */
  #newMode: "project" | "coordinator" = "project";

  #newProjectDir = "";

  #newRepo = "";

  #newProjectLabel = "";

  #newProjectSearch = "";

  #newTitle = "";

  /** The machine picked for the new session, or empty for the first known. */
  #newMachine = "";

  /** The coordinator's worker order, or null while it follows the machine alone. */
  #newOrder: ReadonlyArray<string> | null = null;

  #awaitingNewSession = false;

  /** Rename session popover state. */
  #renameDraft = "";

  readonly #transcript = new AtomController(
    this,
    () => chatTranscript(this.#targetKey()),
    undefined,
    { digest: false },
  );

  readonly #meta = new AtomController(
    this,
    () => chatMeta(this.#targetKey()),
    undefined,
    { digest: false },
  );

  readonly #statusSlice = new AtomController(
    this,
    () => chatStatus(this.#targetKey()),
    undefined,
    { digest: false },
  );

  readonly #allSessions = new AtomController(
    this,
    () =>
      chatSessions(
        chatSessionsKey(
          this.#sessionProject,
          this.#showArchived,
          "",
          this.#knownMachines(),
        ),
      ),
    always,
  );

  readonly #models = new AtomController(
    this,
    () => chatModels(this.#activeSessionMachine() ?? ""),
    always,
  );

  readonly #issuesSheetReq = new AtomController(this, () => issuesSheetRequest);

  readonly #linkReq = new AtomController(this, () => linkSheetRequest);

  readonly #linkCount = new AtomController(this, () => linkTabCount);

  #linkReqSeen = 0;

  #stopLinks: (() => void) | undefined;

  #linksSheet: GwSheet | undefined;

  readonly #repos = new AtomController(this, () => repos, always);

  readonly #allTasks = new AtomController(this, () => tasks(true), always);

  readonly #openTasks = new AtomController(this, () => tasks(false), always);

  readonly #taskSessions = new AtomController(this, () => taskSessions, always);

  readonly #workers = new AtomController(this, () => agents, always);

  readonly #here = new AtomController(this, () => here, always);

  readonly #pairings = new AtomController(this, () => inboxPairings, always);

  readonly #attention = new AtomController(this, () => attention, always);

  readonly #status = new AtomController(this, () => status, always);

  readonly #sending = new AtomController(this, () => sendChat);

  readonly #stopping = new AtomController(this, () => stopChat);

  readonly #compacting = new AtomController(this, () => compactChat);

  readonly #switchingModel = new AtomController(this, () => setChatModel);

  readonly #creatingSession = new AtomController(this, () => createChatSession);

  readonly #renamingSession = new AtomController(this, () => renameChatSession);

  /** Fine-grained Lit context providers shared down to live area, status, rail and task sheet. */
  readonly #sessionIdProvider = new ContextProvider(this, {
    context: sessionIdContext,
    initialValue: this.#sessionId,
  });

  readonly #liveProvider = new ContextProvider(this, {
    context: chatLiveContext,
    initialValue: [],
  });

  readonly #statusProvider = new ContextProvider(this, {
    context: chatStatusContext,
    initialValue: emptyStatus,
  });

  readonly #metaProvider = new ContextProvider(this, {
    context: chatMetaContext,
    initialValue: emptyMeta,
  });

  readonly #sessionMetaProvider = new ContextProvider(this, {
    context: sessionMetaContext,
    initialValue: null,
  });

  readonly #sessionsProvider = new ContextProvider(this, {
    context: chatSessionsContext,
    initialValue: emptyChatSessions,
  });

  #sessionDetails: UpkeepSessionDetails | undefined;

  readonly #tasksProvider = new ContextProvider(this, {
    context: tasksContext,
    initialValue: null,
  });

  readonly #taskSessionsProvider = new ContextProvider(this, {
    context: taskSessionsContext,
    initialValue: emptyTaskSessions,
  });

  readonly #workersProvider = new ContextProvider(this, {
    context: workersContext,
    initialValue: [],
  });

  readonly #pairingsProvider = new ContextProvider(this, {
    context: inboxPairingsContext,
    initialValue: null,
  });

  readonly #reposProvider = new ContextProvider(this, {
    context: reposContext,
    initialValue: [],
  });

  readonly #linkerProvider = new ContextProvider(this, {
    context: linkerContext,
    initialValue: emptyLinker,
  });

  #liveAtom: ReturnType<typeof chatLive> | undefined;
  #unsubscribeLive: (() => void) | undefined;

  #prevOpenTasks: ReadonlyArray<Domain.Task> | undefined;
  #prevAllTasks: ReadonlyArray<Domain.Task> | undefined;
  #prevTaskSessions: ReadonlyArray<Api.TaskSession> | undefined;
  #prevWorkers: ReadonlyArray<Domain.WorkerAgents> | undefined;
  #prevPairings: ReadonlyArray<Api.InboxPairing> | undefined;
  #prevRepos: ReadonlyArray<Domain.TrackedRepo> | undefined;
  #linkerValue: MentionLinker = emptyLinker;

  /** Per-message expansion version counters so toggling one disclosure only re-renders that message. */
  readonly #messageVersions = new Map<string, number>();

  #bumpMessage(messageId: string) {
    this.#messageVersions.set(
      messageId,
      (this.#messageVersions.get(messageId) ?? 0) + 1,
    );
    this.requestUpdate();
  }

  get #display() {
    return this.#chatSettings.value;
  }

  /**
   * What a message's disclosures depend on in the settings, so a change
   * redraws only the messages that hold reasoning or tools.
   */
  #displayKey(message: Api.ChatMessage) {
    if (
      !message.parts.some(
        (part) => part.kind === "reasoning" || part.kind === "tool",
      )
    )
      return "";

    const { openThinking, openTools, holdSeconds, closeMs } = this.#display;

    return `${openThinking}:${openTools}:${holdSeconds}:${closeMs}`;
  }

  #messageVersion(messageId: string) {
    return this.#messageVersions.get(messageId) ?? 0;
  }

  /** Unsent draft text, kept in localStorage across reloads and page visits. */
  #draft = localStorage.getItem(draftKey) ?? "";

  /** Staged file attachments in the composer card. */
  #stagedFiles: ReadonlyArray<DraftFile> = [];

  get #files(): ReadonlyArray<DraftFile> {
    return this.#stagedFiles;
  }

  /** Every change is saved so a reload restores the staged files. */
  set #files(files: ReadonlyArray<DraftFile>) {
    this.#stagedFiles = files;
    this.#filesTouched = true;
    void saveDraftFiles(files);
  }

  #filesTouched = false;

  #restoreFiles() {
    void loadDraftFiles().then((saved) => {
      if (this.#filesTouched || saved.length === 0) return;

      this.#stagedFiles = saved;
      this.requestUpdate();
    });
  }

  /** Attachment validation error shown inline inside the composer card. */
  #attachError: string | null = null;

  /** Drag counter for reliable drag-and-drop highlight on nested elements. */
  #dragDepth = 0;

  /** Delivery mode used while the agent is working. */
  #delivery: Api.ChatDelivery = "steer";

  /** Timestamp when Stop was last pressed, for the 500ms post-stop guard. */
  #stoppedAt = 0;

  /** Prompt history browsing index (-1 = not browsing, 0 = newest sent message). */
  #historyIndex = -1;

  /** Draft saved before pressing ArrowUp into prompt history. */
  #savedBeforeHistory = "";

  /** Desktop rail collapsed state, remembered in localStorage. */
  #railCollapsed = localStorage.getItem(railKey) === "1";

  /** Tracks whether the viewport shows the inline right rail (>= 68rem) or the side drawer. */
  readonly #wideQuery = window.matchMedia("(min-width: 68rem)");

  #isWide = this.#wideQuery.matches;

  /**
   * Whether the shown rail is tall enough to dock the current session under
   * its blocks, measured live on the rail column (zero while it's hidden).
   */
  #railRoom = false;

  /**
   * Whether the shown rail is wide enough to lay its sections out side by
   * side, so the session joins them as a section rather than docking.
   */
  #railGrid = false;

  /**
   * How many session action buttons the header has room for. Its area takes
   * only the width the title leaves, never sizing itself to them, so this
   * settles in one pass.
   */
  #actionSlots = Number.POSITIVE_INFINITY;

  /** One action button's width, measured off a shown one (all are icons). */
  #actionWidth = 36;

  readonly #actionsSize = new ResizeObserver((entries) => {
    const area = entries.at(-1)?.target;

    if (!(area instanceof HTMLElement)) return;

    const button = area.firstElementChild?.getBoundingClientRect().width ?? 0;

    if (button > 0) this.#actionWidth = button;

    const gap = Number.parseFloat(getComputedStyle(area).columnGap) || 0;

    const slots = Math.max(
      1,
      Math.floor((area.clientWidth + gap) / (this.#actionWidth + gap)),
    );

    if (slots !== this.#actionSlots) {
      this.#actionSlots = slots;
      this.requestUpdate();
    }
  });

  #actionsArea: Element | undefined;

  readonly #bindSessionActions = (element: Element | undefined) => {
    if (element === this.#actionsArea) return;

    this.#actionsSize.disconnect();
    this.#actionsArea = element;

    if (element !== undefined) this.#actionsSize.observe(element);
  };

  readonly #railSize = new ResizeObserver((entries) => {
    const box = entries.at(-1)?.contentRect;

    const parsed = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );

    const rem = Number.isFinite(parsed) ? parsed : 16;
    const room = (box?.height ?? 0) >= railRoomRem * rem;
    const grid = (box?.width ?? 0) >= railGridRem * rem;

    if (room !== this.#railRoom || grid !== this.#railGrid) {
      this.#railRoom = room;
      this.#railGrid = grid;
      this.requestUpdate();
    }
  });

  #railColumn: Element | undefined;

  readonly #bindRailColumn = (element: Element | undefined) => {
    if (element === this.#railColumn) return;

    this.#railSize.disconnect();
    this.#railColumn = element;

    if (element !== undefined) this.#railSize.observe(element);
  };

  /**
   * The session block shows in the rail: wide, rail open, a session, and
   * either a section of the rail's grid or room to dock under its sections.
   */
  get #sessionInRail() {
    return (
      this.#isWide &&
      !this.#railCollapsed &&
      (this.#railGrid || this.#railRoom) &&
      this.#meta.value.session !== null
    );
  }

  /** Pending user message while waiting for server confirmation. */
  #pending: PendingMessage | null = null;

  /** Stick-to-bottom state machine: detaches only on user-initiated upward scroll. */
  #pinned = true;

  #lastScrollTop = 0;

  #lastScrollHeight = 0;

  /** True briefly after an upward wheel/touch/keyboard scroll gesture on `.log`. */
  #userScrollIntent = false;

  /** True while dragging or clicking `.log`'s scrollbar track or thumb. */
  #scrollbarDragging = false;

  #intentResetFrame: number | undefined;

  /** Shared hold-and-close timer for all collapsible work blocks across live and settled turns. */
  readonly #workHold = new WorkHoldController((messageIds) => {
    for (const id of messageIds) {
      this.#messageVersions.set(id, (this.#messageVersions.get(id) ?? 0) + 1);
    }

    if (messageIds.size > 0) this.requestUpdate();
  });

  readonly #chatSettings = new AtomController(this, () => chatSettings);

  readonly #settingsProvider = new ContextProvider(this, {
    context: chatSettingsContext,
    initialValue: Domain.defaultChatSettings,
  });

  readonly #expandedUser = new Set<string>();

  /** Currently displayed task ID in the task sheet. */
  #openTask = "";

  /** Currently displayed Inbox thread in the thread sheet. */
  #openThread: {
    readonly threadId: string;
    readonly pairingId: string;
    readonly machine: string | null;
  } | null = null;

  #threadHeading = "Inbox thread";

  #threadExternalUrl: string | null = null;

  /** Image currently shown in the full-size lightbox dialog. */
  #lightbox: { readonly src: string; readonly name: string } | null = null;

  #log: HTMLElement | undefined;

  #observed: Element | undefined;

  #textarea: HTMLTextAreaElement | undefined;

  #fileInput: HTMLInputElement | undefined;

  #taskSheet: GwSheet | undefined;

  #threadSheet: GwSheet | undefined;

  #issuesSheet: GwSheet | undefined;

  #issuesPanel: UpkeepIssues | undefined;

  #catchUpSheet: GwSheet | undefined;

  #settingsDialog: UpkeepChatSettings | undefined;

  #railDrawer: GwSheet | undefined;

  #modelPopover: GwPopover | undefined;

  #modelList: GwOptionList | undefined;

  #sessionsPopover: GwPopover | undefined;

  #sessionsList: GwOptionList | undefined;

  #newSessionPopover: GwPopover | undefined;

  #renamePopover: GwPopover | undefined;

  #lightboxDialog: GwDialog | undefined;

  #stopFilling: (() => void) | undefined;

  #pinFrame: number | undefined;

  readonly #resized = new ResizeObserver(() => this.#onLayoutResize());

  #syncLiveSubscription() {
    const atom = chatLive(this.#targetKey());

    if (atom === this.#liveAtom) return;

    this.#unsubscribeLive?.();
    this.#liveAtom = atom;
    this.#liveProvider.setValue(registry.get(atom));
    this.#unsubscribeLive = registry.subscribe(atom, (parts) => {
      this.#liveProvider.setValue(parts);

      if (this.#pinned) this.#keepPinned();
    });
  }

  #syncContexts() {
    followChatSettings();

    const display = this.#chatSettings.value;

    if (this.#settingsProvider.value !== display)
      this.#settingsProvider.setValue(display);

    this.#workHold.configure(display.holdSeconds, display.closeMs);
    this.style.setProperty("--work-close-ms", `${display.closeMs}ms`);

    if (this.#sessionIdProvider.value !== this.#sessionId)
      this.#sessionIdProvider.setValue(this.#sessionId);

    const statusSlice = this.#statusSlice.value;

    if (this.#statusProvider.value !== statusSlice)
      this.#statusProvider.setValue(statusSlice);

    const metaSlice = this.#meta.value;

    if (this.#metaProvider.value !== metaSlice)
      this.#metaProvider.setValue(metaSlice);

    if (this.#sessionMetaProvider.value !== metaSlice.session)
      this.#sessionMetaProvider.setValue(metaSlice.session);

    const sessionsSlice = AsyncResult.isSuccess(this.#allSessions.value)
      ? this.#allSessions.value.value
      : emptyChatSessions;

    if (this.#sessionsProvider.value !== sessionsSlice)
      this.#sessionsProvider.setValue(sessionsSlice);

    const open = AsyncResult.isSuccess(this.#openTasks.value)
      ? this.#openTasks.value.value
      : emptyTasks.open;

    const all = AsyncResult.isSuccess(this.#allTasks.value)
      ? this.#allTasks.value.value
      : emptyTasks.all;

    // Stays null, so the rail shows its task skeleton, until both lists first
    // answer
    const tasksAnswered =
      !AsyncResult.isInitial(this.#openTasks.value) &&
      !AsyncResult.isInitial(this.#allTasks.value);

    if (
      tasksAnswered &&
      (open !== this.#prevOpenTasks || all !== this.#prevAllTasks)
    ) {
      this.#prevOpenTasks = open;
      this.#prevAllTasks = all;
      this.#tasksProvider.setValue({ open, all });
    }

    const sessionsList = AsyncResult.isSuccess(this.#taskSessions.value)
      ? this.#taskSessions.value.value
      : undefined;

    if (sessionsList !== undefined && sessionsList !== this.#prevTaskSessions) {
      this.#prevTaskSessions = sessionsList;
      this.#taskSessionsProvider.setValue(
        new Map(sessionsList.map((each) => [each.id, each])),
      );
    }

    const workersList = AsyncResult.isSuccess(this.#workers.value)
      ? this.#workers.value.value
      : undefined;

    if (workersList !== undefined && workersList !== this.#prevWorkers) {
      this.#prevWorkers = workersList;
      this.#workersProvider.setValue(workersList);
    }

    // A failed first read shows no Inbox rather than a skeleton that never ends
    const pairingsList = AsyncResult.isSuccess(this.#pairings.value)
      ? this.#pairings.value.value
      : AsyncResult.isFailure(this.#pairings.value)
        ? noPairings
        : undefined;

    if (pairingsList !== undefined && pairingsList !== this.#prevPairings) {
      this.#prevPairings = pairingsList;
      this.#pairingsProvider.setValue(pairingsList);
    }

    const reposList = AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : undefined;

    if (reposList !== undefined && reposList !== this.#prevRepos) {
      this.#prevRepos = reposList;
      this.#reposProvider.setValue(reposList);
    }

    const pairings = this.#pairingsProvider.value ?? [];
    const hasPairing = pairings.some((each) => each.state !== "revoked");
    const inbox = inboxFor(this.#workersProvider.value, null, pairings);

    const taskIdsKey = all.map((item) => item.id).join(",");
    const nextLinkerKey = `${hasPairing ? "1" : "0"}|${inbox ?? ""}|${taskIdsKey}`;

    if (this.#linkerValue.key !== nextLinkerKey) {
      const known = new Set(all.map((item) => item.id));

      this.#linkerValue = {
        key: nextLinkerKey,
        link: (id) => {
          if (id.startsWith("msg_")) {
            if (hasPairing) return threadHref(id);

            return inbox === null
              ? undefined
              : Domain.inboxThreadUrl(inbox, id);
          }

          const taskId = id.replace(/^tasks\//, "");

          return id.startsWith("tasks/") || known.has(taskId)
            ? taskHref(taskId)
            : undefined;
        },
      };
      this.#linkerProvider.setValue(this.#linkerValue);
    }
  }

  #setDraft(text: string) {
    this.#draft = text;

    if (text === "") localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, text);
  }

  #autoSizeTextarea() {
    const el = this.#textarea;

    if (el === undefined) return;

    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 224)}px`;
  }

  readonly #onCaptureLaunched = () => {
    this.#selectSession(localStorage.getItem(sessionKey) ?? "");
  };

  readonly #onWideChange = (event: MediaQueryListEvent) => {
    this.#isWide = event.matches;

    if (this.#isWide) this.#railDrawer?.close();

    this.requestUpdate();
  };

  override connectedCallback() {
    super.connectedCallback();
    this.#isWide = this.#wideQuery.matches;
    this.#wideQuery.addEventListener("change", this.#onWideChange);
    window.addEventListener(captureLaunchedEvent, this.#onCaptureLaunched);
    this.#restoreFiles();
    this.#stopFilling = fillWindow(this);
    this.#stopLinks = hostLinkTabs();
    this.#syncLiveSubscription();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#wideQuery.removeEventListener("change", this.#onWideChange);
    window.removeEventListener(captureLaunchedEvent, this.#onCaptureLaunched);
    this.#stopFilling?.();
    this.#stopLinks?.();

    if (this.#log !== undefined) {
      this.#detachLogListeners(this.#log);
      this.#log = undefined;
    }

    this.#onWindowPointerEnd();
    this.#resized.disconnect();
    this.#workHold.clear();
    this.#observed = undefined;
    this.#railSize.disconnect();
    this.#railColumn = undefined;
    this.#unsubscribeLive?.();
    this.#unsubscribeLive = undefined;
    this.#liveAtom = undefined;

    if (this.#pinFrame !== undefined) {
      window.cancelAnimationFrame(this.#pinFrame);
      this.#pinFrame = undefined;
    }

    if (this.#intentResetFrame !== undefined) {
      window.cancelAnimationFrame(this.#intentResetFrame);
      this.#intentResetFrame = undefined;
    }
  }

  #openTaskSheet(id: string) {
    if (id === "") return;

    this.#openTask = id;
    this.requestUpdate();
    void this.updateComplete.then(() => this.#taskSheet?.show());
  }

  #openThreadSheet(target: {
    readonly threadId: string;
    readonly pairingId?: string;
    readonly machine?: string | null;
    readonly title?: string;
  }) {
    if (target.threadId === "") return;

    const pairings = AsyncResult.isSuccess(this.#pairings.value)
      ? this.#pairings.value.value
      : [];

    const workers = AsyncResult.isSuccess(this.#workers.value)
      ? this.#workers.value.value
      : [];

    const matchedPairing =
      target.pairingId !== undefined && target.pairingId !== ""
        ? pairings.find((each) => each.id === target.pairingId)
        : undefined;

    const baseWindow =
      matchedPairing?.window ??
      inboxFor(workers, target.machine ?? null, pairings);

    this.#openThread = {
      threadId: target.threadId,
      pairingId: target.pairingId ?? "",
      machine: target.machine ?? null,
    };
    this.#threadHeading =
      target.title !== undefined && target.title !== ""
        ? target.title
        : "Inbox thread";
    this.#threadExternalUrl =
      baseWindow === null
        ? null
        : Domain.inboxThreadUrl(baseWindow, target.threadId);
    this.requestUpdate();
    void this.updateComplete.then(() => this.#threadSheet?.show());
  }

  #openIssuesSheet() {
    this.#railDrawer?.close();
    this.#issuesSheet?.show();
    void this.updateComplete.then(() => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          this.#issuesPanel?.reset();
        });
      });
    });
  }

  /**
   * Open a popover holding a `gw-option-list`, then call `reset()` after the
   * popover's async toggle focus and layout settle so the active option is
   * focused, highlighted, ticked and scrolled into view.
   */
  #openListPopover(
    popover: GwPopover | undefined,
    anchor: EventTarget | null,
    getList: () => GwOptionList | undefined,
  ) {
    if (popover === undefined) return;

    popover.show(anchor instanceof Element ? anchor : undefined);
    void this.updateComplete.then(() => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          getList()?.reset();
        });
      });
    });
  }

  #markUserScrollIntent() {
    this.#userScrollIntent = true;

    if (this.#intentResetFrame !== undefined) {
      window.cancelAnimationFrame(this.#intentResetFrame);
    }

    this.#intentResetFrame = window.requestAnimationFrame(() => {
      this.#intentResetFrame = undefined;
      this.#userScrollIntent = false;
    });
  }

  readonly #onLogWheel = (event: WheelEvent) => {
    if (event.deltaY < 0) this.#markUserScrollIntent();
  };

  readonly #onLogTouchMove = () => {
    this.#markUserScrollIntent();
  };

  readonly #onWindowPointerEnd = () => {
    this.#scrollbarDragging = false;
    window.removeEventListener("pointerup", this.#onWindowPointerEnd);
    window.removeEventListener("pointercancel", this.#onWindowPointerEnd);
  };

  readonly #onLogPointerDown = (event: PointerEvent) => {
    if (event.target !== this.#log) return;

    this.#scrollbarDragging = true;
    window.addEventListener("pointerup", this.#onWindowPointerEnd);
    window.addEventListener("pointercancel", this.#onWindowPointerEnd);
  };

  readonly #onLogKeydown = (event: KeyboardEvent) => {
    if (
      event.key === "ArrowUp" ||
      event.key === "PageUp" ||
      event.key === "Home" ||
      (event.key === " " && event.shiftKey)
    ) {
      this.#markUserScrollIntent();
    }
  };

  #detachLogListeners(log: HTMLElement) {
    log.removeEventListener("wheel", this.#onLogWheel);
    log.removeEventListener("touchmove", this.#onLogTouchMove);
    log.removeEventListener("pointerdown", this.#onLogPointerDown);
    log.removeEventListener("keydown", this.#onLogKeydown);
  }

  #onLayoutResize() {
    const log = this.#log;

    if (log === undefined) return;

    if (this.#pinned) {
      this.#keepPinned();

      return;
    }

    // Content collapsed or viewport grew so we are now at the bottom (or everything fits)
    if (isAtBottom(log)) {
      this.#pinned = true;
      this.#lastScrollTop = log.scrollTop;
      this.#lastScrollHeight = log.scrollHeight;
      this.requestUpdate();
    }
  }

  #keepPinned() {
    if (
      !this.#pinned ||
      this.#log === undefined ||
      this.#pinFrame !== undefined
    )
      return;

    this.#pinFrame = window.requestAnimationFrame(() => {
      this.#pinFrame = undefined;

      const log = this.#log;

      if (!this.#pinned || log === undefined) return;

      const maxTop = Math.max(0, log.scrollHeight - log.clientHeight);

      if (Math.abs(log.scrollTop - maxTop) > 0.5) {
        log.scrollTop = maxTop;
      }

      this.#lastScrollTop = log.scrollTop;
      this.#lastScrollHeight = log.scrollHeight;
    });
  }

  readonly #onScroll = () => {
    const log = this.#log;

    if (log === undefined) return;

    const top = log.scrollTop;
    const height = log.scrollHeight;
    const atBottom = isAtBottom(log);
    const scrolledUp = top < this.#lastScrollTop - 1;
    const heightChanged = height !== this.#lastScrollHeight;

    this.#lastScrollTop = top;
    this.#lastScrollHeight = height;

    if (atBottom) {
      this.#userScrollIntent = false;

      if (!this.#pinned) {
        this.#pinned = true;
        this.requestUpdate();
      }

      return;
    }

    if (!this.#pinned) return;

    // Only detach follow mode on a genuine user upward scroll (or an explicit
    // scrollTop decrease while layout height is unchanged). Never detach when
    // content expands or collapses-then-expands before the next rAF pin runs.
    const userInitiated =
      this.#userScrollIntent || this.#scrollbarDragging || !heightChanged;

    if (scrolledUp && userInitiated) {
      this.#pinned = false;
      this.#userScrollIntent = false;

      if (this.#pinFrame !== undefined) {
        window.cancelAnimationFrame(this.#pinFrame);
        this.#pinFrame = undefined;
      }

      this.requestUpdate();
    } else {
      this.#keepPinned();
    }
  };

  readonly #bindLog = (element: Element | undefined) => {
    const next = element instanceof HTMLElement ? element : undefined;

    if (next === this.#log) return;

    if (this.#log !== undefined) {
      this.#resized.unobserve(this.#log);
      this.#detachLogListeners(this.#log);
    }

    this.#log = next;

    if (next !== undefined) {
      next.addEventListener("wheel", this.#onLogWheel, { passive: true });
      next.addEventListener("touchmove", this.#onLogTouchMove, {
        passive: true,
      });
      next.addEventListener("pointerdown", this.#onLogPointerDown, {
        passive: true,
      });
      next.addEventListener("keydown", this.#onLogKeydown, { passive: true });
      this.#resized.observe(next);
      this.#lastScrollTop = next.scrollTop;
      this.#lastScrollHeight = next.scrollHeight;

      if (this.#pinned) this.#keepPinned();
    }
  };

  readonly #bindMessages = (element: Element | undefined) => {
    if (element === this.#observed) return;

    if (this.#observed !== undefined) this.#resized.unobserve(this.#observed);

    this.#observed = element;

    if (element !== undefined) {
      this.#resized.observe(element);

      if (this.#pinned) this.#keepPinned();
    }
  };

  #jumpToNewest() {
    this.#pinned = true;
    this.#userScrollIntent = false;
    this.#scrollbarDragging = false;

    const log = this.#log;

    if (log !== undefined) {
      const maxTop = Math.max(0, log.scrollHeight - log.clientHeight);

      log.scrollTop = maxTop;
      this.#lastScrollTop = log.scrollTop;
      this.#lastScrollHeight = log.scrollHeight;
    }

    this.#keepPinned();
    this.requestUpdate();
  }

  #toggleRailOrDrawer() {
    if (this.#isWide) {
      this.#railCollapsed = !this.#railCollapsed;
      localStorage.setItem(railKey, this.#railCollapsed ? "1" : "0");
      this.requestUpdate();
    } else {
      this.#railDrawer?.toggle();
    }
  }

  #drawerBadgeCount() {
    const needsCount =
      (AsyncResult.isSuccess(this.#attention.value)
        ? attentionCounts(this.#attention.value.value).needsYou
        : 0) +
      (AsyncResult.isSuccess(this.#status.value)
        ? failuresWaiting(this.#status.value.value)
        : 0);

    const openTaskCount = AsyncResult.isSuccess(this.#openTasks.value)
      ? this.#openTasks.value.value.length
      : 0;

    return needsCount + openTaskCount;
  }

  #handleRailOpenTask = (event: Event) => {
    const id = eventId(event);

    if (Option.isSome(id)) {
      this.#railDrawer?.close();
      this.#openTaskSheet(id.value);
    }
  };

  #handleOpenThread = (event: Event) => {
    const detail =
      event instanceof CustomEvent
        ? decodeOpenThreadDetail(event.detail)
        : Option.none();

    if (Option.isSome(detail)) {
      this.#railDrawer?.close();
      this.#taskSheet?.close();
      this.#openThreadSheet(detail.value);
    }
  };

  #handleRailSelectSession = (event: Event) => {
    const id = eventId(event);

    if (Option.isSome(id)) {
      this.#taskSheet?.close();
      this.#railDrawer?.close();

      const fromAll = AsyncResult.isSuccess(this.#allSessions.value)
        ? this.#allSessions.value.value.sessions.find(
            (each) => each.id === id.value,
          )?.machine
        : undefined;

      const fromTasks = AsyncResult.isSuccess(this.#taskSessions.value)
        ? this.#taskSessions.value.value.find((each) => each.id === id.value)
            ?.machine
        : undefined;

      this.#selectSession(id.value, fromAll ?? fromTasks ?? "");
    }
  };

  #handleRailOpenCatchUp = () => {
    this.#railDrawer?.close();
    this.#catchUpSheet?.show();
  };

  #handleRailOpenIssues = () => {
    this.#openIssuesSheet();
  };

  #handleRailOpenSettings = () => {
    this.#railDrawer?.close();
    this.#settingsDialog?.show();
  };

  /** Intercept task and Inbox thread links inside replies to open sheets over the chat. */
  readonly #onConversationClick = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;

    const anchor = event
      .composedPath()
      .find((target) => target instanceof HTMLAnchorElement);

    if (anchor === undefined) return;

    const taskId = taskOfLink(anchor);

    if (taskId !== undefined) {
      event.preventDefault();
      this.#openTaskSheet(taskId);

      return;
    }

    const threadId = threadOfLink(anchor);

    if (threadId !== undefined) {
      event.preventDefault();
      this.#openThreadSheet({ threadId });
    }
  };

  async #addFiles(incoming: ReadonlyArray<File>) {
    if (incoming.length === 0) return;

    const errors: Array<string> = [];
    const added: Array<DraftFile> = [];

    for (const file of incoming) {
      if (file.size > maxFileBytes) {
        errors.push(
          `${file.name || "File"} is ${formatBytes(file.size)} (OpenCode accepts up to 20 MB).`,
        );
        continue;
      }

      try {
        const dataUrl = await readFileAsDataUrl(file);

        const mime =
          file.type !== ""
            ? file.type
            : (/^data:([^;,]+)/.exec(dataUrl)?.[1] ??
              "application/octet-stream");

        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name:
            file.name !== ""
              ? file.name
              : mime.startsWith("image/")
                ? `pasted-image.${mime.split("/")[1] ?? "png"}`
                : "attachment",
          mime,
          size: file.size,
          dataUrl,
        });
      } catch {
        errors.push(`Couldn't read ${file.name || "attachment"}.`);
      }
    }

    if (added.length > 0) this.#files = [...this.#files, ...added];

    this.#attachError = errors.length > 0 ? errors.join(" ") : null;
    this.requestUpdate();
  }

  readonly #onPaste = (event: ClipboardEvent) => {
    const data = event.clipboardData;

    if (data === null) return;

    const files: Array<File> = [];

    for (const item of data.items) {
      if (item.kind === "file") {
        const file = item.getAsFile();

        if (file !== null) files.push(file);
      }
    }

    if (files.length === 0 && data.files.length > 0) {
      files.push(...data.files);
    }

    if (files.length === 0) return;

    // Prevent browser default only when pasting files with no plain text
    if (data.getData("text/plain") === "") event.preventDefault();

    void this.#addFiles(files);
  };

  readonly #onDragEnter = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;

    event.preventDefault();
    this.#dragDepth += 1;
    this.requestUpdate();
  };

  readonly #onDragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;

    event.preventDefault();

    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
  };

  readonly #onDragLeave = () => {
    if (this.#dragDepth > 0) {
      this.#dragDepth -= 1;
      this.requestUpdate();
    }
  };

  readonly #onDrop = (event: DragEvent) => {
    event.preventDefault();
    this.#dragDepth = 0;
    const dropped = event.dataTransfer?.files;

    if (dropped !== undefined && dropped.length > 0) {
      void this.#addFiles([...dropped]);
    } else {
      this.requestUpdate();
    }
  };

  #selectSession(id: string, machine = "") {
    this.#sessionId = id;
    this.#sessionMachine = id === "" ? "" : machine;

    if (id === "") {
      localStorage.removeItem(sessionKey);
      localStorage.removeItem(machineKey);
    } else {
      localStorage.setItem(sessionKey, id);

      if (machine === "") localStorage.removeItem(machineKey);
      else localStorage.setItem(machineKey, machine);
    }

    this.#pending = null;
    this.#pinned = true;
    this.#userScrollIntent = false;
    this.#scrollbarDragging = false;
    this.#lastScrollTop = 0;
    this.#lastScrollHeight = 0;
    this.#workHold.clear();
    this.#historyIndex = -1;
    this.#sessionsPopover?.close();
    this.requestUpdate();
    void this.updateComplete.then(() => {
      this.#keepPinned();
      this.#textarea?.focus();
    });
  }

  #activeSessionId() {
    return (
      this.#meta.value.session?.id ??
      (this.#sessionId === "" ? undefined : this.#sessionId)
    );
  }

  #activeSessionMachine() {
    return (
      this.#meta.value.session?.machine ??
      (this.#sessionMachine === "" ? undefined : this.#sessionMachine)
    );
  }

  #stop() {
    this.#stoppedAt = Date.now();
    const session = this.#activeSessionId();
    const machine = this.#activeSessionMachine();

    registry.set(stopChat, {
      ...(session !== undefined && { session }),
      ...(machine !== undefined && { machine }),
    });
    this.requestUpdate();
  }

  #send(overrideDelivery?: Api.ChatDelivery) {
    if (Date.now() - this.#stoppedAt < stopGuardMs) return;

    const text = this.#draft.trim();
    const files = this.#files;

    if (
      (text === "" && files.length === 0) ||
      AsyncResult.isWaiting(this.#sending.value)
    )
      return;

    const current = this.#transcript.value;

    const before = AsyncResult.isSuccess(current)
      ? current.value.messages.filter((each) => each.role === "user").length
      : 0;

    const working = this.#statusSlice.value.working;

    const delivery = working ? (overrideDelivery ?? this.#delivery) : undefined;

    const targetSession = this.#activeSessionId();
    const targetMachine = this.#activeSessionMachine();
    const isPane = this.#meta.value.session?.pane !== undefined;

    this.#pending = isPane
      ? null
      : {
          text,
          files: files.map((file) => ({
            name: file.name,
            mime: file.mime,
            dataUrl: file.dataUrl,
          })),
          before,
        };

    this.#setDraft("");
    this.#files = [];
    this.#attachError = null;
    this.#historyIndex = -1;
    this.#savedBeforeHistory = "";
    this.#pinned = true;
    this.#userScrollIntent = false;
    this.#scrollbarDragging = false;

    registry.set(sendChat, {
      ...(targetSession !== undefined && { session: targetSession }),
      ...(targetMachine !== undefined && { machine: targetMachine }),
      text,
      ...(!isPane &&
        files.length > 0 && {
          files: files.map((file) => ({
            uri: file.dataUrl,
            name: file.name,
          })),
        }),
      ...(!isPane && delivery !== undefined && { delivery }),
    });

    this.requestUpdate();
    void this.updateComplete.then(() => {
      this.#autoSizeTextarea();
      this.#textarea?.focus();
    });
  }

  /** Sent user message texts, newest first, for ArrowUp/ArrowDown recall. */
  #userHistory(): ReadonlyArray<string> {
    if (!AsyncResult.isSuccess(this.#transcript.value)) return [];

    const messages = this.#transcript.value.value.messages;

    return messages
      .flatMap((each) => {
        if (each.role !== "user") return [];

        const text = plainTextOfMessage(each);

        return text.trim() === "" ? [] : [text];
      })
      .toReversed();
  }

  readonly #onKeydown = (event: KeyboardEvent) => {
    if (event.isComposing) return;

    if (event.key === "Escape" && this.#statusSlice.value.working) {
      event.preventDefault();
      this.#stop();

      return;
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      this.#send(event.altKey ? "queue" : undefined);

      return;
    }

    if (
      event.key === "ArrowUp" &&
      (this.#draft === "" || this.#historyIndex >= 0) &&
      (this.#textarea?.selectionStart ?? 0) === 0
    ) {
      const history = this.#userHistory();

      if (history.length === 0) return;

      event.preventDefault();

      if (this.#historyIndex === -1) this.#savedBeforeHistory = this.#draft;

      const next = Math.min(this.#historyIndex + 1, history.length - 1);
      const recalled = history[next];

      if (recalled !== undefined) {
        this.#historyIndex = next;
        this.#setDraft(recalled);
        this.requestUpdate();
        void this.updateComplete.then(() => this.#autoSizeTextarea());
      }

      return;
    }

    if (event.key === "ArrowDown" && this.#historyIndex >= 0) {
      const history = this.#userHistory();

      event.preventDefault();

      if (this.#historyIndex === 0) {
        this.#historyIndex = -1;
        this.#setDraft(this.#savedBeforeHistory);
      } else {
        this.#historyIndex -= 1;
        this.#setDraft(history[this.#historyIndex] ?? "");
      }

      this.requestUpdate();
      void this.updateComplete.then(() => this.#autoSizeTextarea());
    }
  };

  override willUpdate(changed: PropertyValues<this>) {
    this.#syncLiveSubscription();
    this.#syncContexts();

    // The app keeps this one element across the one-page routes, so leaving
    // a task or thread route (Back, a link) closes its sheet here
    if (changed.has("taskId")) {
      if (this.taskId !== "") {
        this.#openTask = this.taskId;
        void this.updateComplete.then(() => this.#taskSheet?.show());
      } else if (changed.get("taskId")) {
        this.#taskSheet?.close();
      }
    }

    if (changed.has("threadId")) {
      if (this.threadId !== "") {
        this.#openThreadSheet({ threadId: this.threadId });
      } else if (changed.get("threadId")) {
        this.#threadSheet?.close();
      }
    }

    if (this.#issuesSheetReq.value) {
      registry.set(issuesSheetRequest, false);
      void this.updateComplete.then(() => this.#openIssuesSheet());
    }

    if (this.#linkReq.value !== this.#linkReqSeen) {
      this.#linkReqSeen = this.#linkReq.value;
      void this.updateComplete.then(() => this.#linksSheet?.show());
    }

    if (
      this.#awaitingNewSession &&
      AsyncResult.isSuccess(this.#creatingSession.value) &&
      !AsyncResult.isWaiting(this.#creatingSession.value)
    ) {
      this.#awaitingNewSession = false;
      this.#newTitle = "";
      this.#newSessionPopover?.close();

      const created = this.#creatingSession.value.value;

      this.#selectSession(created.id, created.machine);
    }

    const result = this.#transcript.value;
    const pending = this.#pending;

    if (pending === null) return;

    if (AsyncResult.isFailure(this.#sending.value)) {
      if (this.#draft === "" && pending.text !== "")
        this.#setDraft(pending.text);

      this.#pending = null;

      return;
    }

    if (
      AsyncResult.isSuccess(result) &&
      result.value.messages.filter((each) => each.role === "user").length >
        pending.before
    )
      this.#pending = null;
  }

  override firstUpdated() {
    this.#autoSizeTextarea();
  }

  override updated() {
    if (this.#pinned) {
      this.#keepPinned();
    } else if (this.#log !== undefined && isAtBottom(this.#log)) {
      this.#pinned = true;
      this.#lastScrollTop = this.#log.scrollTop;
      this.#lastScrollHeight = this.#log.scrollHeight;
      this.requestUpdate();
    }
  }

  #copyMessage(event: Event, text: string) {
    const button = event.currentTarget;

    void navigator.clipboard.writeText(text).then(() => {
      if (button instanceof HTMLElement) {
        button.setAttribute("icon", phCheck);
        window.setTimeout(() => button.setAttribute("icon", phCopy), 1400);
      }
    });
  }

  #openLightbox(src: string, name: string) {
    this.#lightbox = { src, name };
    this.requestUpdate();
    void this.updateComplete.then(() => this.#lightboxDialog?.show());
  }

  #renderAttachments(files: ReadonlyArray<Api.ChatAttachment> | undefined) {
    if (files === undefined || files.length === 0) return nothing;

    return html`<div class="msg-attachments">
      ${files.map((file) => {
        const label = file.name ?? file.mime;

        if (file.mime.startsWith("image/") && file.dataUrl !== undefined) {
          return html`<button
            type="button"
            class="msg-thumb-btn"
            title=${`View ${label}`}
            @click=${() => this.#openLightbox(file.dataUrl ?? "", label)}
          >
            <img src=${file.dataUrl} alt=${label} loading="lazy" />
          </button>`;
        }

        return html`<span class="msg-file-chip" title=${label}
          >${icon(phFile)}<span>${label}</span></span
        >`;
      })}
    </div>`;
  }

  #renderReasoning(
    messageId: string,
    block: Extract<TurnBlock, { readonly kind: "reasoning" }>,
  ) {
    const key = `reasoning:${block.id}`;

    const state = this.#workHold.resolve(
      key,
      block.streaming,
      this.#display.openThinking,
      messageId,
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
        @click=${() => {
          this.#workHold.toggle(key, state.open, messageId);
          this.#bumpMessage(messageId);
        }}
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

  #renderToolRow(messageId: string, tool: Api.ChatToolPart) {
    const running = tool.status === "streaming" || tool.status === "running";
    const key = `tool:${tool.id}`;

    const state = this.#workHold.resolve(
      key,
      running,
      this.#display.openTools,
      messageId,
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
          if (!hasDetails) return;

          this.#workHold.toggle(key, state.open, messageId);
          this.#bumpMessage(messageId);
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

  #renderToolGroup(
    messageId: string,
    block: Extract<TurnBlock, { readonly kind: "tools" }>,
  ) {
    const active = block.tools.some(
      (tool) => tool.status === "streaming" || tool.status === "running",
    );

    const key = `group:${block.id}`;

    const state = this.#workHold.resolve(
      key,
      active,
      this.#display.openTools,
      messageId,
    );

    return html`<div class="block-work">
      <button
        type="button"
        class="work-toggle"
        aria-expanded=${String(state.open)}
        @click=${() => {
          this.#workHold.toggle(key, state.open, messageId);
          this.#bumpMessage(messageId);
        }}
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
            (tool) => this.#renderToolRow(messageId, tool),
          )}
        </div>`,
      )}
    </div>`;
  }

  #renderTurnBlocks(
    messageId: string,
    blocks: ReadonlyArray<TurnBlock>,
    linker: MentionLinker,
  ): TemplateResult {
    return html`<div class="blocks">
      ${repeat(
        blocks,
        (block) => block.id,
        (block) => {
          switch (block.kind) {
            case "text":
              return html`<div class="block-prose">
                ${written(memoLinkMentions(block.text, linker))}
              </div>`;
            case "reasoning":
              return this.#renderReasoning(messageId, block);
            case "tools":
              return this.#renderToolGroup(messageId, block);
          }
        },
      )}
    </div>`;
  }

  #renderMessage(message: Api.ChatMessage, linker: MentionLinker) {
    const copyText = plainTextOfMessage(message);

    if (message.role === "user") {
      const long = isLongUserMessage(copyText);
      const expanded = this.#expandedUser.has(message.id);

      return html`<article class="message user">
        <div class="bubble">
          ${this.#renderAttachments(message.files)}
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

                            this.#bumpMessage(message.id);
                          }}
                        >
                          ${expanded ? "Show less" : "Show more"}
                        </button>`
                      : nothing
                  }`
          }
        </div>
        <div class="msg-meta">
          ${time(message.time)}
          ${
            copyText === ""
              ? nothing
              : html`<gw-button
                  size="xs"
                  appearance="plain"
                  variant="neutral"
                  labels="hide"
                  label="Copy message"
                  icon=${phCopy}
                  @click=${(event: Event) => this.#copyMessage(event, copyText)}
                  >Copy</gw-button
                >`
          }
        </div>
      </article>`;
    }

    const blocks = memoBuildBlocks(message.parts);

    return html`<article class="message assistant">
      ${this.#renderTurnBlocks(message.id, blocks, linker)}
      <div class="msg-meta">
        ${time(message.time)}
        ${
          copyText === ""
            ? nothing
            : html`<gw-button
                size="xs"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Copy reply"
                icon=${phCopy}
                @click=${(event: Event) => this.#copyMessage(event, copyText)}
                >Copy</gw-button
              >`
        }
      </div>
    </article>`;
  }

  #renderMessages(messages: ReadonlyArray<Api.ChatMessage>) {
    const linker = this.#linkerValue;
    const session = this.#meta.value.session;

    if (session?.pane !== undefined) {
      const output = messages
        .flatMap((each) =>
          each.parts.flatMap((part) =>
            part.kind === "text" ? [part.text] : [],
          ),
        )
        .join("\n")
        .trim();

      return html`<div class="column" ${ref(this.#bindMessages)}>
        ${
          output === ""
            ? html`<p class="welcome-sub">
                No terminal output yet from ${session.agent ?? "this pane"} on
                ${capitalise(session.machine)}.
              </p>`
            : html`<pre class="pane-output">${output}</pre>`
        }
      </div>`;
    }

    const isEmpty =
      messages.length === 0 &&
      this.#pending === null &&
      !this.#statusSlice.value.working;

    if (isEmpty) {
      return html`<div class="column" ${ref(this.#bindMessages)}>
        <div class="welcome">
          <h2 class="welcome-heading">What should we work on?</h2>
          <p class="welcome-sub">
            Talk to the general agent in plain words, paste screenshots or drop
            files, or pick a prompt below.
          </p>
          <div class="starters">
            <gw-button
              size="small"
              appearance="outlined"
              variant="brand"
              icon=${phWarningCircle}
              @click=${() => this.#openIssuesSheet()}
            >
              Launch an issue…
            </gw-button>
            ${starterPrompts.map(
              (starter) =>
                html`<gw-button
                  size="small"
                  appearance="outlined"
                  variant="neutral"
                  @click=${() => {
                    this.#setDraft(starter.text);
                    this.requestUpdate();
                    void this.updateComplete.then(() => {
                      this.#autoSizeTextarea();
                      this.#textarea?.focus();
                      const end = this.#textarea?.value.length ?? 0;

                      this.#textarea?.setSelectionRange(end, end);
                    });
                  }}
                >
                  ${starter.label}
                </gw-button>`,
            )}
          </div>
        </div>
      </div>`;
    }

    return html`<div class="column messages" ${ref(this.#bindMessages)}>
      ${repeat(
        messages,
        (message) => message.id,
        (message) =>
          guard(
            [
              message,
              linker.key,
              this.#messageVersion(message.id),
              this.#displayKey(message),
            ],
            () => this.#renderMessage(message, linker),
          ),
      )}
      ${
        this.#pending === null
          ? nothing
          : html`<article class="message user pending" aria-busy="true">
              <div class="bubble">
                ${this.#renderAttachments(this.#pending.files)}
                ${
                  this.#pending.text === ""
                    ? nothing
                    : written(this.#pending.text)
                }
              </div>
              <div class="msg-meta" style="opacity: 1">Sending…</div>
            </article>`
      }
      <upkeep-chat-live></upkeep-chat-live>
    </div>`;
  }

  #activeModelLabel() {
    const active = this.#meta.value.session?.model;

    if (active === undefined) return "Model";

    const list = AsyncResult.isSuccess(this.#models.value)
      ? this.#models.value.value
      : [];

    const found = list.find(
      (m) => m.providerID === active.providerID && m.id === active.id,
    );

    const name = found?.name ?? active.id;

    return active.variant === undefined ? name : `${name} · ${active.variant}`;
  }

  #renderModelPopover() {
    const active = this.#meta.value.session?.model;

    const activeKey =
      active === undefined ? "" : `${active.providerID}/${active.id}`;

    const list = AsyncResult.isSuccess(this.#models.value)
      ? this.#models.value.value
      : [];

    const options = memoModelOptions(list);

    const currentInfo =
      active === undefined
        ? undefined
        : list.find(
            (m) => m.providerID === active.providerID && m.id === active.id,
          );

    const variants = currentInfo?.variants ?? [];

    return html`<gw-popover
      class="wide-popover"
      heading="Model"
      ${ref((element) => {
        this.#modelPopover = element instanceof GwPopover ? element : undefined;
      })}
    >
      <div class="model-picker">
        <div class="picker-list">
          <gw-option-list
            search
            label="Models"
            placeholder="Search models…"
            no-match-label="No matching models"
            .value=${activeKey}
            .options=${options}
            ${ref((element) => {
              this.#modelList =
                element instanceof GwOptionList ? element : undefined;
            })}
            @pick=${(event: Event) => {
              if (AsyncResult.isWaiting(this.#switchingModel.value)) return;

              const picked = chosen(event);

              const model = list.find(
                (entry) => `${entry.providerID}/${entry.id}` === picked,
              );

              if (model === undefined) return;

              const nextVariant =
                model.preferredVariant !== null &&
                model.variants.includes(model.preferredVariant)
                  ? model.preferredVariant
                  : active?.variant !== undefined &&
                      model.variants.includes(active.variant)
                    ? active.variant
                    : model.variants[0];

              const targetSession = this.#activeSessionId();
              const targetMachine = this.#activeSessionMachine();

              registry.set(setChatModel, {
                ...(targetSession !== undefined && {
                  session: targetSession,
                }),
                ...(targetMachine !== undefined && {
                  machine: targetMachine,
                }),
                model: {
                  providerID: model.providerID,
                  id: model.id,
                  ...(nextVariant !== undefined && { variant: nextVariant }),
                },
              });

              if (model.variants.length === 0) this.#modelPopover?.close();
            }}
          ></gw-option-list>
        </div>
        ${
          active !== undefined && variants.length > 0
            ? html`<div class="choice-section">
                <span class="choice-label">Reasoning</span>
                <gw-segmented
                  size="small"
                  label="Reasoning variant"
                  overflow
                  .options=${variants.map((variant) => ({
                    value: variant,
                    label: variant,
                  }))}
                  .value=${active.variant ?? variants[0] ?? ""}
                  @change=${(event: Event) => {
                    const target = event.currentTarget;

                    if (
                      !(target instanceof GwSegmented) ||
                      !variants.includes(target.value)
                    )
                      return;

                    const targetSession = this.#activeSessionId();
                    const targetMachine = this.#activeSessionMachine();

                    registry.set(setChatModel, {
                      ...(targetSession !== undefined && {
                        session: targetSession,
                      }),
                      ...(targetMachine !== undefined && {
                        machine: targetMachine,
                      }),
                      model: {
                        providerID: active.providerID,
                        id: active.id,
                        variant: target.value,
                      },
                    });
                    this.#modelPopover?.close();
                  }}
                ></gw-segmented>
              </div>`
            : nothing
        }
      </div>
    </gw-popover>`;
  }

  #renderComposer() {
    const meta = this.#meta.value;
    const statusState = this.#statusSlice.value;
    const unavailable = meta.unavailable !== null;
    const sending = AsyncResult.isWaiting(this.#sending.value);
    const stopping = AsyncResult.isWaiting(this.#stopping.value);
    const compacting = AsyncResult.isWaiting(this.#compacting.value);
    const hasContent = this.#draft.trim() !== "" || this.#files.length > 0;
    const hasSession = meta.session !== null;
    const showStopPrimary = statusState.working && !hasContent;

    return html`<div
      class="composer-card ${this.#dragDepth > 0 ? "dragging" : ""}"
      @dragenter=${this.#onDragEnter}
      @dragover=${this.#onDragOver}
      @dragleave=${this.#onDragLeave}
      @drop=${this.#onDrop}
    >
      ${
        this.#dragDepth > 0
          ? html`<div class="drop-banner">Drop images or files to attach</div>`
          : nothing
      }
      ${
        this.#files.length === 0
          ? nothing
          : html`<div class="draft-attachments">
              ${this.#files.map((file) =>
                file.mime.startsWith("image/")
                  ? html`<div class="draft-thumb" title=${file.name}>
                      <img src=${file.dataUrl} alt=${file.name} />
                      <gw-button
                        class="remove-attach"
                        size="xs"
                        appearance="filled"
                        variant="neutral"
                        labels="hide"
                        label=${`Remove ${file.name}`}
                        icon=${phX}
                        @click=${() => {
                          this.#files = this.#files.filter(
                            (each) => each.id !== file.id,
                          );
                          this.requestUpdate();
                        }}
                        >Remove</gw-button
                      >
                    </div>`
                  : html`<div class="draft-file" title=${file.name}>
                      ${icon(phFile)}
                      <span class="draft-file-name">${file.name}</span>
                      <span class="draft-file-size"
                        >${formatBytes(file.size)}</span
                      >
                      <gw-button
                        class="remove-attach"
                        size="xs"
                        appearance="plain"
                        variant="neutral"
                        labels="hide"
                        label=${`Remove ${file.name}`}
                        icon=${phX}
                        @click=${() => {
                          this.#files = this.#files.filter(
                            (each) => each.id !== file.id,
                          );
                          this.requestUpdate();
                        }}
                        >Remove</gw-button
                      >
                    </div>`,
              )}
            </div>`
      }
      ${
        this.#attachError === null
          ? nothing
          : html`<gw-alert class="attach-error" tone="danger">
              ${this.#attachError}
              <gw-button
                slot="actions"
                size="xs"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Dismiss error"
                icon=${phX}
                @click=${() => {
                  this.#attachError = null;
                  this.requestUpdate();
                }}
                >Dismiss</gw-button
              >
            </gw-alert>`
      }
      <textarea
        class="composer-input"
        rows="1"
        aria-label="Message the agent"
        placeholder=${
          meta.session?.pane !== undefined
            ? `Type into ${meta.session.agent ?? "pane"} on ${capitalise(meta.session.machine)}…`
            : statusState.working
              ? "Steer or queue a follow-up…"
              : "Message the agent…"
        }
        ?disabled=${unavailable}
        .value=${live(this.#draft)}
        ${ref((element) => {
          this.#textarea =
            element instanceof HTMLTextAreaElement ? element : undefined;
        })}
        @input=${(event: Event) => {
          const target = event.currentTarget;

          this.#historyIndex = -1;
          this.#setDraft(
            target instanceof HTMLTextAreaElement ? target.value : "",
          );
          this.#autoSizeTextarea();
          this.requestUpdate();
        }}
        @keydown=${this.#onKeydown}
        @paste=${this.#onPaste}
      ></textarea>
      <input
        class="hidden-file-input"
        type="file"
        multiple
        accept="image/*,application/pdf,text/*,.md,.json,.ts,.tsx,.js,.jsx,.css,.html,.yaml,.yml,.toml,.sh,.py,.rs,.go,.sql,.xml,.csv,.log"
        ${ref((element) => {
          this.#fileInput =
            element instanceof HTMLInputElement ? element : undefined;
        })}
        @change=${() => {
          const input = this.#fileInput;
          const picked = input?.files;

          if (input !== undefined && picked != null && picked.length > 0) {
            void this.#addFiles([...picked]);
            input.value = "";
          }
        }}
      />
      <div class="composer-toolbar">
        <div class="toolbar-left">
          ${
            meta.session?.pane !== undefined
              ? nothing
              : html`<gw-button
                    size="small"
                    appearance="plain"
                    variant="neutral"
                    labels="hide"
                    label="Attach files"
                    icon=${phPaperclip}
                    ?disabled=${unavailable}
                    title="Attach images, PDFs or code files (up to 20 MB)"
                    @click=${() => this.#fileInput?.click()}
                    >Attach</gw-button
                  >
                  <button
                    type="button"
                    class="model-btn"
                    ?disabled=${unavailable}
                    title="Switch model or reasoning variant"
                    @click=${(event: Event) =>
                      this.#openListPopover(
                        this.#modelPopover,
                        event.currentTarget,
                        () => this.#modelList,
                      )}
                  >
                    <span class="model-label">${this.#activeModelLabel()}</span>
                    ${icon(phCaretDown)}
                  </button>
                  ${
                    hasSession
                      ? html`<gw-button
                          size="small"
                          appearance="plain"
                          variant="neutral"
                          labels="hide"
                          label="Compact session"
                          icon=${phArrowsInLineVertical}
                          ?loading=${compacting}
                          ?disabled=${unavailable}
                          title="Summarise earlier history to free context"
                          @click=${() => {
                            const session = this.#activeSessionId();
                            const machine = this.#activeSessionMachine();

                            registry.set(compactChat, {
                              ...(session !== undefined && { session }),
                              ...(machine !== undefined && { machine }),
                            });
                          }}
                          >Compact</gw-button
                        >`
                      : nothing
                  }`
          }
        </div>
        <div class="toolbar-right">
          ${
            meta.session?.pane === undefined &&
            statusState.working &&
            hasContent
              ? html`<gw-button
                    size="xs"
                    appearance="outlined"
                    variant="neutral"
                    title="Click to switch between Steer (before next model call) and Queue (after current work). Alt+Enter always queues."
                    @click=${() => {
                      this.#delivery =
                        this.#delivery === "steer" ? "queue" : "steer";
                      this.requestUpdate();
                    }}
                  >
                    ${this.#delivery === "steer" ? "Steer" : "Queue"}
                  </gw-button>
                  <gw-button
                    size="small"
                    appearance="plain"
                    variant="danger"
                    labels="hide"
                    label="Stop agent"
                    icon=${phStop}
                    ?loading=${stopping}
                    @click=${() => this.#stop()}
                    >Stop</gw-button
                  >`
              : nothing
          }
          ${
            showStopPrimary
              ? html`<gw-button
                  size="small"
                  appearance="accent"
                  variant="danger"
                  labels="hide"
                  label="Stop agent"
                  icon=${phStop}
                  title="Stop (Esc)"
                  ?loading=${stopping}
                  @click=${() => this.#stop()}
                  >Stop</gw-button
                >`
              : html`<gw-button
                  size="small"
                  appearance="accent"
                  variant="brand"
                  labels="hide"
                  label=${
                    statusState.working
                      ? this.#delivery === "steer"
                        ? "Steer agent"
                        : "Queue message"
                      : "Send message"
                  }
                  icon=${phArrowUp}
                  title=${
                    statusState.working
                      ? `${this.#delivery === "steer" ? "Steer" : "Queue"} (Enter · Alt+Enter queues)`
                      : "Send (Enter)"
                  }
                  ?loading=${sending}
                  ?disabled=${unavailable || !hasContent}
                  @click=${() => this.#send()}
                  >Send</gw-button
                >`
          }
        </div>
      </div>
    </div>`;
  }

  /** Session actions; "Session details" only while the rail isn't showing them. */
  #sessionMenuItems(
    session: NonNullable<Api.Chat["session"]>,
    detailsInRail: boolean,
  ): ReadonlyArray<MenuItem> {
    const isPane = session.pane !== undefined;

    return [
      ...(detailsInRail
        ? []
        : [
            {
              value: "details",
              label: "Session details",
              description: "Context use, model, branch, cost and session ID",
              icon: phCpu,
            },
          ]),
      ...(isPane
        ? []
        : [
            {
              value: "rename",
              label: "Rename session",
              description: "Change this session's display title",
              icon: phPencilSimple,
            },
          ]),
      {
        value: "open",
        label: "Bring to front",
        description: "Bring this session to the front in Herdr",
        icon: phTerminalWindow,
      },
      ...(isPane || session.archived
        ? []
        : [
            {
              value: "archive",
              label: "Archive session",
              description: "Move out of the active session list",
              icon: phArchive,
              separator: true,
            },
          ]),
    ];
  }

  /**
   * The session actions as header buttons while they fit, the ones that
   * don't moving into ⋮ from the end, and no ⋮ while nothing overflows.
   */
  #renderSessionActions(
    session: NonNullable<Api.Chat["session"]>,
    detailsInRail: boolean,
  ) {
    const items = this.#sessionMenuItems(session, detailsInRail);
    const fits = this.#actionSlots;

    // ⋮ takes a slot of its own once anything overflows
    const inline = items.length <= fits ? items : items.slice(0, fits - 1);
    const overflow = items.slice(inline.length);

    return html`<div class="session-actions" ${ref(this.#bindSessionActions)}>
      ${inline.map(
        (item) =>
          html`<gw-button
            size="small"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label=${item.label}
            icon=${item.icon ?? ""}
            title=${item.description ?? item.label}
            @click=${(event: Event) =>
              this.#sessionAction(item.value, session, event.currentTarget)}
            >${item.label}</gw-button
          >`,
      )}
      ${
        overflow.length === 0
          ? nothing
          : html`<gw-menu-button
              size="small"
              appearance="plain"
              labels="hide"
              label="Session actions"
              heading="Session"
              icon=${phDotsThreeVertical}
              title="More session actions"
              .items=${overflow}
              @select=${(event: Event) =>
                this.#sessionAction(
                  chosen(event),
                  session,
                  event.currentTarget,
                )}
            ></gw-menu-button>`
      }
    </div>`;
  }

  /** Runs a session action from its header button or from ⋮. */
  #sessionAction(
    action: string,
    session: NonNullable<Api.Chat["session"]>,
    target: EventTarget | null,
  ) {
    if (action === "details") {
      this.#sessionDetails?.show();
    } else if (action === "rename") {
      this.#renameDraft = session.title;
      this.requestUpdate();

      this.#renamePopover?.show(target instanceof Element ? target : undefined);
    } else if (action === "open") {
      const machines = AsyncResult.isSuccess(this.#workers.value)
        ? liveMachines(this.#workers.value.value)
        : [];

      const worker = firstMachine(machines, hereOf(this.#here.value));

      if (worker !== undefined) {
        registry.set(openSession(`chat:${session.id}`), {
          worker,
          ...(session.pane !== undefined
            ? { pane: session.pane }
            : {
                session: session.id,
                directory: session.directory ?? "",
                title: session.title,
              }),
          machine: session.machine,
        });
      }
    } else if (action === "archive") {
      this.#archiveSession(session.id, session.machine);
    }
  }

  #archiveSession(id: string, machine?: string) {
    registry.set(archiveChatSession, {
      id,
      ...(machine !== undefined && machine !== "" && { machine }),
    });

    if (id === this.#sessionId) {
      this.#sessionId = "";
      this.#sessionMachine = "";
      localStorage.removeItem(sessionKey);
      localStorage.removeItem(machineKey);
    }
  }

  #renderSessionsPopover() {
    const meta = this.#meta.value;
    const session = meta.session;

    const activeValue =
      session !== null ? encodeSessionOption(session.machine, session.id) : "";

    const projects = meta.projects;

    const merged = AsyncResult.isSuccess(this.#allSessions.value)
      ? this.#allSessions.value.value
      : null;

    const list =
      merged !== null &&
      (merged.sessions.length > 0 || merged.machines.length > 0)
        ? merged.sessions
        : meta.sessions;

    const machines = merged?.machines ?? [];
    const loadingMachines = merged?.loadingMachines ?? [];
    const options = memoSessionTreeOptions(list, machines);

    return html`<gw-popover
      class="wide-popover"
      heading="Sessions & subagents"
      ${ref((element) => {
        this.#sessionsPopover =
          element instanceof GwPopover ? element : undefined;
      })}
    >
      <div class="picker-list">
        <gw-option-list
          search
          label="Sessions and subagents"
          placeholder="Search sessions & subagents…"
          no-match-label="No matching sessions"
          .value=${activeValue}
          .options=${options}
          ${ref((element) => {
            this.#sessionsList =
              element instanceof GwOptionList ? element : undefined;
          })}
          @pick=${(event: Event) => {
            const picked = chosen(event);

            if (picked === "" || picked.startsWith("offline:")) return;

            const { machine, id } = decodeSessionOption(picked);

            if (id !== "") this.#selectSession(id, machine);
          }}
        >
          <div slot="filters" class="session-filters">
            ${
              loadingMachines.length === 0
                ? nothing
                : html`<div class="session-loading" role="status">
                    <gw-spinner size="xs"></gw-spinner>
                    <span
                      >Loading
                      ${loadingMachines.map(capitalise).join(", ")}…</span
                    >
                  </div>`
            }
            ${
              projects.length === 0
                ? nothing
                : html`<div
                    class="project-chips"
                    aria-label="Filter by project"
                  >
                    <gw-button
                      size="xs"
                      appearance=${
                        this.#sessionProject === "" ? "accent" : "outlined"
                      }
                      variant=${
                        this.#sessionProject === "" ? "brand" : "neutral"
                      }
                      toggle
                      ?pressed=${this.#sessionProject === ""}
                      @click=${() => {
                        this.#sessionProject = "";
                        this.requestUpdate();
                      }}
                    >
                      All
                    </gw-button>
                    ${projects.slice(0, 8).map((project) => {
                      const selected = this.#sessionProject === project.id;

                      return html`<gw-button
                        size="xs"
                        appearance=${selected ? "accent" : "outlined"}
                        variant=${selected ? "brand" : "neutral"}
                        toggle
                        ?pressed=${selected}
                        title=${project.directory}
                        @click=${() => {
                          this.#sessionProject = selected ? "" : project.id;
                          this.requestUpdate();
                        }}
                      >
                        ${project.name}
                      </gw-button>`;
                    })}
                  </div>`
            }
            <gw-checkbox
              label="Include archived / former sessions"
              ?checked=${this.#showArchived}
              @change=${(event: Event) => {
                const target = event.currentTarget;

                this.#showArchived =
                  target instanceof GwCheckbox ? target.checked : false;
                this.requestUpdate();
              }}
            ></gw-checkbox>
          </div>
        </gw-option-list>
      </div>
      ${
        session !== null && session.pane === undefined && !session.archived
          ? html`<gw-button
              slot="actions"
              size="small"
              appearance="plain"
              variant="neutral"
              icon=${phArchive}
              @click=${() => {
                this.#archiveSession(session.id, session.machine);
                this.#sessionsPopover?.close();
              }}
              >Archive current</gw-button
            >`
          : nothing
      }
    </gw-popover>`;
  }

  #renderRenamePopover() {
    const session = this.#meta.value.session;

    return html`<gw-popover
      heading="Rename session"
      ${ref((element) => {
        this.#renamePopover =
          element instanceof GwPopover ? element : undefined;
      })}
    >
      <div class="new-session-form">
        <gw-input
          label="Title"
          placeholder="Coordinator"
          .value=${this.#renameDraft}
          @input=${(event: Event) => {
            const target = event.currentTarget;

            this.#renameDraft = target instanceof GwInput ? target.value : "";
            this.requestUpdate();
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === "Enter" && session !== null) {
              event.preventDefault();
              this.#submitRename(session.id, session.machine);
            }
          }}
        ></gw-input>
      </div>
      <gw-button
        slot="actions"
        size="small"
        appearance="plain"
        variant="neutral"
        value="cancel"
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        size="small"
        variant="accent"
        icon=${phCheck}
        ?loading=${AsyncResult.isWaiting(this.#renamingSession.value)}
        ?disabled=${session === null || this.#renameDraft.trim() === ""}
        @click=${() => {
          if (session !== null) this.#submitRename(session.id, session.machine);
        }}
        >Save</gw-button
      >
    </gw-popover>`;
  }

  #submitRename(id: string, machine?: string) {
    const title = this.#renameDraft.trim();

    if (title === "") return;

    registry.set(renameChatSession, {
      id,
      title,
      ...(machine !== undefined && machine !== "" && { machine }),
    });
    this.#renamePopover?.close();
  }

  #renderNewSessionPopover() {
    const projects = this.#meta.value.projects;

    const trackedRepos = AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];

    const query = this.#newProjectSearch.trim().toLowerCase();

    // Combine known OpenCode projects with tracked repos not already listed
    const knownNames = new Set(projects.map((p) => p.name.toLowerCase()));

    const candidates: ReadonlyArray<{
      readonly key: string;
      readonly label: string;
      readonly sub: string;
      readonly directory?: string;
      readonly repo?: string;
    }> = [
      ...projects.map((p) => ({
        key: `dir:${p.directory}`,
        label: p.name,
        sub: p.directory,
        directory: p.directory,
      })),
      ...trackedRepos
        .filter((r) => {
          const short = (r.repo.split("/")[1] ?? r.repo).toLowerCase();

          return !knownNames.has(short);
        })
        .map((r) => ({
          key: `repo:${r.repo}`,
          label: r.name ?? r.title ?? r.repo.split("/")[1] ?? r.repo,
          sub: r.repo,
          repo: r.repo,
        })),
    ].filter(
      (item) =>
        query === "" ||
        item.label.toLowerCase().includes(query) ||
        item.sub.toLowerCase().includes(query),
    );

    const defaultPlaceholder =
      this.#newMode === "coordinator"
        ? this.#newProjectLabel === ""
          ? "Coordinator"
          : `Coordinator · ${this.#newProjectLabel}`
        : this.#newProjectLabel === ""
          ? "Session"
          : this.#newProjectLabel;

    const known = this.#knownMachines();

    const offline = new Set(
      AsyncResult.isSuccess(this.#allSessions.value)
        ? this.#allSessions.value.value.machines.flatMap((state) =>
            state.online ? [] : [state.machine],
          )
        : [],
    );

    // The machine picked, while it's still known and online, else the first
    // known one that's online, which is the server's own
    const machine =
      [this.#newMachine, ...known].find(
        (each) => known.includes(each) && !offline.has(each),
      ) ??
      known[0] ??
      "";

    const order = this.#newOrder ?? (machine === "" ? [] : [machine]);
    const coordinator = this.#newMode === "coordinator";

    const start = () => {
      this.#awaitingNewSession = true;
      registry.set(createChatSession, {
        agent: coordinator ? "coordinator" : "build",
        ...(machine !== "" && { machine }),
        ...(coordinator && order.length > 0 && { machines: order }),
        ...(this.#newTitle.trim() !== "" && { title: this.#newTitle.trim() }),
        ...(this.#newProjectDir !== "" && { directory: this.#newProjectDir }),
        ...(this.#newRepo !== "" && { repo: this.#newRepo }),
      });
    };

    return html`<gw-popover
      class="wide-popover"
      heading="New session"
      ${ref((element) => {
        this.#newSessionPopover =
          element instanceof GwPopover ? element : undefined;
      })}
    >
      <div class="new-session-form">
        <gw-segmented
          label="Session kind"
          .options=${[
            { value: "project", label: "Project session" },
            { value: "coordinator", label: "Coordinator" },
          ]}
          .value=${this.#newMode}
          @change=${(event: Event) => {
            const target = event.currentTarget;

            if (
              target instanceof GwSegmented &&
              (target.value === "project" || target.value === "coordinator")
            ) {
              this.#newMode = target.value;
              this.requestUpdate();
            }
          }}
        ></gw-segmented>

        ${
          this.#newMode === "project"
            ? html`<gw-input
                  label="Project or repository"
                  placeholder="Filter projects…"
                  .value=${this.#newProjectSearch}
                  @input=${(event: Event) => {
                    const target = event.currentTarget;

                    this.#newProjectSearch =
                      target instanceof GwInput ? target.value : "";
                    this.requestUpdate();
                  }}
                ></gw-input>
                <ul class="project-pick-list">
                  ${candidates.map((item) => {
                    const selected =
                      (item.directory !== undefined &&
                        item.directory === this.#newProjectDir) ||
                      (item.repo !== undefined && item.repo === this.#newRepo);

                    return html`<li>
                      <button
                        type="button"
                        class="project-pick-btn ${selected ? "selected" : ""}"
                        @click=${() => {
                          this.#newProjectDir = item.directory ?? "";
                          this.#newRepo = item.repo ?? "";
                          this.#newProjectLabel = item.label;
                          this.requestUpdate();
                        }}
                      >
                        <span>${icon(phFolder)} ${item.label}</span>
                        <span class="sub">${item.sub}</span>
                      </button>
                    </li>`;
                  })}
                </ul>`
            : nothing
        }
        ${this.#renderNewSessionMachines(known, offline, machine, order)}

        <gw-input
          label="Title (optional)"
          placeholder=${defaultPlaceholder}
          .value=${this.#newTitle}
          @input=${(event: Event) => {
            const target = event.currentTarget;

            this.#newTitle = target instanceof GwInput ? target.value : "";
            this.requestUpdate();
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === "Enter") {
              event.preventDefault();
              start();
            }
          }}
        ></gw-input>
      </div>
      <gw-button
        slot="actions"
        size="small"
        appearance="plain"
        variant="neutral"
        value="cancel"
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        size="small"
        variant="accent"
        icon=${phPlus}
        ?loading=${AsyncResult.isWaiting(this.#creatingSession.value)}
        @click=${start}
        >Start session</gw-button
      >
    </gw-popover>`;
  }

  /**
   * Where a new session runs, and for a coordinator, the machines its workers
   * start on in order. Offline machines show but can't be picked to run it;
   * they can still be in the order, which skips them while they're down.
   * Nothing shows with one machine, as there's nothing to choose.
   */
  #renderNewSessionMachines(
    known: ReadonlyArray<string>,
    offline: ReadonlySet<string>,
    machine: string,
    order: ReadonlyArray<string>,
  ) {
    if (known.length < 2) return nothing;

    const setOrder = (next: ReadonlyArray<string>) => {
      this.#newOrder = next;
      this.requestUpdate();
    };

    const rest = known.filter((each) => !order.includes(each));

    return html`<div class="choice-section">
        <span class="choice-label">Runs on</span>
        <gw-segmented
          label="Runs on"
          .options=${known.map((each) => ({
            value: each,
            label: capitalise(each),
            disabled: offline.has(each),
          }))}
          .value=${machine}
          @change=${(event: Event) => {
            const target = event.currentTarget;

            if (target instanceof GwSegmented && known.includes(target.value)) {
              this.#newMachine = target.value;
              this.requestUpdate();
            }
          }}
        ></gw-segmented>
      </div>
      ${
        this.#newMode === "coordinator"
          ? html`<div class="choice-section">
              <span class="choice-label">Workers start on</span>
              <span class="choice-hint"
                >Each new worker starts on the first of these that's
                online.</span
              >
              <gw-sortable
                label="Workers start on"
                .items=${order.map((each) => ({
                  value: each,
                  label: capitalise(each),
                  ...(offline.has(each) && { description: "Offline now" }),
                }))}
                @change=${(event: Event) => {
                  const target = event.currentTarget;

                  if (target instanceof GwSortable)
                    setOrder(target.items.map((item) => item.value));
                }}
              >
                ${order.map(
                  (each) =>
                    html`<gw-button
                      slot="end-${each}"
                      size="small"
                      appearance="plain"
                      variant="neutral"
                      labels="hide"
                      label="Remove ${capitalise(each)}"
                      icon=${phX}
                      ?disabled=${order.length === 1}
                      @click=${() =>
                        setOrder(order.filter((other) => other !== each))}
                      >Remove ${capitalise(each)}</gw-button
                    >`,
                )}
              </gw-sortable>
              ${
                rest.length > 0
                  ? html`<div class="machine-add">
                      ${rest.map(
                        (each) =>
                          html`<gw-button
                            size="small"
                            appearance="outlined"
                            variant="neutral"
                            icon=${phPlus}
                            label="Add ${capitalise(each)}"
                            @click=${() => setOrder([...order, each])}
                            >${capitalise(each)}</gw-button
                          >`,
                      )}
                    </div>`
                  : nothing
              }
            </div>`
          : nothing
      }`;
  }

  /**
   * What the header shows for a session whose chat hasn't arrived yet: its
   * entry in the session list when the list has it, so the title stays put
   * while only the transcript loads.
   */
  #listedSession() {
    if (this.#sessionId === "") return undefined;

    const listed = this.#allSessions.value;

    return AsyncResult.isSuccess(listed)
      ? listed.value.sessions.find(
          (each) =>
            each.id === this.#sessionId &&
            (this.#sessionMachine === "" ||
              each.machine === this.#sessionMachine),
        )
      : undefined;
  }

  override render() {
    // The frame always draws; only the parts whose data is still on its way
    // show a skeleton shaped like them
    const transcript = this.#transcript.value;

    const loading = AsyncResult.isInitial(transcript);

    const session = this.#meta.value.session;
    const sessionInRail = this.#sessionInRail;

    const listed =
      loading && session === null ? this.#listedSession() : undefined;

    const sendFailed = this.#sending.value;
    const drawerCount = this.#drawerBadgeCount();

    const drawerLabel = this.#isWide
      ? this.#railCollapsed
        ? "Show side panel"
        : "Hide side panel"
      : drawerCount > 0
        ? `Open side panel (${drawerCount})`
        : "Open side panel";

    return html`<div
        class="shell ${this.#railCollapsed ? "" : "rail-open"}"
        @open-task=${this.#handleRailOpenTask}
        @open-thread=${this.#handleOpenThread}
        @select-session=${this.#handleRailSelectSession}
        @open-catch-up=${this.#handleRailOpenCatchUp}
        @open-issues=${this.#handleRailOpenIssues}
        @open-settings=${this.#handleRailOpenSettings}
      >
        <section class="conversation" @click=${this.#onConversationClick}>
          <header class="chat-bar">
            <div class="chat-title">
              <button
                type="button"
                class="session-switcher"
                title="Switch session or subagent, or browse project history"
                @click=${(event: Event) =>
                  this.#openListPopover(
                    this.#sessionsPopover,
                    event.currentTarget,
                    () => this.#sessionsList,
                  )}
              >
                ${
                  loading && session === null && listed === undefined
                    ? html`<gw-skeleton-text
                        class="session-switcher-title"
                      ></gw-skeleton-text>`
                    : html`<span class="session-switcher-title"
                        >${
                          session?.title ?? listed?.title ?? "Coordinator"
                        }</span
                      >`
                }
                ${
                  (session ?? listed) != null
                    ? html`<gw-chip
                        class="session-machine-chip"
                        size="xs"
                        tone="neutral"
                        >${capitalise((session ?? listed)?.machine ?? "")}</gw-chip
                      >`
                    : nothing
                }
                ${
                  (session ?? listed)?.project != null
                    ? html`<gw-chip
                        class="session-project-chip"
                        size="xs"
                        tone="neutral"
                        >${(session ?? listed)?.project}</gw-chip
                      >`
                    : nothing
                }
                ${
                  session?.archived === true
                    ? html`<gw-badge size="small" tone="warning"
                        >Archived</gw-badge
                      >`
                    : nothing
                }
                ${icon(phCaretDown)}
              </button>
              ${(() => {
                // The context chip's shape holds its place while the
                // session's details are on their way
                if (session === null)
                  return loading
                    ? html`<span class="session-meta-trigger" aria-busy="true"
                        ><gw-chip
                          class="session-context-chip"
                          size="xs"
                          loading
                        ></gw-chip
                      ></span>`
                    : nothing;

                const pct = formatContextPercent(session.context);

                const modelLabel = formatModelLabel(
                  session.modelName,
                  session.model,
                );

                return html`<button
                  type="button"
                  class="session-meta-trigger"
                  aria-label="Session details"
                  title="Context usage and session details"
                  @click=${() => this.#sessionDetails?.show()}
                >
                  ${
                    session.state === "blocked"
                      ? html`<gw-badge size="small" tone="danger"
                          >Blocked</gw-badge
                        >`
                      : nothing
                  }
                  <gw-chip
                    class="session-context-chip"
                    size="xs"
                    tone=${contextTone(session.context)}
                    icon=${pct === null ? "" : phGauge}
                    title=${pct === null ? "" : "Context used"}
                    aria-label=${pct === null ? "Details" : `Context used ${pct}`}
                    >${pct ?? "Details"}</gw-chip
                  >
                  ${
                    modelLabel === null
                      ? nothing
                      : html`<span class="session-meta-model"
                          >${modelLabel}</span
                        >`
                  }
                </button>`;
              })()}
            </div>
            ${
              session === null
                ? loading
                  ? html`<gw-button
                      class="session-actions"
                      size="small"
                      appearance="plain"
                      variant="neutral"
                      labels="hide"
                      label="Session actions"
                      icon=${phDotsThreeVertical}
                      disabled
                      >Session actions</gw-button
                    >`
                  : nothing
                : this.#renderSessionActions(session, sessionInRail)
            }
            <div class="bar-actions">
              ${
                this.#linkCount.value === 0
                  ? nothing
                  : html`<gw-button
                      size="small"
                      appearance="plain"
                      variant="neutral"
                      labels="auto"
                      labels-below="44rem"
                      label="Links"
                      icon=${phBrowsers}
                      title="Links opened inside Upkeep"
                      @click=${() => this.#linksSheet?.show()}
                      >Links (${this.#linkCount.value})</gw-button
                    >`
              }
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                labels="auto"
                labels-below="44rem"
                label="Issues"
                icon=${phWarningCircle}
                title="Pick an open issue across tracked repositories for the general agent"
                @click=${() => this.#openIssuesSheet()}
                >Issues</gw-button
              >
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                labels="auto"
                labels-below="44rem"
                label="New session"
                icon=${phPlus}
                title="Start a new project or coordinator session"
                @click=${(event: Event) => {
                  this.#newTitle = "";
                  this.#newProjectSearch = "";
                  this.#newMachine = "";
                  this.#newOrder = null;
                  this.requestUpdate();
                  this.#newSessionPopover?.show(
                    event.currentTarget instanceof Element
                      ? event.currentTarget
                      : undefined,
                  );
                }}
                >New</gw-button
              >
              <gw-button
                class="rail-toggle"
                size="small"
                appearance="plain"
                variant="neutral"
                labels=${this.#isWide ? "hide" : "auto"}
                labels-below="44rem"
                label=${drawerLabel}
                icon=${phSidebar}
                title=${drawerLabel}
                @click=${() => this.#toggleRailOrDrawer()}
                >${
                  this.#isWide
                    ? "Panel"
                    : drawerCount > 0
                      ? `Panel (${drawerCount})`
                      : "Panel"
                }</gw-button
              >
            </div>
          </header>

          ${
            AsyncResult.isSuccess(transcript) &&
            transcript.value.unavailable !== null
              ? html`<div class="unavailable-wrap">
                  <gw-alert tone="warning"
                    >${transcript.value.unavailable}. The chat comes back by
                    itself once it's running.</gw-alert
                  >
                </div>`
              : nothing
          }

          <div class="log-frame">
            <div class="log" ${ref(this.#bindLog)} @scroll=${this.#onScroll}>
              ${view(
                transcript,
                ({ messages }) => this.#renderMessages(messages),
                transcriptSkeleton,
              )}
            </div>
          </div>

          <div class="dock">
            <div class="column">
              ${
                this.#pinned
                  ? nothing
                  : html`<gw-button
                      class="jump-pill"
                      size="small"
                      appearance="outlined"
                      variant="neutral"
                      icon=${phArrowDown}
                      @click=${() => this.#jumpToNewest()}
                      >Jump to latest</gw-button
                    >`
              }
              ${
                AsyncResult.isFailure(sendFailed)
                  ? view(sendFailed, () => html``, html``)
                  : nothing
              }
              <upkeep-chat-status></upkeep-chat-status>
              ${this.#renderComposer()}
            </div>
          </div>
        </section>

        <aside
          class="rail-column"
          aria-label="Upkeep, tasks and Inbox"
          ${ref(this.#bindRailColumn)}
        >
          ${
            this.#isWide && !this.#railCollapsed
              ? html`<div class="rail-scroll">
                    <upkeep-rail
                      >${
                        sessionInRail && this.#railGrid
                          ? html`<upkeep-session-summary
                              slot="session"
                              @open-session-details=${() =>
                                this.#sessionDetails?.show()}
                            ></upkeep-session-summary>`
                          : nothing
                      }</upkeep-rail
                    >
                  </div>
                  ${
                    sessionInRail && !this.#railGrid
                      ? html`<upkeep-session-summary
                          class="rail-session"
                          @open-session-details=${() =>
                            this.#sessionDetails?.show()}
                        ></upkeep-session-summary>`
                      : nothing
                  }`
              : nothing
          }
        </aside>
      </div>

      ${this.#renderSessionsPopover()} ${this.#renderRenamePopover()}
      ${this.#renderNewSessionPopover()} ${this.#renderModelPopover()}

      <gw-sheet
        class="rail-drawer"
        heading="Overview"
        side="end"
        live
        ${ref((element) => {
          this.#railDrawer = element instanceof GwSheet ? element : undefined;
        })}
        @open-task=${this.#handleRailOpenTask}
        @open-thread=${this.#handleOpenThread}
        @select-session=${this.#handleRailSelectSession}
        @open-catch-up=${this.#handleRailOpenCatchUp}
        @open-issues=${this.#handleRailOpenIssues}
        @open-settings=${this.#handleRailOpenSettings}
      >
        ${this.#isWide ? nothing : html`<upkeep-rail></upkeep-rail>`}
      </gw-sheet>

      <gw-sheet
        class="task"
        heading="Task"
        wide-side="end"
        live
        ${ref((element) => {
          this.#taskSheet = element instanceof GwSheet ? element : undefined;
        })}
        @select-session=${this.#handleRailSelectSession}
        @open-thread=${this.#handleOpenThread}
        @close=${() => {
          const wasRouteTask = this.taskId !== "";

          this.#openTask = "";
          this.requestUpdate();

          if (wasRouteTask) navigate(chatHref);
        }}
        @deleted=${() => {
          this.#taskSheet?.close();
        }}
      >
        ${
          this.#openTask === ""
            ? nothing
            : html`<upkeep-task .taskId=${this.#openTask}></upkeep-task>`
        }
      </gw-sheet>

      <gw-sheet
        class="thread"
        heading=${this.#threadHeading}
        wide-side="end"
        live
        ${ref((element) => {
          this.#threadSheet = element instanceof GwSheet ? element : undefined;
        })}
        @thread-loaded=${(event: Event) => {
          const detail =
            event instanceof CustomEvent
              ? decodeThreadLoadedDetail(event.detail)
              : Option.none();

          if (Option.isSome(detail)) {
            this.#threadHeading = detail.value.title;
            this.#threadExternalUrl = detail.value.externalUrl;
            this.requestUpdate();
          }
        }}
        @close=${() => {
          const wasRouteThread = this.threadId !== "";

          this.#openThread = null;
          this.#threadHeading = "Inbox thread";
          this.#threadExternalUrl = null;
          this.requestUpdate();

          if (wasRouteThread) navigate(chatHref);
        }}
      >
        ${
          this.#threadExternalUrl === null
            ? nothing
            : html`<gw-button
                slot="actions"
                size="small"
                variant="neutral"
                appearance="outlined"
                icon=${phArrowSquareOut}
                href=${this.#threadExternalUrl}
                target="_blank"
                rel="noopener noreferrer"
                >Open in Plannotator</gw-button
              >`
        }
        ${
          this.#openThread === null
            ? nothing
            : html`<upkeep-inbox-thread
                .threadId=${this.#openThread.threadId}
                .pairingId=${this.#openThread.pairingId}
                .machine=${this.#openThread.machine}
              ></upkeep-inbox-thread>`
        }
      </gw-sheet>

      <gw-sheet
        class="links"
        heading="Links"
        wide-side="end"
        live
        ${ref((element) => {
          this.#linksSheet = element instanceof GwSheet ? element : undefined;
        })}
      >
        <upkeep-link-tabs></upkeep-link-tabs>
      </gw-sheet>

      <upkeep-session-details
        ${ref((element) => {
          this.#sessionDetails =
            element instanceof UpkeepSessionDetails ? element : undefined;
        })}
        @select-session=${this.#handleRailSelectSession}
        @open-task=${this.#handleRailOpenTask}
      ></upkeep-session-details>

      <gw-sheet
        class="issues"
        heading="Issues"
        wide-side="end"
        live
        ${ref((element) => {
          this.#issuesSheet = element instanceof GwSheet ? element : undefined;
        })}
        @open-task=${(event: Event) => {
          const id = eventId(event);

          if (Option.isSome(id)) {
            this.#issuesSheet?.close();
            this.#openTaskSheet(id.value);
          }
        }}
        @issue-launched=${(event: Event) => {
          const detail =
            event instanceof CustomEvent
              ? decodeIssueLaunchedDetail(event.detail)
              : Option.none();

          this.#issuesSheet?.close();
          this.#selectSession(
            Option.isSome(detail) ? (detail.value.sessionId ?? "") : "",
          );
        }}
      >
        <upkeep-issues
          ${ref((element) => {
            this.#issuesPanel =
              element instanceof UpkeepIssues ? element : undefined;
          })}
        ></upkeep-issues>
      </gw-sheet>

      <gw-sheet
        class="catch-up"
        heading="Catch up"
        wide-side="end"
        live
        ${ref((element) => {
          this.#catchUpSheet = element instanceof GwSheet ? element : undefined;
        })}
      >
        <upkeep-catch-up></upkeep-catch-up>
      </gw-sheet>

      <upkeep-chat-settings
        ${ref((element) => {
          this.#settingsDialog =
            element instanceof UpkeepChatSettings ? element : undefined;
        })}
      ></upkeep-chat-settings>

      <gw-dialog
        class="lightbox"
        heading=${this.#lightbox?.name ?? "Image"}
        ${ref((element) => {
          this.#lightboxDialog =
            element instanceof GwDialog ? element : undefined;
        })}
        @close=${() => {
          this.#lightbox = null;
          this.requestUpdate();
        }}
      >
        ${
          this.#lightbox === null
            ? nothing
            : html`<img
                class="lightbox-img"
                src=${this.#lightbox.src}
                alt=${this.#lightbox.name}
              />`
        }
      </gw-dialog>`;
  }
}

customElements.define("upkeep-chat", UpkeepChat);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-chat": UpkeepChat;
    "upkeep-chat-live": UpkeepChatLive;
    "upkeep-chat-status": UpkeepChatStatus;
  }
}
