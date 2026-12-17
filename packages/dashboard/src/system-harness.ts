/**
 * The shared harness of the dashboard's Tear browser system tests, one suite
 * per area (`Chat`, `Rail`, `TaskDrawer`, `Links`, `Header`, `Sessions` and
 * `Issues` `.system.ts`), so a change runs only its own area's suite.
 *
 * It holds what every suite needs: the built dashboard (`<upkeep-app>`) in
 * headless Chromium under `@anomaly/tear-browser`, Tear's `api` stand-in
 * service answering HTTP and SSE endpoints deterministically in band with the
 * fixtures below, every action a suite can take, one snapshot of the page,
 * the model state those actions keep, and the checks that hold in every area:
 * no page errors, the page never scrolling or growing past the window, loading
 * in parts (the frame at once, skeletons shaped like each part, never one
 * generic card), the chat and rail never redrawn whole, no skeleton for a
 * session already read in this tab, and no task drawer's worker preview left
 * streaming once the drawer has closed.
 *
 * A suite is `dashboardTest({ id, choices, check })`: its area's actions and
 * its area's invariants, on top of these.
 */
import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type DeepReadonly,
  type OpenCall,
  type ReplyPart,
  type World,
} from "@anomaly/tear/mbt";
import { browser, type Page } from "@anomaly/tear-browser";
import { distDir } from "./dist-dir";
import { Api, type Domain } from "@upkeep/api";
import { Match, Option, Schema } from "effect";

export type UiAction =
  | { kind: "openTask" }
  | { kind: "togglePreview" }
  | { kind: "openWorkerFromTask" }
  | { kind: "toggleSessions" }
  | { kind: "toggleRail" }
  | { kind: "pickSession"; session: "ses_coord" | "ses_worker" | "ses_desktop" }
  | {
      kind: "deepLinkSession";
      session: "ses_worker" | "ses_desktop";
      machine: "station" | "desktop";
    }
  | { kind: "sendDesktopMessage" }
  | { kind: "sendWhileWorking"; via: "click" | "contextmenu" }
  | { kind: "enterTwice"; texts: readonly [string, string] }
  | { kind: "pickSendMenu"; pick: "steer" | "queue" }
  | { kind: "openMove" }
  | { kind: "pickMoveTarget"; to: "station" | "desktop" | "laptop" }
  | { kind: "cancelMove" }
  | { kind: "openPanelMore" }
  | { kind: "closePanelMore" }
  | { kind: "moveAll" }
  | { kind: "foldBranch"; value: string; searching: boolean }
  | { kind: "foldAll"; branches: ReadonlyArray<string> }
  | { kind: "searchSessions"; query: string }
  | { kind: "pickRepo"; value: string }
  | { kind: "openRowMenu"; value: string; by: "right-click" | "more" }
  | { kind: "pickRowMenu"; value: string; item: "archive" | "select-like" }
  | {
      kind: "pickRowMenu";
      value: string;
      item: "show";
      session: "ses_coord" | "ses_worker" | "ses_desktop";
    }
  | { kind: "closeRowMenu" }
  | { kind: "selectSessions" }
  | { kind: "tickRow"; value: string }
  | { kind: "openPresets" }
  | { kind: "pickPreset"; value: string }
  | { kind: "askArchive" }
  | {
      kind: "answerArchive";
      answer: "archive" | "cancel";
      ticked: ReadonlyArray<string>;
    }
  | { kind: "leaveSelect"; by: "done" | "escape" }
  | { kind: "openInboxThread" }
  | { kind: "pickInboxChoice"; label: "Local" | "Server" }
  | { kind: "answerPrompt"; decision: "once" | "always" | "reject" }
  | {
      kind: "openLink";
      id: "link-issue" | "link-pr" | "link-inbox" | "link-inbox-missing";
    }
  | { kind: "closeLinkTab"; label: string }
  | { kind: "toggleToolGroup" }
  | { kind: "toggleToolRow" }
  | { kind: "toggleThought" }
  | { kind: "resize"; to: ViewportSize }
  | { kind: "openAllDetails" }
  | { kind: "pickMenuDetails" }
  | { kind: "openCaptureFromMenu"; from: "chat" | "jobs" }
  | { kind: "submitCapture" }
  | { kind: "goChat" }
  | { kind: "openVersion" }
  | { kind: "openReport" }
  | { kind: "exportReport"; format: "html" | "markdown" }
  | { kind: "scrollUp" }
  | { kind: "scrollToBottom" }
  | { kind: "clickJumpToLatest" }
  | { kind: "openIssues" }
  | { kind: "pickIssuesOwner"; value: string }
  | { kind: "launchIssue" }
  | { kind: "reloadPage" }
  | { kind: "reloadWithAttachment" }
  | { kind: "sendRestored" }
  | { kind: "settleIssues" }
  | { kind: "closeSheet" }
  | { kind: "hoverTask"; task: SummaryTask; by: "pointer" | "focus" }
  | { kind: "passOverTask" }
  | { kind: "leaveTask" }
  | { kind: "resizePanel"; panel: DockedPanel; how: PanelResize };

/** A docked panel with a resize handle on its edge. */
export type DockedPanel = "sessions" | "rail";

/**
 * How a resize action moves a docked panel's handle: dragged wider or
 * narrower by 96px, dragged 800px wider (past its most), one arrow key step
 * wider or narrower, or reset with a double click.
 */
export type PanelResize =
  "drag-wider" | "drag-narrower" | "drag-far" | "wider" | "narrower" | "reset";

/** How far each resize moves a handle, wider positive, in pixels. */
const panelSteps: Record<Exclude<PanelResize, "reset">, number> = {
  "drag-wider": 96,
  "drag-narrower": -96,
  "drag-far": 800,
  wider: 16,
  narrower: -16,
};

/** The width a resize action leaves a panel at, from where its handle was. */
export const panelResized = (
  how: PanelResize,
  before: {
    readonly value: number;
    readonly min: number;
    readonly max: number;
  },
  fallback: number,
) =>
  how === "reset"
    ? fallback
    : Math.min(
        before.max,
        Math.max(before.min, before.value + panelSteps[how]),
      );

/**
 * The width the side panel's sections need for two columns (railGridMinRem,
 * 33.5rem). Its default is this plus what sits around them (the snapshot's
 * railInset), rounded up.
 */
export const railDefaultWidth = 536;

/** The Sessions & subagents panel's default width docked (22rem). */
export const sessionsDefaultWidth = 352;

/** The width the chat keeps beside docked panels (46rem). */
export const chatReadableWidth = 736;

/** The rail's two task cards: one whose summary is cut off, one that fits. */
export type SummaryTask = "long" | "short";

const summaryTaskTitles: Record<SummaryTask, string> = {
  long: "Tidy the release notes",
  short: "Fix login flow",
};

export type ViewportSize = "huge" | "tall" | "wide" | "narrow" | "phone";

const wideViewport = { width: 1280, height: 800 };

const viewports: Record<
  ViewportSize,
  { readonly width: number; readonly height: number }
> = {
  // A big monitor: the side panel takes the width the chat leaves
  huge: { width: 2000, height: 800 },
  // A big monitor turned upright, so the panel's sections fit its height
  tall: { width: 2000, height: 2400 },
  wide: wideViewport,
  narrow: { width: 800, height: 800 },
  // A phone upright
  phone: { width: 390, height: 800 },
};

/** What the Steer and Queue checks send while the agent works. */
const pingWhileWorking = "ping while working";

/** What starts every text the quick-pair check types, so its sends are told apart. */
export const quickPrefix = "quick ";

/** The side panel's fixed width before it grew into spare width (21rem). */
export const fixedRailWidth = 336;

export type Action =
  | { readonly ui: UiAction }
  | {
      readonly api: {
        readonly call: string;
        readonly part: ReplyPart;
        /** For an event on the chat events stream, the chat it's for. */
        readonly chat?: string;
        /** For the coordinator starting (true) or stopping work, the event saying so. */
        readonly coord?: boolean;
      };
    };

export const apiAction = (
  call: string,
  part: ReplyPart,
  chat?: string,
): Action => ({
  api: { call, part, ...(chat !== undefined && { chat }) },
});

export interface SessionTreeNode {
  readonly value: string;
  readonly label?: string;
  readonly description?: string;
  readonly group?: string;
  readonly chip?: string;
  readonly chipTone?: string;
  /** The row's chip shows the session working. */
  readonly chipBusy?: boolean;
  readonly disabled?: boolean;
  readonly menu?: ReadonlyArray<RowMenuItem>;
  readonly children?: ReadonlyArray<SessionTreeNode>;
}

/** An item of a Sessions & subagents row's menu, as the row holds or draws it. */
export interface RowMenuItem {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
}

const RowMenuItemSchema = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  disabled: Schema.optionalKey(Schema.Boolean),
  danger: Schema.optionalKey(Schema.Boolean),
});

const SessionTreeNodeSchema: Schema.Codec<SessionTreeNode> = Schema.Struct({
  value: Schema.String,
  label: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  chip: Schema.optionalKey(Schema.String),
  chipTone: Schema.optionalKey(Schema.String),
  chipBusy: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  menu: Schema.optionalKey(Schema.Array(RowMenuItemSchema)),
  children: Schema.optionalKey(
    Schema.Array(Schema.suspend(() => SessionTreeNodeSchema)),
  ),
});

