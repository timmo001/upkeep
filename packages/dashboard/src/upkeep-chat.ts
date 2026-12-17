/**
 * `upkeep-chat`: Upkeep's one-page dashboard at `/`. Centres the chat with
 * the general agent in a 46rem reading column with a full-featured composer
 * card (paste/drop/pick image and file attachments up to 20 MB, model and
 * variant picker, compaction, steer/queue delivery while working, and prompt
 * history), between Sessions & subagents on the left and a collapsible
 * at-a-glance rail on the right for Upkeep status, open tasks with resolved
 * live workers, and connected Plannotator Inboxes. Each panel docks beside
 * the chat while the window has room for it, and otherwise opens over it.
 * Tasks and Catch up open in sheets over the chat so nothing interrupts it.
 * The header's ⋮, just before the side panel's toggle, holds New session,
 * Issues, Catch up and Settings, then the session actions that don't fit
 * beside the title, and Archive last.
 */
import { ContextProvider } from "@lit/context";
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
import { GwResizeHandle } from "@timmo001/groundwork-ui/gw-resize-handle.ts";
import {
  GwSegmented,
  type Segment,
} from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import {
  GwSortable,
  type SortableItem,
} from "@timmo001/groundwork-ui/gw-sortable.ts";
import { Api, Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  unsafeCSS,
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
import {
  displayKey,
  type MessageExtras,
  messageStyles,
  plainTextOfMessage,
  TurnRenderer,
  ulid,
  workBlockStyles,
  workCollapseStyles,
  WorkHoldController,
  workHoldContext,
} from "./chat-turn.ts";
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
  formatModelVariant,
  UpkeepSessionDetails,
} from "./session-meta.ts";
import {
  phArchive,
  phArrowDown,
  phArrowsLeftRight,
  phArrowsOutLineVertical,
  phArrowSquareOut,
  phArrowsInLineVertical,
  phArrowUp,
  phBrowsers,
  phCaretDown,
  phChatCircle,
  phCpu,
  phCheck,
  phChecks,
  phCompass,
  phCopy,
  phDotsThreeVertical,
  phFile,
  phFolder,
  phGauge,
  phGearSix,
  phHourglass,
  phNewspaper,
  phPaperclip,
  phPencilSimple,
  phPlus,
  phSidebar,
  phStar,
  phStop,
  phTerminalWindow,
  phWarningCircle,
  phX,
} from "./icons.ts";
import { firstMachine, hereOf, liveMachines } from "./machines.ts";
import {
  buildSessionTreeOptions,
  decodeSessionOption,
  encodeSessionOption,
} from "./session-tree.ts";
import {
  allRepos,
  memoRepoOptions,
  memoRepoSessions,
} from "./session-repos.ts";
import { attentionCounts, failuresWaiting } from "./summary.ts";
import {
  ago,
  capitalise,
  chosen,
  chosenFromRow,
  icon,
  readFileAsDataUrl,
  shared,
  time,
  view,
  written,
} from "./ui.ts";
import {
  agents,
  archiveChatSessions,
  attention,
  cancelMove,
  chatHref,
  chatLive,
  chatMeta,
  chatModels,
  chatSessions,
  chatSessionsKey,
  chatStatus,
  chatTargetKey,
  chatTranscript,
  chatWorking,
  createChatSession,
  here,
  inboxPairings,
  issuesSheetRequest,
  moveAllSessions,
  type MoveAnswer,
  moveSession,
  navigate,
  openSession,
  renameChatSession,
  repos,
  sendChat,
  sessionMoves,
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
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-resize-handle.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import "@timmo001/groundwork-ui/define/gw-sortable.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/gw-toast.ts";
import { GwToaster } from "@timmo001/groundwork-ui/gw-toast.ts";
import "./upkeep-catch-up.ts";
import "./upkeep-inbox-thread.ts";
import "./upkeep-issues.ts";
import "./upkeep-link-tabs.ts";
import { railGridMinRem } from "./upkeep-rail.ts";
import { canArchive } from "./session-select.ts";
import {
  ArchiveSelected,
  SelectionChange,
  selectPreset,
} from "./upkeep-session-select.ts";
import "./upkeep-tasks.ts";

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

/** What hold or right-click on Send offers while the agent is working. */
const sendMenuItems: ReadonlyArray<MenuItem> = [
  {
    value: "steer",
    label: "Steer",
    description: "Send before the next model call",
    icon: phCompass,
  },
  {
    value: "queue",
    label: "Queue",
    description: "Send after the current work finishes",
    icon: phHourglass,
  },
];

/** The New session popover's kinds, one array so the control never redraws for it. */
const sessionKinds: ReadonlyArray<Segment> = [
  { value: "project", label: "Project session" },
  { value: "coordinator", label: "Coordinator" },
];

/** The header ⋮'s own items, first: what reaches past the open session. */
const appMenuItems: ReadonlyArray<MenuItem> = [
  {
    value: "new",
    label: "New session",
    description: "Start a new project or coordinator session",
    icon: phPlus,
  },
  {
    value: "issues",
    label: "Issues",
    description: "Pick an open issue for the general agent",
    icon: phWarningCircle,
  },
  {
    value: "catch-up",
    label: "Catch up",
    description: "What changed while you were away",
    icon: phNewspaper,
  },
  {
    value: "settings",
    label: "Settings",
    description: "Chat, notifications, phone and tokens",
    icon: phGearSix,
  },
];

/** One value kept while its key is the same, made again when the key changes. */
class Keyed<A> {
  #key: string | undefined;
  #value: A | undefined;

  get(key: string, make: () => A): A {
    if (this.#value === undefined || this.#key !== key) {
      this.#key = key;
      this.#value = make();
    }

    return this.#value;
  }
}

/** LocalStorage keys for unsent draft, selected session and rail collapse state. */
const draftKey = "upkeep.chat.draft";

/** How long typing pauses before the draft is saved. */
const draftSaveDelayMs = 400;

const railKey = "upkeep.chat.railCollapsed";

const sessionsKey = "upkeep.chat.sessionsHidden";

/** The Sessions & subagents branches folded away, by their options' values. */
const sessionFoldsKey = "upkeep.chat.sessionFolds";

/** How many folds are kept, so sessions long gone don't pile up. */
const maxSessionFolds = 200;

/** The machine states before any have come, the same list each time so memos hold. */
const noMachines: ReadonlyArray<Api.ChatMachineState> = [];

const decodeSessionFolds = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const branchCache = new WeakMap<
  ReadonlyArray<OptionItem>,
  ReadonlyArray<string>
>();

/** The values of the options with children, which fold, memoised per tree. */
const branchValues = (
  options: ReadonlyArray<OptionItem>,
): ReadonlyArray<string> => {
  const cached = branchCache.get(options);

  if (cached !== undefined) return cached;

  const values: Array<string> = [];

  const walk = (items: ReadonlyArray<OptionItem>) => {
    for (const item of items) {
      if (item.children !== undefined && item.children.length > 0) {
        values.push(item.value);
        walk(item.children);
      }
    }
  };

  walk(options);
  branchCache.set(options, values);

  return values;
};

/** The Sessions & subagents panel's width over the chat, and docked until its handle sets another. */
const sessionsPanelRem = 22;

/** The narrowest its handle takes docked Sessions & subagents. */
const sessionsMinRem = 16;

/** The width the chat keeps for reading beside a docked panel: its column's. */
const chatReadableRem = 46;

/** The side panel's least width while it's docked. */
const railMinRem = 21;

/** The rail height the session block needs beside Status, Tasks and Inbox. */
const railRoomRem = 36;

/**
 * The rail width from which the session joins its sections' grid instead of
 * docking under them: the width from which the rail can lay its sections in
 * two columns plus its padding (`--gw-space-4` each side).
 */
const railGridRem = railGridMinRem + 2;

/**
 * The widths, in pixels, the docked panels' handles were set to on this
 * device; none while a panel is at its default.
 */
const panelWidthKey = (panel: DockedPanel) =>
  panel === "rail" ? "upkeep.chat.railWidth" : "upkeep.chat.sessionsWidth";

const storedWidth = (key: string) => {
  const width = Number(localStorage.getItem(key));

  return Number.isFinite(width) && width > 0 ? width : null;
};

/** The docked panel handle an event came from, and which panel it sizes. */
const panelHandle = (
  event: Event,
): { readonly handle: GwResizeHandle; readonly panel: DockedPanel } | null => {
  const handle = event.currentTarget;

  if (!(handle instanceof GwResizeHandle)) return null;

  return {
    handle,
    panel: handle.dataset["panel"] === "rail" ? "rail" : "sessions",
  };
};

/** The root font size in pixels, for widths given in rem. */
const rootRem = () => {
  const parsed = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize,
  );

  return Number.isFinite(parsed) ? parsed : 16;
};

/** A docked panel's width, the range its handle allows and where Reset puts it. */
interface PanelFit {
  readonly width: number;
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
}

/** Which docked panel a handle sizes. */
type DockedPanel = "sessions" | "rail";