const SnapSchema = Schema.Struct({
  pageErrors: Schema.Array(Schema.String),
  composerVisible: Schema.Boolean,
  switcherText: Schema.String,
  metaGap: Schema.NullOr(Schema.Number),
  /** Sessions & subagents is open in its sheet over the chat. */
  switcherOpen: Schema.Boolean,
  /** Sessions & subagents is docked beside the chat. */
  sessionsDocked: Schema.Boolean,
  /** Sessions & subagents is still loading another machine's sessions. */
  sessionsLoading: Schema.Boolean,
  /** The side panel is open in its drawer over the chat. */
  railDrawerOpen: Schema.Boolean,
  sessionTree: Schema.Array(SessionTreeNodeSchema),
  /** The Sessions & subagents branches the list holds folded. */
  sessionsFolded: Schema.Array(Schema.String),
  /** The folded branches the browser keeps, or null before any are kept. */
  savedSessionFolds: Schema.NullOr(Schema.Array(Schema.String)),
  /** The collapse or expand all button's label, or null when it isn't drawn. */
  foldAllLabel: Schema.NullOr(Schema.String),
  /**
   * Where that button is: `title-row` icon-only in the panel's title row,
   * `with-text` showing its text, `elsewhere`, or null when it isn't drawn.
   */
  foldAllPlace: Schema.NullOr(Schema.String),
  /** What's typed in the Sessions & subagents search. */
  sessionsSearch: Schema.String,
  /** The Repo choice's options, or empty when it isn't drawn. */
  repoOptions: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String,
      description: Schema.optionalKey(Schema.String),
      chip: Schema.optionalKey(Schema.String),
      chipBusy: Schema.optionalKey(Schema.Boolean),
      keywords: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  /** The Repo chosen, or null when the choice isn't drawn. */
  repoValue: Schema.NullOr(Schema.String),
  assistantTexts: Schema.Array(Schema.String),
  taskLinkVisible: Schema.Boolean,
  taskSheetOpen: Schema.Boolean,
  taskFoldVisible: Schema.Boolean,
  workerOpenButtonVisible: Schema.Boolean,
  inboxThreadLinkVisible: Schema.Boolean,
  /** The side panel's Inbox sections, in order, each with its threads' subjects. */
  inboxSections: Schema.Array(
    Schema.Struct({ id: Schema.String, subjects: Schema.Array(Schema.String) }),
  ),
  inboxSheetOpen: Schema.Boolean,
  inboxCheckedChoice: Schema.NullOr(Schema.String),
  linkTabs: Schema.Array(Schema.String),
  linkThreadTexts: Schema.Array(Schema.String),
  toolGroupPresent: Schema.Boolean,
  toolGroupOpen: Schema.Boolean,
  toolRowPresent: Schema.Boolean,
  toolRowOpen: Schema.Boolean,
  toolDetailVisible: Schema.Boolean,
  captureSheetOpen: Schema.Boolean,
  captureHeaderButton: Schema.Boolean,
  onJobsPage: Schema.Boolean,
  /** The report page is showing its entry. */
  onReportPage: Schema.Boolean,
  /** Which export buttons the report page draws, by format. */
  reportExportButtons: Schema.Array(Schema.String),
  /** The export buttons reported a failure. */
  reportExportFailed: Schema.Boolean,
  toolSpinner: Schema.NullOr(
    Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  ),
  statusRows: Schema.Array(
    Schema.Struct({ label: Schema.String, text: Schema.String }),
  ),
  prompts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      buttons: Schema.Array(Schema.String),
      title: Schema.String,
      command: Schema.NullOr(Schema.String),
      where: Schema.String,
      exposure: Schema.NullOr(Schema.String),
      reach: Schema.NullOr(Schema.String),
      chip: Schema.NullOr(Schema.String),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
  headerTitle: Schema.String,
  railSessionTitle: Schema.NullOr(Schema.String),
  menuItems: Schema.Array(Schema.Struct({ label: Schema.String })),
  detailsSheetOpen: Schema.Boolean,
  detailsSheetHeading: Schema.NullOr(Schema.String),
  railMachine: Schema.NullOr(Schema.String),
  detailsMachine: Schema.NullOr(Schema.String),
  railCheckIn: Schema.NullOr(Schema.String),
  detailsCheckIn: Schema.NullOr(Schema.String),
  railMetaRows: Schema.Array(
    Schema.Struct({ label: Schema.String, text: Schema.String }),
  ),
  detailsMetaRows: Schema.Array(
    Schema.Struct({ label: Schema.String, text: Schema.String }),
  ),
  workerSubs: Schema.Array(Schema.String),
  taskWorkerPill: Schema.NullOr(Schema.String),
  taskSections: Schema.Array(
    Schema.Struct({
      heading: Schema.String,
      rows: Schema.Array(Schema.String),
    }),
  ),
  brandText: Schema.String,
  viewportWidth: Schema.Number,
  commandLabel: Schema.String,
  commandLabelClipped: Schema.Boolean,
  chatTitle: Schema.String,
  chatTitleClipped: Schema.Boolean,
  chatTitleWidth: Schema.Number,
  chatBarOverlap: Schema.Boolean,
  composerToolbar: Schema.Array(Schema.String),
  composerOverlap: Schema.Boolean,
  sendMenuItems: Schema.Array(Schema.String),
  versionButton: Schema.Boolean,
  versionSheetOpen: Schema.Boolean,
  versionShown: Schema.NullOr(Schema.String),
  commitRows: Schema.Array(
    Schema.Struct({ sha: Schema.String, place: Schema.String }),
  ),
  chatPresent: Schema.Boolean,
  chatBarVisible: Schema.Boolean,
  railVisible: Schema.Boolean,
  transcriptSkeleton: Schema.Boolean,
  railTaskSkeleton: Schema.Boolean,
  genericSkeletons: Schema.Number,
  idleAnimations: Schema.Array(Schema.String),
  chatsSeen: Schema.Number,
  railsSeen: Schema.Number,
  logScrollTop: Schema.Number,
  logScrollHeight: Schema.Number,
  logClientHeight: Schema.Number,
  jumpToLatestVisible: Schema.Boolean,
  docScrollTop: Schema.Number,
  docScrollHeight: Schema.Number,
  windowHeight: Schema.Number,
  statusGap: Schema.NullOr(Schema.Number),
  popoverOptionsKept: Schema.Boolean,
  thoughtToggle: Schema.Boolean,
  openThoughts: Schema.Array(
    Schema.Struct({
      scrollHeight: Schema.Number,
      clientHeight: Schema.Number,
    }),
  ),
  /** Each task card's summary in the rail, by its task's title. */
  taskSummaries: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      /** The card is hovered or holds the focus. */
      open: Schema.Boolean,
      clientHeight: Schema.Number,
      scrollHeight: Schema.Number,
      lineClamp: Schema.String,
    }),
  ),
  /** Whether the long summary grew while the pointer only passed over it. */
  passOverGrew: Schema.NullOr(Schema.Boolean),
  issuesListed: Schema.Boolean,
  issuesOwner: Schema.NullOr(Schema.String),
  issuesRepos: Schema.Array(Schema.String),
  issuesRepoOptions: Schema.Array(Schema.String),
  railWidth: Schema.Number,
  /**
   * How much wider the side panel is than its sections: its border, its
   * scroller's padding and the room it keeps for a scrollbar.
   */
  railInset: Schema.Number,
  /** How many columns the side panel's sections and session take. */
  railColumns: Schema.Number,
  /**
   * Each docked panel's resize handle: its width and range, where Reset puts
   * it, how wide the panel is drawn and the width the browser keeps for it.
   */
  panelHandles: Schema.Array(
    Schema.Struct({
      panel: Schema.String,
      value: Schema.Number,
      min: Schema.Number,
      max: Schema.Number,
      fallback: Schema.Number,
      shown: Schema.Number,
      stored: Schema.NullOr(Schema.String),
    }),
  ),
  /** Where the handle the last resize action moved was before it. */
  panelBefore: Schema.NullOr(
    Schema.Struct({
      panel: Schema.String,
      value: Schema.Number,
      min: Schema.Number,
      max: Schema.Number,
    }),
  ),
  /** How wide the chat is drawn. */
  chatWidth: Schema.Number,
  /**
   * The space above each of the side panel's sections in its column: from
   * the panel's top for the first, from the bottom of the one above after.
   */
  railStackGaps: Schema.Array(Schema.Number),
  /** The heights of the side panel's sections, in reading order. */
  railSectionHeights: Schema.Array(Schema.Number),
  /** The gap between stacked sections (--gw-space-4), in pixels. */
  railGap: Schema.Number,
  /** The height the side panel shows without scrolling, in pixels. */
  railRoom: Schema.Number,
  /** The height of the side panel's sections as laid out now, in pixels. */
  railHeight: Schema.Number,
  sessionActionsInline: Schema.Number,
  /** Every item in the chat header's ⋮, in order, with the lines between groups. */
  moreItems: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String,
      separator: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /**
   * The chat header's shown controls, left to right: `switcher`, `details`,
   * a session action's label, `new`, `more` or `panel`.
   */
  headerControls: Schema.Array(Schema.String),
  /** The machine picker "Move to another machine" opens, and its machines. */
  movePopoverOpen: Schema.Boolean,
  moveTargets: Schema.Array(
    Schema.Struct({ label: Schema.String, description: Schema.String }),
  ),
  /** The open session's move, above the transcript, and its Cancel. */
  moveStrip: Schema.NullOr(Schema.String),
  moveCancelVisible: Schema.Boolean,
  /** Whether "Move to another machine" is greyed out, or null without it. */
  moveItemDisabled: Schema.NullOr(Schema.Boolean),
  /**
   * The panel's ⋮ in Sessions & subagents, or null while it isn't drawn:
   * its accessible name, its items, whether its menu is open, and where it
   * is (`title-row` icon-only in the panel's title row, or `elsewhere`).
   */
  panelMore: Schema.NullOr(
    Schema.Struct({
      label: Schema.String,
      items: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          disabled: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      open: Schema.Boolean,
      place: Schema.String,
    }),
  ),
  /** Whether the Sessions & subagents panel still has a foot under the tree. */
  sessionsFoot: Schema.Boolean,
  /**
   * The Sessions & subagents row whose menu is open, by its value, with the
   * items it draws, or null while none is.
   */
  rowMenu: Schema.NullOr(
    Schema.Struct({
      for: Schema.String,
      items: Schema.Array(RowMenuItemSchema),
    }),
  ),
  /**
   * Select in Sessions & subagents while its bar shows, or null: the count it
   * says, the rows the list ticks, the Select menu's items and whether it's
   * open, and the Archive dialog's heading and titles while it's open.
   */
  select: Schema.NullOr(
    Schema.Struct({
      count: Schema.String,
      ticked: Schema.Array(Schema.String),
      presets: Schema.Array(
        Schema.Struct({
          value: Schema.String,
          label: Schema.String,
          disabled: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      presetsOpen: Schema.Boolean,
      archiveDisabled: Schema.Boolean,
      dialog: Schema.NullOr(
        Schema.Struct({
          heading: Schema.String,
          titles: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  previews: Schema.Array(
    Schema.Struct({
      session: Schema.String,
      text: Schema.String,
      loading: Schema.Boolean,
      expanded: Schema.Boolean,
      onScreen: Schema.Boolean,
    }),
  ),
});

export type Snap = typeof SnapSchema.Type;

export const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

/** The chat header ⋮'s own items, before the session's, by value. */
export const appMoreValues = ["new", "issues", "catch-up", "settings"];

/** The session actions, inline or in ⋮, offer "Session details". */
export const hasDetailsItem = (snap: Snap) =>
  snap.menuItems.some((item) => item.label === "Session details");

/** Resizing to each viewport size the window isn't at now. */
export const resizeChoices = (
  w: { readonly state: Ref },
  weight?: number,
): ReadonlyArray<Choice<Action>> =>
  (["huge", "wide", "narrow"] as const).flatMap((to) =>
    to ===
    (w.state.tall
      ? "tall"
      : w.state.huge
        ? "huge"
        : w.state.phone || w.state.narrow
          ? "narrow"
          : "wide")
      ? []
      : [choice<Action>({ ui: { kind: "resize", to } }, weight)],
  );

export interface Ref {
  readonly startedSse: ReadonlyArray<string>;
  readonly chatGetCount: number;
  readonly chatGetCountAtStreamStart: number | null;
  readonly streamStep: number;
  readonly streamPromoted: boolean;
  readonly activeSession: "ses_coord" | "ses_worker" | "ses_desktop";
  readonly desktopMessageMachine: string | null;
  readonly pickedInboxChoice: string | null;
  readonly openLinks: ReadonlyArray<string>;
  readonly inboxRefreshed: boolean;
  readonly groupPin: boolean | null;
  readonly rowPin: boolean | null;
  readonly toolPinsStale: boolean;
  /** The viewport is narrow, so the side panel is a drawer. */
  readonly narrow: boolean;
  /** The viewport is a phone's upright width, narrow as well. */
  readonly phone: boolean;
  /** The `delivery` of each message the chat posted, in order. */
  readonly chatSends: ReadonlyArray<string>;
  /** The `delivery` each message sent while working should carry, in order. */
  readonly sendsExpected: ReadonlyArray<string>;
  /** A right-click on Send asked for the Steer and Queue menu. */
  readonly sendMenuAsked: boolean;
  /** The texts typed and sent with Enter twice in quick succession, in order. */
  readonly quickTyped: ReadonlyArray<string>;
  /** The texts of those the chat posted, in the order it posted them. */
  readonly quickSent: ReadonlyArray<string>;
  /** The viewport is a big monitor's, so the side panel has room to grow. */
  readonly huge: boolean;
  /** That big monitor is upright, tall enough for the panel's sections. */
  readonly tall: boolean;
  /** "All details" or the menu's "Session details" opened the sheet. */
  readonly detailsOpened: boolean;
  readonly captureSubmits: number;
  readonly captureRequests: number;
  readonly captureOpens: number;
  /** The report page has been opened. */
  readonly reportOpened: boolean;
  /** The formats the export buttons were pressed for, once each. */
  readonly reportExported: ReadonlyArray<"html" | "markdown">;
  /** Requests the export endpoints received. */
  readonly reportExportRequests: number;
  /** The version button opened its drawer, and nothing has closed it. */
  readonly versionOpened: boolean;
  /**
   * The viewport has changed size, or the side panel has been hidden, either
   * of which draws the rail afresh in its new place.
   */
  readonly resized: boolean;
  /** Another page has been opened, so coming back draws a new chat and rail. */
  readonly leftChat: boolean;
  /** Replies sent to `GET /api/tasks`; the rail shows task skeletons before any. */
  readonly tasksReplies: number;
  /** Sessions whose chat this tab has read, so switching back shows them at once. */
  readonly openedSessions: ReadonlyArray<string>;
  readonly reloadPhase: number;
  /** Whether the person has switched sessions yet. */
  readonly switched: boolean;
  /** Whether `GET /api/shepherd` has answered, so its rail count is known. */
  readonly shepherdAnswered: boolean;
  readonly userScrolledUp: boolean;
  /** No Plannotator Inbox is connected, so `GET /api/inbox/pairings` is empty. */
  readonly unpaired: boolean;
  /** A permission prompt waits in Needs you until it's answered. */
  readonly showPrompt: boolean;
  /** The decisions sent for it, in order. */
  readonly promptAnswers: ReadonlyArray<string>;
  /**
   * The task card the last hover action left open, "none" once it left, or
   * null while another action may have moved the pointer or the focus.
   */
  readonly summaryHover: SummaryTask | "none" | null;
  /** The Issues panel's owner filter as last chosen: "" is your own, "*" every owner. */
  readonly issuesOwner: string;
  readonly issuesOpened: boolean;
  /** An Issues panel answer was just sent, so the page hasn't drawn it yet. */
  readonly issuesFresh: boolean;
  /** The session the chat had selected when an issue was launched, and what the launch request named. */
  readonly askedLaunch: keyof typeof machineOfSession | null;
  readonly sentLaunch: IssueLaunchAsk | null;
  /** The session the main chat reads: "" for the default coordinator. */
  readonly mainKey: string;
  /** The task drawer is open. */
  readonly taskOpen: boolean;
  /** Steps taken since the task drawer last closed, and since it opened. */
  readonly sinceTaskClosed: number;
  readonly sinceTaskOpened: number;
  /**
   * The worker preview's latest read has answered, and how many of its parts
   * have streamed since, on the page's one chat events call.
   */
  readonly workerRead: boolean;
  readonly workerStep: number;
  /** The worker preview is expanded. */
  readonly previewExpanded: boolean;
  /** The move last picked in the dashboard, and the one its request asked for. */
  readonly askedMove: MoveAsk | null;
  readonly sentMove: MoveAsk | null;
  /** The move whose Cancel was pressed, and the one the request cancelled. */
  readonly askedCancel: string | null;
  readonly sentCancel: string | null;
  /** What "Move all" was pressed for, and what its request asked. */
  readonly askedMoveAll: { readonly from: string; readonly to: string } | null;
  readonly sentMoveAll: { readonly from: string; readonly to: string } | null;
  /** Sessions & subagents was hidden where it docks, as the browser keeps it. */
  readonly sessionsHidden: boolean;
  /** The side panel was hidden where it docks, as the browser keeps it. */
  readonly railHidden: boolean;
  /** Sessions & subagents is open over the chat. */
  readonly sessionsOverlay: boolean;
  /** The side panel is open in its drawer over the chat. */
  readonly railDrawer: boolean;
  /** The Sessions & subagents branches folded away, as the browser keeps them. */
  readonly sessionFolds: ReadonlyArray<string>;
  /** The Repo chosen in Sessions & subagents, by project ID: "" for All. */
  readonly sessionsRepo: string;
  /** The Sessions & subagents row whose menu is open, by its value. */
  readonly rowMenu: string | null;
  /** The panel's ⋮ menu is open. */
  readonly panelMoreOpen: boolean;
  /** The resize action just taken on a docked panel's handle, if the last action was one. */
  readonly panelResize: {
    readonly panel: DockedPanel;
    readonly how: PanelResize;
  } | null;
  /** Each docked panel's handle was moved since it was last reset, as the browser keeps it. */
  readonly panelSet: Readonly<Record<DockedPanel, boolean>>;
  /** The sessions Archive was asked for, from a row's menu or Select, and what was sent. */
  readonly askedArchive: ReadonlyArray<ArchiveAsk> | null;
  readonly sentArchive: ReadonlyArray<ArchiveAsk> | null;
  /** Select is on in Sessions & subagents. */
  readonly selecting: boolean;
  /** Select's menu of presets is open. */
  readonly presetsOpen: boolean;
  /** Select's Archive dialog is open. */
  readonly archiveDialog: boolean;
  /**
   * The preset the last step ticked with (a Select menu value, or
   * `title:<row>` for "Select all like this"), or null after any other step.
   */
  readonly lastPreset: string | null;
  /** Whether the coordinator works, as the server's sessions lists say since its last change. */
  readonly coordWorking: boolean;
  /**
   * What the coordinator's open chat last heard on its events, working or
   * not, or null when nothing has since its chat was last read.
   */
  readonly coordChatWorking: boolean | null;
}

export interface ArchiveAsk {
  readonly id: string;
  readonly machine: string;
}

/**
 * Whether the window has room to dock Sessions & subagents: beside the chat
 * and the docked side panel on a big monitor (89rem), beside the chat alone
 * at 1280px (68rem) once the side panel is hidden, never at 800px.
 */
export const sessionsRoom = (state: Ref) =>
  state.huge || (!state.narrow && state.railHidden);

/** The viewer's login and the tracked repositories the Issues panel is built from. */
export const issuesLogin = "me-owner";
export const issuesOtherOwner = "acme-org";

/**
 * The tracked repositories the sessions' checkouts are, by their folder
 * names: one known by its README title, one by a name given over its title.
 * Their owners are the issues fixture's, so the Issues owners stay the same.
 */
export const sessionRepos = [
  {
    repo: `${issuesLogin}/upkeep`,
    jobs: [],
    addedAt: 0,
    title: "Upkeep",
    name: null,
    namedBy: null,
  },
  {
    repo: `${issuesOtherOwner}/frontend`,
    jobs: [],
    addedAt: 0,
    title: "Frontend",
    name: "Acme frontend",
    namedBy: "you" as const,
  },
];

export const trackedRepoNames = [
  `${issuesLogin}/alpha`,
  `${issuesOtherOwner}/beta`,
  `${issuesOtherOwner}/gamma`,
  ...sessionRepos.map((each) => each.repo),
];

/** The repositories an owner filter keeps, written out apart from the page's own query. */
export const expectedIssueRepos = (owner: string) =>
  trackedRepoNames.filter(
    (repo) =>
      owner === "*" ||
      repo.split("/")[0] === (owner === "" ? issuesLogin : owner),
  );

const emptyContext: Api.SessionContext = {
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

/** The coordinator's session summary, idle or working. */
const coordSummaryAs = (working: boolean): Api.ChatSessionSummary => ({
  id: "ses_coord",
  machine: "station",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: "Coordinator: auth",
  agent: "coordinator",
  directory: "/repo",
  branch: "main",
  projectID: "proj_1",
  project: "upkeep",
  repo: `${issuesLogin}/upkeep`,
  state: working ? "working" : "idle",
  stateSince: 1000,
  working,
  archived: false,
  isCoordinator: true,
  modelName: "Gemini 4 Neon",
  createdAt: 1000,
  updatedAt: 3000,
  costUsd: null,
  messageCount: 1,
  context: {
    usedTokens: null,
    inputTokens: null,
    windowTokens: null,
    inputLimitTokens: null,
    percent: 28,
    inputPercent: null,
    pressurePercent: 28,
    limitingBudget: null,
    pressure: "below-threshold",
    reason: null,
  },
});

const coordSummary = coordSummaryAs(false);

const workerSummary: Api.ChatSessionSummary = {
  id: "ses_worker",
  machine: "station",
  parentID: null,
  workerOf: "ses_coord",
  taskId: "01TASK00000000000000000001",
  taskTitle: "Fix login flow",
  title: "Worker: fix auth",
  agent: "general",
  directory: "/repo/worktree",
  branch: "fix/auth",
  projectID: "proj_1",
  project: "upkeep",
  repo: `${issuesLogin}/upkeep`,
  state: "idle",
  stateSince: 1500,
  working: false,
  archived: false,
  isCoordinator: false,
  modelName: null,
  createdAt: 1500,
  updatedAt: 2000,
  costUsd: null,
  messageCount: 1,
  context: emptyContext,
};

const taskFixture: Domain.Task = {
  id: "01TASK00000000000000000001",
  title: "Fix login flow",
  state: "working",
  summary: "Investigating auth regression",
  links: [
    { kind: "session", ref: "ses_coord", machine: null, at: 1000 },
    { kind: "session", ref: "ses_worker", machine: null, at: 1500 },
    { kind: "session", ref: "ses_done", machine: null, at: 1200 },
  ],
  createdAt: 1000,
  updatedAt: 2000,
  endedAt: null,
};

/**
 * A task whose summary runs past the rail card's two lines, even with the
 * rail one column across a big monitor.
 */
const longSummaryTaskFixture: Domain.Task = {
  id: "01TASK00000000000000000002",
  title: summaryTaskTitles.long,
  state: "working",
  summary:
    "Rewrote the release notes so the changelog groups fixes by package, " +
    "each entry links its pull request, and the release workflow checks " +
    "every entry has an issue before it tags. Moved the upgrade notes to " +
    "the top, split breaking changes out by package, and added a short " +
    "line on what each release means for people running the app on its " +
    "own. Waiting on the last CI run before tagging the next release.",
  links: [],
  createdAt: 900,
  updatedAt: 1900,
  endedAt: null,
};

const taskSessionsFixture: ReadonlyArray<Api.TaskSession> = [
  {
    id: "ses_coord",
    machine: "station",
    title: "Coordinator: auth",
    agent: "coordinator",
    model: null,
    modelName: null,
    parentID: null,
    directory: "/repo",
    project: "upkeep",
    branch: "main",
    // Running, so a count that took its link for a worker's would say 2
    state: "running",
    stateSince: 1000,
    createdAt: 1000,
    startedAt: 1000,
    endedAt: null,
    updatedAt: 3000,
    costUsd: null,
    messageCount: 1,
    context: emptyContext,
  },
  {
    id: "ses_worker",
    machine: "station",
    title: "Worker: fix auth",
    agent: "general",
    model: null,
    modelName: null,
    parentID: null,
    directory: "/repo/worktree",
    project: "upkeep",
    branch: "fix/auth",
    state: "running",
    stateSince: 1500,
    createdAt: 1500,
    startedAt: 1500,
    endedAt: null,
    updatedAt: 2000,
    costUsd: null,
    messageCount: 1,
    context: emptyContext,
  },
  {
    // Finished, so its row shows below the running one with no fold to open
    id: "ses_done",
    machine: "station",
    title: "Worker: tidy docs",
    agent: "general",
    model: null,
    modelName: null,
    parentID: null,
    directory: "/repo/docs",
    project: "upkeep",
    branch: "docs/tidy",
    state: "succeeded",
    stateSince: 1800,
    createdAt: 1200,
    startedAt: 1200,
    endedAt: 1800,
    updatedAt: 1800,
    costUsd: null,
    messageCount: 1,
    context: emptyContext,
  },
];

const pairingFixture: Api.InboxPairing = {
  id: "ibx_1",
  name: "station",
  door: null,
  local: true,
  device: "dev_1",
  createdAt: 1000,
  state: "online",
  window: null,
};

/**
 * An Inbox that has forgotten Upkeep, listed beside the online one: the page
 * shows it as such and never reads its threads, as the server would only
 * answer that it's away.
 */
const awayPairingFixture: Api.InboxPairing = {
  id: "ibx_away",
  name: "laptop",
  door: "https://laptop.example.ts.net:8443",
  local: false,
  device: "dev_2",
  createdAt: 2000,
  state: "revoked",
  window: null,
};

/** The tab label of the Inbox thread link the page offers. */
export const inboxLinkLabel = "Inbox msg_01";

/** The tab label of an Inbox thread link the connected Inbox doesn't list. */
export const missingLinkLabel = "Inbox msg_gone";

/** A thread row of the Inbox threads fixture, in the section it sits in. */
const fixtureThread = (
  section: string,
  id: string,
  subject: string,
): Api.InboxThread => ({
  id,
  subject,
  project: "upkeep",
  section,
  unread: false,
  preview: null,
  lastAt: 1000,
});

/**
 * Every section of an Inbox list, out of the Inbox's order, with a Quiet
 * thread whose last word is an agent's: only Stopped, Holding, Waiting and
 * New may show in the side panel, in that order.
 */
const inboxThreadsFixture: Api.InboxThreads = {
  sections: [
    {
      id: "quiet",
      label: "Quiet",
      threads: [fixtureThread("quiet", "msg_q", "Finished cleanup")],
    },
    {
      id: "new",
      label: "New since you looked",
      threads: [fixtureThread("new", "msg_n", "Release notes ready")],
    },
    {
      id: "sent",
      label: "Sent",
      threads: [fixtureThread("sent", "msg_s", "Asked for a rebase")],
    },
    {
      id: "waiting",
      label: "Waiting on you",
      threads: [
        {
          id: "msg_01",
          subject: "Sync conflict",
          project: "upkeep",
          section: "waiting",
          unread: true,
          preview: "Where should the losing edit go?",
          lastAt: 2000,
        },
      ],
    },
    {
      id: "holding",
      label: "Holding up work",
      threads: [fixtureThread("holding", "msg_h", "Pick a schema")],
    },
    {
      id: "stopped",
      label: "Stopped on you",
      threads: [fixtureThread("stopped", "msg_x", "Approve the deploy")],
    },
  ],
};

/** The side panel's Inbox sections, in the order they must show. */
export const inboxSectionsShown = [
  ["stopped", "Approve the deploy"],
  ["holding", "Pick a schema"],
  ["waiting", "Sync conflict"],
  ["new", "Release notes ready"],
] as const;

const inboxThreadDetailFixture = {
  row: { unread: true, section: "waiting" },
  thread: {
    thread_id: "msg_01",
    subject: "Sync conflict",
    thread_name: "Sync conflict",
    project: { id: "proj_1", name: "upkeep" },
    messages: [
      {
        id: "msg_01",
        thread_id: "msg_01",
        author: { kind: "agent", name: "opencode" },
        subject: "Sync conflict",
        body: "Pick where losing edits should go.",
        created_at: "2026-12-14T10:00:00Z",
        seq: 1,
        questions: [
          {
            key: "q-1",
            kind: "single",
            prompt: "Where should the losing edit go?",
            state: "open",
            revision: 1,
            message_id: "msg_01",
            choices: [
              { label: "Local", description: "Purged after 30 days" },
              { label: "Server", description: "Needs retention policy" },
            ],
          },
        ],
      },
    ],
  },
};

/** A waiting proposal, so the rail has a counted row while Shepherd's is 0. */
const proposalFixture: Domain.Proposal = {
  id: "prop_1",
  repo: "timmo001/upkeep",
  source: null,
  title: "Adopt the new lint preset",
  why: "Keeps rules in step",
  how: "Swap the preset",
  tradeOffs: null,
  patch: null,
  base: null,
  mode: "write-up",
  state: "waiting",
  until: null,
  note: null,
  commit: null,
  session: null,
  asked: null,
  thread: null,
  at: 1000,
};

/** The server's build, from the middle one of `commitsFixture`'s commits. */
export const runningVersion = "0.0.0.r900.gbbbbbbb-1";

const commitFixture = (
  sha: string,
  at: number,
  title: string,
): Domain.TimelineGroup => {
  const id = `commit:timmo001/upkeep@${sha}`;

  return {
    key: id,
    subject: null,
    lastAt: at,
    more: 0,
    items: [
      {
        id,
        kind: "commit",
        action: "committed",
        repo: "timmo001/upkeep",
        actor: "someone",
        at,
        title,
        url: `https://github.com/timmo001/upkeep/commit/${sha}`,
        subject: null,
      },
    ],
  };
};

/** Upkeep's latest commits: one not live yet, the running one, an older one. */
const commitsFixture: Domain.Timeline = {
  groups: [
    commitFixture("c".repeat(40), 3000, "Newest, on its way"),
    commitFixture("b".repeat(40), 2000, "The running build"),
    commitFixture("a".repeat(40), 1000, "Already live"),
  ],
  next: null,
};

/** How each commit in the drawer should be marked, by its SHA. */
export const expectedPlaces = new Map([
  ["c".repeat(40), "pending"],
  ["b".repeat(40), "running"],
  ["a".repeat(40), "live"],
]);

/** The rail's status rows, in their fixed order, every one always shown. */
export const statusRowLabels = [
  "Attention",
  "Shepherd",
  "Skills",
  "Proposals",
  "Releases",
  "Runs",
  "Jobs",
];

const coordinatorHistory: ReadonlyArray<Api.ChatMessage> = [
  ...Array.from({ length: 12 }, (_, index): Api.ChatMessage => ({
    id: `m_c_hist_${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    time: 1000 + index * 50,
    parts: [
      {
        kind: "text",
        id: `m_c_hist_${index}:0`,
        text:
          index % 2 === 0
            ? `Earlier turn ${index + 1}: check repository status and queued jobs.`
            : `Earlier reply ${index + 1}: all repositories are clean and workers are idle.\n\nNo pending failures or stale pull requests found.`,
      },
    ],
  })),
  {
    id: "m_c1",
    role: "assistant",
    time: 2000,
    parts: [
      {
        kind: "text",
        id: "m_c1:0",
        text: "Coordinator ready",
      },
    ],
  },
];

/**
 * A long turn on the desktop that the latest check-in found stuck. It's linked
 * to no task, so the session itself shows the check-in.
 */
export const desktopCheckIn: Domain.CheckIn = {
  session: "ses_desktop",
  title: "Desktop: build",
  directory: "/home/dev/frontend",
  task: null,
  status: "Rerunning the same failing build for the third time",
  stuck: true,
  needsYou: true,
  at: 2400,
};

export const desktopSummary: Api.ChatSessionSummary = {
  id: "ses_desktop",
  machine: "desktop",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: "Desktop: build",
  agent: "build",
  directory: "/home/dev/frontend",
  branch: "main",
  projectID: "proj_2",
  project: "frontend",
  repo: `${issuesOtherOwner}/frontend`,
  state: "idle",
  stateSince: 1800,
  working: false,
  archived: false,
  isCoordinator: false,
  model: { providerID: "anthropic", id: "claude-opus-5-5", variant: "xhigh" },
  modelName: "Opus 5.5",
  createdAt: 1800,
  updatedAt: 2500,
  costUsd: null,
  messageCount: 1,
  context: emptyContext,
  checkIn: desktopCheckIn,
};

/**
 * A worker the Station coordinator started on the desktop, on the desktop's
 * list, still running its turn. It works in an Upkeep agent's folder, a
 * project of its own, which its machine reads as a checkout of the same
 * repository as `desktopSummary`.
 */
export const desktopWorkerSummary: Api.ChatSessionSummary = {
  id: "ses_desktop_worker",
  machine: "desktop",
  parentID: null,
  workerOf: "ses_coord",
  taskId: "01TASK00000000000000000001",
  taskTitle: "Fix login flow",
  title: "Desktop worker: fix auth",
  agent: "build",
  directory: "/home/dev/.herdr/worktrees/upkeep-agent-heal-1a2b3c4d/acme-org",
  branch: "main",
  projectID: "proj_3",
  project: "upkeep-agent-heal-1a2b3c4d",
  repo: `${issuesOtherOwner}/frontend`,
  state: "working",
  stateSince: 1800,
  working: true,
  archived: false,
  isCoordinator: false,
  modelName: null,
  createdAt: 1800,
  updatedAt: 2300,
  costUsd: null,
  messageCount: 1,
  context: emptyContext,
  checkIn: null,
};

const laptopOffline: Api.ChatMachineState = {
  machine: "laptop",
  online: false,
  error: "laptop is offline: its worker isn't connected to the server",
  capped: false,
};

/** The Desktop session's move to the Laptop, in `state`. */
const desktopMove = (
  id: string,
  state: Api.SessionMoveState,
  message: string,
): Api.SessionMove => ({
  id,
  session: "ses_desktop",
  title: "Desktop: build",
  from: "desktop",
  to: "laptop",
  state,
  sessions: ["ses_desktop"],
  message,
  createdAt: 1,
  updatedAt: 1,
});

/** The Desktop session, waiting to move to the Laptop while it's off. */
export const waitingMove = desktopMove(
  "mv_1_ses_desktop",
  "waiting",
  "Waiting for Laptop to come back; held on Station till then",
);

/** The machines a session can move to, the server's own first. */
export const moveTargets = ["station", "desktop", "laptop"] as const;

/** The machine each of the suites' sessions is on. */
export const machineOfSession = {
  ses_coord: "station",
  ses_worker: "station",
  ses_desktop: "desktop",
} as const;

/** A move as the dashboard asks for it. */
export interface MoveAsk {
  readonly session: string;
  readonly from: string;
  readonly to: string;
}

const MoveAskSchema = Schema.Struct({
  session: Schema.String,
  from: Schema.String,
  to: Schema.String,
});

const MoveAllSchema = Schema.Struct({ from: Schema.String, to: Schema.String });

/** What archiving asks for: each session, on its machine. */
const ArchiveBodySchema = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({ id: Schema.String, machine: Schema.String }),
  ),
});

/** The chat an issue launch names; neither when it leaves it to the default coordinator. */
export interface IssueLaunchAsk {
  readonly session?: string | undefined;
  readonly machine?: string | undefined;
}

const IssueLaunchAskSchema = Schema.Struct({
  session: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(Schema.String),
});

const workersFixture: ReadonlyArray<Domain.WorkerAgents> = [
  {
    worker: "station",
    decisions: null,
    agents: [],
    launch: true,
    resume: true,
    review: false,
    catchUp: null,
    inbox: null,
    at: Date.now(),
  },
  {
    worker: "desktop",
    decisions: null,
    agents: [],
    launch: true,
    resume: true,
    review: false,
    catchUp: null,
    inbox: null,
    at: Date.now(),
  },
  {
    worker: "laptop",
    decisions: null,
    agents: [],
    launch: false,
    resume: false,
    review: false,
    catchUp: null,
    inbox: null,
    at: 0,
  },
];

/** A thought long enough to pass the old 18rem cap on an open thought. */
const longThought = Array.from(
  { length: 24 },
  (_, index) =>
    `Step ${index + 1}: checking the auth flow's token refresh and session expiry before changing it.`,
).join("\n\n");

/** Each fixture session's latest message, which its chat and preview show. */
export const latestMessageOf = new Map([
  ["ses_coord", "Coordinator ready"],
  ["ses_worker", "Worker auth check"],
  ["ses_done", "Docs tidied"],
]);

const chatFixtureFor = (sessionId: string | null): Api.Chat => {
  const isDone = sessionId === "ses_done";
  const isWorker = sessionId === "ses_worker" || isDone;
  const isDesktop = sessionId === "ses_desktop";

  const summary = isDesktop
    ? desktopSummary
    : isWorker
      ? workerSummary
      : coordSummary;

  return {
    session: summary,
    working: false,
    messages: isDone
      ? [
          {
            id: "m_done",
            role: "assistant",
            time: 1800,
            parts: [{ kind: "text", id: "m_done:0", text: "Docs tidied" }],
          },
        ]
      : isDesktop
        ? [
            {
              id: "m_d1",
              role: "assistant",
              time: 2000,
              parts: [
                {
                  kind: "reasoning",
                  id: "m_w1:r",
                  text: longThought,
                  startedAt: 1000,
                  completedAt: 15_000,
                },
                {
                  kind: "text",
                  id: "m_d1:0",
                  text: "Desktop session ready",
                },
              ],
            },
          ]
        : isWorker
          ? [
              {
                id: "m_w1",
                role: "assistant",
                time: 2000,
                parts: [
                  {
                    kind: "text",
                    id: "m_w1:0",
                    text: "Worker auth check",
                  },
                ],
              },
            ]
          : coordinatorHistory,
    sessions: [coordSummary, workerSummary],
    projects: [{ id: "proj_1", name: "upkeep", directory: "/repo" }],
  };
};

declare global {
  interface Window {
    /** What the popovers' controls were last handed, read in the page between observations. */
    __keptOptions?: Map<
      Element,
      { readonly json: string; readonly ref: unknown }
    >;
  }
}

/** One report with one saved entry, for the report page's export buttons. */
const reportDetailFixture = {
  definition: {
    id: "example",
    title: "Example report",
    description: null,
    kind: "agent",
    schedule: null,
    enabled: true,
    inbox: { enabled: false },
    repos: [],
    prompt: "Say hello",
    model: null,
    sections: [],
    summary: true,
    createdAt: 1000,
    updatedAt: 1000,
  },
  entry: {
    id: "entry-1",
    reportId: "example",
    runId: null,
    at: Date.UTC(2026, 11, 16),
    headline: "Hello",
    summary: null,
    summaryModel: null,
    inboxThread: null,
    inboxMessage: null,
    markdown: "# Example",
    data: null,
    snapshot: null,
  },
  history: [],
  activeRun: null,
};

export const isSsePath = (pathname: string): boolean =>
  pathname === "/api/chat/events" || pathname === "/api/status/changes";

/**
 * The permission prompt an agent waits on in Needs you: a clone outside its
 * folder, with what it runs, where it lands, how far it reaches and why.
 */
export const waitingPrompt = {
  action: "gh.write repo_clone octo/demo",
  resources: ["gh_repo_clone octo/demo"],
  reason: "Let me clone it to look closely.",
  command: "gh repo clone octo/demo /tmp/demo",
  where: "/tmp/demo (outside /repo/worktree)",
  exposure:
    "Local only: clones public GitHub repo octo/demo (1.2 MB) to disk; nothing pushed or published",
  reach: "local",
  savesAlways: true,
} as const;

const answerOneShot = (
  call: OpenCall,
  activeSession: "ses_coord" | "ses_worker" | "ses_desktop",
  unpaired: boolean,
  prompt: boolean | null,
  coordWorking = false,
): ReplyPart => {
  const url = new URL(call.path, "http://api.tear.localhost");
  const { pathname, searchParams } = url;

  // The coordinator as the server's sessions lists have it now
  const coordListed = coordWorking ? coordSummaryAs(true) : coordSummary;

  if (pathname === "/api/status/prompts/answer" && call.method === "POST")
    return {
      kind: "respond",
      text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    };

  if (pathname === "/api/tasks/capture" && call.method === "POST")
    return reply.json(200, { task: taskFixture, sessionId: activeSession });

  if (pathname === "/api/version")
    return reply.json(200, { version: runningVersion, since: 1000 });

  if (pathname === "/api/timeline") return reply.json(200, commitsFixture);

  if (pathname === "/api/theme") return reply.json(200, { theme: null });

  if (pathname === "/api/status")
    return reply.json(
      200,
      prompt === null
        ? { health: "ok", needs: [], parked: [], workers: 1 }
        : {
            health: "warning",
            summary: "An agent is waiting on permission",
            needs: prompt
              ? [
                  {
                    kind: "needs",
                    title: "Fix auth is waiting on permission",
                    path: "",
                    at: 1,
                    prompt: {
                      worker: "station",
                      id: "per_1",
                      session: "ses_worker",
                      title: "Fix auth",
                      directory: "/repo/worktree",
                      ...waitingPrompt,
                    },
                  },
                ]
              : [],
            parked: [],
            workers: ["station"],
            at: 1,
          },
    );

  if (pathname === "/api/jobs") return reply.json(200, []);

  if (pathname === "/api/jobs/agents") return reply.json(200, workersFixture);

  if (pathname === "/api/jobs/here") return reply.json(200, { worker: null });

  if (pathname === "/api/runs") return reply.json(200, []);

  if (pathname === "/api/repos")
    return reply.json(
      200,
      trackedRepoNames.map(
        (repo) =>
          sessionRepos.find((each) => each.repo === repo) ?? {
            repo,
            jobs: [],
            addedAt: 0,
            title: null,
            name: null,
            namedBy: null,
          },
      ),
    );

  if (pathname === "/api/issues/viewer")
    return reply.json(200, { login: issuesLogin });

  if (pathname === "/api/issues") {
    const owner = searchParams.get("owner") ?? "";

    const wanted = trackedRepoNames.filter(
      (repo) => owner === "*" || repo.split("/")[0] === (owner || issuesLogin),
    );

    return reply.json(
      200,
      wanted.map((repo, index) => ({
        repo,
        number: index + 1,
        title: `Issue in ${repo}`,
        url: `https://github.com/${repo}/issues/${index + 1}`,
        author: null,
        labels: [],
        updatedAt: 1000 - index,
        task: null,
      })),
    );
  }

  if (pathname === "/api/issues/launch" && call.method === "POST")
    return reply.json(200, { task: taskFixture, sessionId: activeSession });

  if (pathname === "/api/attention")
    return reply.json(200, {
      items: [],
      comments: [],
      rules: [],
      changes: [],
      releases: [],
      since: null,
      collectedAt: null,
      refreshAt: null,
      workTime: true,
      staleDays: 14,
    });

  if (pathname === "/api/skills")
    return reply.json(200, { snapshot: null, changes: [] });

  if (pathname === "/api/proposals") return reply.json(200, [proposalFixture]);

  if (pathname === "/api/reports") return reply.json(200, []);

  if (pathname === "/api/reports/example")
    return reply.json(200, reportDetailFixture);

  if (pathname.startsWith("/api/reports/example/export/")) {
    const html = pathname.endsWith("/html");

    const body = html ? "<!doctype html><title>Example</title>" : "# Example";

    return {
      kind: "respond",
      text: `HTTP/1.1 200 OK\r\nContent-Type: ${html ? "text/html" : "text/markdown"}; charset=utf-8\r\nContent-Disposition: attachment; filename="example-2026-12-16.${html ? "html" : "md"}"\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
    };
  }

  if (pathname === "/api/releases") return reply.json(200, { repos: [] });

  if (pathname === "/api/shepherd")
    return reply.json(200, { prs: [], repos: [] });

  if (pathname === "/api/tasks")
    return reply.json(200, [taskFixture, longSummaryTaskFixture]);

  if (pathname === "/api/tasks/sessions")
    return reply.json(200, taskSessionsFixture);

  if (pathname.startsWith("/api/tasks/")) return reply.json(200, taskFixture);

  if (pathname === "/api/chat" && call.method === "GET")
    return reply.json(200, chatFixtureFor(searchParams.get("session")));

  if (pathname === "/api/chat/moves" && call.method === "GET")
    return reply.json(200, { moves: [waitingMove], targets: moveTargets });

  if (pathname === "/api/chat/moves/all" && call.method === "POST")
    return reply.json(200, []);

  if (pathname === "/api/chat/moves" && call.method === "POST")
    return reply.json(200, desktopMove("mv_2", "moving", "Moving"));

  if (pathname.startsWith("/api/chat/moves/") && call.method === "DELETE")
    return reply.json(
      200,
      desktopMove(waitingMove.id, "cancelled", "Cancelled"),
    );

  if (pathname === "/api/chat/sessions/archive" && call.method === "POST")
    return reply.json(200, {
      archived: Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.Union([
            ArchiveBodySchema,
            Schema.fromJsonString(ArchiveBodySchema),
          ]),
        )(call.body).pipe(Option.map((body) => body.sessions)),
        () => [],
      ),
      failed: [],
    });

  if (pathname === "/api/chat/sessions") {
    const machine = searchParams.get("machine");

    // The desktop had more sessions than one list holds
    const desktopState = {
      machine: "desktop",
      online: true,
      error: null,
      capped: true,
    };

    if (machine === "station")
      return reply.json(200, {
        sessions: [coordListed, workerSummary],
        machines: [
          { machine: "station", online: true, error: null, capped: false },
        ],
      });

    if (machine === "desktop")
      return reply.json(200, {
        sessions: [desktopSummary, desktopWorkerSummary],
        machines: [desktopState],
      });

    if (machine === "laptop")
      return reply.json(200, {
        sessions: [],
        machines: [laptopOffline],
      });

    return reply.json(200, {
      sessions: [
        coordListed,
        desktopSummary,
        workerSummary,
        desktopWorkerSummary,
      ],
      machines: [
        { machine: "station", online: true, error: null, capped: false },
        desktopState,
        laptopOffline,
      ],
    });
  }

  if (pathname === "/api/chat/models") return reply.json(200, []);

  if (pathname === "/api/chat/messages")
    return {
      kind: "respond",
      text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    };

  if (pathname === "/api/inbox/pairings")
    return reply.json(
      200,
      unpaired ? [] : [pairingFixture, awayPairingFixture],
    );

  if (pathname === "/api/inbox/pairings/ibx_1/threads")
    return reply.json(200, inboxThreadsFixture);

  if (pathname === "/api/inbox/pairings/ibx_1/threads/msg_01")
    return reply.json(200, inboxThreadDetailFixture);

  if (pathname === "/api/inbox/pairings/ibx_1/threads/msg_gone")
    return reply.json(
      422,
      Schema.encodeSync(Api.InboxRefused)(
        new Api.InboxRefused({
          code: "thread_not_found",
          message: "No such thread",
        }),
      ),
    );

  if (pathname.startsWith("/api/inbox/")) return reply.json(200, { ok: true });

  if (pathname === "/api/links/framing")
    return reply.json(200, { frameable: false });

  return reply.json(200, {});
};

export const hasNestedChild = (
  nodes: ReadonlyArray<SessionTreeNode>,
  parentId: string,
  childId: string,
): boolean => {
  const find = (
    items: ReadonlyArray<SessionTreeNode>,
    id: string,
  ): SessionTreeNode | undefined => {
    for (const item of items) {
      if (item.value === id) return item;

      if (item.children !== undefined) {
        const nested = find(item.children, id);

        if (nested !== undefined) return nested;
      }
    }

    return undefined;
  };

  const parent = find(nodes, parentId);

  if (parent === undefined || parent.children === undefined) return false;

  return find(parent.children, childId) !== undefined;
};

const longToolSummary = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 station ${"systemctl --user status upkeep-server ".repeat(8)}`;

/** Indices of `streamEvents` where tools are running (including growing input). */
export const toolRunningStep = 5;
export const toolInputGrownStep = 6;
export const tool2RunningStep = 8;

const multilineToolInput = JSON.stringify(
  {
    code: Array.from(
      { length: 14 },
      (_, index) => `const step${index + 1} = await tools.upkeep.status({});`,
    ).join("\n"),
  },
  null,
  2,
);

const multilineToolOutput = Array.from(
  { length: 12 },
  (_, index) => `line ${index + 1}: upkeep-server active (running)`,
).join("\n");

export const streamEvents: ReadonlyArray<Api.ChatEvent> = [
  Api.ChatWorking.make({ working: true }),
  Api.ChatDelta.make({ message: "m_stream", part: 0, text: "Streamed " }),
  Api.ChatDelta.make({ message: "m_stream", part: 0, text: "reply" }),
  Api.ChatEnded.make({ message: "m_stream", part: 0 }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    name: "shell",
    status: "running",
    summary: longToolSummary,
    input: "ssh station systemctl --user status upkeep-server",
    output: multilineToolOutput,
    at: 4000,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    name: "shell",
    status: "running",
    summary: longToolSummary,
    input: multilineToolInput,
    output: multilineToolOutput,
    at: 4500,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream",
    status: "completed",
    output: "done",
    at: 5000,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream_2",
    name: "shell",
    status: "running",
    summary: "git status --short",
    input: multilineToolInput,
    output: multilineToolOutput,
    at: 5500,
  }),
  Api.ChatToolUpdate.make({
    message: "m_stream",
    id: "tool_stream_2",
    status: "completed",
    output: "clean",
    at: 6000,
  }),
  Api.ChatWorking.make({ working: false }),
];

/** Parts streamed on the running worker's own chat events, read by its preview. */
export const workerEvents: ReadonlyArray<Api.ChatEvent> = [
  Api.ChatWorking.make({ working: true }),
  Api.ChatDelta.make({ message: "m_wlive", part: 0, text: "Preview " }),
  Api.ChatDelta.make({ message: "m_wlive", part: 0, text: "live" }),
];

const composerSelector = 'textarea[aria-label="Message the agent"]';

/**
 * Picks an item in the chat header's ⋮ as a person does: presses ⋮, then
 * the item in the menu it opens.
 */
export const pickMore = async (page: Page, value: string) => {
  const missing = await page
    .locator("gw-menu-button.chat-more")
    .evaluate((menu, item) => {
      const root = menu.shadowRoot;
      const trigger = root?.querySelector("button.trigger");

      if (!(trigger instanceof HTMLElement)) return true;

      trigger.click();

      const button = root?.querySelector(
        `[role="menu"] button[part="item"][value="${item}"]`,
      );

      if (!(button instanceof HTMLElement)) return true;

      button.click();

      return false;
    }, value);

  if (missing) throw new Error(`No ${value} in the chat header's ⋮`);
};

const chipSelector =
  ".draft-attachments .draft-thumb, .draft-attachments .draft-file";

const readStaged = () =>
  new Promise<number>((resolve) => {
    const open = indexedDB.open("upkeep-chat-draft", 1);

    open.onerror = () => resolve(0);
    open.onupgradeneeded = () => resolve(0);
    open.onsuccess = () => {
      const db = open.result;

      if (!db.objectStoreNames.contains("files")) {
        db.close();
        resolve(0);

        return;
      }

      const get = db
        .transaction("files", "readonly")
        .objectStore("files")
        .get("staged");

      get.onsuccess = () => {
        db.close();
        resolve(Array.isArray(get.result) ? get.result.length : 0);
      };

      get.onerror = () => {
        db.close();
        resolve(0);
      };
    };
  });

const readComposer = (el: Element, chips: string) => {
  const root = el.getRootNode();

  return {
    files:
      root instanceof ShadowRoot || root instanceof Document
        ? root.querySelectorAll(chips).length
        : 0,
    text: el instanceof HTMLTextAreaElement ? el.value : "",
  };
};

export const ui = browser<void, UiAction, Snap>({
  dir: distDir,
  spa: true,
  failOnPageError: false,
  viewport: wideViewport,
  initScript: (ctx) =>
    `const errors = [];
     const recordError = (msg) => {
       errors.push(String(msg));
       if (document.documentElement) {
         document.documentElement.dataset["tearPageErrors"] = JSON.stringify(errors);
       }
     };
     window.addEventListener("error", (event) => {
       if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) {
         event.stopImmediatePropagation();
         event.preventDefault();
         return;
       }
       recordError(event.message ?? event.error);
     }, true);
     window.addEventListener("unhandledrejection", (event) => {
       recordError(event.reason);
     });
     if (location.protocol === "http:" || location.protocol === "https:") {
       localStorage.setItem("upkeep-admin-token", JSON.stringify("tear-token"));
       sessionStorage.setItem("upkeep-api-base", ${JSON.stringify(ctx.urls["api"] ?? "")});
     }
     window.addEventListener("DOMContentLoaded", () => {
       // Sheets open in place, as the test's clock doesn't run their slide in,
       // which would leave what's inside them off screen
       const still = document.createElement("style");
       still.textContent =
         ":root { --gw-motion-normal: 0ms; --gw-motion-fast: 0ms; --gw-motion-slow: 0ms; }";
       document.head.append(still);
       for (const [id, href] of [
         ["link-issue", "https://github.com/timmo001/upkeep/issues/122"],
         ["link-pr", "https://github.com/timmo001/upkeep/pull/10"],
         ["link-inbox", "https://inbox-a.example.test:38079/#thread=msg_01"],
         ["link-inbox-missing", "https://inbox-b.example.test:38079/#thread=msg_gone"],
       ]) {
         const anchor = document.createElement("a");
         anchor.id = id;
         anchor.href = href;
         anchor.target = "_blank";
         anchor.textContent = id;
         anchor.style.position = "fixed";
         anchor.style.insetBlockEnd = "0";
         anchor.style.insetInlineStart = "0";
         anchor.style.opacity = "0.01";
         document.body.append(anchor);
       }
     });`,
  act: async (page, action) => {
    switch (action.kind) {
      case "openTask":
        await page
          .locator("aside.rail-column li.task-item a")
          .filter({ hasText: "Fix login flow" })
          .first()
          .click({ force: true });

        return;

      case "togglePreview":
        await page
          .locator("gw-sheet.task upkeep-worker-preview")
          .evaluateAll((previews) => {
            const preview = previews.find(
              (each) => "sessionId" in each && each.sessionId === "ses_worker",
            );

            preview?.shadowRoot
              ?.querySelector(".fold gw-button")
              ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          });

        return;

      case "openWorkerFromTask":
        await page
          .locator("gw-sheet.task li.worker-row")
          .filter({ hasText: "Worker: fix auth" })
          .first()
          .locator('gw-button[label="Open in chat"]')
          .dispatchEvent("click");

        return;

      case "toggleSessions":
        await page.locator("button.session-switcher").dispatchEvent("click");

        return;

      case "toggleRail":
        await page.locator("gw-button.rail-toggle").dispatchEvent("click");

        return;

      case "pickSession": {
        const label = Match.value(action.session).pipe(
          Match.when("ses_desktop", () => "Desktop: build"),
          Match.when("ses_worker", () => "Worker: fix auth"),
          Match.when("ses_coord", () => "Coordinator: auth"),
          Match.exhaustive,
        );

        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .getByText(label, { exact: true })
          .first()
          .dispatchEvent("click");

        return;
      }

      case "deepLinkSession": {
        await page.evaluate(
          ({ session, machine }) => {
            const next = new URL(location.href);

            next.pathname = "/";
            next.search = `?session=${encodeURIComponent(session)}&machine=${encodeURIComponent(machine)}`;
            history.pushState(null, "", next);
            window.dispatchEvent(new PopStateEvent("popstate"));
          },
          { session: action.session, machine: action.machine },
        );

        return;
      }

      case "sendDesktopMessage": {
        const input = page.locator("textarea.composer-input").first();

        await input.fill("ping desktop");
        await page
          .locator('gw-button[label="Send message"]')
          .first()
          .dispatchEvent("click");

        return;
      }

      case "sendWhileWorking": {
        await page
          .locator("textarea.composer-input")
          .first()
          .fill(pingWhileWorking);

        const send = page.locator('gw-button[label="Steer agent"]').first();

        if (action.via === "click") await send.dispatchEvent("click");
        else await send.click({ button: "right", force: true });

        return;
      }

      case "enterTwice": {
        // Type, Enter, type, Enter, all before the first send is answered
        for (const text of action.texts) {
          await page.locator(composerSelector).fill(text);
          await page.locator(composerSelector).evaluate((el) => {
            el.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Enter",
                bubbles: true,
                composed: true,
                cancelable: true,
              }),
            );
          });
        }

        return;
      }

      case "pickSendMenu": {
        const missing = await page
          .locator("gw-context-menu.send-menu")
          .first()
          .evaluate((menu, item) => {
            const button = menu.shadowRoot?.querySelector(
              `[role="menu"] button[part="item"][value="${item}"]`,
            );

            if (!(button instanceof HTMLElement)) return true;

            button.click();

            return false;
          }, action.pick);

        if (missing) throw new Error(`No ${action.pick} in the Send menu`);

        return;
      }

      case "openMove": {
        // "Move to another machine" is a header button while it fits, else in ⋮
        const inline = page.locator(
          'div.session-actions > gw-button[label="Move to another machine"]',
        );

        if ((await inline.count()) > 0) {
          await inline.first().dispatchEvent("click");

          return;
        }

        await pickMore(page, "move");

        return;
      }

      case "pickMoveTarget":
        await page
          .locator('gw-option-list[label="Machines"]')
          .getByText(
            `${action.to.slice(0, 1).toUpperCase()}${action.to.slice(1)}`,
            { exact: true },
          )
          .first()
          .dispatchEvent("click");

        return;

      case "cancelMove":
        await page
          .locator('.move-strip gw-button:has-text("Cancel move")')
          .first()
          .dispatchEvent("click");

        return;

      case "openPanelMore":
        await page
          .locator("gw-menu-button.panel-more")
          .first()
          .evaluate((more) => {
            const trigger = more.shadowRoot?.querySelector('[part="trigger"]');

            if (trigger instanceof HTMLElement) trigger.click();
          });

        return;

      case "closePanelMore":
        await page.keyboard.press("Escape");

        return;

      case "moveAll": {
        const missing = await page
          .locator("gw-menu-button.panel-more")
          .first()
          .evaluate((more) => {
            const item = [
              ...(more.shadowRoot?.querySelectorAll(
                '[part="menu"] button[part="item"]',
              ) ?? []),
            ].find(
              (button) =>
                button.textContent?.includes("Move Desktop's to Station") ===
                true,
            );

            if (!(item instanceof HTMLElement)) return true;

            item.click();

            return false;
          });

        if (missing) throw new Error("No Move all item in the panel's ⋮");

        return;
      }

      case "openRowMenu":
        // A right-click on the row, or a press on its ⋮
        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .first()
          .evaluate(
            (list, { value, by }) => {
              const row = [
                ...(list.shadowRoot?.querySelectorAll(".option") ?? []),
              ].find(
                (each) => each.getAttribute("data-key") === `option:${value}`,
              );

              const at =
                by === "more" ? row?.querySelector("[data-menu-trigger]") : row;

              if (!(at instanceof HTMLElement)) return;

              const box = at.getBoundingClientRect();

              at.dispatchEvent(
                new MouseEvent(by === "more" ? "click" : "contextmenu", {
                  bubbles: true,
                  composed: true,
                  cancelable: true,
                  button: by === "more" ? 0 : 2,
                  clientX: box.left + box.width / 2,
                  clientY: box.top + box.height / 2,
                }),
              );
            },
            { value: action.value, by: action.by },
          );

        return;

      case "pickRowMenu": {
        const missing = await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .first()
          .evaluate((list, item) => {
            const button = list.shadowRoot
              ?.querySelector("gw-context-menu")
              ?.shadowRoot?.querySelector(
                `[role="menu"] button[part="item"][value="${item}"]`,
              );

            if (!(button instanceof HTMLElement)) return true;

            button.click();

            return false;
          }, action.item);

        if (missing) throw new Error(`No ${action.item} in the row's menu`);

        return;
      }

      case "closeRowMenu":
        await page.keyboard.press("Escape");

        return;

      case "selectSessions": {
        const missing = await page
          .locator("gw-menu-button.panel-more")
          .first()
          .evaluate((more) => {
            const item = [
              ...(more.shadowRoot?.querySelectorAll(
                '[part="menu"] button[part="item"]',
              ) ?? []),
            ].find(
              (button) =>
                button.textContent?.includes("Select sessions") === true,
            );

            if (!(item instanceof HTMLElement)) return true;

            item.click();

            return false;
          });

        if (missing) throw new Error("No Select sessions in the panel's ⋮");

        return;
      }

      case "tickRow":
        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .first()
          .evaluate((list, value) => {
            const label = [
              ...(list.shadowRoot?.querySelectorAll(".option") ?? []),
            ]
              .find(
                (each) => each.getAttribute("data-key") === `option:${value}`,
              )
              ?.querySelector('[part="label"]');

            if (label instanceof HTMLElement) label.click();
          }, action.value);

        return;

      case "openPresets":
        await page
          .locator("upkeep-session-select")
          .first()
          .evaluate((select) => {
            const trigger = select.shadowRoot
              ?.querySelector("gw-menu-button.presets")
              ?.shadowRoot?.querySelector('[part="trigger"]');

            if (trigger instanceof HTMLElement) trigger.click();
          });

        return;

      case "pickPreset": {
        const missing = await page
          .locator("upkeep-session-select")
          .first()
          .evaluate((select, value) => {
            const button = select.shadowRoot
              ?.querySelector("gw-menu-button.presets")
              ?.shadowRoot?.querySelector(
                `[part="menu"] button[part="item"][value="${value}"]`,
              );

            if (!(button instanceof HTMLElement)) return true;

            button.click();

            return false;
          }, action.value);

        if (missing) throw new Error(`No ${action.value} in Select's menu`);

        return;
      }

      case "askArchive":
        await page
          .locator("upkeep-session-select")
          .first()
          .evaluate((select) => {
            const archive =
              select.shadowRoot?.querySelector("gw-button.archive");

            if (archive instanceof HTMLElement) archive.click();
          });

        return;

      case "answerArchive":
        await page
          .locator("upkeep-session-select")
          .first()
          .evaluate((select, answer) => {
            const button = select.shadowRoot?.querySelector(
              `gw-dialog.confirm gw-button[value="${answer === "archive" ? "archive" : ""}"]`,
            );

            if (button instanceof HTMLElement) button.click();
          }, action.answer);

        return;

      case "leaveSelect":
        if (action.by === "done") {
          await page
            .locator("upkeep-session-select")
            .first()
            .evaluate((select) => {
              const done = select.shadowRoot?.querySelector("gw-button.done");

              if (done instanceof HTMLElement) done.click();
            });

          return;
        }

        // Esc from inside the list, where the focus is while ticking
        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .first()
          .evaluate((list) => {
            const listbox =
              list.shadowRoot?.querySelector('[part="listbox"]') ?? list;

            if (listbox instanceof HTMLElement) listbox.focus();
          });
        await page.keyboard.press("Escape");

        return;

      case "foldBranch":
        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .evaluate((list, value) => {
            const fold = [
              ...(list.shadowRoot?.querySelectorAll("button.fold") ?? []),
            ].find(
              (button) =>
                button instanceof HTMLElement &&
                button.dataset["value"] === value,
            );

            if (fold instanceof HTMLElement) fold.click();
          }, action.value);

        return;

      case "foldAll":
        await page.locator("gw-button.fold-all").dispatchEvent("click");

        return;

      case "pickRepo":
        await page
          .locator("gw-select.repo-select")
          .evaluate((select, value) => {
            if (!("value" in select)) return;

            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
          }, action.value);

        return;

      case "searchSessions":
        await page
          .locator('gw-option-list[label="Sessions and subagents"]')
          .evaluate((list, query) => {
            const input = list.shadowRoot?.querySelector("input");

            if (input === null || input === undefined) return;

            input.value = query;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }, action.query);

        return;

      case "openInboxThread":
        await page
          .locator('aside.rail-column section[aria-label="Plannotator Inbox"]')
          .getByText("Sync conflict", { exact: false })
          .first()
          .dispatchEvent("click");

        return;

      case "pickInboxChoice":
        await page
          .locator("upkeep-inbox-thread .choice-btn")
          .filter({ hasText: action.label })
          .first()
          .dispatchEvent("click");

        return;

      case "answerPrompt":
        await page
          .locator('section[aria-label="Needs you"] .prompt gw-button')
          .nth(["once", "always", "reject"].indexOf(action.decision))
          .dispatchEvent("click");

        return;

      case "openLink":
        await page.locator(`a#${action.id}`).dispatchEvent("click");

        return;

      case "closeLinkTab":
        await page
          .locator(
            `gw-sheet.links upkeep-link-tabs gw-button[label="Close ${action.label}"]`,
          )
          .dispatchEvent("click");

        return;

      case "toggleToolGroup":
        await page
          .locator(".work-toggle", { hasNotText: /Thought|Thinking/ })
          .first()
          .dispatchEvent("click");

        return;

      case "toggleThought":
        await page
          .locator(".work-toggle", { hasText: "Thought" })
          .first()
          .dispatchEvent("click");

        return;

      case "toggleToolRow":
        await page.locator("button.tool-row").first().dispatchEvent("click");

        return;

      case "resize":
        await page.setViewportSize(viewports[action.to]);

        return;

      case "openAllDetails":
        await page
          .locator("upkeep-session-summary gw-button.all-details")
          .dispatchEvent("click");

        return;

      case "pickMenuDetails": {
        // "Session details" is a header button while it fits, else in ⋮
        const inline = page.locator(
          'div.session-actions > gw-button[label="Session details"]',
        );

        if ((await inline.count()) > 0) {
          await inline.first().dispatchEvent("click");

          return;
        }

        await pickMore(page, "details");

        return;
      }

      case "openCaptureFromMenu":
        if (action.from === "jobs") {
          await page.evaluate(() => {
            history.pushState(null, "", new URL("jobs", document.baseURI).href);
            window.dispatchEvent(new PopStateEvent("popstate"));
          });
        }

        await page.keyboard.press("Control+k");
        await page.keyboard.type("Capture");
        await page.keyboard.press("Enter");

        return;

      case "submitCapture":
        await page
          .locator('gw-sheet.capture textarea[aria-label="Note"]')
          .fill("Look into the flaky deploy");
        await page
          .locator("gw-sheet.capture upkeep-capture gw-button[variant=primary]")
          .dispatchEvent("click");

        return;

      case "goChat":
        await page.locator("a.brand").click();

        return;

      case "openVersion":
        await page
          .locator(
            'upkeep-version gw-button[label="Version and recent commits"]',
          )
          .dispatchEvent("click");

        return;

      case "openReport":
        await page.evaluate(() => {
          history.pushState(
            null,
            "",
            new URL("reports/example", document.baseURI).href,
          );
          window.dispatchEvent(new PopStateEvent("popstate"));
        });

        return;

      case "exportReport":
        await page
          .locator(
            `upkeep-report-export gw-button[data-export=${action.format}]`,
          )
          .dispatchEvent("click");

        return;

      case "scrollUp":
        await page.evaluate(() => {
          const findLog = (
            root: Document | ShadowRoot | Element,
          ): HTMLElement | null => {
            if (root instanceof Element && root.shadowRoot !== null) {
              const found = findLog(root.shadowRoot);

              if (found !== null) return found;
            }

            const direct = root.querySelector(".log");

            if (direct instanceof HTMLElement) return direct;

            for (const element of root.querySelectorAll("*")) {
              if (element.shadowRoot !== null) {
                const found = findLog(element.shadowRoot);

                if (found !== null) return found;
              }
            }

            return null;
          };

          const log = findLog(document);

          if (log !== null) {
            log.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: -400,
                bubbles: true,
                cancelable: true,
              }),
            );
            log.scrollTop = Math.max(0, log.scrollTop - 400);
          }
        });

        return;

      case "scrollToBottom":
        await page.evaluate(() => {
          const findLog = (
            root: Document | ShadowRoot | Element,
          ): HTMLElement | null => {
            if (root instanceof Element && root.shadowRoot !== null) {
              const found = findLog(root.shadowRoot);

              if (found !== null) return found;
            }

            const direct = root.querySelector(".log");

            if (direct instanceof HTMLElement) return direct;

            for (const element of root.querySelectorAll("*")) {
              if (element.shadowRoot !== null) {
                const found = findLog(element.shadowRoot);

                if (found !== null) return found;
              }
            }

            return null;
          };

          const log = findLog(document);

          if (log !== null) {
            log.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: 2400,
                bubbles: true,
                cancelable: true,
              }),
            );
            log.scrollTop = log.scrollHeight;
          }
        });

        return;

      case "clickJumpToLatest":
        await page.locator(".jump-pill").first().dispatchEvent("click");

        return;

      case "reloadWithAttachment": {
        await page
          .locator('input[type="file"][accept*="image"]')
          .first()
          .setInputFiles({
            name: "shot.png",
            mimeType: "image/png",
            buffer: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
              "base64",
            ),
          });

        await page.locator(composerSelector).evaluate((el) => {
          if (!(el instanceof HTMLTextAreaElement)) return;

          el.value = "draft kept";
          el.dispatchEvent(new Event("input", { bubbles: true }));
        });

        for (let i = 0; i < 2000; i++) {
          if ((await page.evaluate(readStaged)) > 0) break;
        }

        await page.reload();

        return;
      }

      case "sendRestored": {
        let now = { files: 0, text: "" };

        for (let i = 0; i < 2000; i++) {
          now = await page
            .locator(composerSelector)
            .evaluate(readComposer, chipSelector);

          if (now.files > 0) break;
        }

        if (now.files === 0 || now.text !== "draft kept") {
          throw new Error(
            `draft lost on reload: files=${now.files} text=${JSON.stringify(now.text)}`,
          );
        }

        await page.locator(composerSelector).evaluate((el) => {
          el.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );
        });

        for (let i = 0; i < 300; i++) {
          if ((await page.evaluate(readStaged)) === 0) break;
        }

        const stored = await page.evaluate(readStaged);

        const after = await page
          .locator(composerSelector)
          .evaluate(readComposer, chipSelector);

        if (stored > 0 || after.files > 0 || after.text !== "") {
          throw new Error(
            `sent draft not cleared: stored=${stored} files=${after.files} text=${JSON.stringify(after.text)}`,
          );
        }

        return;
      }

      case "closeSheet":
        await page.keyboard.press("Escape");

        return;

      case "hoverTask":
      case "passOverTask":
      case "leaveTask": {
        const card = (task: SummaryTask) =>
          page
            .locator("aside.rail-column li.task-item a")
            .filter({ hasText: summaryTaskTitles[task] })
            .first();

        // Moves the pointer off the rail and drops the focus, which may sit
        // inside a shadow root
        const leave = async () => {
          await page.mouse.move(0, 0);
          await page.evaluate(() => {
            let active = document.activeElement;

            while (active?.shadowRoot?.activeElement)
              active = active.shadowRoot.activeElement;

            if (active instanceof HTMLElement) active.blur();
          });
        };

        // The page runs on tear's virtual clock, which stands still during
        // an action, so transitions are stepped by hand rather than waited
        // out: this jumps every summary's to its end, the pause before
        // opening included, so the snapshot sees where they settle
        const settle = () =>
          page
            .locator("aside.rail-column li.task-item .task-summary")
            .evaluateAll((summaries) => {
              for (const summary of summaries)
                for (const animation of summary.getAnimations())
                  animation.finish();
            });

        // Hovering with force skips Playwright's wait for steady frames,
        // which never come while the clock stands still
        await leave();
        await settle();

        if (action.kind === "hoverTask") {
          await (action.by === "pointer"
            ? card(action.task).hover({ force: true })
            : card(action.task).focus());
        } else if (action.kind === "passOverTask") {
          await card("long").hover({ force: true });
          // 150ms in, still inside the pause before opening
          await card("long")
            .locator(".task-summary")
            .evaluate((summary) => {
              const rest = summary.clientHeight;

              for (const animation of summary.getAnimations())
                animation.currentTime = 150;

              document.documentElement.dataset["tearPassOverGrew"] = String(
                summary.clientHeight > rest ||
                  getComputedStyle(summary).webkitLineClamp !== "2",
              );
            });
          await leave();
        }

        await settle();

        return;
      }

      case "openIssues":
        await pickMore(page, "issues");

        return;

      case "pickIssuesOwner":
        await page.evaluate((value) => {
          const find = (root: Document | ShadowRoot): HTMLElement | null => {
            for (const element of root.querySelectorAll("*")) {
              if (
                element instanceof HTMLElement &&
                element.tagName === "GW-SELECT" &&
                element.getAttribute("label") === "Owner"
              )
                return element;

              if (element.shadowRoot !== null) {
                const found = find(element.shadowRoot);

                if (found !== null) return found;
              }
            }

            return null;
          };

          const select = find(document);

          if (select === null) throw new Error("No Owner select");

          Object.assign(select, { value });
          select.dispatchEvent(new Event("change"));
        }, action.value);

        return;

      case "launchIssue":
        await page
          .locator('gw-option-list[label="Open issues"]')
          .getByText(/^Issue in /)
          .first()
          .dispatchEvent("click");
        await page
          .locator("gw-button")
          .filter({ hasText: "Launch in coordinator" })
          .first()
          .dispatchEvent("click");

        return;

      case "settleIssues":
        return;

      case "reloadPage":
        await page.reload();

        return;

      case "resizePanel": {
        const handle = page.locator(
          `gw-resize-handle.panel-handle[data-panel="${action.panel}"]`,
        );

        // Where it starts, for the check to work out where it should land.
        // Its glide would run on the virtual clock, which stands still during
        // an action, so a motion this short makes it land at once instead
        await handle.evaluate((element) => {
          const data = document.documentElement.dataset;

          if (element instanceof HTMLElement)
            element.style.setProperty("--gw-motion-fast", "1ms");

          data["tearPanelBefore"] = element.getAttribute("data-panel") ?? "";
          data["tearPanelBeforeValue"] = String(
            "value" in element ? element.value : "",
          );
          data["tearPanelBeforeMin"] = String(
            "min" in element ? element.min : "",
          );
          data["tearPanelBeforeMax"] = String(
            "max" in element ? element.max : "",
          );
        });

        const how = action.how;

        if (how === "reset") {
          await handle.locator('[part~="handle"]').dispatchEvent("dblclick");

          return;
        }

        // The side panel sits on the end side, so it widens toward the start
        const toward = action.panel === "rail" ? -1 : 1;

        if (how === "wider" || how === "narrower") {
          await handle.focus();
          await page.keyboard.press(
            (how === "wider") === toward > 0 ? "ArrowRight" : "ArrowLeft",
          );

          return;
        }

        const box = await handle.boundingBox();

        if (box === null) return;

        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;

        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + toward * panelSteps[how], y, { steps: 8 });
        await page.mouse.up();
        await page.mouse.move(0, 0);

        return;
      }
    }
  },
  observe: (page) =>
    page.evaluate(() => {
      const deepQueryAll = (
        root: Document | ShadowRoot | Element,
        selector: string,
      ): Array<Element> => {
        const out: Array<Element> = [];

        if (root instanceof Element && root.shadowRoot !== null) {
          out.push(...deepQueryAll(root.shadowRoot, selector));
        }

        out.push(...root.querySelectorAll(selector));

        for (const element of root.querySelectorAll("*")) {
          if (element.shadowRoot !== null) {
            out.push(...deepQueryAll(element.shadowRoot, selector));
          }
        }

        return out;
      };

      const deepQuery = (
        selector: string,
        root: Document | ShadowRoot | Element = document,
      ): Element | null => deepQueryAll(root, selector)[0] ?? null;

      const composer = deepQuery('textarea[aria-label="Message the agent"]');
      const exportHost = deepQuery("upkeep-report-export");
      const switcher = deepQuery("button.session-switcher");

      const optionList = deepQuery(
        'gw-option-list[label="Sessions and subagents"]',
      );

      const repoSelect = deepQuery("gw-select.repo-select");

      const sessionTree: ReadonlyArray<SessionTreeNode> =
        optionList !== null &&
        "options" in optionList &&
        Array.isArray(optionList.options)
          ? optionList.options
          : [];

      const deepText = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";

        let text = "";

        if (node instanceof Element && node.shadowRoot !== null) {
          text += deepText(node.shadowRoot);
        }

        for (const child of node.childNodes) {
          text += deepText(child);
        }

        return text;
      };

      const assistantTexts = deepQueryAll(
        document,
        "article.message.assistant",
      ).map((element) => deepText(element).trim());

      const rail = deepQuery("aside.rail-column");

      const taskLinks =
        rail === null ? [] : deepQueryAll(rail, "li.task-item a");

      const isOpen = (element: Element | null | undefined): boolean => {
        if (element === null || element === undefined) return false;

        if ("open" in element && element.open === true) return true;

        if (element.hasAttribute("open")) return true;

        try {
          if (element.matches(":popover-open")) return true;
        } catch {
          // ignore
        }

        return false;
      };

      const taskSheet = deepQuery("gw-sheet.task");
      const taskSheetOpen = isOpen(taskSheet);

      const taskFoldVisible =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "button.fold-toggle").length > 0
          : false;

      const workerOpenBtn =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "li.worker-row").some(
              (row) =>
                (row.textContent ?? "").includes("Worker: fix auth") &&
                deepQuery('gw-button[label="Open in chat"]', row) !== null,
            )
          : false;

      const inboxSection =
        rail === null
          ? null
          : deepQuery('section[aria-label="Plannotator Inbox"]', rail);

      const inboxThreadLinkVisible =
        inboxSection !== null &&
        (inboxSection.textContent ?? "").includes("Sync conflict");

      const inboxSections =
        inboxSection === null
          ? []
          : deepQueryAll(inboxSection, "section.thread-section").map(
              (element) => ({
                id: element.getAttribute("data-section") ?? "",
                subjects: [...element.querySelectorAll(".thread-subject")].map(
                  (subject) => (subject.textContent ?? "").trim(),
                ),
              }),
            );

      const inboxThread = deepQuery("upkeep-inbox-thread");
      const inboxSheet = deepQuery("gw-sheet.thread");

      const inboxSheetOpen =
        inboxThread !== null && (inboxSheet === null || isOpen(inboxSheet));

      const checkedChoiceEl =
        inboxThread === null
          ? null
          : deepQuery(
              '.choice-btn[aria-checked="true"] .choice-label',
              inboxThread,
            );

      const linkTabsHost = deepQuery("upkeep-link-tabs");
      const linksSheet = deepQuery("gw-sheet.links");

      const linkTabs =
        linkTabsHost !== null && (linksSheet === null || isOpen(linksSheet))
          ? deepQueryAll(linkTabsHost, '[role="tab"]').map((element) =>
              (element.textContent ?? "").trim(),
            )
          : [];

      const linkThreads =
        linkTabsHost !== null && (linksSheet === null || isOpen(linksSheet))
          ? deepQueryAll(linkTabsHost, "upkeep-inbox-thread")
          : [];

      const sessionsSheet = deepQuery("gw-sheet.sessions-drawer");

      const switcherOpen =
        optionList !== null &&
        sessionsSheet !== null &&
        optionList.closest("gw-sheet") === sessionsSheet &&
        isOpen(sessionsSheet);

      const sessionsDocked =
        optionList !== null &&
        optionList.closest("aside.sessions-column") !== null;

      const rawErrors: unknown = JSON.parse(
        document.documentElement.dataset["tearPageErrors"] ?? "[]",
      );

      const pageErrors = Array.isArray(rawErrors)
        ? rawErrors.map((item) => String(item))
        : [];

      // A thought shares the work toggle; the tool group is the other one
      const toolGroup =
        deepQueryAll(document, ".work-toggle").find(
          (toggle) => !/Thought|Thinking/.test(toggle.textContent ?? ""),
        ) ?? null;

      const toolRow = deepQuery("button.tool-row");

      const toolSpinnerEl =
        toolGroup === null ? null : toolGroup.querySelector("gw-spinner");

      const spinnerRect = toolSpinnerEl?.getBoundingClientRect();
      const log = deepQuery(".log");
      const jumpPill = deepQuery(".jump-pill");
      const workingLine = deepQuery('.status-lane[role="status"]');
      const composerCard = deepQuery(".composer-card");

      // The space between the "Using …" working line and the message box
      const statusGap =
        workingLine !== null && composerCard !== null
          ? composerCard.getBoundingClientRect().top -
            workingLine.getBoundingClientRect().bottom
          : null;

      const metaChip = deepQuery(".session-context-chip");

      // The popovers' controls are handed the same options array again when
      // what's in it is the same: a new one redraws and re-measures them on
      // every draw of the chat, which froze the page while a chat streamed
      const kept = (window.__keptOptions ??= new Map());
      let popoverOptionsKept = true;

      for (const selector of [
        'gw-segmented[label="Session kind"]',
        'gw-segmented[label="Runs on"]',
        'gw-option-list[label="Machines"]',
        'gw-sortable[label="Workers start on"]',
      ]) {
        const control = deepQuery(selector);

        if (control === null) continue;

        const ref =
          "items" in control
            ? control.items
            : "options" in control
              ? control.options
              : undefined;

        const json = JSON.stringify(ref);
        const before = kept.get(control);

        if (before !== undefined && before.json === json && before.ref !== ref)
          popoverOptionsKept = false;

        kept.set(control, { json, ref });
      }

      const metaModel = deepQuery(".session-meta-model");

      const metaGap =
        metaChip !== null &&
        metaModel !== null &&
        metaModel.getBoundingClientRect().width > 0
          ? metaModel.getBoundingClientRect().left -
            metaChip.getBoundingClientRect().right
          : null;

      const statusSection =
        rail === null
          ? null
          : deepQuery('section[aria-label="Upkeep status"]', rail);

      const statusRows =
        statusSection === null
          ? []
          : deepQueryAll(statusSection, "a.status-row").map((row) => ({
              label: (deepQuery(".label", row)?.textContent ?? "").trim(),
              text: deepText(row).replaceAll(/\s+/g, " ").trim(),
            }));

      const promptText = (card: Element, selector: string) => {
        const found = deepQuery(selector, card);

        return found === null
          ? null
          : deepText(found).replaceAll(/\s+/g, " ").trim();
      };

      const prompts = deepQueryAll(
        document,
        "section[aria-label='Needs you'] .prompt",
      ).map((card) => ({
        id: card.getAttribute("data-prompt") ?? "",
        buttons: deepQueryAll(card, "gw-button").map((button) =>
          deepText(button).replaceAll(/\s+/g, " ").trim(),
        ),
        title: promptText(card, ".prompt-title") ?? "",
        command: promptText(card, ".prompt-command"),
        where: promptText(card, ".prompt-where") ?? "",
        exposure: promptText(card, ".prompt-exposure-text"),
        reach: card.getAttribute("data-reach"),
        chip: promptText(card, ".prompt-exposure gw-chip"),
        reason: promptText(card, ".prompt-reason"),
      }));

      const railSessionHost = deepQuery("upkeep-session-summary");

      const railSessionEl =
        railSessionHost === null
          ? null
          : deepQuery(".summary-title", railSessionHost);

      // The chat header's ⋮, everything in it in order
      const chatMore = deepQuery("gw-menu-button.chat-more");

      const moreItems: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly separator?: boolean;
        readonly disabled?: boolean;
      }> =
        chatMore !== null &&
        "items" in chatMore &&
        Array.isArray(chatMore.items)
          ? chatMore.items
          : [];

      // Every session action, the header's buttons and what's in ⋮ past its
      // own items
      const menuItems: ReadonlyArray<{ readonly label: string }> = [
        ...[
          ...new Set(deepQueryAll(document, "div.session-actions > gw-button")),
        ].map((button) => ({ label: button.getAttribute("label") ?? "" })),
        ...moreItems.flatMap((item) =>
          ["new", "issues", "catch-up", "settings", "links"].includes(
            item.value,
          )
            ? []
            : [{ label: item.label }],
        ),
      ];

      const previews =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "upkeep-worker-preview").map((element) => {
              const feed = element.shadowRoot?.querySelector(".feed");

              const text =
                feed === null || feed === undefined ? "" : deepText(feed);

              const rect = element.getBoundingClientRect();

              return {
                session:
                  "sessionId" in element ? String(element.sessionId) : "",
                text: text.replaceAll(/\s+/g, " ").trim(),
                loading: text.includes("Loading the chat"),
                expanded: element.hasAttribute("expanded"),
                onScreen:
                  rect.height > 0 &&
                  rect.top < window.innerHeight &&
                  rect.bottom > 0,
              };
            })
          : [];

      const detailsHost = deepQuery("upkeep-session-details");

      const detailsSheet =
        detailsHost === null ? null : deepQuery("gw-sheet", detailsHost);

      const machineOf = (host: Element | null) => {
        const text = deepQuery(
          ".session-meta-machine",
          host ?? undefined,
        )?.textContent;

        return host === null || text === undefined || text === null
          ? null
          : text.trim();
      };

      const checkInOf = (host: Element | null) => {
        const row =
          host === null ? null : deepQuery(".session-meta-check-in", host);

        return row === null
          ? null
          : deepText(row).replaceAll(/\s+/g, " ").trim();
      };

      // A session details list's rows, as each label and its value's text
      const metaRowsOf = (host: Element | null) =>
        host === null
          ? []
          : deepQueryAll(host, "dl.session-meta-list > dt").map((dt) => ({
              label: (dt.textContent ?? "").trim(),
              text:
                dt.nextElementSibling === null
                  ? ""
                  : deepText(dt.nextElementSibling)
                      .replaceAll(/\s+/g, " ")
                      .trim(),
            }));

      const workerSubs =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "li.worker-row .worker-sub").map((each) =>
              (each.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
            )
          : [];

      const taskItem =
        rail === null
          ? undefined
          : deepQueryAll(rail, "li.task-item").find((each) =>
              (each.textContent ?? "").includes("Fix login flow"),
            );

      const pill =
        taskItem === undefined ? null : deepQuery(".worker-pill", taskItem);

      const taskSections =
        taskSheet !== null && taskSheetOpen
          ? deepQueryAll(taskSheet, "div.section")
              .map((section) => ({
                heading: (
                  deepQuery(".section-heading", section)?.textContent ?? ""
                ).trim(),
                rows: deepQueryAll(section, "li.worker-row").map((row) =>
                  (row.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
                ),
              }))
              .filter((section) => section.rows.length > 0)
          : [];

      const versionHost = deepQuery("upkeep-version");

      const versionSheet =
        versionHost === null ? null : deepQuery("gw-sheet", versionHost);

      const versionSheetOpen = isOpen(versionSheet);

      // Counts each distinct element ever drawn, by marking the ones seen, so
      // a redraw that recreates the chat or the rail shows as a second one
      const seen = (element: Element | null, key: string): number => {
        const root = document.documentElement;
        const count = Number(root.dataset[key] ?? "0");

        if (!(element instanceof HTMLElement)) return count;

        if (element.dataset["tearSeen"] === undefined) {
          element.dataset["tearSeen"] = "1";
          root.dataset[key] = String(count + 1);

          return count + 1;
        }

        return count;
      };

      const chat = deepQuery("upkeep-chat");
      const railElement = deepQuery("aside.rail-column upkeep-rail");
      const conversation = deepQuery("section.conversation");

      // A whole-part card skeleton in the chat or the rail would be the old
      // generic loading state
      const genericSkeletons = [conversation, rail].reduce(
        (sum, region) =>
          region === null
            ? sum
            : sum + deepQueryAll(region, "gw-card[loading]").length,
        0,
      );

      // Animations that run without showing anything: one driven by a
      // scroll, or an endless one on something hidden. A ring inside a
      // loading host counts as showing, as it waits out its fade-in delay
      const idleAnimations = document.getAnimations().flatMap((animation) => {
        const effect = animation.effect;

        if (
          animation.playState !== "running" ||
          !(effect instanceof KeyframeEffect) ||
          effect.target === null
        )
          return [];

        const target = effect.target;
        const root = target.getRootNode();
        const host = root instanceof ShadowRoot ? root.host : null;

        const showing =
          target.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          }) || host?.hasAttribute("loading") === true;

        const idle =
          !(animation.timeline instanceof DocumentTimeline) ||
          (effect.getTiming().iterations === Infinity && !showing);

        if (!idle) return [];

        const name =
          animation instanceof CSSAnimation
            ? animation.animationName
            : animation.id;

        const classes = [...target.classList].map((each) => `.${each}`);

        const where = [
          host?.localName,
          `${target.localName}${classes.join("")}`,
        ];

        return [`${name} on ${where.filter(Boolean).join(" ")}`];
      });

      const issuesHost = deepQuery("upkeep-issues");
      const issuesRoot = issuesHost?.shadowRoot ?? null;

      const issueSelect = (label: string) =>
        issuesRoot === null
          ? undefined
          : deepQueryAll(issuesRoot, "gw-select").find(
              (each) => each.getAttribute("label") === label,
            );

      const optionValues = (element: Element | null | undefined) =>
        element !== null &&
        element !== undefined &&
        "options" in element &&
        Array.isArray(element.options)
          ? element.options.flatMap((option: { value?: string }) =>
              option.value === undefined ? [] : [option.value],
            )
          : [];

      const issuesList =
        issuesRoot === null
          ? null
          : deepQuery('gw-option-list[label="Open issues"]', issuesRoot);

      const issuesOwnerSelect = issueSelect("Owner");

      const shows = (element: Element | null | undefined) =>
        element !== null &&
        element !== undefined &&
        element.getBoundingClientRect().width > 0;

      // The panel grid's own items (its sections and the slotted session),
      // grouped into columns by left edge and stacked by top edge
      const railGrid = rail === null ? null : deepQuery("upkeep-rail", rail);

      const railBox =
        railGrid?.shadowRoot?.querySelector("div.sections") ?? null;

      const railItems =
        railBox === null
          ? []
          : [...railBox.children]
              .flatMap((child) =>
                child instanceof HTMLSlotElement
                  ? child.assignedElements()
                  : child.localName === "section"
                    ? [child]
                    : [],
              )
              .flatMap((item) =>
                shows(item) ? [item.getBoundingClientRect()] : [],
              );

      // The gap the panel leaves between stacked sections, --gw-space-4,
      // resolved here as the theme's density scales it
      const gapProbe = document.createElement("div");
      gapProbe.style.inlineSize = "var(--gw-space-4)";
      document.body.append(gapProbe);
      const railGap = gapProbe.getBoundingClientRect().width;
      gapProbe.remove();

      const railStacks = new Map<number, Array<DOMRect>>();

      for (const box of railItems) {
        const left = Math.round(box.left);
        railStacks.set(left, [...(railStacks.get(left) ?? []), box]);
      }

      const railTop = railBox?.getBoundingClientRect().top ?? 0;

      // How many columns the panel's items take: their distinct left edges
      const railColumns = railStacks.size;

      // The height the panel shows without scrolling: its scroller less its
      // padding
      const railScroll = rail === null ? null : deepQuery(".rail-scroll", rail);

      const railRoom =
        railScroll === null
          ? 0
          : railScroll.clientHeight -
            Number.parseFloat(getComputedStyle(railScroll).paddingBlockStart) -
            Number.parseFloat(getComputedStyle(railScroll).paddingBlockEnd);

      const railStackGaps = [...railStacks.values()].flatMap((stack) =>
        stack
          .toSorted((a, b) => a.top - b.top)
          .map((box, index, sorted) =>
            Math.round(box.top - (sorted[index - 1]?.bottom ?? railTop)),
          ),
      );

      const overlapping = (boxes: ReadonlyArray<DOMRect>) =>
        boxes.some((a, index) =>
          boxes
            .slice(index + 1)
            .some(
              (b) =>
                a.left < b.right - 0.5 &&
                b.left < a.right - 0.5 &&
                a.top < b.bottom - 0.5 &&
                b.top < a.bottom - 0.5,
            ),
        );

      const commandLabelElement =
        deepQuery(
          'gw-command-button[menu="search"]',
        )?.shadowRoot?.querySelector(".label") ?? null;

      const chatBar = deepQuery("header.chat-bar");

      const chatTitleElement =
        chatBar === null ? null : deepQuery(".session-switcher-title", chatBar);

      const chatBarControls =
        chatBar === null
          ? []
          : [
              ...chatBar.querySelectorAll(
                ".session-switcher, .session-meta-trigger, div.session-actions > *, .bar-actions > *",
              ),
            ].filter(shows);

      const composerToolbar = deepQuery(".composer-toolbar");

      const composerControls =
        composerToolbar === null
          ? []
          : [
              ...composerToolbar.querySelectorAll(
                ".toolbar-left > *, .toolbar-right gw-button",
              ),
            ].filter(shows);

      const sendMenuSurface =
        deepQuery("gw-context-menu.send-menu")?.shadowRoot?.querySelector(
          '[role="menu"]',
        ) ?? null;

      const sessionActions = deepQuery("div.session-actions");

      const inlineActions =
        sessionActions === null
          ? []
          : [...sessionActions.querySelectorAll(":scope > gw-button")].filter(
              shows,
            );

      const sessionActionsInline = inlineActions.length;

      const headerControls = chatBarControls
        .toSorted(
          (a, b) =>
            a.getBoundingClientRect().left - b.getBoundingClientRect().left,
        )
        .map((element) =>
          element.matches(".session-switcher")
            ? "switcher"
            : element.matches(".session-meta-trigger")
              ? "details"
              : element.matches("gw-menu-button.chat-more")
                ? "more"
                : element.matches("gw-button.rail-toggle")
                  ? "panel"
                  : element.getAttribute("label") === "New session"
                    ? "new"
                    : (element.getAttribute("label") ?? element.localName),
        );

      const movePopover = deepQuery(
        'gw-popover[heading="Move to another machine"]',
      );

      const moveList =
        movePopover === null
          ? null
          : deepQuery('gw-option-list[label="Machines"]', movePopover);

      // The picker's options, as the page gave them; the snapshot's schema reads them
      const moveOptions =
        moveList !== null &&
        "options" in moveList &&
        Array.isArray(moveList.options)
          ? moveList.options
          : [];

      const moveStripAlert = deepQuery(".move-strip gw-alert");

      // The open row menu, in the context menu around the sessions list
      const sessionsList = deepQuery(
        'gw-option-list[label="Sessions and subagents"]',
      );

      const rowMenuOpenFor =
        sessionsList?.shadowRoot?.querySelector(".option[data-menu-open]") ??
        null;

      const rowMenuSurface =
        sessionsList?.shadowRoot
          ?.querySelector("gw-context-menu")
          ?.shadowRoot?.querySelector('[role="menu"]') ?? null;

      const rowMenu =
        rowMenuOpenFor === null || !isOpen(rowMenuSurface)
          ? null
          : {
              for: (rowMenuOpenFor.getAttribute("data-key") ?? "").replace(
                /^option:/,
                "",
              ),
              items: [
                ...(rowMenuSurface?.querySelectorAll('button[part="item"]') ??
                  []),
              ].map((button) => ({
                value: button.getAttribute("value") ?? "",
                label: deepText(
                  button.querySelector('[part="item-label"]') ?? button,
                ).trim(),
                disabled: button.hasAttribute("disabled"),
                danger: button.classList.contains("danger"),
              })),
            };

      const moveInline =
        sessionActions?.querySelector(
          ':scope > gw-button[label="Move to another machine"]',
        ) ?? null;

      const moveMenuItem = moreItems.find((item) => item.value === "move");

      return {
        movePopoverOpen: isOpen(movePopover),
        moveTargets: isOpen(movePopover) ? moveOptions : [],
        moveStrip:
          moveStripAlert === null
            ? null
            : deepText(moveStripAlert).replaceAll(/\s+/g, " ").trim(),
        moveCancelVisible:
          moveStripAlert !== null &&
          deepQueryAll(document, ".move-strip gw-button").length > 0,
        moveItemDisabled:
          moveInline !== null
            ? moveInline.hasAttribute("disabled")
            : moveMenuItem === undefined
              ? null
              : moveMenuItem.disabled === true,
        panelMore: ((): {
          readonly label: string;
          readonly items: ReadonlyArray<{
            readonly label: string;
            readonly disabled?: boolean;
          }>;
          readonly open: boolean;
          readonly place: string;
        } | null => {
          const more = deepQuery("gw-menu-button.panel-more");

          if (more === null) return null;

          const inTitleRow =
            more.getAttribute("labels") === "hide" &&
            (more.parentElement?.classList.contains("sessions-heading") ===
              true ||
              (more.parentElement?.matches("gw-sheet.sessions-drawer") ===
                true &&
                more.getAttribute("slot") === "actions"));

          return {
            label: more.getAttribute("label") ?? "",
            items:
              "items" in more && Array.isArray(more.items) ? more.items : [],
            open: isOpen(more.shadowRoot?.querySelector('[part="menu"]')),
            place: inTitleRow ? "title-row" : "elsewhere",
          };
        })(),
        sessionsFoot: deepQuery(".sessions-foot") !== null,
        rowMenu,
        select: ((): {
          readonly count: string;
          readonly ticked: ReadonlyArray<string>;
          readonly presets: ReadonlyArray<{
            readonly value: string;
            readonly label: string;
            readonly disabled?: boolean;
          }>;
          readonly presetsOpen: boolean;
          readonly archiveDisabled: boolean;
          readonly dialog: {
            readonly heading: string;
            readonly titles: ReadonlyArray<string>;
          } | null;
        } | null => {
          const bar = deepQuery("upkeep-session-select");

          if (bar === null) return null;

          const root = bar.shadowRoot;
          const presets = root?.querySelector("gw-menu-button.presets") ?? null;
          const dialog = root?.querySelector("gw-dialog.confirm") ?? null;

          return {
            count: (root?.querySelector(".count")?.textContent ?? "").trim(),
            ticked:
              sessionsList !== null &&
              sessionsList.hasAttribute("multiple") &&
              "values" in sessionsList &&
              Array.isArray(sessionsList.values)
                ? sessionsList.values
                : [],
            presets:
              presets !== null &&
              "items" in presets &&
              Array.isArray(presets.items)
                ? presets.items
                : [],
            presetsOpen: isOpen(
              presets?.shadowRoot?.querySelector('[part="menu"]'),
            ),
            archiveDisabled:
              root
                ?.querySelector("gw-button.archive")
                ?.hasAttribute("disabled") ?? true,
            dialog:
              dialog === null || !isOpen(dialog)
                ? null
                : {
                    heading: dialog.getAttribute("heading") ?? "",
                    titles: [...dialog.querySelectorAll("li")].map((item) =>
                      (item.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
                    ),
                  },
          };
        })(),
        issuesListed: issuesList !== null,
        issuesOwner:
          issuesOwnerSelect !== undefined && "value" in issuesOwnerSelect
            ? String(issuesOwnerSelect.value)
            : null,
        issuesRepos: optionValues(issuesList)
          .filter((url) => url.startsWith("https://github.com/"))
          .map((url) => new URL(url).pathname.split("/").slice(1, 3).join("/")),
        issuesRepoOptions: optionValues(issueSelect("Repository")).filter(
          (value) => value !== "",
        ),
        railWidth: rail?.getBoundingClientRect().width ?? 0,
        railInset: ((body) =>
          rail === null || body === null
            ? 0
            : rail.getBoundingClientRect().width -
              body.getBoundingClientRect().width)(
          rail === null ? null : deepQuery("upkeep-rail", rail),
        ),
        railColumns,
        panelHandles: deepQueryAll(
          document,
          "gw-resize-handle.panel-handle",
        ).map((handle) => {
          const panel = handle.getAttribute("data-panel") ?? "";

          const column =
            panel === "rail" ? rail : deepQuery("aside.sessions-column");

          return {
            panel,
            value: "value" in handle ? Number(handle.value) : Number.NaN,
            min: "min" in handle ? Number(handle.min) : Number.NaN,
            max: "max" in handle ? Number(handle.max) : Number.NaN,
            fallback:
              "defaultValue" in handle
                ? Number(handle.defaultValue)
                : Number.NaN,
            shown: column?.getBoundingClientRect().width ?? 0,
            stored: localStorage.getItem(
              panel === "rail"
                ? "upkeep.chat.railWidth"
                : "upkeep.chat.sessionsWidth",
            ),
          };
        }),
        panelBefore: ((data) =>
          data["tearPanelBefore"] === undefined
            ? null
            : {
                panel: data["tearPanelBefore"],
                value: Number(data["tearPanelBeforeValue"]),
                min: Number(data["tearPanelBeforeMin"]),
                max: Number(data["tearPanelBeforeMax"]),
              })(document.documentElement.dataset),
        chatWidth:
          deepQuery("section.conversation")?.getBoundingClientRect().width ?? 0,
        railStackGaps,
        railSectionHeights: railItems.map((box) => Math.round(box.height)),
        railGap,
        railRoom,
        railHeight: railBox?.getBoundingClientRect().height ?? 0,
        sessionActionsInline,
        moreItems,
        headerControls,
        brandText: (deepQuery("a.brand")?.textContent ?? "")
          .replaceAll(/\s+/g, " ")
          .trim(),
        viewportWidth: window.innerWidth,
        commandLabel: (commandLabelElement?.textContent ?? "").trim(),
        commandLabelClipped:
          commandLabelElement !== null &&
          commandLabelElement.scrollWidth > commandLabelElement.clientWidth + 1,
        chatTitle: (chatTitleElement?.textContent ?? "").trim(),
        chatTitleClipped:
          chatTitleElement !== null &&
          chatTitleElement.scrollWidth > chatTitleElement.clientWidth + 1,
        chatTitleWidth: chatTitleElement?.getBoundingClientRect().width ?? 0,
        chatBarOverlap: overlapping(
          chatBarControls.map((control) => control.getBoundingClientRect()),
        ),
        composerToolbar: composerControls.map(
          (control) =>
            control.getAttribute("label") ?? (control.textContent ?? "").trim(),
        ),
        composerOverlap: overlapping(
          composerControls.map((control) => control.getBoundingClientRect()),
        ),
        sendMenuItems: isOpen(sendMenuSurface)
          ? [
              ...(sendMenuSurface?.querySelectorAll('button[part="item"]') ??
                []),
            ].map((button) => button.getAttribute("value") ?? "")
          : [],
        versionButton:
          versionHost !== null &&
          deepQuery(
            'gw-button[label="Version and recent commits"]',
            versionHost,
          ) !== null,
        versionSheetOpen,
        versionShown:
          versionSheetOpen && versionHost !== null
            ? (deepQuery("[data-version]", versionHost)?.getAttribute(
                "data-version",
              ) ?? null)
            : null,
        commitRows:
          versionSheetOpen && versionHost !== null
            ? deepQueryAll(versionHost, "li[data-sha]").map((row) => ({
                sha: row.getAttribute("data-sha") ?? "",
                place: row.className,
              }))
            : [],
        taskWorkerPill:
          pill === null
            ? null
            : (pill.textContent ?? "").replaceAll(/\s+/g, " ").trim(),
        taskSections,
        railMachine: machineOf(railSessionHost),
        detailsMachine: isOpen(detailsSheet) ? machineOf(detailsHost) : null,
        railCheckIn: checkInOf(railSessionHost),
        detailsCheckIn: isOpen(detailsSheet) ? checkInOf(detailsHost) : null,
        railMetaRows: metaRowsOf(railSessionHost),
        detailsMetaRows: isOpen(detailsSheet) ? metaRowsOf(detailsHost) : [],
        workerSubs,
        headerTitle: (
          deepQuery(".session-switcher-title")?.textContent ?? ""
        ).trim(),
        railSessionTitle:
          railSessionEl === null
            ? null
            : (railSessionEl.textContent ?? "").trim(),
        menuItems,
        detailsSheetOpen: isOpen(detailsSheet),
        detailsSheetHeading: detailsSheet?.getAttribute("heading") ?? null,
        chatPresent: chat !== null,
        chatBarVisible: deepQuery("header.chat-bar") !== null,
        railVisible: railElement !== null,
        transcriptSkeleton: deepQuery(".transcript-skeleton") !== null,
        railTaskSkeleton:
          rail !== null &&
          deepQuery('ul.task-list[aria-busy="true"]', rail) !== null,
        genericSkeletons,
        idleAnimations,
        chatsSeen: seen(chat, "tearChatsSeen"),
        railsSeen: seen(railElement, "tearRailsSeen"),
        statusRows,
        prompts,
        captureSheetOpen: isOpen(deepQuery("gw-sheet.capture")),
        captureHeaderButton:
          deepQuery('.chat-bar gw-button[label="Capture"]') !== null,
        onJobsPage: location.pathname.endsWith("/jobs"),
        onReportPage: exportHost !== null,
        reportExportButtons:
          exportHost === null
            ? []
            : deepQueryAll(exportHost, "gw-button[data-export]").map(
                (button) => button.getAttribute("data-export") ?? "",
              ),
        reportExportFailed:
          exportHost !== null && deepQuery("[role=alert]", exportHost) !== null,
        metaGap,
        toolGroupPresent: toolGroup !== null,
        toolGroupOpen: toolGroup?.getAttribute("aria-expanded") === "true",
        toolRowPresent: toolRow !== null,
        toolRowOpen: toolRow?.getAttribute("aria-expanded") === "true",
        toolDetailVisible:
          deepQuery(".tool-item > .work-collapse.open .tool-detail") !== null,
        toolSpinner:
          spinnerRect === undefined
            ? null
            : { width: spinnerRect.width, height: spinnerRect.height },
        logScrollTop: log?.scrollTop ?? 0,
        logScrollHeight: log?.scrollHeight ?? 0,
        logClientHeight: log?.clientHeight ?? 0,
        jumpToLatestVisible: jumpPill !== null,
        docScrollTop: document.scrollingElement?.scrollTop ?? 0,
        docScrollHeight: document.scrollingElement?.scrollHeight ?? 0,
        windowHeight: window.innerHeight,
        statusGap,
        popoverOptionsKept,
        thoughtToggle: deepQueryAll(document, "button.work-toggle").some(
          (toggle) => (toggle.textContent ?? "").includes("Thought"),
        ),
        openThoughts: deepQueryAll(document, ".reasoning-body").map((body) => ({
          scrollHeight: body.scrollHeight,
          clientHeight: body.clientHeight,
        })),
        taskSummaries: taskLinks.flatMap((link) => {
          const summary = deepQuery(".task-summary", link);

          return summary === null
            ? []
            : [
                {
                  title: (
                    deepQuery(".task-title", link)?.textContent ?? ""
                  ).trim(),
                  open: link.matches(":hover, :focus-within"),
                  clientHeight: summary.clientHeight,
                  scrollHeight: summary.scrollHeight,
                  lineClamp: getComputedStyle(summary).webkitLineClamp,
                },
              ];
        }),
        passOverGrew:
          document.documentElement.dataset["tearPassOverGrew"] === undefined
            ? null
            : document.documentElement.dataset["tearPassOverGrew"] === "true",
        previews,
        pageErrors,
        composerVisible: composer !== null,
        switcherText: (switcher?.textContent ?? "").trim(),
        switcherOpen,
        sessionsDocked,
        sessionsLoading:
          optionList !== null &&
          optionList.querySelector(".session-loading") !== null,
        railDrawerOpen: isOpen(deepQuery("gw-sheet.rail-drawer")),
        sessionTree,
        sessionsFolded:
          optionList !== null &&
          "folded" in optionList &&
          Array.isArray(optionList.folded)
            ? optionList.folded
            : [],
        savedSessionFolds: ((): ReadonlyArray<string> | null => {
          const saved: unknown = JSON.parse(
            localStorage.getItem("upkeep.chat.sessionFolds") ?? "null",
          );

          return Array.isArray(saved) ? saved : null;
        })(),
        foldAllLabel:
          deepQuery("gw-button.fold-all")?.getAttribute("label") ?? null,
        foldAllPlace: ((): string | null => {
          const button = deepQuery("gw-button.fold-all");

          if (button === null) return null;

          if (button.getAttribute("labels") !== "hide") return "with-text";

          if (button.parentElement?.classList.contains("sessions-heading"))
            return "title-row";

          return button.parentElement?.matches("gw-sheet.sessions-drawer") ===
            true && button.getAttribute("slot") === "actions"
            ? "title-row"
            : "elsewhere";
        })(),
        sessionsSearch:
          optionList?.shadowRoot?.querySelector("input")?.value ?? "",
        repoOptions:
          repoSelect !== null &&
          "options" in repoSelect &&
          Array.isArray(repoSelect.options)
            ? repoSelect.options
            : [],
        repoValue:
          repoSelect !== null && "value" in repoSelect
            ? String(repoSelect.value)
            : null,
        assistantTexts,
        taskLinkVisible: taskLinks.some((element) =>
          (element.textContent ?? "").includes("Fix login flow"),
        ),
        taskSheetOpen,
        taskFoldVisible,
        workerOpenButtonVisible: workerOpenBtn,
        inboxThreadLinkVisible,
        inboxSections,
        inboxSheetOpen,
        inboxCheckedChoice: checkedChoiceEl?.textContent?.trim() ?? null,
        linkTabs,
        linkThreadTexts: linkThreads.map((element) =>
          deepText(element).replaceAll(/\s+/g, " ").trim(),
        ),
      };
    }),
});

type Hosts = { ui: typeof ui };

/** What a suite's `choices` sees of the trial. */
export type DashboardWorld = World<Ref, Hosts>;

/** What a suite's `check` sees of the trial: the same, read-only. */
export type CheckWorld = World<DeepReadonly<Ref>, Hosts>;

export const pathOf = (call: OpenCall) =>
  new URL(call.path, "http://api.tear.localhost").pathname;

/** The chat session a read is for: "" for the default coordinator. */
const sessionOf = (call: OpenCall) =>
  new URL(call.path, "http://api.tear.localhost").searchParams.get("session") ??
  "";

/** A chat read with a limit is a preview's, of its latest few messages. */
const isPreviewRead = (call: OpenCall) =>
  pathOf(call) === "/api/chat" &&
  call.method === "GET" &&
  new URL(call.path, "http://api.tear.localhost").searchParams.has("limit");

const decodeTargets = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Api.ChatTarget)),
);

/** The chats a chat events call follows, as the page named them. */
export const targetsOf = (call: OpenCall): ReadonlyArray<Api.ChatTarget> =>
  Option.getOrElse(
    decodeTargets(
      new URL(call.path, "http://api.tear.localhost").searchParams.get(
        "targets",
      ),
    ),
    () => [],
  );

const isChatEvents = (call: OpenCall) => pathOf(call) === "/api/chat/events";