/** A user message shown in the chat until the transcript has it. */
interface PendingMessage {
  readonly text: string;
  readonly files: ReadonlyArray<Api.ChatAttachment>;
  /** How many user messages the transcript holds before this one. */
  readonly before: number;
  /** The session it went to, so it only shows in that one's chat. */
  readonly session: string | undefined;
}

/** A message sent from the composer: what goes to the server, and its bubble. */
interface OutgoingMessage {
  readonly input: Api.ChatSendInput;
  /** None for a pane, which has no transcript to wait on. */
  readonly pending: PendingMessage | null;
}

/** An outgoing message's bubble, as a list of none or one. */
const pendingOf = ({ pending }: OutgoingMessage) =>
  pending === null ? [] : [pending];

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

export class UpkeepChat extends LitElement {
  static override properties = {
    taskId: { attribute: false },
    threadId: { attribute: false },
    routeSessionId: { attribute: false },
    routeSessionMachine: { attribute: false },
  };

  static override styles = [
    shared,
    workBlockStyles,
    workCollapseStyles,
    messageStyles,
    css`
      :host {
        display: block;
        block-size: calc(100dvh - var(--gw-fill-top, 0px));
        min-block-size: 18rem;
        max-inline-size: 100%;
        overflow-x: clip;
      }

      .shell {
        position: relative;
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

      /* A panel shown from its toggle slides in from its edge; one a resize
         brings back snaps into place */
      .sessions-column,
      .rail-column {
        transition: translate var(--gw-motion-slow)
          var(--gw-motion-easing-enter, var(--gw-motion-easing));
      }

      @media (prefers-reduced-motion: no-preference) {
        @starting-style {
          .shell.arriving-sessions .sessions-column {
            translate: -100% 0;
          }

          .shell.arriving-rail .rail-column {
            translate: 100% 0;
          }
        }
      }

      /* Sessions & subagents, docked beside the chat while the window has
         room for it at its reading width, as wide as its handle sets */
      .shell.sessions-docked {
        grid-template-columns:
          var(--sessions-width, ${unsafeCSS(sessionsPanelRem)}rem)
          minmax(0, 1fr);
      }

      /* Each docked panel's handle sits on its border with the chat */
      .panel-handle {
        position: absolute;
        inset-block: 0;
        z-index: 2;
      }

      .panel-handle.sessions {
        inset-inline-start: calc(
          var(--sessions-width, ${unsafeCSS(sessionsPanelRem)}rem) - var(
              --gw-resize-handle-size,
              1.5rem
            ) /
            2
        );
      }

      .panel-handle.rail {
        inset-inline-end: calc(
          var(--rail-width, ${unsafeCSS(railGridRem)}rem) - var(
              --gw-resize-handle-size,
              1.5rem
            ) /
            2
        );
      }

      /* While a handle is dragged, the resize cursor holds over the whole
         page and nothing it passes over gets selected */
      .shell:has(.panel-handle[dragging]) {
        cursor: col-resize;
        user-select: none;
      }

      .sessions-column {
        display: flex;
        flex-direction: column;
        min-block-size: 0;
        overflow: hidden;
        border-inline-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
        background: var(
          --gw-color-surface-lower,
          var(--gw-color-surface-default)
        );
      }

      /* As tall as the chat's header, so their borders line up */
      .sessions-heading {
        display: flex;
        flex: none;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        padding: var(--gw-space-2) var(--gw-space-2) var(--gw-space-2)
          var(--gw-space-4);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .sessions-heading h2 {
        flex: 1 1 auto;
        min-inline-size: 0;
        margin: 0;
        font-size: var(--gw-font-size-m);
        font-weight: var(--gw-font-weight-strong);
        line-height: var(--gw-space-8);
        color: var(--gw-color-text-strong);
      }

      .sessions-panel {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-block-size: 0;
      }

      .sessions-panel gw-option-list {
        flex: 1 1 auto;
        min-block-size: 0;
      }

      .sessions-panel gw-option-list::part(listbox) {
        flex: 1 1 auto;
        min-block-size: 0;
        max-block-size: none;
      }

      gw-sheet.sessions-drawer {
        --gw-sheet-width: min(${unsafeCSS(sessionsPanelRem)}rem, 92vw);
      }

      gw-sheet.sessions-drawer::part(body) {
        gap: 0;
        padding: 0;
      }

      /* Desktop wide: chat + collapsible right rail. Each docked panel is as
         wide as its handle sets, the rail by default one column of sections
         with room for two, and the chat takes what they leave */
      @media (min-width: 68rem) {
        .shell.rail-open {
          grid-template-columns:
            minmax(0, 1fr)
            var(--rail-width, ${unsafeCSS(railGridRem)}rem);
        }

        .shell.rail-open.sessions-docked {
          grid-template-columns:
            var(--sessions-width, ${unsafeCSS(sessionsPanelRem)}rem)
            minmax(0, 1fr)
            var(--rail-width, ${unsafeCSS(railGridRem)}rem);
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
          /* Its scrollbar keeps its room whether or not it shows, so one
             column overflowing doesn't narrow the sections out of two */
          scrollbar-gutter: stable;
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

        /* The machine and project are in the Sessions list and the session's
           details, so the title gets the room, with tighter padding and gaps
           while every action stays reachable */
        .session-project-chip,
        .session-machine-chip {
          display: none;
        }

        .chat-bar {
          padding-inline: var(--gw-space-1);
          gap: var(--gw-space-1);
        }

        .session-switcher,
        .session-meta-trigger {
          padding-inline: var(--gw-space-1);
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

      /* A phone's header keeps to the session, its details, New, ⋮ and the
         panel's toggle: every session action is in ⋮ */
      @media (max-width: 44rem) {
        .session-actions {
          display: none;
        }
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
        /* Grows with what's typed up to its cap, with no script measuring it
           on each key, which forced a layout of the whole page */
        field-sizing: content;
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

      /* The model label gives way first, so the controls never overlap */
      .toolbar-left {
        flex: 1 1 0;
      }

      .toolbar-left gw-button {
        flex: none;
      }

      .toolbar-right {
        flex: none;
      }

      /* Hold or right-click opens the Steer and Queue menu, so a touch screen
         shows no text selection or callout instead */
      .send-menu gw-button {
        -webkit-touch-callout: none;
        -webkit-user-select: none;
        user-select: none;
      }

      .model-btn {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        flex: 0 1 auto;
        min-inline-size: 0;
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

  /** Optional session ID from `/?session=<id>&machine=<name>` deep link. */
  declare routeSessionId: string;

  /** Optional machine name from `/?session=<id>&machine=<name>` deep link. */
  declare routeSessionMachine: string;

  constructor() {
    super();
    this.taskId = "";
    this.threadId = "";
    this.routeSessionId = "";
    this.routeSessionMachine = "";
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

  /**
   * Filters inside Sessions & subagents: the Repo chosen, by its option's
   * value, and that option as it was, so it stays while it has no sessions.
   */
  #sessionRepo = allRepos;

  #sessionRepoKept: OptionItem | null = null;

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

  /** Whether the session works, the one part of its status the shell draws. */
  readonly #working = new AtomController(
    this,
    () => chatWorking(this.#targetKey()),
    undefined,
    { digest: false },
  );

  /**
   * Every repository's sessions, whichever Repo is chosen: the Repo choice's
   * counts, machine states, and what the rail and header look sessions up in.
   */
  readonly #allSessions = new AtomController(
    this,
    () =>
      chatSessions(
        chatSessionsKey(this.#showArchived, "", this.#knownMachines()),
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

  readonly #switchingModel = new AtomController(this, () => setChatModel);

  readonly #creatingSession = new AtomController(this, () => createChatSession);

  readonly #renamingSession = new AtomController(this, () => renameChatSession);

  readonly #archiving = new AtomController(this, () => archiveChatSessions);

  /** The archive whose failures were last told, so each is told once. */
  #archiveTold: Api.ChatArchived | null = null;

  readonly #moves = new AtomController(this, () => sessionMoves, always);

  readonly #moving = new AtomController(this, () => moveSession);

  readonly #movingAll = new AtomController(this, () => moveAllSessions);

  readonly #cancellingMove = new AtomController(this, () => cancelMove);

  /** The move the open session is following to its new machine, once it's started. */
  #following: string | null = null;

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
    this.#forgetPreviews(files);
    this.#stagedFiles = files;
    this.#filesTouched = true;
    void saveDraftFiles(files);
  }

  /**
   * Each staged image's preview, a link to the file made once rather than
   * its data URL, which the page would parse and decode again as an address.
   */
  readonly #previews = new Map<string, string>();

  #previewOf(file: DraftFile) {
    const kept = this.#previews.get(file.id);

    if (kept !== undefined) return kept;

    const made = URL.createObjectURL(file.blob);

    this.#previews.set(file.id, made);

    return made;
  }

  /** Lets go of the previews of files no longer staged. */
  #forgetPreviews(staying: ReadonlyArray<DraftFile>) {
    const ids = new Set(staying.map((file) => file.id));

    for (const [id, url] of this.#previews) {
      if (ids.has(id)) continue;

      URL.revokeObjectURL(url);
      this.#previews.delete(id);
    }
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

  /** Whether Sessions & subagents stays hidden while it has room to dock, remembered in localStorage. */
  #sessionsHidden = localStorage.getItem(sessionsKey) === "1";

  /** Room for Sessions & subagents beside the chat at its reading width. */
  readonly #sessionsBesideQuery = window.matchMedia(
    `(min-width: ${sessionsPanelRem + chatReadableRem}rem)`,
  );

  /** Room for Sessions & subagents beside both the chat and the docked side panel. */
  readonly #sessionsBesideBothQuery = window.matchMedia(
    `(min-width: ${sessionsPanelRem + chatReadableRem + railMinRem}rem)`,
  );

  /**
   * Whether Sessions & subagents has room to dock beside the chat and the
   * side panel while it's docked; without it, it opens over the chat.
   */
  get #sessionsRoom() {
    return (
      this.#isWide && !this.#railCollapsed
        ? this.#sessionsBesideBothQuery
        : this.#sessionsBesideQuery
    ).matches;
  }

  get #sessionsDocked() {
    return !this.#sessionsHidden && this.#sessionsRoom;
  }

  #sessionsSheet: GwSheet | undefined;

  /** The Sessions & subagents branches folded away, remembered in localStorage. */
  #sessionFolds: ReadonlyArray<string> = Option.getOrElse(
    decodeSessionFolds(localStorage.getItem(sessionFoldsKey)),
    () => [],
  );

  #setSessionFolds(folds: ReadonlyArray<string>) {
    this.#sessionFolds = [...new Set(folds)].slice(-maxSessionFolds);
    localStorage.setItem(sessionFoldsKey, JSON.stringify(this.#sessionFolds));
    this.requestUpdate();
  }

  /**
   * Whether the shown rail is tall enough to dock the current session under
   * its blocks, measured live on the rail column (zero while it's hidden).
   */
  #railRoom = false;

  /**
   * Whether the shown rail is wide enough for two columns of sections, should
   * they overflow its height in one, so the session joins them as a section
   * rather than docking.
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

    // None while the area is hidden, as on a phone, so every action is in ⋮
    const slots = Math.max(
      0,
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
    const rem = rootRem();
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

  /** The widths the docked panels' handles were set to; none while at their defaults. */
  readonly #panelWidths = new Map<DockedPanel, number | null>([
    ["sessions", storedWidth(panelWidthKey("sessions"))],
    ["rail", storedWidth(panelWidthKey("rail"))],
  ]);

  /** A panel whose handle is gliding back to its default after Reset. */
  readonly #resetting = new Set<DockedPanel>();

  readonly #panelHandles = new Map<DockedPanel, GwResizeHandle>();

  readonly #bindSessionsHandle = (element: Element | undefined) =>
    this.#bindPanelHandle("sessions", element);

  readonly #bindRailHandle = (element: Element | undefined) =>
    this.#bindPanelHandle("rail", element);

  #bindPanelHandle(panel: DockedPanel, element: Element | undefined) {
    if (element instanceof GwResizeHandle)
      this.#panelHandles.set(panel, element);
    else this.#panelHandles.delete(panel);
  }

  /** The host's width, so the panels' widths follow the window without a render. */
  #hostWidth = 0;

  readonly #hostSize = new ResizeObserver((entries) => {
    this.#hostWidth = entries.at(-1)?.contentRect.width ?? 0;
    this.#fitPanels();
  });

  /** What #fitPanels last worked from, so it only works them out again on a change. */
  #fitKey = "";

  /**
   * Works out each docked panel's width: the one its handle set, or its
   * default, the side panel one column of sections with room for two. The
   * chat keeps its reading width, the side panel giving way first, then
   * Sessions & subagents, never below their least. Writes the widths the
   * grid takes and each handle's range straight to them, without a render.
   */
  #fitPanels() {
    const sessionsOn = this.#sessionsDocked;
    const railOn = this.#isWide && !this.#railCollapsed;
    const setSessions = this.#panelWidths.get("sessions") ?? null;
    const setRail = this.#panelWidths.get("rail") ?? null;

    const key = [
      this.#hostWidth,
      sessionsOn,
      railOn,
      setSessions,
      setRail,
      this.#panelHandles.has("sessions"),
      this.#panelHandles.has("rail"),
    ].join(" ");

    if (key === this.#fitKey || this.#hostWidth === 0) return;

    this.#fitKey = key;

    const rem = rootRem();

    // The rail's sections go into two columns from railGridMinRem, so its
    // default leaves that inside whatever sits around them: its border, its
    // scroller's padding and the room kept for a scrollbar, which varies by
    // platform. Measured once it's drawn, guessed from its padding before
    const column = this.#railColumn;
    const body = railOn ? column?.querySelector("upkeep-rail") : null;

    const border =
      Number.parseFloat(
        getComputedStyle(this).getPropertyValue("--gw-border-width"),
      ) || 1;

    const inset =
      column !== undefined && body instanceof HTMLElement
        ? column.getBoundingClientRect().width -
          body.getBoundingClientRect().width
        : (railGridRem - railGridMinRem) * rem + border;

    const room = this.#hostWidth - chatReadableRem * rem;
    const sessionsMin = sessionsMinRem * rem;
    const railMin = railMinRem * rem;
    const sessionsFallback = sessionsPanelRem * rem;
    const railFallback = Math.ceil(railGridMinRem * rem + inset);

    const clamp = (width: number, min: number, max: number) =>
      Math.round(Math.min(Math.max(min, max), Math.max(min, width)));

    const sessionsWidth = clamp(
      setSessions ?? sessionsFallback,
      sessionsMin,
      room - (railOn ? railMin : 0),
    );

    const railMax = Math.max(railMin, room - (sessionsOn ? sessionsWidth : 0));
    const railWidth = clamp(setRail ?? railFallback, railMin, railMax);

    const sessionsMax = Math.max(sessionsMin, room - (railOn ? railWidth : 0));

    const fits = new Map<DockedPanel, PanelFit>([
      [
        "sessions",
        {
          width: sessionsWidth,
          min: sessionsMin,
          max: sessionsMax,
          fallback: clamp(sessionsFallback, sessionsMin, sessionsMax),
        },
      ],
      [
        "rail",
        {
          width: railWidth,
          min: railMin,
          max: railMax,
          fallback: clamp(railFallback, railMin, railMax),
        },
      ],
    ]);

    for (const [panel, fit] of fits) {
      this.style.setProperty(`--${panel}-width`, `${fit.width}px`);

      const handle = this.#panelHandles.get(panel);

      if (handle === undefined) continue;

      handle.min = fit.min;
      handle.max = fit.max;
      handle.defaultValue = fit.fallback;

      if (handle.value !== fit.width) handle.value = fit.width;
    }
  }

  /** Draws a docked panel at its handle's width, once a frame while it's dragged. */
  readonly #onPanelInput = (event: Event) => {
    const from = panelHandle(event);

    if (from === null) return;

    const width = from.handle.value ?? 0;

    // Reset's glide lands on the default, which isn't kept as a set width
    if (!this.#resetting.has(from.panel))
      this.#panelWidths.set(from.panel, width);

    this.style.setProperty(`--${from.panel}-width`, `${width}px`);
  };

  /** Keeps a docked panel's new width on this device, or forgets it once reset. */
  readonly #onPanelChange = (event: Event) => {
    const from = panelHandle(event);

    if (from === null) return;

    const key = panelWidthKey(from.panel);

    if (this.#resetting.delete(from.panel)) {
      this.#panelWidths.set(from.panel, null);
      localStorage.removeItem(key);
    } else {
      const width = from.handle.value ?? 0;

      this.#panelWidths.set(from.panel, width);
      localStorage.setItem(key, `${width}`);
    }

    // The other panel's room changed with it
    this.#fitPanels();
  };

  /** A drag Esc or a lost pointer put back keeps the width it had. */
  readonly #onPanelCancel = (event: Event) => {
    const from = panelHandle(event);

    if (from === null) return;

    this.#panelWidths.set(from.panel, storedWidth(panelWidthKey(from.panel)));
    this.#fitPanels();
  };

  /** Reset glides a panel to its default, which then follows the window. */
  readonly #onPanelReset = (event: Event) => {
    const from = panelHandle(event);

    if (from !== null) this.#resetting.add(from.panel);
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

  /** Messages sent that the transcript doesn't show yet, oldest first. */
  #pending: ReadonlyArray<PendingMessage> = [];

  /**
   * Messages sent while an earlier one was still on its way, oldest first:
   * each goes once the one before it lands, so every Enter or Send press
   * sends what the box held then, in order, and nothing joins.
   */
  #outbox: ReadonlyArray<OutgoingMessage> = [];

  /** The message on its way to the server now. */
  #inFlight: OutgoingMessage | null = null;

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

  /** Draws the transcript's messages, redrawing only the one a toggle touched. */
  readonly #turns = new TurnRenderer(
    () => this.#display,
    () => this.#workHold,
    (messageId) => {
      if (messageId !== null) this.#bumpMessage(messageId);
    },
  );

  readonly #chatSettings = new AtomController(this, () => chatSettings);

  readonly #settingsProvider = new ContextProvider(this, {
    context: chatSettingsContext,
    initialValue: Domain.defaultChatSettings,
  });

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

  #newSessionPopover: GwPopover | undefined;

  #renamePopover: GwPopover | undefined;

  #movePopover: GwPopover | undefined;

  #lightboxDialog: GwDialog | undefined;

  #stopFilling: (() => void) | undefined;

  #pinFrame: number | undefined;

  readonly #resized = new ResizeObserver(() => this.#onLayoutResize());

  /**
   * Streamed parts and the status lane go straight to their own leaves'
   * contexts, so a delta or a tool starting never redraws the shell.
   */
  #syncLiveSubscription() {
    const key = this.#targetKey();
    const atom = chatLive(key);

    if (atom === this.#liveAtom) return;

    this.#unsubscribeLive?.();
    this.#liveAtom = atom;
    this.#liveProvider.setValue(registry.get(atom));

    const status = chatStatus(key);

    this.#statusProvider.setValue(registry.get(status));

    const stopLive = registry.subscribe(atom, (parts) => {
      this.#liveProvider.setValue(parts);

      if (this.#pinned) this.#keepPinned();
    });

    const stopStatus = registry.subscribe(status, (state) =>
      this.#statusProvider.setValue(state),
    );

    this.#unsubscribeLive = () => {
      stopLive();
      stopStatus();
    };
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

  /**
   * Keeps the draft, saved once typing pauses rather than on every key, and
   * at once when it's cleared or the page goes away.
   */
  #setDraft(text: string) {
    this.#draft = text;
    window.clearTimeout(this.#draftSave);
    this.#draftSave = undefined;

    if (text === "") localStorage.removeItem(draftKey);
    else this.#draftSave = window.setTimeout(this.#saveDraft, draftSaveDelayMs);
  }

  #draftSave: number | undefined;

  /** Saves a draft still waiting on its pause, as the page goes away. */
  readonly #flushDraft = () => {
    if (this.#draftSave !== undefined) this.#saveDraft();
  };

  readonly #saveDraft = () => {
    window.clearTimeout(this.#draftSave);
    this.#draftSave = undefined;

    if (this.#draft === "") localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, this.#draft);
  };

  /** Whether Send has anything to send, the one thing typing can change in the page. */
  get #hasContent() {
    return this.#draft.trim() !== "" || this.#files.length > 0;
  }

  readonly #onCaptureLaunched = () => {
    this.#selectSession(localStorage.getItem(sessionKey) ?? "");
  };

  readonly #onWideChange = (event: MediaQueryListEvent) => {
    this.#isWide = event.matches;

    if (this.#isWide) this.#railDrawer?.close();

    this.#onSessionsRoomChange();
  };

  /**
   * Once there's room to dock Sessions & subagents, its sheet gives way to
   * the docked panel, kept open. What a resize changes snaps into place.
   */
  readonly #onSessionsRoomChange = () => {
    if (this.#sessionsRoom && this.#sessionsSheet?.open === true) {
      this.#sessionsSheet.close();
      this.#setSessionsHidden(false);
    }

    this.requestUpdate();
  };

  #setSessionsHidden(hidden: boolean) {
    this.#sessionsHidden = hidden;
    localStorage.setItem(sessionsKey, hidden ? "1" : "0");
    this.requestUpdate();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#isWide = this.#wideQuery.matches;
    this.#wideQuery.addEventListener("change", this.#onWideChange);
    this.#sessionsBesideQuery.addEventListener(
      "change",
      this.#onSessionsRoomChange,
    );
    this.#sessionsBesideBothQuery.addEventListener(
      "change",
      this.#onSessionsRoomChange,
    );
    window.addEventListener(captureLaunchedEvent, this.#onCaptureLaunched);
    window.addEventListener("pagehide", this.#flushDraft);
    this.#restoreFiles();
    this.#stopFilling = fillWindow(this);
    this.#stopLinks = hostLinkTabs();
    this.#syncLiveSubscription();
    this.#hostSize.observe(this);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#wideQuery.removeEventListener("change", this.#onWideChange);
    this.#sessionsBesideQuery.removeEventListener(
      "change",
      this.#onSessionsRoomChange,
    );
    this.#sessionsBesideBothQuery.removeEventListener(
      "change",
      this.#onSessionsRoomChange,
    );
    window.removeEventListener(captureLaunchedEvent, this.#onCaptureLaunched);
    window.removeEventListener("pagehide", this.#flushDraft);
    this.#flushDraft();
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
    this.#hostSize.disconnect();
    this.#fitKey = "";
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
      this.#arrive(this.#railCollapsed ? null : "rail");
      this.#onSessionsRoomChange();
    } else {
      // Over the chat, one panel at a time
      if (this.#railDrawer?.open !== true) this.#sessionsSheet?.close();

      this.#railDrawer?.toggle();
    }
  }

  /** The panel its toggle is bringing in, which slides from its edge. */
  #arriving: "sessions" | "rail" | null = null;

  /**
   * Draws a panel shown from its toggle sliding in from its edge, then
   * forgets it, so one a resize brings back snaps into place.
   */
  #arrive(panel: "sessions" | "rail" | null) {
    this.#arriving = panel;
    this.requestUpdate();

    if (panel !== null)
      void this.updateComplete.then(() => {
        this.#arriving = null;
        this.requestUpdate();
      });
  }

  /**
   * Shows or hides Sessions & subagents: docked beside the chat while the
   * window has room for it, otherwise in a sheet over the chat.
   */
  #toggleSessions() {
    if (this.#sessionsRoom) {
      const opening = this.#sessionsHidden;

      this.#setSessionsHidden(!opening);
      this.#arrive(opening ? "sessions" : null);

      if (opening) this.#resetSessionsList();

      return;
    }

    if (this.#sessionsSheet?.open === true) {
      this.#sessionsSheet.close();

      return;
    }

    this.#railDrawer?.close();
    this.#sessionsSheet?.show();
    this.requestUpdate();
    this.#resetSessionsList();
  }

  /**
   * The Sessions & subagents list, wherever the panel is drawn. Only one is
   * drawn at a time, so the last one drawn is it.
   */
  #sessionsList: GwOptionList | undefined;

  readonly #bindSessionsList = (element: Element | undefined) => {
    if (element instanceof GwOptionList) this.#sessionsList = element;
  };

  /** Clears the list's search and brings the open session into view, once it's drawn. */
  #resetSessionsList() {
    void this.updateComplete.then(() => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          this.#sessionsList?.reset();
        });
      });
    });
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
          blob: file,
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

  #selectSession(
    id: string,
    machine = "",
    options: { readonly fromRoute?: boolean } = {},
  ) {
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

    if (options.fromRoute !== true) {
      const currentUrl = new URL(location.href);

      if (
        currentUrl.searchParams.has("session") ||
        currentUrl.searchParams.has("machine")
      ) {
        currentUrl.searchParams.delete("session");
        currentUrl.searchParams.delete("machine");
        history.replaceState(history.state, "", currentUrl);
      }
    }

    this.#pending = [];
    this.#pinned = true;
    this.#userScrollIntent = false;
    this.#scrollbarDragging = false;
    this.#lastScrollTop = 0;
    this.#lastScrollHeight = 0;
    this.#workHold.clear();
    this.#historyIndex = -1;
    this.#sessionsSheet?.close();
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

  /**
   * Sends what the box holds, emptying it at once. While an earlier message
   * is still on its way this one waits behind it in the outbox, so a quick
   * second Enter or Send is never dropped and never joins the next text.
   */
  #send(overrideDelivery?: Api.ChatDelivery) {
    if (Date.now() - this.#stoppedAt < stopGuardMs) return;

    const text = this.#draft.trim();
    const files = this.#files;

    if (text === "" && files.length === 0) return;

    const current = this.#transcript.value;

    const counted = AsyncResult.isSuccess(current)
      ? current.value.messages.filter((each) => each.role === "user").length
      : 0;

    // After the transcript's and every message still to show before it
    const before = [...this.#pending, ...this.#outbox.flatMap(pendingOf)]
      .map((each) => each.before + 1)
      .reduce((most, each) => Math.max(most, each), counted);

    const delivery = this.#working.value
      ? (overrideDelivery ?? "steer")
      : undefined;

    const targetSession = this.#activeSessionId();
    const targetMachine = this.#activeSessionMachine();
    const isPane = this.#meta.value.session?.pane !== undefined;

    this.#outbox = [
      ...this.#outbox,
      {
        input: {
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
        },
        pending: isPane
          ? null
          : {
              text,
              files: files.map((file) => ({
                name: file.name,
                mime: file.mime,
                dataUrl: file.dataUrl,
              })),
              before,
              session: targetSession,
            },
      },
    ];

    this.#setDraft("");
    this.#files = [];
    this.#attachError = null;
    this.#historyIndex = -1;
    this.#savedBeforeHistory = "";
    this.#pinned = true;
    this.#userScrollIntent = false;
    this.#scrollbarDragging = false;

    this.#sendNext();
    this.requestUpdate();
    void this.updateComplete.then(() => this.#textarea?.focus());
  }

  /**
   * The bubbles of this session's messages the transcript doesn't show yet,
   * those sent and those waiting in the outbox, oldest first.
   */
  #shownPending() {
    const session = this.#activeSessionId();

    return [...this.#pending, ...this.#outbox.flatMap(pendingOf)].filter(
      (each) => each.session === session,
    );
  }

  /** Sends the oldest message in the outbox, unless one is still on its way. */
  #sendNext() {
    if (this.#inFlight !== null || AsyncResult.isWaiting(this.#sending.value))
      return;

    const [next, ...rest] = this.#outbox;

    if (next === undefined) return;

    this.#outbox = rest;
    this.#inFlight = next;

    if (next.pending !== null) this.#pending = [...this.#pending, next.pending];

    registry.set(sendChat, next.input);
  }

  /**
   * Once the message on its way lands, sends the next; if it failed, it
   * and everything behind it go back in the box, in order, so nothing is
   * lost and nothing goes out of order.
   */
  #settleSend() {
    const flight = this.#inFlight;

    if (flight === null || AsyncResult.isWaiting(this.#sending.value)) return;

    this.#inFlight = null;

    if (!AsyncResult.isFailure(this.#sending.value)) {
      this.#sendNext();

      return;
    }

    const unsent = [flight, ...this.#outbox];
    const bubbles = new Set(unsent.flatMap(pendingOf));

    this.#outbox = [];
    this.#pending = this.#pending.filter((each) => !bubbles.has(each));
    this.#setDraft(
      [...unsent.map((each) => each.input.text), this.#draft]
        .filter((text) => text !== "")
        .join("\n\n"),
    );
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

    if (event.key === "Escape" && this.#working.value) {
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
    }
  };

  override willUpdate(changed: PropertyValues<this>) {
    if (
      (changed.has("routeSessionId") || changed.has("routeSessionMachine")) &&
      this.routeSessionId !== "" &&
      (this.routeSessionId !== this.#sessionId ||
        this.routeSessionMachine !== this.#sessionMachine)
    ) {
      this.#selectSession(this.routeSessionId, this.routeSessionMachine, {
        fromRoute: true,
      });
    }

    this.#syncLiveSubscription();
    this.#syncContexts();
    this.#tellArchiveFailures();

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

    // A session moved from here opens on its new machine once it has landed
    if (this.#following !== null && AsyncResult.isSuccess(this.#moves.value)) {
      const following = this.#following;

      const move = this.#moves.value.value.moves.find(
        (each) => `${each.session}\0${each.from}` === following,
      );

      if (move !== undefined && Api.moveEnded(move.state)) {
        this.#following = null;

        if (move.state === "done") this.#selectSession(move.session, move.to);
      }
    }

    this.#settleSend();

    // Each of this session's bubbles leaves once its transcript has it
    const result = this.#transcript.value;

    if (this.#pending.length > 0 && AsyncResult.isSuccess(result)) {
      const session = this.#activeSessionId();

      const counted = result.value.messages.filter(
        (each) => each.role === "user",
      ).length;

      const landed = (each: PendingMessage) =>
        each.session === session && counted > each.before;

      if (this.#pending.some(landed))
        this.#pending = this.#pending.filter((each) => !landed(each));
    }
  }

  override updated() {
    // A docked panel or its handle may have come or gone
    this.#fitPanels();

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

  /** The main chat's additions around each message: attachments, time and Copy. */
  readonly #messageExtras: MessageExtras = {
    attachments: (files) => this.#renderAttachments(files),
    meta: (message, copyText) =>
      html`<div class="msg-meta">
        ${time(message.time)}
        ${
          copyText === ""
            ? nothing
            : html`<gw-button
                size="xs"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label=${message.role === "user" ? "Copy message" : "Copy reply"}
                icon=${phCopy}
                @click=${(event: Event) => this.#copyMessage(event, copyText)}
                >Copy</gw-button
              >`
        }
      </div>`,
  };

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
      this.#shownPending().length === 0 &&
      !this.#working.value;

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
              displayKey(message, this.#display),
            ],
            () => this.#turns.message(message, linker, this.#messageExtras),
          ),
      )}
      ${this.#shownPending().map(
        (pending) =>
          html`<article class="message user pending" aria-busy="true">
            <div class="bubble">
              ${this.#renderAttachments(pending.files)}
              ${pending.text === "" ? nothing : written(pending.text)}
            </div>
            <div class="msg-meta" style="opacity: 1">Sending…</div>
          </article>`,
      )}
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

    return formatModelVariant(name, active.variant ?? "");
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
    const working = this.#working.value;
    const unavailable = meta.unavailable !== null;
    const sending = AsyncResult.isWaiting(this.#sending.value);
    const stopping = AsyncResult.isWaiting(this.#stopping.value);
    const hasContent = this.#hasContent;
    const showStopPrimary = working && !hasContent;
    const canChoose = meta.session?.pane === undefined && working && hasContent;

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
                      <img src=${this.#previewOf(file)} alt=${file.name} />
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
            : working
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
          const had = this.#hasContent;

          this.#historyIndex = -1;
          this.#setDraft(
            target instanceof HTMLTextAreaElement ? target.value : "",
          );

          // The box holds what's typed already; the chat only draws again
          // when Send has something to send or nothing left
          if (this.#hasContent !== had) this.requestUpdate();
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
                  </button>`
          }
        </div>
        <div class="toolbar-right">
          ${
            meta.session?.pane === undefined && working && hasContent
              ? html`<gw-button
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
              : html`<gw-context-menu
                  class="send-menu"
                  label="Send as"
                  long-press="450"
                  .items=${sendMenuItems}
                  ?disabled=${!canChoose}
                  @select=${(event: Event) => {
                    const picked = chosen(event);

                    if (picked === "steer" || picked === "queue")
                      this.#send(picked);
                  }}
                >
                  <gw-button
                    size="small"
                    appearance="accent"
                    variant="brand"
                    labels="hide"
                    label=${working ? "Steer agent" : "Send message"}
                    icon=${phArrowUp}
                    title=${
                      canChoose
                        ? "Steer (Enter) · Alt+Enter queues · hold or right-click to choose"
                        : working
                          ? "Steer (Enter · Alt+Enter queues)"
                          : "Send (Enter)"
                    }
                    ?pending=${sending}
                    ?disabled=${unavailable || !hasContent}
                    @click=${() => this.#send()}
                    >Send</gw-button
                  >
                </gw-context-menu>`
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
      ...this.#moveItem(session),
      ...(isPane || session.archived
        ? []
        : [
            {
              value: "archive",
              label: "Archive session",
              description: "Move out of the active session list",
              icon: phArchive,
              separator: true,
              danger: true,
              disabled: AsyncResult.isWaiting(this.#archiving.value),
            },
          ]),
    ];
  }

  /**
   * A Sessions & subagents row's own actions, as its ⋮, right-click and
   * long-press open them: Open in the chat, the header's, Stop while it's
   * running, and Archive last.
   */
  #rowMenuItems(session: Api.ChatSessionSummary): ReadonlyArray<MenuItem> {
    const items = this.#sessionMenuItems(session, true);
    const archive = items.filter((item) => item.value === "archive");
    const rest = items.filter((item) => item.value !== "archive");

    return [
      {
        value: "show",
        label: "Open",
        description: "Open this session in the chat",
        icon: phChatCircle,
      },
      ...rest,
      ...(session.working && session.pane === undefined
        ? [
            {
              value: "stop",
              label: "Stop",
              description: "Stop its running turn",
              icon: phStop,
            },
          ]
        : []),
      ...(canArchive(session)
        ? [
            {
              value: "select-like",
              label: "Select all like this",
              description: "Tick every session with this title, to archive",
              icon: phChecks,
            },
          ]
        : []),
      ...archive,
    ];
  }

  /**
   * The Sessions & subagents tree with each session row's menu, made again
   * only when the tree, the moves or which machines are on change.
   */
  #rowMenus(
    options: ReadonlyArray<OptionItem>,
    sessions: ReadonlyArray<Api.ChatSessionSummary>,
  ): ReadonlyArray<OptionItem> {
    const online = [...this.#onlineMachines()].join(",");
    const moves = this.#moves.value;
    const archiving = AsyncResult.isWaiting(this.#archiving.value);
    const cached = this.#rowMenuCache;

    if (
      cached !== null &&
      cached.options === options &&
      cached.sessions === sessions &&
      cached.online === online &&
      cached.moves === moves &&
      cached.archiving === archiving
    )
      return cached.result;

    const byValue = new Map(
      sessions.map(
        (each) => [encodeSessionOption(each.machine, each.id), each] as const,
      ),
    );

    const withMenus = (
      items: ReadonlyArray<OptionItem>,
    ): ReadonlyArray<OptionItem> =>
      items.map((item) => {
        const session = byValue.get(item.value);
        const children = item.children;

        return {
          ...item,
          ...(session !== undefined && { menu: this.#rowMenuItems(session) }),
          ...(children !== undefined && { children: withMenus(children) }),
        };
      });

    const result = withMenus(options);

    this.#rowMenuCache = {
      options,
      sessions,
      online,
      moves,
      archiving,
      result,
    };

    return result;
  }

  #rowMenuCache: {
    readonly options: ReadonlyArray<OptionItem>;
    readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
    readonly online: string;
    readonly moves: unknown;
    readonly archiving: boolean;
    readonly result: ReadonlyArray<OptionItem>;
  } | null = null;

  /*
   * The option lists handed to Groundwork controls in the popovers, kept
   * while what they're made from is the same: a new array redraws and
   * re-measures the control, and the shell draws often while a chat streams.
   */
  readonly #moveOptions = new Keyed<ReadonlyArray<OptionItem>>();
  readonly #runsOnOptions = new Keyed<ReadonlyArray<Segment>>();
  readonly #orderItems = new Keyed<ReadonlyArray<SortableItem>>();

  /**
   * The session's actions split for the header: as many as fit beside the
   * title as buttons (none on a phone, where the area is hidden), the rest
   * for ⋮, and Archive always last in ⋮.
   */
  #headerActions(
    session: NonNullable<Api.Chat["session"]> | null,
    detailsInRail: boolean,
  ) {
    const items =
      session === null ? [] : this.#sessionMenuItems(session, detailsInRail);

    const archive = items.filter((item) => item.value === "archive");
    const rest = items.filter((item) => item.value !== "archive");
    const inline = rest.slice(0, this.#actionSlots);

    return { inline, overflow: rest.slice(inline.length), archive };
  }

  /** The session actions that fit beside the title, as header buttons. */
  #renderSessionActions(
    session: NonNullable<Api.Chat["session"]>,
    inline: ReadonlyArray<MenuItem>,
  ) {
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
            ?disabled=${item.disabled === true}
            @click=${(event: Event) =>
              this.#sessionAction(item.value, session, event.currentTarget)}
            >${item.label}</gw-button
          >`,
      )}
    </div>`;
  }

  /**
   * The header's ⋮, kept as one array while what's in it stays the same, as
   * a new one redraws the menu: New session, Issues, Catch up and Settings
   * (and Links once any are open), then the session actions that didn't fit
   * beside the title, then Archive.
   */
  readonly #moreItems = new Keyed<ReadonlyArray<MenuItem>>();

  #renderMore(
    session: NonNullable<Api.Chat["session"]> | null,
    overflow: ReadonlyArray<MenuItem>,
    archive: ReadonlyArray<MenuItem>,
  ) {
    const links = this.#linkCount.value;

    const items = this.#moreItems.get(
      [
        links,
        ...[...overflow, ...archive].map(
          (item) => `${item.value}:${item.disabled === true}`,
        ),
      ].join(","),
      () => [
        ...appMenuItems,
        ...(links === 0
          ? []
          : [
              {
                value: "links",
                label: `Links (${links})`,
                description: "Links opened inside Upkeep",
                icon: phBrowsers,
              },
            ]),
        ...overflow.map((item, index) => ({
          ...item,
          separator: index === 0,
        })),
        ...archive.map((item) => ({ ...item, separator: true })),
      ],
    );

    return html`<gw-menu-button
      class="chat-more"
      size="small"
      appearance="plain"
      labels="hide"
      label="More"
      icon=${phDotsThreeVertical}
      title="New session, Issues, Catch up, Settings and session actions"
      .items=${items}
      @select=${(event: Event) =>
        this.#moreAction(chosen(event), session, event.currentTarget)}
    ></gw-menu-button>`;
  }

  /** Runs what was picked in the header's ⋮. */
  #moreAction(
    action: string,
    session: NonNullable<Api.Chat["session"]> | null,
    target: EventTarget | null,
  ) {
    if (action === "new") this.#openNewSession(target);
    else if (action === "issues") this.#openIssuesSheet();
    else if (action === "catch-up") this.#catchUpSheet?.show();
    else if (action === "settings") this.#settingsDialog?.show();
    else if (action === "links") this.#linksSheet?.show();
    else if (session !== null) this.#sessionAction(action, session, target);
  }

  /** Opens the New session popover fresh, by the control that asked for it. */
  #openNewSession(target: EventTarget | null) {
    this.#newTitle = "";
    this.#newProjectSearch = "";
    this.#newMachine = "";
    this.#newOrder = null;
    this.requestUpdate();
    this.#newSessionPopover?.show(
      target instanceof Element ? target : undefined,
    );
  }

  /** Runs a session action from its header button, from ⋮, or from its row's menu. */
  #sessionAction(
    action: string,
    session: NonNullable<Api.Chat["session"]>,
    target: EventTarget | null,
  ) {
    const anchor = target instanceof Element ? target : undefined;

    if (action === "details") {
      this.#sessionDetails?.show();
    } else if (action === "show") {
      this.#selectSession(session.id, session.machine);
    } else if (action === "rename") {
      this.#actionSession = session;
      this.#renameDraft = session.title;
      this.requestUpdate();

      this.#renamePopover?.show(anchor);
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
      this.#archiveSessions([{ id: session.id, machine: session.machine }]);
    } else if (action === "select-like") {
      this.#select(
        selectPreset(
          { kind: "title", title: session.title },
          this.#sessionsTree().list,
          this.#sessionsList,
          AsyncResult.isSuccess(this.#openTasks.value)
            ? this.#openTasks.value.value
            : [],
        ),
      );
    } else if (action === "move") {
      this.#actionSession = session;
      this.requestUpdate();
      this.#movePopover?.show(anchor);
    } else if (action === "stop") {
      registry.set(stopChat, { session: session.id, machine: session.machine });
    }
  }

  /**
   * The session Rename and Move act on: the one whose action opened them,
   * which a row's menu makes any session, not only the open one.
   */
  #actionSession: NonNullable<Api.Chat["session"]> | null = null;

  /**
   * Which machines are online, as the Sessions list last found them: every
   * repository's list, so choosing a Repo doesn't hide them while it loads.
   */
  #onlineMachines(): ReadonlySet<string> {
    const merged = AsyncResult.isSuccess(this.#allSessions.value)
      ? this.#allSessions.value.value
      : null;

    return new Set(
      (merged?.machines ?? [])
        .filter((each) => each.online)
        .map((each) => each.machine),
    );
  }

  /** The open move a session is part of, if any. */
  #moveOf(id: string, machine: string): Api.SessionMove | undefined {
    if (!AsyncResult.isSuccess(this.#moves.value)) return undefined;

    return this.#moves.value.value.moves.find(
      (each) =>
        !Api.moveEnded(each.state) &&
        each.from === machine &&
        each.sessions.includes(id),
    );
  }

  /** The machines a session can move to, none for a pane, a subagent or an archived one. */
  #moveTargets(session: NonNullable<Api.Chat["session"]>) {
    if (
      session.pane !== undefined ||
      session.archived ||
      session.parentID !== null ||
      !AsyncResult.isSuccess(this.#moves.value)
    )
      return [];

    return this.#moves.value.value.targets.filter(
      (target) => target !== session.machine,
    );
  }

  /**
   * "Move to another machine", which opens the machines to pick from:
   * greyed out while the session's own machine is off or it's moving.
   */
  #moveItem(
    session: NonNullable<Api.Chat["session"]>,
  ): ReadonlyArray<MenuItem> {
    if (this.#moveTargets(session).length === 0) return [];

    const here = session.machine;
    const moving = this.#moveOf(session.id, here) !== undefined;
    const off = !this.#onlineMachines().has(here);

    return [
      {
        value: "move",
        label: "Move to another machine",
        icon: phArrowsLeftRight,
        disabled: moving || off,
        description: moving
          ? "It's already moving"
          : off
            ? `${capitalise(here)} is off, so it can move once it's back`
            : "Stops a running turn, then moves it with its workers, subagents and changes",
      },
    ];
  }

  /** The machines to move the open session to, each saying what happens. */
  #renderMovePopover() {
    const session = this.#actionSession ?? this.#meta.value.session;
    const targets = session === null ? [] : this.#moveTargets(session);
    const online = this.#onlineMachines();

    return html`<gw-popover
      heading="Move to another machine"
      ${ref((element) => {
        this.#movePopover = element instanceof GwPopover ? element : undefined;
      })}
    >
      <gw-option-list
        label="Machines"
        .options=${this.#moveOptions.get(
          `${targets.map((target) => `${target}:${online.has(target)}`).join(",")}`,
          () =>
            targets.map((target) => ({
              value: target,
              label: capitalise(target),
              description: online.has(target)
                ? "Lands there now, then the originals here are archived"
                : `${capitalise(target)} is off: it waits on Station and lands when it's back`,
            })),
        )}
        @pick=${(event: Event) => {
          const to = chosen(event);

          if (session !== null && to !== "") this.#moveTo(session, to);

          this.#movePopover?.close();
        }}
      ></gw-option-list>
    </gw-popover>`;
  }

  #moveTo(session: NonNullable<Api.Chat["session"]>, to: string) {
    this.#following = `${session.id}\0${session.machine}`;
    registry.set(moveSession, {
      session: session.id,
      from: session.machine,
      to,
    });
  }

  /** What the last move asked for answered, when it was refused. */
  #moveRefusal(): string | null {
    for (const answer of [
      this.#moving.value,
      this.#movingAll.value,
      this.#cancellingMove.value,
    ]) {
      if (AsyncResult.isSuccess(answer) && !AsyncResult.isWaiting(answer)) {
        const value: MoveAnswer = answer.value;

        if (value.kind === "refused") return value.message;
      }
    }

    return null;
  }

  /** The open session's move, or why one couldn't start, above the transcript. */
  #renderMoveStrip(session: NonNullable<Api.Chat["session"]> | null) {
    const move =
      session === null ? undefined : this.#moveOf(session.id, session.machine);

    const refusal = this.#moveRefusal();

    if (move !== undefined)
      return html`<div class="unavailable-wrap move-strip">
        <gw-alert tone=${move.state === "waiting" ? "warning" : "info"}>
          ${move.message ?? `Moving to ${capitalise(move.to)}`}
          ${
            move.state === "waiting"
              ? html`<gw-button
                  slot="actions"
                  size="small"
                  appearance="outlined"
                  variant="neutral"
                  @click=${() => registry.set(cancelMove, move.id)}
                  >Cancel move</gw-button
                >`
              : nothing
          }
        </gw-alert>
      </div>`;

    if (refusal !== null)
      return html`<div class="unavailable-wrap move-strip">
        <gw-alert tone="warning">${refusal}</gw-alert>
      </div>`;

    const failed =
      session === null || !AsyncResult.isSuccess(this.#moves.value)
        ? undefined
        : this.#moves.value.value.moves.find(
            (each) =>
              each.state === "failed" &&
              each.session === session.id &&
              each.from === session.machine,
          );

    return failed === undefined
      ? nothing
      : html`<div class="unavailable-wrap move-strip">
          <gw-alert tone="danger"
            >Moving to ${capitalise(failed.to)} failed:
            ${failed.message ?? "it stopped"}</gw-alert
          >
        </div>`;
  }

  /**
   * "Move all to Station": one per other machine that's on and has sessions,
   * which moves the ones it used in the last day, for the end of the day.
   * Made again only when the sessions, the moves or which machines are on
   * change.
   */
  #moveAllItems(
    sessions: ReadonlyArray<Api.ChatSessionSummary>,
  ): ReadonlyArray<MenuItem> {
    const moves = this.#moves.value;
    const online = this.#onlineMachines();
    const onlineKey = [...online].join(",");
    const cached = this.#moveAllCache;

    if (
      cached !== null &&
      cached.sessions === sessions &&
      cached.moves === moves &&
      cached.online === onlineKey
    )
      return cached.result;

    const [home] = AsyncResult.isSuccess(moves) ? moves.value.targets : [];
    const targets = AsyncResult.isSuccess(moves) ? moves.value.targets : [];

    // Which of its sessions are from the last day is the server's to say
    const from =
      home === undefined
        ? []
        : [
            ...new Set(
              sessions.flatMap((each) =>
                each.machine !== home &&
                each.pane === undefined &&
                each.parentID === null &&
                !each.archived &&
                online.has(each.machine) &&
                targets.includes(each.machine)
                  ? [each.machine]
                  : [],
              ),
            ),
          ];

    const result = from.map((machine) => ({
      value: `${machine}\0${home}`,
      label: `Move ${capitalise(machine)}'s to ${capitalise(home ?? "")}`,
      description: `Every session ${capitalise(machine)} used today, each with its workers, subagents and changes`,
      icon: phArrowsLeftRight,
    }));

    this.#moveAllCache = { sessions, moves, online: onlineKey, result };

    return result;
  }

  #moveAllCache: {
    readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
    readonly moves: unknown;
    readonly online: string;
    readonly result: ReadonlyArray<MenuItem>;
  } | null = null;

  /**
   * The panel's ⋮ in its title row, beside Collapse all: what acts on the
   * sessions as a whole, Select to archive many at once and the Move all
   * moves.
   */
  #renderPanelMore(slot?: string) {
    const moves = this.#moveAllItems(this.#sessionsTree().list);

    const items = this.#panelMoreItems.get(
      moves.map((item) => item.value).join("\n"),
      () => [
        {
          value: "select",
          label: "Select sessions",
          description: "Tick sessions to archive many at once",
          icon: phChecks,
        },
        ...moves.map((item, index) => ({ ...item, separator: index === 0 })),
      ],
    );

    return html`<gw-menu-button
      class="panel-more"
      slot=${slot ?? nothing}
      size="small"
      appearance="plain"
      labels="hide"
      label="More"
      title="More"
      icon=${phDotsThreeVertical}
      .items=${items}
      @select=${(event: Event) => {
        const picked = chosen(event);

        if (picked === "select") {
          this.#select([]);

          return;
        }

        const [from = "", to = ""] = picked.split("\0");

        if (from === "" || to === "") return;

        registry.set(moveAllSessions, { from, to });
        this.#sessionsSheet?.close();
      }}
    ></gw-menu-button>`;
  }

  readonly #panelMoreItems = new Keyed<ReadonlyArray<MenuItem>>();

  /**
   * Archives sessions, each on its machine, leaving the open one for the
   * default coordinator when it's among them, and leaves Select.
   */
  #archiveSessions(sessions: ReadonlyArray<Api.ChatSessionRef>) {
    registry.set(archiveChatSessions, sessions);

    if (sessions.some((each) => each.id === this.#sessionId)) {
      this.#sessionId = "";
      this.#sessionMachine = "";
      localStorage.removeItem(sessionKey);
      localStorage.removeItem(machineKey);
    }

    this.#leaveSelect();
  }

  /**
   * Select in Sessions & subagents: whether it's on, ticking rows instead of
   * opening them, and the ticked rows' values.
   */
  #selecting = false;

  #selected: ReadonlyArray<string> = [];

  /** Turns Select on with these rows ticked. */
  #select(values: ReadonlyArray<string>) {
    this.#selecting = true;
    this.#selected = values;
    this.requestUpdate();
  }

  #leaveSelect() {
    if (!this.#selecting) return;

    this.#selecting = false;
    this.#selected = [];
    this.requestUpdate();
  }

  /** Ticks or unticks a row, one that can be archived, while Select is on. */
  #toggleSelected(value: string, list: ReadonlyArray<Api.ChatSessionSummary>) {
    const session = list.find(
      (each) => encodeSessionOption(each.machine, each.id) === value,
    );

    if (session === undefined || !canArchive(session)) return;

    this.#selected = this.#selected.includes(value)
      ? this.#selected.filter((each) => each !== value)
      : [...this.#selected, value];
    this.requestUpdate();
  }

  /** Tells, once, which sessions an archive couldn't archive. */
  #tellArchiveFailures() {
    const result = this.#archiving.value;

    if (!AsyncResult.isSuccess(result) || result.value === this.#archiveTold)
      return;

    this.#archiveTold = result.value;

    const { failed } = result.value;
    const [first] = failed;

    if (first === undefined) return;

    const titles = new Map(
      this.#sessionsTree().every.map(
        (each) =>
          [encodeSessionOption(each.machine, each.id), each.title] as const,
      ),
    );

    const titleOf = (each: { readonly id: string; readonly machine: string }) =>
      titles.get(encodeSessionOption(each.machine, each.id)) ?? each.id;

    this.#toaster ??= document.body.appendChild(
      document.createElement("gw-toaster"),
    );

    this.#toaster.show(
      failed.length === 1
        ? `Couldn't archive ${titleOf(first)}: ${first.error}`
        : `Couldn't archive ${failed.length} sessions: ${failed.map(titleOf).join(", ")}`,
      "danger",
    );
  }

  #toaster: GwToaster | undefined;

  /**
   * Sessions & subagents: the search, Repo choice, archived toggle and the
   * coordinator, worker and subagent tree, running to the panel's bottom,
   * each session's actions in its row's menu. Drawn once, in the docked
   * column or in the sheet over the chat.
   */
  #renderSessionsPanel() {
    const meta = this.#meta.value;
    const session = meta.session;

    const activeValue =
      session !== null ? encodeSessionOption(session.machine, session.id) : "";

    const { every, machines, list, loadingMachines, options } =
      this.#sessionsTree();

    const repoOptions = memoRepoOptions(
      every,
      machines,
      AsyncResult.isSuccess(this.#repos.value) ? this.#repos.value.value : [],
      this.#sessionRepoKept,
    );

    const folds = this.#sessionFolds;
    const rows = this.#rowMenus(options, list);
    const selecting = this.#selecting;

    return html`<div
      class="sessions-panel"
      @keydown=${(event: KeyboardEvent) => {
        // Esc leaves Select before it closes the panel over the chat
        if (
          event.key !== "Escape" ||
          !this.#selecting ||
          event.defaultPrevented
        )
          return;

        event.preventDefault();
        event.stopPropagation();
        this.#leaveSelect();
      }}
    >
      <gw-option-list
        class="sessions-list"
        search
        foldable
        ${ref(this.#bindSessionsList)}
        label="Sessions and subagents"
        placeholder="Search sessions & subagents…"
        no-match-label="No matching sessions"
        menu-label="Session actions"
        ?multiple=${selecting}
        .values=${this.#selected}
        .value=${activeValue}
        .options=${rows}
        .folded=${folds}
        @menu-select=${(event: Event) => {
          const picked = chosenFromRow(event);

          const row =
            picked === null
              ? undefined
              : list.find(
                  (each) =>
                    encodeSessionOption(each.machine, each.id) === picked.value,
                );

          if (picked !== null && row !== undefined)
            this.#sessionAction(picked.item, row, null);
        }}
        @fold=${(event: Event) => {
          const target = event.currentTarget;

          if (target instanceof GwOptionList)
            this.#setSessionFolds(target.folded);
        }}
        @pick=${(event: Event) => {
          const picked = chosen(event);

          if (picked === "" || picked.startsWith("offline:")) return;

          if (this.#selecting) {
            this.#toggleSelected(picked, list);

            return;
          }

          const { machine, id } = decodeSessionOption(picked);

          if (id !== "") this.#selectSession(id, machine);
        }}
      >
        <div slot="filters" class="session-filters">
          ${
            selecting
              ? html`<upkeep-session-select
                  .sessions=${list}
                  .selected=${this.#selected}
                  .list=${this.#sessionsList}
                  ?busy=${AsyncResult.isWaiting(this.#archiving.value)}
                  @selection-change=${(event: Event) => {
                    if (event instanceof SelectionChange)
                      this.#select(event.values);
                  }}
                  @selection-done=${() => this.#leaveSelect()}
                  @archive-selected=${(event: Event) => {
                    if (event instanceof ArchiveSelected)
                      this.#archiveSessions(event.sessions);
                  }}
                ></upkeep-session-select>`
              : nothing
          }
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
          <gw-select
            class="repo-select"
            label="Repo"
            inline-label
            search="always"
            size="small"
            no-match-label="No matching repos"
            .options=${repoOptions}
            .value=${this.#sessionRepo}
            @change=${(event: Event) => {
              const target = event.currentTarget;

              const value =
                target instanceof GwSelect ? target.value : allRepos;

              this.#sessionRepo = value;
              this.#sessionRepoKept =
                repoOptions.find((each) => each.value === value) ?? null;
              this.requestUpdate();
            }}
          ></gw-select>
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
    </div>`;
  }

  /**
   * The sessions Sessions & subagents lists: every machine's once they've
   * come, otherwise this one's, then those of the Repo chosen, with the tree
   * drawn from them.
   */
  #sessionsTree() {
    const meta = this.#meta.value;

    const merged = AsyncResult.isSuccess(this.#allSessions.value)
      ? this.#allSessions.value.value
      : null;

    const every =
      merged !== null &&
      (merged.sessions.length > 0 || merged.machines.length > 0)
        ? merged.sessions
        : meta.sessions;

    const machines = merged?.machines ?? noMachines;
    const list = memoRepoSessions(every, this.#sessionRepo);

    return {
      every,
      machines,
      list,
      loadingMachines: merged?.loadingMachines ?? [],
      options: memoSessionTreeOptions(list, machines),
    };
  }

  /**
   * Folds every branch of Sessions & subagents while any is open, else
   * unfolds them all, from the panel's title row. It goes by the folds kept,
   * whatever a search has unfolded for a while, and isn't drawn without
   * branches.
   */
  #renderFoldAll(slot?: string) {
    const branches = branchValues(this.#sessionsTree().options);

    if (branches.length === 0) return nothing;

    const folds = this.#sessionFolds;
    const anyOpen = branches.some((value) => !folds.includes(value));
    const label = anyOpen ? "Collapse all" : "Expand all";

    return html`<gw-button
      class="fold-all"
      slot=${slot ?? nothing}
      size="small"
      appearance="plain"
      variant="neutral"
      labels="hide"
      label=${label}
      title=${label}
      icon=${anyOpen ? phArrowsInLineVertical : phArrowsOutLineVertical}
      @click=${() =>
        this.#setSessionFolds(
          anyOpen
            ? [...folds, ...branches]
            : folds.filter((value) => !branches.includes(value)),
        )}
      >${label}</gw-button
    >`;
  }

  #renderRenamePopover() {
    const session = this.#actionSession ?? this.#meta.value.session;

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
          .options=${sessionKinds}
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
          .options=${this.#runsOnOptions.get(
            known.map((each) => `${each}:${offline.has(each)}`).join(","),
            () =>
              known.map((each) => ({
                value: each,
                label: capitalise(each),
                disabled: offline.has(each),
              })),
          )}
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
                .items=${this.#orderItems.get(
                  order.map((each) => `${each}:${offline.has(each)}`).join(","),
                  () =>
                    order.map((each) => ({
                      value: each,
                      label: capitalise(each),
                      ...(offline.has(each) && { description: "Offline now" }),
                    })),
                )}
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
    const actions = this.#headerActions(session, sessionInRail);

    const listed =
      loading && session === null ? this.#listedSession() : undefined;

    const sendFailed = this.#sending.value;
    const drawerCount = this.#drawerBadgeCount();
    const sessionsDocked = this.#sessionsDocked;

    const sessionsShown = sessionsDocked || this.#sessionsSheet?.open === true;

    const sessionsLabel = `${sessionsShown ? "Hide" : "Show"} sessions & subagents`;

    const drawerLabel = this.#isWide
      ? this.#railCollapsed
        ? "Show side panel"
        : "Hide side panel"
      : drawerCount > 0
        ? `Open side panel (${drawerCount})`
        : "Open side panel";

    return html`<div
        class="shell ${this.#railCollapsed ? "" : "rail-open"} ${
          sessionsDocked ? "sessions-docked" : ""
        } ${this.#arriving === null ? "" : `arriving-${this.#arriving}`}"
        @open-task=${this.#handleRailOpenTask}
        @open-thread=${this.#handleOpenThread}
        @select-session=${this.#handleRailSelectSession}
      >
        ${
          sessionsDocked
            ? html`<aside
                  class="sessions-column"
                  id="sessions-panel"
                  aria-labelledby="sessions-heading"
                >
                  <div class="sessions-heading">
                    <h2 id="sessions-heading">Sessions & subagents</h2>
                    ${this.#renderFoldAll()} ${this.#renderPanelMore()}
                  </div>
                  ${this.#renderSessionsPanel()}
                </aside>
                <gw-resize-handle
                  class="panel-handle sessions"
                  data-panel="sessions"
                  label="Resize sessions & subagents"
                  ${ref(this.#bindSessionsHandle)}
                  @input=${this.#onPanelInput}
                  @change=${this.#onPanelChange}
                  @cancel=${this.#onPanelCancel}
                  @reset=${this.#onPanelReset}
                ></gw-resize-handle>`
            : nothing
        }
        <section class="conversation" @click=${this.#onConversationClick}>
          <header class="chat-bar">
            <div class="chat-title">
              <button
                type="button"
                class="session-switcher"
                title=${sessionsLabel}
                aria-expanded=${sessionsShown ? "true" : "false"}
                @click=${() => this.#toggleSessions()}
              >
                ${icon(phSidebar)}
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
                ? nothing
                : this.#renderSessionActions(session, actions.inline)
            }
            <div class="bar-actions">
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                labels="auto"
                labels-below="44rem"
                label="New session"
                icon=${phPlus}
                title="Start a new project or coordinator session"
                @click=${(event: Event) =>
                  this.#openNewSession(event.currentTarget)}
                >New</gw-button
              >
              ${this.#renderMore(session, actions.overflow, actions.archive)}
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

          ${this.#renderMoveStrip(session)}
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

        ${
          this.#isWide && !this.#railCollapsed
            ? html`<gw-resize-handle
                class="panel-handle rail"
                data-panel="rail"
                grow="start"
                label="Resize side panel"
                ${ref(this.#bindRailHandle)}
                @input=${this.#onPanelInput}
                @change=${this.#onPanelChange}
                @cancel=${this.#onPanelCancel}
                @reset=${this.#onPanelReset}
              ></gw-resize-handle>`
            : nothing
        }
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

      ${this.#renderRenamePopover()} ${this.#renderMovePopover()}
      ${this.#renderNewSessionPopover()} ${this.#renderModelPopover()}

      <gw-sheet
        class="sessions-drawer"
        heading="Sessions & subagents"
        side="start"
        live
        ${ref((element) => {
          this.#sessionsSheet =
            element instanceof GwSheet ? element : undefined;
        })}
        @close=${() => this.requestUpdate()}
      >
        ${sessionsDocked ? nothing : this.#renderFoldAll("actions")}
        ${sessionsDocked ? nothing : this.#renderPanelMore("actions")}
        ${sessionsDocked ? nothing : this.#renderSessionsPanel()}
      </gw-sheet>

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
  }
}