/**
 * An event for one of a chat events call's chats, with the chat as the call
 * first named it: the main chat's, as it follows before any preview.
 */
const chatFrame = (call: OpenCall, session: string, event: Api.ChatEvent) => {
  const target = targetsOf(call).find((each) => each.session === session);

  return reply.sseJson({
    session,
    machine: target?.machine ?? "",
    event,
  });
};

const initialRef = (unpaired: boolean, showPrompt: boolean): Ref => ({
  showPrompt,
  promptAnswers: [],
  startedSse: [],
  chatGetCount: 0,
  chatGetCountAtStreamStart: null,
  streamStep: 0,
  streamPromoted: false,
  activeSession: "ses_coord",
  desktopMessageMachine: null,
  pickedInboxChoice: null,
  openLinks: [],
  inboxRefreshed: false,
  groupPin: null,
  rowPin: null,
  toolPinsStale: false,
  narrow: false,
  phone: false,
  chatSends: [],
  sendsExpected: [],
  quickTyped: [],
  quickSent: [],
  sendMenuAsked: false,
  huge: false,
  tall: false,
  detailsOpened: false,
  captureSubmits: 0,
  captureRequests: 0,
  captureOpens: 0,
  reportOpened: false,
  reportExported: [],
  reportExportRequests: 0,
  versionOpened: false,
  resized: false,
  leftChat: false,
  tasksReplies: 0,
  openedSessions: [],
  reloadPhase: 0,
  switched: false,
  shepherdAnswered: false,
  userScrolledUp: false,
  unpaired,
  summaryHover: null,
  issuesOwner: "",
  issuesOpened: false,
  issuesFresh: false,
  askedLaunch: null,
  sentLaunch: null,
  mainKey: "",
  taskOpen: false,
  sinceTaskClosed: 0,
  sinceTaskOpened: 0,
  workerRead: false,
  workerStep: 0,
  previewExpanded: false,
  askedMove: null,
  sentMove: null,
  askedCancel: null,
  sentCancel: null,
  askedMoveAll: null,
  sentMoveAll: null,
  sessionsHidden: false,
  railHidden: false,
  sessionsOverlay: false,
  railDrawer: false,
  sessionFolds: [],
  sessionsRepo: "",
  rowMenu: null,
  panelMoreOpen: false,
  panelResize: null,
  panelSet: { sessions: false, rail: false },
  askedArchive: null,
  sentArchive: null,
  selecting: false,
  presetsOpen: false,
  archiveDialog: false,
  lastPreset: null,
  coordWorking: false,
  coordChatWorking: null,
});

/**
 * Boot and fetches settle first: every unanswered one-shot call is answered,
 * then every unstarted SSE stream gets its headers. Empty once both are done.
 */
const serviceChoices = (w: DashboardWorld): Array<Choice<Action>> => {
  const pendingOneShot = w.calls.filter((call) => !isSsePath(pathOf(call)));

  if (pendingOneShot.length > 0)
    return pendingOneShot.map((call) =>
      choice<Action>(
        apiAction(
          call.id,
          answerOneShot(
            call,
            w.state.activeSession,
            w.state.unpaired,
            w.state.showPrompt ? w.state.promptAnswers.length === 0 : null,
            w.state.coordWorking,
          ),
        ),
        4,
      ),
    );

  return w.calls
    .filter(
      (call) =>
        isSsePath(pathOf(call)) && !w.state.startedSse.includes(call.id),
    )
    .map((call) => choice<Action>(apiAction(call.id, reply.sseHead()), 4));
};

/**
 * The open, started SSE stream at `pathname`, if the page has one; for the
 * chat's events, the newest that follows `session`, as the page hands over to
 * a new one whenever the chats it follows change.
 */
const startedStream = (w: DashboardWorld, pathname: string, session = "") =>
  w.calls.findLast(
    (call) =>
      pathOf(call) === pathname &&
      (pathname !== "/api/chat/events" ||
        targetsOf(call).some((target) => target.session === session)) &&
      w.state.startedSse.includes(call.id),
  );

/** The page's chat events while they carry the running worker's preview. */
export const workerStream = (w: DashboardWorld) =>
  w.state.mainKey === "ses_worker"
    ? undefined
    : startedStream(w, "/api/chat/events", "ses_worker");

/** The worker preview is reading its chat afresh, so its streamed parts start again after. */
const workerReadPending = (w: DashboardWorld) =>
  w.calls.some(
    (call) => isPreviewRead(call) && sessionOf(call) === "ses_worker",
  );

/** The next part streamed to the running worker's preview once it's read, until all are sent. */
export const workerStreamChoices = (
  w: DashboardWorld,
): Array<Choice<Action>> => {
  const workerSse = workerStream(w);
  const event = workerEvents[w.state.workerStep];

  return workerSse === undefined ||
    event === undefined ||
    !w.state.workerRead ||
    workerReadPending(w)
    ? []
    : [
        choice<Action>(
          apiAction(
            workerSse.id,
            chatFrame(workerSse, "ses_worker", event),
            "ses_worker",
          ),
          3,
        ),
      ];
};

/** The worker preview's parts have all streamed since its latest read. */
export const workerStreamed = (w: CheckWorld | DashboardWorld) =>
  w.state.workerRead &&
  w.state.workerStep >= workerEvents.length &&
  !w.calls.some(
    (call) => isPreviewRead(call) && sessionOf(call) === "ses_worker",
  );

/** The next chat event for the main chat, while the coordinator's chat is open. */
export const streamChoices = (
  w: DashboardWorld,
  snap: Snap,
): Array<Choice<Action>> => {
  const chatSse = startedStream(w, "/api/chat/events", w.state.mainKey);
  const event = streamEvents[w.state.streamStep];

  return chatSse !== undefined &&
    event !== undefined &&
    snap.composerVisible &&
    w.state.activeSession === "ses_coord"
    ? [
        choice<Action>(
          apiAction(
            chatSse.id,
            chatFrame(chatSse, w.state.mainKey, event),
            w.state.mainKey,
          ),
          3,
        ),
      ]
    : [];
};

/** A live change to the connected Inbox, on the server's changes, while an Inbox draft pick is held. */
export const inboxRefreshChoices = (
  w: DashboardWorld,
  snap: Snap,
): Array<Choice<Action>> => {
  const changesSse = startedStream(w, "/api/status/changes");

  return changesSse !== undefined &&
    snap.inboxSheetOpen &&
    w.state.pickedInboxChoice !== null &&
    !w.state.inboxRefreshed
    ? [
        choice<Action>(
          apiAction(
            changesSse.id,
            reply.sseJson({ topic: "plannotator", pairing: "ibx_1" }),
          ),
          3,
        ),
      ]
    : [];
};

/**
 * The coordinator starting or stopping work, as OpenCode says it twice: on
 * the server's changes, as a `sessions` change after which its sessions
 * lists say so, and on the coordinator's own chat events while its chat is
 * open, as `Working`.
 */
export const coordTurnChoices = (
  w: DashboardWorld,
  snap: Snap,
): Array<Choice<Action>> => {
  const changesSse = startedStream(w, "/api/status/changes");
  const chatSse = startedStream(w, "/api/chat/events", w.state.mainKey);
  const chatWorking = !(w.state.coordChatWorking ?? false);

  return [
    ...(changesSse === undefined
      ? []
      : [
          choice<Action>(
            {
              api: {
                call: changesSse.id,
                part: reply.sseJson({ topic: "sessions" }),
                coord: !w.state.coordWorking,
              },
            },
            2,
          ),
        ]),
    ...(chatSse !== undefined &&
    snap.composerVisible &&
    w.state.activeSession === "ses_coord"
      ? [
          choice<Action>(
            {
              api: {
                call: chatSse.id,
                part: chatFrame(
                  chatSse,
                  w.state.mainKey,
                  Api.ChatWorking.make({ working: chatWorking }),
                ),
                chat: w.state.mainKey,
                coord: chatWorking,
              },
            },
            2,
          ),
        ]
      : []),
  ];
};

/** Keeps the model's state in step with every action any suite takes. */
const act = (w: DashboardWorld, action: Action) => {
  // Count steps since the task drawer opened or closed, so previews have had
  // time to load, and closed streams time to end
  w.state = {
    ...w.state,
    sinceTaskClosed: w.state.taskOpen ? 0 : w.state.sinceTaskClosed + 1,
    sinceTaskOpened: w.state.taskOpen ? w.state.sinceTaskOpened + 1 : 0,
  };

  if ("ui" in action) {
    // Open from a row's menu is the same pick as the row's own
    const uiAction: UiAction =
      action.ui.kind === "pickRowMenu" && action.ui.item === "show"
        ? { kind: "pickSession", session: action.ui.session }
        : action.ui;

    if (action.ui.kind === "openRowMenu") {
      w.state = { ...w.state, rowMenu: action.ui.value };
    } else if (
      action.ui.kind === "pickRowMenu" ||
      action.ui.kind === "closeRowMenu"
    ) {
      w.state = { ...w.state, rowMenu: null };
    } else if (action.ui.kind === "openPanelMore") {
      w.state = { ...w.state, panelMoreOpen: true };
    } else if (
      action.ui.kind === "closePanelMore" ||
      action.ui.kind === "moveAll"
    ) {
      w.state = { ...w.state, panelMoreOpen: false };
    }

    if (action.ui.kind === "pickRowMenu" && action.ui.item === "archive") {
      const [machine = "", id = ""] = action.ui.value.split("\0");

      w.state = { ...w.state, askedArchive: [{ id, machine }] };
    }

    // Select: turned on from the panel's ⋮ or a row's "Select all like
    // this", ticking with a preset, Archive's dialog, and leaving
    const ui = action.ui;

    w.state = {
      ...w.state,
      lastPreset:
        ui.kind === "pickPreset"
          ? ui.value
          : ui.kind === "pickRowMenu" && ui.item === "select-like"
            ? `title:${ui.value}`
            : null,
    };

    if (ui.kind === "selectSessions") {
      w.state = { ...w.state, selecting: true, panelMoreOpen: false };
    } else if (ui.kind === "pickRowMenu" && ui.item === "select-like") {
      w.state = { ...w.state, selecting: true };
    } else if (ui.kind === "openPresets") {
      w.state = { ...w.state, presetsOpen: true };
    } else if (ui.kind === "pickPreset") {
      w.state = { ...w.state, presetsOpen: false };
    } else if (ui.kind === "askArchive") {
      w.state = { ...w.state, archiveDialog: true };
    } else if (ui.kind === "answerArchive") {
      w.state = {
        ...w.state,
        archiveDialog: false,
        selecting: ui.answer === "cancel",
        ...(ui.answer === "archive" && {
          askedArchive: ui.ticked.map((value) => {
            const [machine = "", id = ""] = value.split("\0");

            return { id, machine };
          }),
        }),
      };
    } else if (ui.kind === "leaveSelect") {
      w.state = { ...w.state, selecting: false };
    } else if (ui.kind === "pickRowMenu" && ui.item === "archive") {
      w.state = { ...w.state, selecting: false };
    }

    // Any other action may move the pointer or the focus, so which card is
    // open is known again only after the next hover action
    w.state = {
      ...w.state,
      summaryHover:
        uiAction.kind === "hoverTask"
          ? uiAction.task
          : uiAction.kind === "leaveTask" || uiAction.kind === "passOverTask"
            ? "none"
            : null,
      panelResize:
        uiAction.kind === "resizePanel"
          ? { panel: uiAction.panel, how: uiAction.how }
          : null,
    };

    // A moved handle's width is kept on the device until Reset forgets it
    if (uiAction.kind === "resizePanel")
      w.state = {
        ...w.state,
        panelSet: {
          ...w.state.panelSet,
          [uiAction.panel]: uiAction.how !== "reset",
        },
      };

    if (uiAction.kind === "openTask") {
      w.state = {
        ...w.state,
        taskOpen: true,
        sinceTaskOpened: 0,
        previewExpanded: false,
      };
    } else if (
      uiAction.kind === "closeSheet" ||
      uiAction.kind === "openWorkerFromTask"
    ) {
      w.state = { ...w.state, taskOpen: false, sinceTaskClosed: 0 };
    } else if (uiAction.kind === "togglePreview") {
      w.state = { ...w.state, previewExpanded: !w.state.previewExpanded };
    }

    if (uiAction.kind === "openWorkerFromTask") {
      w.state = { ...w.state, mainKey: "ses_worker" };
    } else if (
      uiAction.kind === "pickSession" ||
      uiAction.kind === "deepLinkSession"
    ) {
      w.state = { ...w.state, mainKey: uiAction.session };
    }

    if (uiAction.kind === "openCaptureFromMenu") {
      w.state = { ...w.state, captureOpens: w.state.captureOpens + 1 };
    }

    // Each panel docks while there's room for it and the browser hasn't kept
    // it hidden, and otherwise opens over the chat, one at a time
    if (uiAction.kind === "toggleSessions") {
      w.state = sessionsRoom(w.state)
        ? { ...w.state, sessionsHidden: !w.state.sessionsHidden }
        : {
            ...w.state,
            sessionsOverlay: !w.state.sessionsOverlay,
            railDrawer: false,
          };
    } else if (uiAction.kind === "toggleRail") {
      // Shown again, the side panel is drawn afresh
      w.state = w.state.narrow
        ? {
            ...w.state,
            railDrawer: !w.state.railDrawer,
            sessionsOverlay: false,
          }
        : { ...w.state, railHidden: !w.state.railHidden, resized: true };

      // Room to dock takes Sessions & subagents out of its sheet, kept open
      if (w.state.sessionsOverlay && sessionsRoom(w.state))
        w.state = { ...w.state, sessionsOverlay: false, sessionsHidden: false };
    } else if (uiAction.kind === "closeSheet") {
      w.state = { ...w.state, sessionsOverlay: false, railDrawer: false };
    } else if (
      uiAction.kind === "pickSession" ||
      uiAction.kind === "deepLinkSession" ||
      uiAction.kind === "moveAll"
    ) {
      w.state = { ...w.state, sessionsOverlay: false };
    } else if (uiAction.kind === "pickRepo") {
      w.state = { ...w.state, sessionsRepo: uiAction.value };
    } else if (uiAction.kind === "foldBranch") {
      // Folding during a search lasts only as long as it, so nothing's kept
      if (!uiAction.searching)
        w.state = {
          ...w.state,
          sessionFolds: w.state.sessionFolds.includes(uiAction.value)
            ? w.state.sessionFolds.filter((value) => value !== uiAction.value)
            : [...w.state.sessionFolds, uiAction.value],
        };
    } else if (uiAction.kind === "foldAll") {
      // Folds every branch while any is open, else unfolds them all, going by
      // the folds kept rather than what a search shows
      const { branches } = uiAction;
      const folds = w.state.sessionFolds;

      w.state = {
        ...w.state,
        sessionFolds: branches.some((value) => !folds.includes(value))
          ? [...new Set([...folds, ...branches])]
          : folds.filter((value) => !branches.includes(value)),
      };
    }

    const remountsChat =
      (uiAction.kind === "openCaptureFromMenu" && uiAction.from === "jobs") ||
      uiAction.kind === "openReport" ||
      uiAction.kind === "goChat" ||
      uiAction.kind === "submitCapture";

    if (uiAction.kind === "openReport") {
      w.state = { ...w.state, reportOpened: true };
    }

    if (uiAction.kind === "exportReport") {
      const done = w.state.reportExported;

      w.state = {
        ...w.state,
        reportExported: done.includes(uiAction.format)
          ? done
          : [...done, uiAction.format],
      };
    }

    if (uiAction.kind === "submitCapture") {
      w.state = { ...w.state, captureSubmits: w.state.captureSubmits + 1 };
    }

    // The chat unmounts off its page and starts afresh when it comes back
    if (remountsChat) {
      w.state = {
        ...w.state,
        leftChat: true,
        streamStep: 0,
        streamPromoted: false,
        chatGetCountAtStreamStart: null,
        toolPinsStale: true,
        sessionsOverlay: false,
        railDrawer: false,
        sessionsRepo: "",
        rowMenu: null,
        panelMoreOpen: false,
        selecting: false,
        presetsOpen: false,
        archiveDialog: false,
      };
    }

    if (uiAction.kind === "toggleToolGroup") {
      w.state = {
        ...w.state,
        groupPin: !(w.state.groupPin ?? true),
      };
    } else if (uiAction.kind === "toggleToolRow") {
      w.state = {
        ...w.state,
        rowPin: !(w.state.rowPin ?? true),
      };
    } else if (uiAction.kind === "scrollUp") {
      w.state = { ...w.state, userScrolledUp: true };
    } else if (
      uiAction.kind === "scrollToBottom" ||
      uiAction.kind === "clickJumpToLatest"
    ) {
      w.state = { ...w.state, userScrolledUp: false };
    } else if (
      uiAction.kind === "openWorkerFromTask" ||
      uiAction.kind === "pickSession" ||
      uiAction.kind === "deepLinkSession"
    ) {
      w.state = {
        ...w.state,
        toolPinsStale:
          w.state.toolPinsStale ||
          w.state.groupPin !== null ||
          w.state.rowPin !== null,
        userScrolledUp: false,
      };
    }

    if (uiAction.kind === "openWorkerFromTask") {
      w.state = {
        ...w.state,
        switched: true,
        activeSession: "ses_worker",
        streamStep: 0,
        streamPromoted: false,
        chatGetCountAtStreamStart: null,
      };
    } else if (
      uiAction.kind === "pickSession" ||
      uiAction.kind === "deepLinkSession"
    ) {
      w.state = {
        ...w.state,
        switched: true,
        activeSession: uiAction.session,
        streamStep: 0,
        streamPromoted: false,
        chatGetCountAtStreamStart: null,
      };
    } else if (uiAction.kind === "pickInboxChoice") {
      w.state = { ...w.state, pickedInboxChoice: uiAction.label };
    } else if (uiAction.kind === "pickMoveTarget") {
      w.state = {
        ...w.state,
        askedMove: {
          session: w.state.activeSession,
          from: machineOfSession[w.state.activeSession],
          to: uiAction.to,
        },
      };
    } else if (uiAction.kind === "cancelMove") {
      w.state = { ...w.state, askedCancel: waitingMove.id };
    } else if (uiAction.kind === "moveAll") {
      w.state = {
        ...w.state,
        askedMoveAll: { from: "desktop", to: "station" },
      };
    } else if (uiAction.kind === "resize") {
      w.state = {
        ...w.state,
        narrow: uiAction.to === "narrow" || uiAction.to === "phone",
        phone: uiAction.to === "phone",
        huge: uiAction.to === "huge" || uiAction.to === "tall",
        tall: uiAction.to === "tall",
        resized: true,
        railDrawer:
          (uiAction.to === "narrow" || uiAction.to === "phone") &&
          w.state.railDrawer,
      };

      // Room to dock takes Sessions & subagents out of its sheet, kept open
      if (w.state.sessionsOverlay && sessionsRoom(w.state))
        w.state = { ...w.state, sessionsOverlay: false, sessionsHidden: false };
    } else if (uiAction.kind === "sendWhileWorking") {
      // A tap or click sends with the default delivery at once; the menu's
      // pick comes after
      if (uiAction.via === "click")
        w.state = {
          ...w.state,
          sendMenuAsked: false,
          sendsExpected: [...w.state.sendsExpected, "steer"],
        };
      else w.state = { ...w.state, sendMenuAsked: true };
    } else if (uiAction.kind === "enterTwice") {
      w.state = {
        ...w.state,
        quickTyped: [...w.state.quickTyped, ...uiAction.texts],
      };
    } else if (uiAction.kind === "pickSendMenu") {
      w.state = {
        ...w.state,
        sendMenuAsked: false,
        sendsExpected: [...w.state.sendsExpected, uiAction.pick],
      };
    } else if (
      uiAction.kind === "openAllDetails" ||
      uiAction.kind === "pickMenuDetails"
    ) {
      w.state = { ...w.state, detailsOpened: true };
    } else if (uiAction.kind === "openVersion") {
      w.state = { ...w.state, versionOpened: true };
    } else if (uiAction.kind === "openIssues") {
      w.state = { ...w.state, issuesOpened: true, issuesFresh: true };
    } else if (uiAction.kind === "launchIssue") {
      w.state = { ...w.state, askedLaunch: w.state.activeSession };
    } else if (uiAction.kind === "settleIssues") {
      w.state = { ...w.state, issuesFresh: false };
    } else if (uiAction.kind === "pickIssuesOwner") {
      w.state = {
        ...w.state,
        issuesOwner: uiAction.value,
        issuesFresh: true,
      };
    } else if (uiAction.kind === "reloadPage") {
      // A reload draws everything afresh and empties the tab's caches, but the
      // window keeps its size and the browser keeps what was saved
      w.state = {
        ...initialRef(w.state.unpaired, w.state.showPrompt),
        narrow: w.state.narrow,
        phone: w.state.phone,
        huge: w.state.huge,
        tall: w.state.tall,
        issuesOwner: w.state.issuesOwner,
        sessionsHidden: w.state.sessionsHidden,
        railHidden: w.state.railHidden,
        sessionFolds: w.state.sessionFolds,
        panelSet: w.state.panelSet,
      };
    } else if (uiAction.kind === "reloadWithAttachment") {
      w.state = {
        ...initialRef(w.state.unpaired, w.state.showPrompt),
        narrow: w.state.narrow,
        phone: w.state.phone,
        huge: w.state.huge,
        tall: w.state.tall,
        issuesOwner: w.state.issuesOwner,
        sessionsHidden: w.state.sessionsHidden,
        railHidden: w.state.railHidden,
        sessionFolds: w.state.sessionFolds,
        panelSet: w.state.panelSet,
        reloadPhase: 1,
      };
    } else if (uiAction.kind === "sendRestored") {
      w.state = { ...w.state, reloadPhase: w.state.reloadPhase + 1 };
    } else if (uiAction.kind === "closeSheet") {
      w.state = {
        ...w.state,
        pickedInboxChoice: null,
        inboxRefreshed: false,
        detailsOpened: false,
        versionOpened: false,
      };
    } else if (uiAction.kind === "openLink") {
      const labels = {
        "link-issue": "timmo001/upkeep#122",
        "link-pr": "timmo001/upkeep#10",
        "link-inbox": inboxLinkLabel,
        "link-inbox-missing": missingLinkLabel,
      };

      const label = labels[uiAction.id];

      if (!w.state.openLinks.includes(label)) {
        w.state = { ...w.state, openLinks: [...w.state.openLinks, label] };
      }
    } else if (uiAction.kind === "closeLinkTab") {
      w.state = {
        ...w.state,
        openLinks: w.state.openLinks.filter((item) => item !== uiAction.label),
      };
    }

    w.hosts["ui"]?.send(action.ui);

    return;
  }

  const entry = action.api;
  const call = w.calls.find((item) => item.id === entry.call);
  const pathname = call === undefined ? "" : pathOf(call);
  const wasStarted = w.state.startedSse.includes(entry.call);

  // The coordinator starting or stopping work: on the server's changes it's
  // the server's own view, which its sessions lists answer with from then on;
  // on the coordinator's chat events it's what the open chat heard
  if (entry.coord !== undefined) {
    w.state =
      pathname === "/api/status/changes"
        ? { ...w.state, coordWorking: entry.coord }
        : { ...w.state, coordChatWorking: entry.coord };
    w.services["api"]?.reply(entry.call, entry.part);

    return;
  }

  if (isSsePath(pathname) && !wasStarted) {
    w.state = {
      ...w.state,
      startedSse: [...w.state.startedSse, entry.call],
    };
  } else if (pathname.startsWith("/api/reports/example/export/")) {
    w.state = {
      ...w.state,
      reportExportRequests: w.state.reportExportRequests + 1,
    };
  } else if (pathname === "/api/tasks/capture" && call?.method === "POST") {
    // A filed capture opens the session it names (the active one) in the main chat
    const switched = w.state.mainKey !== w.state.activeSession;

    w.state = {
      ...w.state,
      captureRequests: w.state.captureRequests + 1,
      mainKey: w.state.activeSession,
      ...(switched && {
        streamStep: 0,
        streamPromoted: false,
        chatGetCountAtStreamStart: null,
      }),
    };
  } else if (pathname === "/api/chat/messages" && call?.method === "POST") {
    const BodyStruct = Schema.Struct({
      machine: Schema.optionalKey(Schema.String),
      session: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
      delivery: Schema.optionalKey(Schema.String),
    });

    const parsed = Schema.decodeUnknownOption(
      Schema.Union([BodyStruct, Schema.fromJsonString(BodyStruct)]),
    )(call.body);

    // Only the sends made while working, for the Steer and Queue checks
    const sentWhileWorking = Option.match(parsed, {
      onNone: () => false,
      onSome: (value) => value.text === pingWhileWorking,
    });

    // The quick pairs' texts, as the chat posted them
    const quick = Option.match(parsed, {
      onNone: () => [],
      onSome: (value) =>
        value.text?.startsWith(quickPrefix) === true ? [value.text] : [],
    });

    w.state = {
      ...w.state,
      quickSent: [...w.state.quickSent, ...quick],
      ...(sentWhileWorking && {
        chatSends: [
          ...w.state.chatSends,
          Option.match(parsed, {
            onNone: () => "none",
            onSome: (value) => value.delivery ?? "none",
          }),
        ],
      }),
      ...(w.state.activeSession === "ses_desktop" && {
        desktopMessageMachine: Option.match(parsed, {
          onNone: () => "",
          onSome: (value) => value.machine ?? "",
        }),
      }),
    };
  } else if (pathname === "/api/issues/launch" && call?.method === "POST") {
    // A launched issue opens the session it names (the active one) in the main chat
    const switched = w.state.mainKey !== w.state.activeSession;

    w.state = {
      ...w.state,
      mainKey: w.state.activeSession,
      ...(switched && {
        streamStep: 0,
        streamPromoted: false,
        chatGetCountAtStreamStart: null,
      }),
      sentLaunch: Option.getOrNull(
        Schema.decodeUnknownOption(
          Schema.Union([
            IssueLaunchAskSchema,
            Schema.fromJsonString(IssueLaunchAskSchema),
          ]),
        )(call.body),
      ),
    };
  } else if (pathname === "/api/chat/moves" && call?.method === "POST") {
    w.state = {
      ...w.state,
      sentMove: Option.getOrNull(
        Schema.decodeUnknownOption(
          Schema.Union([MoveAskSchema, Schema.fromJsonString(MoveAskSchema)]),
        )(call.body),
      ),
    };
  } else if (pathname === "/api/chat/moves/all" && call?.method === "POST") {
    w.state = {
      ...w.state,
      sentMoveAll: Option.getOrNull(
        Schema.decodeUnknownOption(
          Schema.Union([MoveAllSchema, Schema.fromJsonString(MoveAllSchema)]),
        )(call.body),
      ),
    };
  } else if (
    pathname.startsWith("/api/chat/moves/") &&
    call?.method === "DELETE"
  ) {
    w.state = {
      ...w.state,
      sentCancel: decodeURIComponent(pathname.slice("/api/chat/moves/".length)),
    };
  } else if (
    pathname === "/api/chat/sessions/archive" &&
    call?.method === "POST"
  ) {
    w.state = {
      ...w.state,
      sentArchive: Option.getOrNull(
        Schema.decodeUnknownOption(
          Schema.Union([
            ArchiveBodySchema,
            Schema.fromJsonString(ArchiveBodySchema),
          ]),
        )(call.body).pipe(Option.map((body) => body.sessions)),
      ),
    };
  } else if (call !== undefined && isPreviewRead(call)) {
    // A preview reads its own few messages, apart from the main chat: the
    // worker's parts stream to it afresh after
    if (sessionOf(call) === "ses_worker")
      w.state = { ...w.state, workerRead: true, workerStep: 0 };
  } else if (pathname === "/api/chat" && call?.method === "GET") {
    // The default chat answers as the coordinator's session
    const session =
      new URL(call.path, "http://api.tear.localhost").searchParams.get(
        "session",
      ) ?? "ses_coord";

    w.state = {
      ...w.state,
      chatGetCount:
        w.state.chatGetCount + (sessionOf(call) === w.state.mainKey ? 1 : 0),
      // A fresh read of the coordinator's chat says what its state was then
      ...(session === "ses_coord" && { coordChatWorking: null }),
      openedSessions: w.state.openedSessions.includes(session)
        ? w.state.openedSessions
        : [...w.state.openedSessions, session],
    };
  } else if (pathname === "/api/tasks") {
    w.state = { ...w.state, tasksReplies: w.state.tasksReplies + 1 };
  } else if (
    pathname === "/api/issues" ||
    pathname === "/api/issues/viewer" ||
    pathname === "/api/repos"
  ) {
    w.state = { ...w.state, issuesFresh: true };
  } else if (pathname === "/api/shepherd") {
    w.state = { ...w.state, shepherdAnswered: true };
  } else if (
    pathname === "/api/status/prompts/answer" &&
    call?.method === "POST"
  ) {
    const decided = Schema.decodeUnknownOption(
      Schema.Union([
        Schema.Struct({ decision: Schema.String }),
        Schema.fromJsonString(Schema.Struct({ decision: Schema.String })),
      ]),
    )(call.body);

    w.state = {
      ...w.state,
      promptAnswers: [
        ...w.state.promptAnswers,
        Option.match(decided, {
          onNone: () => "unreadable",
          onSome: (value) => value.decision,
        }),
      ],
    };
  } else if (
    pathname === "/api/chat/events" &&
    wasStarted &&
    entry.chat !== w.state.mainKey
  ) {
    // A part for a preview: only the running worker's streams any
    if (entry.chat === "ses_worker")
      w.state = { ...w.state, workerStep: w.state.workerStep + 1 };
  } else if (pathname === "/api/chat/events" && wasStarted) {
    const nextStep = w.state.streamStep + 1;

    w.state = {
      ...w.state,
      streamStep: nextStep,
      chatGetCountAtStreamStart:
        w.state.streamStep === 0
          ? w.state.chatGetCount
          : w.state.chatGetCountAtStreamStart,
      streamPromoted: nextStep >= streamEvents.length,
    };
  } else if (pathname === "/api/status/changes" && wasStarted) {
    // The only change a suite sends there is the Inbox's
    w.state = { ...w.state, inboxRefreshed: true };
  }

  w.services["api"]?.reply(entry.call, entry.part);

  // A chat events call carries each of its chats from the start, as the
  // server says with each one's first `Changed`
  if (call !== undefined && isChatEvents(call) && !wasStarted)
    for (const target of targetsOf(call))
      w.services["api"]?.reply(
        entry.call,
        reply.sseJson({
          session: target.session,
          machine: target.machine,
          event: Api.ChatChanged.make({}),
        }),
      );
};

/** The invariants that hold whichever area a suite drives. */
const checkEverywhere = (w: CheckWorld, snap: Snap) => {
  expect(snap.pageErrors, "no-page-errors").toEqual([]);

  // The one-page chat app never scrolls the page: only the transcript and
  // the rail scroll, inside their own areas, through streaming, autoscroll,
  // toggles, sheets and drawers
  if (snap.chatPresent && !snap.onJobsPage) {
    assert(
      snap.docScrollTop === 0,
      "page-never-scrolls",
      `the document scrolled to ${snap.docScrollTop} (streamStep=${w.state.streamStep}, narrow=${w.state.narrow})`,
    );

    assert(
      snap.docScrollHeight <= snap.windowHeight,
      "page-fits-window",
      `the document is ${snap.docScrollHeight}px tall in a ${snap.windowHeight}px window (streamStep=${w.state.streamStep}, narrow=${w.state.narrow})`,
    );
  }

  // Every chat on the page, the main one and each live preview, follows one
  // chat events connection, so they never use up the browser's few
  // connections to the server; a second is open only while it takes over
  const chatStreams = w.calls.filter(isChatEvents);

  assert(
    chatStreams.filter((call) => w.state.startedSse.includes(call.id)).length <=
      1 && chatStreams.length <= 2,
    "one-chat-events-stream",
    `chat events calls: ${JSON.stringify(chatStreams.map((call) => ({ targets: targetsOf(call), started: w.state.startedSse.includes(call.id) })))}`,
  );

  // Beside that, the server's changes are the page's only long-lived
  // connection, carrying the Inboxes' changes too; and an Inbox that isn't
  // online is never read, so no read waits on one that's away
  const held = w.calls.filter((call) => isSsePath(pathOf(call)));

  assert(
    held.length <= chatStreams.length + 1,
    "one-changes-stream",
    `long-lived calls: ${JSON.stringify(held.map(pathOf))}`,
  );

  assert(
    !w.calls.some((call) =>
      pathOf(call).startsWith(`/api/inbox/pairings/${awayPairingFixture.id}/`),
    ),
    "away-inbox-never-read",
    `calls: ${JSON.stringify(w.calls.map(pathOf))}`,
  );

  // A task drawer's previews follow their chats only while it's open: once
  // it has closed and the stream has been handed over, only the main chat's
  // is followed
  if (
    !w.state.taskOpen &&
    w.state.sinceTaskClosed >= 2 &&
    chatStreams.every((call) => w.state.startedSse.includes(call.id))
  ) {
    expect(
      chatStreams
        .flatMap(targetsOf)
        .map((target) => target.session)
        .filter((session) => session !== "" && session !== w.state.mainKey),
      "closing-drawer-stops-preview-streams",
    ).toEqual([]);
  }

  // A finished worker's preview reads its chat once and never follows it
  expect(
    chatStreams.some((call) =>
      targetsOf(call).some((target) => target.session === "ses_done"),
    ),
    "finished-worker-preview-never-streams",
  ).toEqual(false);

  // Loading: the real frame draws at once, with a skeleton shaped like each
  // part only where that part's data hasn't arrived, never one whole card
  expect(snap.genericSkeletons, "no-generic-card-skeleton").toEqual(0);

  // Nothing animates without showing it, so a sheet's slide isn't slowed
  // by restyling hidden spinners or scroll-driven scrollbars every frame
  expect(snap.idleAnimations, "no-idle-animations").toEqual([]);

  // A narrow window keeps the rail in its drawer, and a hidden one shows
  // nowhere, so its checks hold while it's docked
  if (snap.chatPresent) {
    const railDocked = !w.state.narrow && !w.state.railHidden;

    expect(
      {
        chatBar: snap.chatBarVisible,
        composer: snap.composerVisible,
        rail: snap.railVisible,
      },
      "frame-drawn-while-loading",
    ).toEqual({ chatBar: true, composer: true, rail: railDocked });

    if (w.state.chatGetCount === 0) {
      expect(
        snap.transcriptSkeleton,
        "transcript-skeleton-until-first-read",
      ).toEqual(true);
    }

    if (w.state.tasksReplies === 0 && railDocked) {
      expect(snap.railTaskSkeleton, "rail-task-skeleton-until-read").toEqual(
        true,
      );
    }
  }

  // Switching sessions keeps the same chat and rail drawn, rather than
  // redrawing the page, and only the transcript shows a skeleton. Coming
  // back from another page draws them afresh, so this holds until then
  if (!w.state.leftChat) {
    expect(snap.chatsSeen <= 1, "chat-never-redrawn-whole").toEqual(true);
  }

  // Moving between a wide and a narrow window draws the rail in its new
  // place, so this holds until the first resize
  if (!w.state.resized && !w.state.leftChat) {
    expect(snap.railsSeen <= 1, "rail-never-redrawn-whole").toEqual(true);
  }

  if (snap.transcriptSkeleton) {
    // A session already read in this tab shows from the cache at once
    expect(
      w.state.openedSessions.includes(w.state.activeSession),
      "no-skeleton-for-an-opened-session",
    ).toEqual(false);

    if (w.state.switched && !w.state.narrow && !w.state.railHidden) {
      expect(
        {
          railTaskSkeleton: snap.railTaskSkeleton,
          tasks: snap.taskLinkVisible,
        },
        "only-the-transcript-loads-on-switch",
      ).toEqual({ railTaskSkeleton: false, tasks: true });
    }
  }
};

/** One area's suite: its actions once the page has settled, and its invariants. */
export interface AreaSuite {
  readonly id: string;
  readonly maxSteps: number;
  /** Runs with no Plannotator Inbox connected. */
  readonly unpaired?: boolean;
  /** A permission prompt waits in Needs you until a suite answers it. */
  readonly prompt?: boolean;
  readonly choices: (w: DashboardWorld, snap: Snap) => Array<Choice<Action>>;
  readonly check: (w: CheckWorld, snap: Snap) => void;
}

/**
 * Declares an area's suite on the shared page, stand-in service and state,
 * checking the shared invariants before the area's own at every step.
 */
export const dashboardTest = (suite: AreaSuite) =>
  test<Action, Ref, Hosts>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: 60,
    services: ["api"],
    links: { ui: ["api"] },
    hosts: { ui },
    state: () => initialRef(suite.unpaired ?? false, suite.prompt ?? false),
    choices(w) {
      const settling = serviceChoices(w);

      return settling.length > 0
        ? settling
        : suite.choices(w, decodeSnap(w.snapshots.ui));
    },
    act,
    check(w) {
      const snap = decodeSnap(w.snapshots.ui);

      checkEverywhere(w, snap);
      suite.check(w, snap);
    },
  });
