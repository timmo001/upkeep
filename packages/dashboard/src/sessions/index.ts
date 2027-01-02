/**
 * The left column, `<upkeep-sessions>`: the seven active coordinators, General
 * first, on Groundwork's nav list, each with its own session's state and
 * how long it has run, its unread messages as a count, and its agents nested
 * under it, and the agents they started nested under those, so OpenCode's
 * own child sessions show under the agent that started them, folding like
 * any row. An agent waiting on a permission says so on its row. Sessions
 * nothing owned show under General, marked. No descriptions: those are in the
 * chat header's About. Picking a coordinator sets the page's selection, which
 * the chat shows; picking an agent opens a popover with its state, what it's
 * doing, role, machine and model, and its Open transcript sets the selection.
 *
 * The first paint loads the coordinators, the open work, the running
 * sessions and each coordinator's unread messages once; after that each
 * stream change touches one row (`live.changes`, `coordinators.changes`,
 * `work.changes`), and a stream the server ends is followed again by loading
 * the snapshot, never on a timer. Changes that arrive while the snapshot
 * loads are applied over it, in the order they came. The permissions asked
 * come from the page's one held feed. Its foot holds the sheets, the same
 * list the command menu offers, as nav lists pinned below the tree, the less
 * used ones folded behind Show more, which stays as it was left on the device.
 * Decisions carries the count that needs the user, and the sheet open is current.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-nav-list.ts";
import type { NavItem } from "@timmo001/groundwork-ui/gw-nav-list.ts";
import { placeOf } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { type Marks, marksContext } from "../shell/marks.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import {
  defaultSheetBelow,
  defaultSheetBelowHeight,
} from "@timmo001/groundwork-ui/adaptive.ts";
import { shortcutKey } from "@timmo001/groundwork-ui/keys.ts";
import type { GwContextMenu } from "@timmo001/groundwork-ui/gw-context-menu.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { ContextConsumer } from "@lit/context";
import type {
  Coordinator,
  CoordinatorChange,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  CoordinatorId,
  type MessageId,
  type SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import type { LiveChange } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { Move } from "@upkeep/api/moves/Schema";
import { unauthorized } from "@upkeep/api/remote";
import type { Repository } from "@upkeep/api/repositories";
import {
  waitsForRoom,
  type Session,
  type SessionState,
} from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import {
  type Cause,
  DateTime,
  Effect,
  Fiber,
  Option,
  Predicate,
  Stream,
} from "effect";
import { css, html, LitElement, nothing, unsafeCSS } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { androidApp } from "../android-app.ts";
import { Clock, memoised } from "../live/support.ts";
import {
  handoverContext,
  heldContext,
  needCount,
  type OpenHeld,
} from "../shell/held.ts";
import { type Moving, movingContext } from "../shell/moves.ts";
import {
  openContext,
  remoteContext,
  Running,
  Waiting,
  selectedContext,
  SelectLike,
  serverContext,
} from "../shell/contexts.ts";
import { isSheet, launchers } from "../shell/registry.ts";
import type { Remote } from "../shell/remote.ts";
import { storedToken, tokenKey } from "../shell/token.ts";
import { repositoryOf } from "./names.ts";
import {
  answeringBy,
  askingBy,
  coordinatorKey,
  navOf,
  ownOf,
  parseKey,
  sessionKey,
  sheetsNav,
} from "./nav.ts";
import { peekFacts } from "./peek.ts";
import { fetchRepositories, refreshEvery, sameList } from "./repositories.ts";
import { Calls } from "../search/sheet.ts";
import { capitalised } from "./title.ts";
import {
  applyLive,
  applySession,
  branchOf,
  buildTree,
  emptyTree,
  openWork,
  type Row,
  rowOf,
  type Tree,
  without,
  withCoordinators,
  withHome,
  withWork,
} from "./tree.ts";
import { type Connection, noteFor, reconnecting } from "./watch.ts";
import * as Actions from "./actions.ts";
import "./confirm.ts";
import type { ArchiveDialog } from "./confirm.ts";
import "./focus.ts";
import type { FocusDialog } from "./focus.ts";
import "./move.ts";
import type { MoveDialog } from "./move.ts";
import {
  elsewhereOf,
  heldBy,
  holding,
  machineLabel,
  type Names,
  namesOf,
} from "./moves.ts";
import "./rename.ts";
import "../chat/model.ts";
import type { SessionModel } from "../chat/model.ts";
import { modelName, readModels } from "../models/switch.ts";
import { modelOf, watchModels } from "../models/picked.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import type { RenameDialog } from "./rename.ts";
import {
  addCoordinator,
  type AddCoordinatorDialog,
} from "./add-coordinator.ts";
import {
  machinesOf,
  menuItems,
  olderThan,
  openItem,
  pinItem,
  type Preset,
  presetIds,
  presetOf,
  type RowAction,
  resumeCommand,
  rowActionOf,
} from "./menu.ts";
import {
  phArchive,
  phArrowsInLineVertical,
  phArrowsOutLineVertical,
  phCheck,
  phChecks,
  phClock,
  phDotsThreeVertical,
  phPlus,
  phX,
} from "../icons.ts";

/** Where the popover is not a bottom sheet: Groundwork's sheet rule, turned round. */
const besideQuery = `(width >= ${defaultSheetBelow}px) and (height >= ${defaultSheetBelowHeight}px)`;

const beside = unsafeCSS(besideQuery);

/** A touch screen or a phone, where a row's ⋮ never hides. */
const touch = unsafeCSS(`(any-pointer: coarse), (not (${besideQuery}))`);

/** The ⋮ drawn at the end of each row, as a mask of Groundwork's own icon path. */
const moreMask = unsafeCSS(
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path d='${phDotsThreeVertical}'/></svg>`)}")`,
);

type Unread = ReadonlyMap<CoordinatorId, ReadonlySet<MessageId>>;

const noMoves: ReadonlyArray<Move> = [];

const noMachines: ReadonlyArray<Machine> = [];

/** The agent whose facts the popover shows, and its record once that has arrived. */
interface Peek {
  readonly row: Row;
  readonly session: Session | undefined;
}

/**
 * What a menu is for: a session's row, or a coordinator's, whose session is
 * its own (undefined while it has none live), with the key of the row it is on.
 */
interface Subject {
  readonly key: string;
  readonly coordinator: Coordinator;
  readonly row: Row | undefined;
  readonly own: boolean;
}

const liveStates: ReadonlyArray<SessionState> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

/** A coordinator's unread messages; one the server no longer finds has none. */
const unreadOf = (
  coordinators: Coordinators.Interface,
  coordinator: CoordinatorId,
): Effect.Effect<readonly [CoordinatorId, ReadonlySet<MessageId>]> =>
  coordinators.messages({ coordinator, unreadOnly: true }).pipe(
    Effect.map((messages): readonly [CoordinatorId, ReadonlySet<MessageId>] => [
      coordinator,
      new Set(messages.map((message) => message.id)),
    ]),
    Effect.orElseSucceed(
      (): readonly [CoordinatorId, ReadonlySet<MessageId>] => [
        coordinator,
        new Set(),
      ],
    ),
  );

export class Sessions extends LitElement {
  static override readonly properties = {
    tree: { state: true },
    unread: { state: true },
    connection: { state: true },
    held: { state: true },
    repositories: { state: true },
    peek: { state: true },
    selection: { state: true },
    hiding: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      box-sizing: border-box;
      min-height: 100%;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-2, 0.5rem) 0;
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    /* The sheets keep to the column's foot: below a short tree, and in view
       over a long one as it scrolls under them */
    .foot {
      position: sticky;
      inset-block-end: 0;
      z-index: 1;
      display: flex;
      flex-direction: column;
      margin-block-start: auto;
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
      /* Show more open on a short window: the sheets scroll under the divider
         rather than leaving the screen, and the tree keeps some room above.
         Any lower and a phone on its side hides Show more itself */
      max-block-size: calc(100dvh - 11rem);
    }

    .foot gw-divider {
      flex: none;
      margin-block: var(--gw-space-2, 0.5rem);
    }

    .foot-scroll {
      min-block-size: 0;
      overflow-y: auto;
      padding-block-end: var(--gw-space-2, 0.5rem);
    }

    /* Show more sits flat in the list, with no box: its label and rows start
       where those above do */
    gw-expansion.show-more {
      --gw-expansion-background: transparent;
      --gw-expansion-summary-height: var(--gw-nav-list-row-height, 2.25rem);
      --gw-expansion-toggle-size: 1.375rem;
      margin-block-start: 2px;
    }

    @media (pointer: coarse) {
      gw-expansion.show-more {
        --gw-expansion-summary-height: var(--gw-target-min, 2.75rem);
      }
    }

    gw-expansion.show-more::part(details) {
      border: 0;
    }

    gw-expansion.show-more::part(summary) {
      gap: var(--gw-space-2, 0.5rem);
      padding: 0 var(--gw-space-2, 0.5rem);
      border-radius: var(--gw-radius-control);
    }

    /* Inside the row, as the rows' own, so the foot's scroll never clips it */
    gw-expansion.show-more::part(summary):focus-visible {
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    gw-expansion.show-more::part(heading) {
      font-size: var(--gw-font-size-m);
      font-weight: inherit;
      color: var(--gw-color-text-primary);
    }

    gw-expansion.show-more::part(content) {
      padding: 2px 0 0;
      border: 0;
    }

    /* The chips carry the state and the time: give them room to read. A name
       comes first: it wraps to three lines, the first of them the repository's
       name when the row has one (a line break in the label), so the topic
       keeps a line however long that is, and a chip that has no room beside
       it drops under it rather than cutting the name */
    gw-nav-list {
      --gw-nav-list-chip-scale: 0.7;
    }

    gw-nav-list.agents {
      /* The room each row keeps at its end for its ⋮, a touch target on a touch screen */
      --more-width: max(1.75rem, var(--gw-target-min, 0px));

      /* Dotted connectors from each coordinator to its agents, drawn by the list's tree attribute; the loud border keeps them readable on the dark themes, where the quiet one nearly merges with the column */
      --gw-nav-list-tree-color: var(--gw-color-border-loud);
      --gw-nav-list-tree-dash: 2 3;
    }

    /* Only coordinators have marks, but the list keeps a mark's width empty
       before every agent: none there, and the usual size for the marks */
    gw-nav-list.agents {
      --gw-mark-size: 0px;
    }

    gw-nav-list.agents::part(mark) {
      --gw-mark-size: initial;
    }

    gw-nav-list.agents::part(icon) {
      margin-inline: 0;
    }

    gw-nav-list.agents::part(link),
    gw-nav-list.agents::part(toggle) {
      scroll-margin-block-end: var(--foot, 0px);
    }

    gw-nav-list.agents::part(link) {
      flex-wrap: wrap;
      row-gap: 0;
      padding-block: var(--gw-space-1, 0.25rem);
      padding-inline-end: var(--more-width);
    }

    /* Each row's ⋮ is its link's end, so a press there is the row's menu:
       shown over the row, on hover and focus, and always on a touch screen */
    gw-nav-list.agents::part(link)::after {
      content: "";
      position: absolute;
      inset-block: 0;
      inset-inline-end: 0;
      width: var(--more-width);
      background: var(--gw-color-text-secondary, currentColor);
      mask: ${moreMask} center / 1.25rem no-repeat;
      opacity: 0;
      transition: opacity var(--gw-motion-fast) var(--gw-motion-easing);
    }

    gw-nav-list.agents::part(link):hover::after,
    gw-nav-list.agents::part(link):focus-visible::after {
      opacity: 1;
    }

    @media ${touch} {
      gw-nav-list.agents {
        --more-width: max(2.75rem, var(--gw-target-min, 0px));
      }

      gw-nav-list.agents::part(link)::after {
        opacity: 1;
      }
    }

    gw-nav-list.agents::part(label) {
      flex: 1 1 6rem;
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      white-space: pre-line;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }

    .note {
      display: block;
      margin: 0 0 var(--gw-space-2, 0.5rem);
    }

    .title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--gw-space-2, 0.5rem);
      padding-inline-start: var(--gw-space-2, 0.5rem);
      margin-block-end: var(--gw-space-1, 0.25rem);
    }

    .title h2 {
      margin: 0;
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-strong, 600);
      color: var(--gw-color-text-secondary);
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }

    .select {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-1, 0.25rem);
      align-items: center;
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      margin-block-end: var(--gw-space-1, 0.25rem);
      border-radius: var(--gw-radius-control);
      background: var(--gw-color-fill-accent-quiet);
    }

    .select .count {
      flex: 1 0 100%;
      font-weight: var(--gw-font-weight-strong, 600);
      color: var(--gw-color-text-strong);
    }

    /* The popover keeps one readable width, its heading and the longest line
       of what the agent is doing wrapping inside it. On a desktop it opens
       beside the column, from its row's top edge and inside the window, never
       over the app bar or the rows under it; a phone keeps Groundwork's
       bottom sheet */
    gw-popover[data-peek] {
      --gw-popover-width: 24rem;
      --gw-popover-position-area: inline-end span-block-end;
    }

    @media ${beside} {
      gw-popover[data-peek]::part(surface) {
        margin-inline-start: var(--gw-space-6, 1.5rem);
      }
    }

    .peek {
      max-height: 60dvh;
      overflow: auto;
      font-size: var(--gw-font-size-s, 0.875rem);
    }
  `;

  declare private tree: Tree;
  declare private unread: Unread;
  declare private connection: Connection;
  declare private held: OpenHeld;
  declare private repositories: ReadonlyArray<Repository>;
  declare private peek: Peek | undefined;
  /** The sessions ticked while selecting; undefined when not selecting. */
  declare private selection: ReadonlySet<SessionId> | undefined;
  /** Sessions being archived, drawn as gone at once and shown again if the server couldn't. */
  declare private hiding: ReadonlySet<SessionId>;

  private readonly panel = createRef<GwPopover>();
  private readonly list = createRef<HTMLElement>();
  private readonly foot = createRef<HTMLElement>();

  /** Keeps the foot's height as `--foot`, which a focused row's scroll keeps clear of, so one never ends up under the sheets. */
  private readonly sizing = new ResizeObserver(() => {
    const height = this.foot.value?.getBoundingClientRect().height;

    if (height !== undefined)
      this.style.setProperty("--foot", `${Math.ceil(height)}px`);
  });
  private readonly menu = createRef<GwContextMenu>();
  private readonly switcher = createRef<SessionModel>();
  private menuSession: Session | undefined;
  private unwatchModels: (() => void) | undefined;
  private readonly confirm = createRef<ArchiveDialog>();
  private readonly mover = createRef<MoveDialog>();
  private readonly renamer = createRef<RenameDialog>();
  private readonly adder = createRef<AddCoordinatorDialog>();
  private readonly focuser = createRef<FocusDialog>();
  /** The row key the last pointer, key or press was on, for the menu that opens for it. */
  private aimed: string | undefined;
  /** What the open menu is for. */
  private menuFor: Subject | undefined;
  /** The moves and machines the open menu was last drawn from, so it is drawn again when they change. */
  private shownMoving: Moving | undefined;
  /** Whether the focus goes back to the row when its menu closes; an action that opens a dialog takes it. */
  private refocus = true;
  private loaded = false;
  /** The running count the page was last told, so it hears of a change only. */
  private told = -1;
  /** The same for the starts waiting for a machine. */
  private toldWaiting = -1;
  private remote: Remote | undefined;
  private watching: Fiber.Fiber<void> | undefined;
  private refreshing: ReturnType<typeof setInterval> | undefined;
  private readonly peeking = new Calls();
  /** The coordinator whose chat is open, and whether its unread messages have been read for this opening. */
  private opened: CoordinatorId | undefined;
  private read: CoordinatorId | undefined;

  private readonly marksConsumer = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly selectedConsumer = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: (selected) => this.open(selected.coordinator),
  });

  private readonly serverConsumer = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  private readonly movingConsumer = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly openConsumer = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly handoverConsumer = new ContextConsumer(this, {
    context: handoverContext,
    subscribe: true,
  });

  constructor() {
    super();
    this.tree = emptyTree;
    this.unread = new Map();
    this.connection = "unpaired";
    this.held = { items: [], connection: "unpaired" };
    this.repositories = [];
    this.peek = undefined;
    this.selection = undefined;
    this.hiding = new Set();
    new Clock(this);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (held) => {
        this.held = held;
      },
    });

    new ContextConsumer(this, {
      context: homeContext,
      subscribe: true,
      callback: (home) => {
        this.tree = withHome(this.tree, home);
      },
    });

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });
  }

  override connectedCallback() {
    super.connectedCallback();
    this.unwatchModels = watchModels(() => this.requestUpdate());
    this.refreshing = setInterval(() => void this.refresh(), refreshEvery);
    document.addEventListener("upkeep-select-like", this.onSelectLike);

    if (this.foot.value !== undefined) this.sizing.observe(this.foot.value);
  }

  override firstUpdated() {
    if (this.foot.value !== undefined) this.sizing.observe(this.foot.value);
  }

  /** The chat header's "Select all like this", which the shell passes on once this column shows. */
  private readonly onSelectLike = (event: Event) => {
    if (event instanceof SelectLike) this.selectLike(event.session);
  };

  /** The shell moves the column between its dock and its drawer; the feed and the timer go on. */
  connectedMoveCallback() {}

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unwatchModels?.();
    clearInterval(this.refreshing);
    this.refreshing = undefined;
    document.removeEventListener("upkeep-select-like", this.onSelectLike);
    this.sizing.disconnect();
    this.stop();
  }

  /**
   * The repositories the rows are named after, asked of the server when the
   * page connects and every quarter of an hour, so a rename in dotfiles shows
   * without a reload. The last answer stays when the server can't be asked.
   */
  private async refresh() {
    const server = this.serverConsumer.value;
    const token = storedToken(localStorage.getItem(tokenKey));

    if (server === undefined || token === undefined) return;

    const listed = await fetchRepositories(server, token);

    if (listed !== undefined && !sameList(listed, this.repositories))
      this.repositories = listed;
  }

  private stop() {
    this.peeking.stop();

    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  /** His opening a coordinator's chat reads that coordinator's unread messages, once. */
  private open(coordinator: CoordinatorId) {
    if (coordinator === this.opened) return;

    this.opened = coordinator;
    this.read = undefined;
    this.markRead();
  }

  private markRead() {
    const { opened, remote } = this;

    if (!this.loaded || opened === undefined || remote === undefined) return;

    if (this.read === opened) return;

    this.read = opened;

    const ids = [...(this.unread.get(opened) ?? [])];

    if (ids.length === 0) return;

    void remote.runFork(
      Effect.gen(function* () {
        const coordinators = yield* Coordinators.Service;

        yield* Effect.forEach(
          ids,
          (message) => coordinators.markRead({ message }).pipe(Effect.ignore),
          { concurrency: 4, discard: true },
        );
      }),
    );
  }

  private readonly setUnread = (
    coordinator: CoordinatorId,
    message: MessageId,
    unread: boolean,
  ) => {
    const known = this.unread.get(coordinator) ?? new Set<MessageId>();

    if (known.has(message) === unread) return;

    const next = new Set(known);

    if (unread) next.add(message);
    else next.delete(message);

    this.unread = new Map(this.unread).set(coordinator, next);
  };

  private readonly onCoordinator = (change: CoordinatorChange) => {
    if (Predicate.isTagged(change, "Message")) {
      this.setUnread(
        change.message.to,
        change.message.id,
        !change.message.read,
      );

      return;
    }

    this.withCoordinator(change.coordinator);
  };

  private withCoordinator(coordinator: Coordinator) {
    const known = this.tree.coordinators;

    this.tree = withCoordinators(
      this.tree,
      known.some((each) => each.id === coordinator.id)
        ? known.map((each) => (each.id === coordinator.id ? coordinator : each))
        : [...known, coordinator],
    );
  }

  private readonly onWork = (item: Work) => {
    this.tree = withWork(this.tree, [
      ...this.tree.work.filter((each) => each.id !== item.id),
      item,
    ]);
  };

  /** Applies a live change; the id of a session the tree didn't know, which the server's own record completes. */
  private readonly onLive = (change: LiveChange): SessionId | undefined => {
    const row =
      Predicate.isTagged(change, "Upsert") &&
      Predicate.isTagged(change.item, "Session")
        ? this.tree.rows.get(change.item.session)
        : undefined;

    const unknown =
      Predicate.isTagged(change, "Upsert") &&
      Predicate.isTagged(change.item, "Session") &&
      change.item.state !== "ended" &&
      (row === undefined || row.unowned)
        ? change.item.session
        : undefined;

    this.tree = applyLive(this.tree, change);

    return unknown;
  };

  private watch(remote: Remote | undefined) {
    this.stop();
    this.remote = remote;

    if (remote === undefined) {
      this.connection = "unpaired";

      return;
    }

    this.connection = this.loaded ? "reconnecting" : "loading";
    void this.refresh();

    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "reconnecting";
    };

    const complete = (id: SessionId) =>
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        const found = yield* Effect.option(sessions.get({ session: id }));

        if (Option.isSome(found))
          install((tree) => applySession(tree, found.value));
      });

    const install = (change: (tree: Tree) => Tree) => {
      this.tree = change(this.tree);
    };

    const loaded = (tree: Tree, unread: Unread) => {
      this.tree = tree;
      this.unread = unread;
      this.loaded = true;
      this.connection = "connected";
    };

    type Arrived =
      | { readonly kind: "live"; readonly change: LiveChange }
      | { readonly kind: "coordinator"; readonly change: CoordinatorChange }
      | { readonly kind: "work"; readonly item: Work };

    /** Applies a change; the id of a session it showed that the tree didn't know. */
    const arrive = (arrived: Arrived): SessionId | undefined => {
      if (arrived.kind === "coordinator") {
        this.onCoordinator(arrived.change);

        return undefined;
      }

      if (arrived.kind === "work") {
        this.onWork(arrived.item);

        return undefined;
      }

      return this.onLive(arrived.change);
    };

    const read = () => this.markRead();

    const follow = Effect.gen({ self: this }, function* () {
      const coordinators = yield* Coordinators.Service;
      const work = yield* WorkService.Service;
      const sessions = yield* SessionsService.Service;
      const live = yield* Live.Service;

      // Changes that land before the snapshot does are applied over it
      const early: Array<Arrived> = [];
      let listed = false;

      const deliver = (arrived: Arrived) =>
        Effect.suspend(() => {
          if (!listed) {
            early.push(arrived);

            return Effect.void;
          }

          const unknown = arrive(arrived);

          return unknown === undefined ? Effect.void : complete(unknown);
        });

      const following = yield* Effect.forEach(
        [
          live
            .changes({})
            .pipe(
              Stream.runForEach((change) => deliver({ kind: "live", change })),
            ),
          coordinators
            .changes()
            .pipe(
              Stream.runForEach((change) =>
                deliver({ kind: "coordinator", change }),
              ),
            ),
          work
            .changes()
            .pipe(Stream.runForEach((item) => deliver({ kind: "work", item }))),
        ],
        (stream) => Effect.forkScoped(stream, { startImmediately: true }),
      );

      const [list, open, running] = yield* Effect.all(
        [
          coordinators.list(),
          work.list({ states: openWork }),
          sessions.list({ states: liveStates }),
        ],
        { concurrency: "unbounded" },
      );

      const unread = yield* Effect.forEach(
        list.filter((each) => each.state === "active"),
        (each) => unreadOf(coordinators, each.id),
        { concurrency: "unbounded" },
      );

      loaded(buildTree(list, open, running, this.tree.home), new Map(unread));

      // What arrived first goes over the snapshot, oldest first, with no wait
      // between, so a change delivered now can't overtake one held back
      const unknown = early.flatMap((arrived) => {
        const id = arrive(arrived);

        return id === undefined ? [] : [id];
      });

      listed = true;
      early.length = 0;

      yield* Effect.sync(read);

      yield* Effect.forEach(unknown, complete, {
        concurrency: "unbounded",
        discard: true,
      });

      yield* Effect.raceAllFirst(following.map((fiber) => Fiber.join(fiber)));
    }).pipe(Effect.scoped);

    this.watching = remote.runFork(reconnecting(follow, failed));
  }

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    const selected = this.selectedConsumer.value;
    const picked = parseKey(event.detail.value);

    if (selected === undefined || picked === undefined) return;

    // The Idle row folds open from its own press
    if ("fold" in picked) return;

    if ("coordinator" in picked) {
      selected.select(picked.coordinator);

      return;
    }

    const row = this.tree.rows.get(picked.session);

    if (row === undefined) return;

    // While selecting a press ticks the agent, and shows no facts
    if (this.selection !== undefined) {
      this.tick(row.id);

      return;
    }

    // An agent shows its facts first, beside its row; Open transcript is what opens its chat
    const [anchor] = this.listed(`[data-key="${sessionKey(row.id)}"]`);

    this.peek = { row, session: undefined };
    this.panel.value?.show(anchor ?? undefined);
    this.describe(row.id);
  };

  /** A sheet pressed in the list at the column's foot opens as the command menu opens it; a drawer closes first, so the sheet opens over the page. */
  private readonly onSheet = (event: CustomEvent<{ value: string }>) => {
    const open = this.openConsumer.value;
    const id = event.detail.value;

    if (open === undefined || !isSheet(id) || id === "wiki") return;

    if (open.drawers.includes("left")) open.close();

    open.open(id);
  };

  private readonly openTranscript = () => {
    if (this.peek !== undefined) this.openRow(this.peekedRow(this.peek));
  };

  /** The agent the popover is about, as it is now: the tree drops one that has ended, so its record says so. */
  private peekedRow({ row, session }: Peek): Row {
    if (session?.state !== "ended") return this.tree.rows.get(row.id) ?? row;

    const ended = rowOf(session);

    return session.endedAt === undefined
      ? ended
      : { ...ended, stateSince: DateTime.toEpochMillis(session.endedAt) };
  }

  /** Opens a session's chat: its coordinator's first when another's is open, then the session. */
  private openRow(row: Row) {
    const selected = this.selectedConsumer.value;

    // An ended one has no branch, and its row names its coordinator
    const coordinator =
      branchOf(this.tree, row.id)?.coordinator.id ??
      (row.state === "ended" ? row.coordinator : undefined);

    if (selected === undefined || coordinator === undefined) return;

    if (coordinator !== selected.coordinator) selected.select(coordinator);

    selected.selectSession(row.id);
  }

  /** What matches in the coordinator list, in the order it's drawn. */
  private listed(selector: string): Array<Element> {
    return [
      ...(this.list.value
        ?.querySelector("gw-nav-list")
        ?.shadowRoot?.querySelectorAll(selector) ?? []),
    ];
  }

  /** The row link under an event, found by the nav list's documented `link` part. */
  private linkOf(event: Event) {
    return event
      .composedPath()
      .find(
        (node): node is HTMLElement =>
          node instanceof HTMLElement && node.part.contains("link"),
      );
  }

  /** Notes which row a pointer, key or press is on, for the menu that may open for it. */
  private readonly aim = (event: Event) => {
    this.aimed = this.linkOf(event)?.dataset["key"];
  };

  /**
   * A press on a row's ⋮, the end of its link, opens its menu instead of
   * picking it; a press on the Idle row, with a pointer or with Enter or
   * Space, folds it, as its chevron does.
   */
  private readonly onPress = (event: MouseEvent) => {
    const link = this.linkOf(event);
    const key = link?.dataset["key"];

    if (link === undefined || key === undefined) return;

    const picked = parseKey(key);

    if (picked !== undefined && "fold" in picked) {
      event.stopPropagation();
      const toggle = link.parentElement?.querySelector("[part~=toggle]");

      if (toggle instanceof HTMLElement) toggle.click();

      return;
    }

    // A key's press has no position to be on the ⋮
    if (event.detail === 0) return;

    const more = Number.parseFloat(getComputedStyle(link, "::after").width);

    if (
      Number.isFinite(more) &&
      event.clientX >= link.getBoundingClientRect().right - more
    ) {
      event.stopPropagation();
      event.preventDefault();
      this.aimed = key;
      void this.menu.value?.show(undefined, link);
    }
  };

  /** What the pressed row is, a session or a coordinator, with the coordinator it is under. */
  private subjectOf(key: string): Subject | undefined {
    const parsed = parseKey(key);

    if (parsed === undefined || "fold" in parsed) return undefined;

    if ("coordinator" in parsed) {
      const branch = this.tree.branches.find(
        (each) => each.coordinator.id === parsed.coordinator,
      );

      return branch === undefined
        ? undefined
        : {
            key,
            coordinator: branch.coordinator,
            row: ownOf(branch)?.row,
            own: true,
          };
    }

    const row = this.tree.rows.get(parsed.session);
    const branch = row === undefined ? undefined : branchOf(this.tree, row.id);

    return row === undefined || branch === undefined
      ? undefined
      : { key, coordinator: branch.coordinator, row, own: false };
  }

  /** Sets the menu's items for the row it opens on, or leaves the browser's own menu off a row. */
  private readonly onMenuOpen = (event: Event) => {
    const subject =
      this.aimed === undefined ? undefined : this.subjectOf(this.aimed);

    this.aimed = undefined;

    const menu = this.menu.value;

    if (subject === undefined || menu === undefined) {
      event.preventDefault();

      return;
    }

    this.menuFor = subject;
    this.shownMoving = this.movingConsumer.value;

    // Who is online isn't streamed: it's read again as a menu opens, and the open menu follows
    this.shownMoving?.refresh();
    menu.items = this.itemsOf(subject);
    void this.readForMenu(subject);
  };

  /** The row's session as the server has it, which says the model it is on; undefined when it can't be read. */
  private async sessionOf(id: SessionId) {
    const found = await this.remote?.runPromise(
      SessionsService.Service.use((sessions) =>
        sessions.get({ session: id }),
      ).pipe(Effect.option),
    );

    return found === undefined ? undefined : Option.getOrUndefined(found);
  }

  /** Reads the model of the row a menu opened on, which its Switch model item says. */
  private async readForMenu(subject: Subject) {
    const id = subject.row?.id;

    if (id === undefined) return;

    const session = await this.sessionOf(id);

    if (session === undefined || this.menuFor !== subject) return;

    this.menuSession = session;

    const update = () => {
      const menu = this.menu.value;

      if (menu?.open === true && this.menuFor === subject)
        menu.items = this.itemsOf(subject);
    };

    update();

    // Its name comes with the machine's models, where none are kept yet
    if (this.remote !== undefined) await readModels(this.remote, session);

    update();
  }

  /** Opens the model picker for a row's session, next to its row. */
  private async switchModelFrom(subject: Subject, id: SessionId) {
    const session =
      this.menuSession?.id === id ? this.menuSession : await this.sessionOf(id);

    if (session === undefined) {
      toast("Couldn't read the session to switch its model", {
        tone: "danger",
        key: "model",
      });

      return;
    }

    const [link] = this.listed(`[part~="link"][data-key="${subject.key}"]`);

    await this.switcher.value?.open(session, link);
  }

  /** The items of a row's menu, from what the page knows now of its moves and machines. */
  private itemsOf(subject: Subject): ReadonlyArray<MenuItem> {
    const { own } = subject;

    const row =
      subject.row === undefined
        ? undefined
        : (this.tree.rows.get(subject.row.id) ?? subject.row);

    const moving = this.movingConsumer.value;

    const pin = own && androidApp !== undefined;

    return row === undefined
      ? [openItem, ...(pin ? [pinItem] : [])]
      : menuItems(row.id, {
          title: row.title,
          state: row.state,
          coordinator: own,
          pin,
          model:
            this.menuSession?.id === row.id
              ? modelName(modelOf(this.menuSession), this.menuSession.machine)
              : undefined,
          machine: row.machine,
          queued: row.queued,
          ...(moving !== undefined && {
            move: holding(moving.moves, row.id),
            where: elsewhereOf(moving.machines, moving.targets),
          }),
        });
  }

  private readonly onMenuSelect = (event: CustomEvent<{ value: string }>) => {
    const action = rowActionOf(event.detail.value);
    const subject = this.menuFor;

    if (action === undefined || subject === undefined) return;

    this.act(action, subject);
  };

  /** The menu closed: the focus goes back to the row it was for, unless an action took it elsewhere. */
  private readonly onMenuClose = () => {
    const subject = this.menuFor;
    const refocus = this.refocus;

    this.refocus = true;

    if (!refocus || subject === undefined) return;

    const [link] = this.listed(`[part~="link"][data-key="${subject.key}"]`);

    if (link instanceof HTMLElement) link.focus({ preventScroll: true });
  };

  private act(action: RowAction, subject: Subject) {
    const { coordinator, row, own } = subject;
    const { remote } = this;
    const selected = this.selectedConsumer.value;

    if (action === "open") {
      if (own || row === undefined) selected?.select(coordinator.id);
      else this.openRow(row);

      return;
    }

    if (action === "pin") {
      void Actions.pin(coordinator);

      return;
    }

    if (row === undefined || remote === undefined) return;

    const name = own ? coordinator.name : capitalised(row.title);
    const moving = this.movingConsumer.value;

    switch (action) {
      case "model":
        this.refocus = false;
        void this.switchModelFrom(subject, row.id);

        return;
      case "rename":
        this.refocus = false;
        void Actions.rename(this.renamer.value, remote, {
          id: row.id,
          title: row.title,
        });

        return;
      case "focus":
        if (moving === undefined) return;

        this.refocus = false;
        void Actions.focus(this.focuser.value, remote, moving, row, name);

        return;
      case "move":
        if (row.machine === undefined || moving === undefined) return;

        this.refocus = false;
        void Actions.chooseMove(
          this.mover.value,
          remote,
          moving,
          { id: row.id, machine: row.machine },
          name,
          own,
        );

        return;
      case "cancel-move": {
        const open = holding(moving?.moves ?? [], row.id);

        if (open !== undefined) void Actions.cancelMove(remote, open.id, name);

        return;
      }

      case "stop":
        void Actions.stop(remote, row.id, name);

        return;
      case "copy-id":
        void Actions.copy(row.id, "the session ID");

        return;
      case "copy-resume":
        void Actions.copy(resumeCommand(row.id), "the resume command");

        return;
      case "select-like":
        this.selectLike(row.id);

        return;
      case "archive":
        if (!own) {
          void this.archive([row.id]);

          return;
        }

        this.refocus = false;
        void this.confirm.value
          ?.ask({
            heading: `Archive ${coordinator.name}'s session?`,
            note: "Its next message starts a new session. Its agents stay.",
            titles: [name],
            label: "Archive",
          })
          .then((yes) => (yes ? this.archive([row.id]) : undefined));
    }
  }

  private openWorkIds(): ReadonlySet<WorkId> {
    return new Set(this.tree.work.map((item) => item.id));
  }

  /** Enters selection with every session titled like this one ticked, and this one whatever it's doing. */
  selectLike(id: SessionId) {
    const row = this.tree.rows.get(id);

    if (row === undefined) return;

    this.selection = new Set([
      row.id,
      ...presetIds(
        { kind: "title", title: row.title },
        this.tree.rows.values(),
        this.openWorkIds(),
        Date.now(),
      ),
    ]);
  }

  /**
   * Archives sessions: they leave the list at once, and come back with a toast
   * saying why if the server couldn't end one. The chat moves to its
   * coordinator when the open session is one of them.
   */
  private async archive(ids: ReadonlyArray<SessionId>) {
    const { remote } = this;
    const selected = this.selectedConsumer.value;

    if (remote === undefined || ids.length === 0) return;

    const sessions = ids.map((id) => ({
      id,
      title: capitalised(this.tree.rows.get(id)?.title ?? ""),
    }));

    this.hiding = new Set([...this.hiding, ...ids]);

    if (selected?.session !== undefined && ids.includes(selected.session))
      selected.select(selected.coordinator);

    const failed = new Set(await Actions.archiveSessions(remote, sessions));

    if (failed.size > 0)
      this.hiding = new Set([...this.hiding].filter((id) => !failed.has(id)));
  }

  private tick(id: SessionId) {
    const next = new Set(this.selection);

    if (!next.delete(id)) next.add(id);

    this.selection = next;
  }

  /** The sessions ticked that are still on the list. */
  private ticked(): ReadonlyArray<Row> {
    return [...(this.selection ?? [])].flatMap((id) => {
      const row = this.tree.rows.get(id);

      return row === undefined || this.hiding.has(id) ? [] : [row];
    });
  }

  private readonly onMore = (event: CustomEvent<{ value: string }>) => {
    const { value } = event.detail;

    if (value === "add") {
      void this.addCoordinator();

      return;
    }

    if (value === "select") {
      this.selection = new Set();

      return;
    }

    if (value === "collapse" || value === "expand") {
      void this.foldAll(value === "expand");

      return;
    }

    const preset = presetOf(value);

    if (preset === "clear") this.selection = new Set();
    else if (preset !== undefined) this.tickPreset(preset);
  };

  /** Adds a coordinator from the dialog, then opens its chat. */
  private async addCoordinator() {
    const remote = this.remote;

    if (remote === undefined) return;

    const added = await this.adder.value?.ask(this.tree.coordinators, (input) =>
      remote.runPromise(
        addCoordinator(
          input,
          (id) =>
            this.tree.coordinators.find((each) => each.id === id)?.name ?? id,
        ),
      ),
    );

    if (added === undefined) return;

    // Listed at once, ahead of the change the server sends
    this.withCoordinator(added);
    this.selectedConsumer.value?.select(added.id);
  }

  private tickPreset(preset: Preset) {
    this.selection = new Set([
      ...(this.selection ?? []),
      ...presetIds(
        preset,
        this.tree.rows.values(),
        this.openWorkIds(),
        Date.now(),
      ),
    ]);
  }

  /** Archive N: asks with the titles, then archives. */
  private readonly onArchiveSelected = async () => {
    const rows = this.ticked();

    if (rows.length === 0) return;

    const yes = await this.confirm.value?.ask({
      heading: `Archive ${rows.length} session${rows.length === 1 ? "" : "s"}?`,
      note: "They leave the active list, each with its subagents.",
      titles: rows.map((row) => capitalised(row.title)),
      label: `Archive ${rows.length}`,
    });

    if (!yes) return;

    this.selection = undefined;
    await this.archive(rows.map((row) => row.id));
  };

  private readonly onKey = (event: KeyboardEvent) => {
    if (this.selection === undefined || shortcutKey(event) !== "Escape") return;

    event.preventDefault();
    this.selection = undefined;
  };

  /** The panel ⋮'s items: Select sessions, and once selecting, what each preset ticks. */
  private readonly moreItems = memoised(
    (
      selecting: boolean,
      none: boolean,
      machines: string,
      names: Names,
    ): MenuItem[] =>
      selecting
        ? [
            ...olderThan.map(({ days, label }) => ({
              value: `older:${days}`,
              label,
              description: "By how long it has been in its state",
              icon: phClock,
            })),
            {
              value: "idle",
              label: "Idle",
              description: "Not running a turn",
            },
            {
              value: "finished",
              label: "Finished workers",
              description: "Idle workers whose work is done",
            },
            ...machines
              .split("\n")
              .filter((machine) => machine !== "")
              .map((machine, index) => ({
                value: `machine:${machine}`,
                label: `All on ${machineLabel(names, machine)}`,
                separator: index === 0,
              })),
            {
              value: "clear",
              label: "Clear selection",
              icon: phX,
              separator: true,
              disabled: none,
            },
          ]
        : [
            { value: "add", label: "Add coordinator", icon: phPlus },
            {
              value: "select",
              label: "Select sessions",
              icon: phChecks,
              separator: true,
            },
            {
              value: "collapse",
              label: "Collapse all",
              icon: phArrowsInLineVertical,
              separator: true,
            },
            {
              value: "expand",
              label: "Expand all",
              icon: phArrowsOutLineVertical,
            },
          ],
  );

  /**
   * Folds or opens every row that has agents under it, by pressing the nav
   * list's documented `toggle` part, so its own record of what's open (kept
   * under `storage-key`) stays the one source. Opening goes a level at a time,
   * since a row's children only draw once it's open.
   */
  private async foldAll(open: boolean) {
    const toggles = () => this.listed("[part~=toggle]");

    for (let pass = 0; pass < 4; pass++) {
      const wrong = toggles().filter(
        (toggle) =>
          toggle instanceof HTMLElement &&
          toggle.getAttribute("aria-expanded") === String(!open),
      );

      if (wrong.length === 0) return;

      // Children first when closing, so a parent's close never hides one still to press
      for (const toggle of open ? wrong : wrong.toReversed())
        if (toggle instanceof HTMLElement) toggle.click();

      await this.updateComplete;
    }
  }

  /** The repository the pressed agent belongs to, found as its row's badge is. */
  private peekRepository(row: Row) {
    return repositoryOf(this.repositories, {
      title: row.title,
      directory: row.directory,
      slugs: this.tree.work.find((item) => item.id === row.work)?.repos ?? [],
    });
  }

  /** The session's own record for the popover, followed while it's open so a copy saved or failed since shows. */
  private describe(id: SessionId) {
    const remote = this.remote;

    this.peeking.stop();

    if (remote === undefined) return;

    const show = (session: Session) =>
      Effect.sync(() => {
        if (this.peek?.row.id === id)
          this.peek = { row: this.peek.row, session };
      });

    this.peeking.run(
      remote,
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;
        let changed = false;

        yield* Stream.merge(
          Stream.fromEffect(sessions.get({ session: id })).pipe(
            Stream.map((session) => ({ session, read: true })),
          ),
          sessions.changes().pipe(
            Stream.filter((each) => each.id === id),
            Stream.map((session) => ({ session, read: false })),
          ),
        ).pipe(
          Stream.runForEach(({ session, read }) => {
            // A change that got here first is the newer copy
            if (read && changed) return Effect.void;

            changed ||= !read;

            return show(session);
          }),
        );
      }).pipe(Effect.ignore),
    );
  }

  /** The permissions each session has asked and not had answered, one slot memoised on the held list. */
  private readonly askingOf = memoised((held: OpenHeld) =>
    askingBy(held.items),
  );

  /** The sessions waiting on a permission their coordinator is answering. */
  private readonly answeringOf = memoised((held: OpenHeld) =>
    answeringBy(held.items),
  );

  /** The name of the coordinator answering a row's permission, while the row waits on it. */
  private answererOf(row: Row) {
    const id =
      row.state === "waiting"
        ? this.answeringOf(this.held).get(row.id)
        : undefined;

    return id === undefined
      ? undefined
      : (this.tree?.branches.find((branch) => branch.coordinator.id === id)
          ?.coordinator.name ?? id);
  }

  /** The open moves by each session they hold, one slot memoised on the moves list. */
  private readonly movingOf = memoised(heldBy);

  /** The machines' names, one slot memoised on the machines list. */
  private readonly namesFor = memoised(namesOf);

  /** The rows, drawn again only when what they show changes, and once a minute for the times on them. */
  private readonly nav = memoised(
    (
      branches: Tree["branches"],
      work: Tree["work"],
      unread: Unread,
      asking: ReadonlyMap<SessionId, number>,
      answering: ReadonlyMap<SessionId, CoordinatorId>,
      moving: ReadonlyMap<SessionId, Move>,
      names: Names,
      repositories: ReadonlyArray<Repository>,
      minute: number,
      ticked: ReadonlySet<SessionId> | undefined,
      keep: SessionId | undefined,
      marks: Marks | undefined,
    ) =>
      navOf({
        branches,
        work,
        unread,
        asking,
        answering,
        moving,
        names,
        repositories,
        now: minute * 60_000,
        ...(ticked !== undefined && { ticked }),
        ...(keep !== undefined && { keep }),
        ...(marks !== undefined && { marks }),
      }),
  );

  /** The tree as drawn: without the sessions being archived. */
  private readonly drawn = memoised(without);

  /** The rows with a line above the first coordinator that isn't pinned; none until the picked one is known. */
  private readonly ruled = memoised(
    (items: ReadonlyArray<NavItem>, tree: Tree): ReadonlyArray<NavItem> => {
      if (tree.home === undefined) return [];

      const first = tree.branches.findIndex(
        (branch) => placeOf(branch.coordinator, tree.home) === 2,
      );

      return items.map((item, index) =>
        index === first ? { ...item, separator: true } : item,
      );
    },
  );

  /** The sheets' rows, drawn again only when the count on Decisions changes. */
  private readonly sheets = memoised(sheetsNav);

  override render() {
    const peeked =
      this.peek === undefined ? undefined : this.peekedRow(this.peek);

    const note = noteFor(this.connection);
    const selected = this.selectedConsumer.value;
    const tree = this.drawn(this.tree, this.hiding);
    const ticked = this.ticked();

    const current =
      selected?.session === undefined
        ? coordinatorKey(selected?.coordinator ?? CoordinatorId.make("general"))
        : sessionKey(selected.session);

    const sheets = this.sheets(
      launchers,
      needCount(this.held.items, this.handoverConsumer.value ?? 0),
    );

    const open = this.openConsumer.value?.sheet ?? "";

    // Rows wait for the picked coordinator, so none moves once it's known
    const items = this.ruled(
      this.nav(
        tree.branches,
        tree.work,
        this.unread,
        this.askingOf(this.held),
        this.answeringOf(this.held),
        this.movingOf(this.movingConsumer.value?.moves ?? noMoves),
        this.namesFor(this.movingConsumer.value?.machines ?? noMachines),
        this.repositories,
        Math.floor(Date.now() / 60_000),
        this.selection,
        selected?.session,
        this.marksConsumer.value,
      ),
      tree,
    );

    return html`${
        note === undefined
          ? nothing
          : html`<gw-alert class="note" tone="neutral">${note}</gw-alert>`
      }
      <div class="title">
        <h2>Agents</h2>
        <gw-menu-button
          class="more"
          size="small"
          appearance="plain"
          labels="hide"
          icon=${phDotsThreeVertical}
          heading="Session actions"
          label="Session actions"
          .items=${this.moreItems(
            this.selection !== undefined,
            ticked.length === 0,
            machinesOf(this.tree.rows.values()).join("\n"),
            this.namesFor(this.movingConsumer.value?.machines ?? noMachines),
          )}
          @select=${this.onMore}
        ></gw-menu-button>
      </div>
      ${
        this.selection === undefined
          ? nothing
          : html`<div
              class="select"
              role="toolbar"
              aria-label="Select sessions"
            >
              <span class="count" role="status">${ticked.length} selected</span>
              <gw-button
                size="small"
                variant="danger"
                icon=${phArchive}
                data-archive-selected
                ?disabled=${ticked.length === 0}
                @click=${this.onArchiveSelected}
                >Archive ${ticked.length}</gw-button
              >
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                icon=${phCheck}
                data-done
                @click=${() => {
                  this.selection = undefined;
                }}
                >Done</gw-button
              >
            </div>`
      }
      <gw-context-menu
        label="Session actions"
        ${ref(this.menu)}
        @open=${this.onMenuOpen}
        @select=${this.onMenuSelect}
        @close=${this.onMenuClose}
        @keydown=${this.onKey}
      >
        <div class="coordinators" ${ref(this.list)}>
          <gw-nav-list
            class="agents"
            tree
            label="Coordinators"
            storage-key="upkeep.nav.coordinators"
            current=${current}
            .items=${items}
            @pick=${this.onPick}
            @contextmenu=${this.aim}
            @keydown=${this.aim}
            @pointerdown=${this.aim}
            @click=${{ handleEvent: this.onPress, capture: true }}
          ></gw-nav-list>
        </div>
      </gw-context-menu>
      <div class="foot" ${ref(this.foot)}>
        <gw-divider></gw-divider>
        <div class="foot-scroll">
          <gw-nav-list
            class="sheets"
            label="Sheets"
            current=${open}
            .items=${sheets.shown}
            @pick=${this.onSheet}
          ></gw-nav-list>
          <gw-expansion
            class="show-more"
            heading="Show more"
            storage-key="upkeep.nav.more-sheets"
          >
            <gw-nav-list
              class="more-sheets"
              label="More sheets"
              current=${open}
              .items=${sheets.folded}
              @pick=${this.onSheet}
            ></gw-nav-list>
          </gw-expansion>
        </div>
      </div>
      <upkeep-archive-dialog ${ref(this.confirm)}></upkeep-archive-dialog>
      <upkeep-move-dialog ${ref(this.mover)}></upkeep-move-dialog>
      <upkeep-rename-dialog ${ref(this.renamer)}></upkeep-rename-dialog>
      <upkeep-session-model menu ${ref(this.switcher)}></upkeep-session-model>
      <upkeep-add-coordinator-dialog
        ${ref(this.adder)}
      ></upkeep-add-coordinator-dialog>
      <upkeep-focus-dialog ${ref(this.focuser)}></upkeep-focus-dialog>
      <gw-popover
        heading=${capitalised(peeked?.title ?? "")}
        data-peek
        ${ref(this.panel)}
        @close=${() => this.peeking.stop()}
      >
        <div class="peek">
          <gw-facts
            .items=${peeked === undefined ? [] : peekFacts(peeked, this.peek?.session, Date.now(), this.peekRepository(peeked), this.namesFor(this.movingConsumer.value?.machines ?? noMachines), this.movingConsumer.value?.keeper, this.answererOf(peeked))}
          ></gw-facts>
        </div>
        <gw-button
          slot="actions"
          size="small"
          value="open"
          data-open-transcript
          @click=${this.openTranscript}
          >Open transcript</gw-button
        >
      </gw-popover>`;
  }

  override updated() {
    this.dataset["connection"] = this.connection;

    // The open menu follows the moves and machines as they change
    const moving = this.movingConsumer.value;

    if (moving !== this.shownMoving) {
      this.shownMoving = moving;

      const menu = this.menu.value;

      if (menu?.open === true && this.menuFor !== undefined)
        menu.items = this.itemsOf(this.menuFor);
    }

    let running = 0;
    let waiting = 0;

    for (const row of this.tree.rows.values()) {
      if (row.state === "running" || row.state === "starting") running += 1;

      if (waitsForRoom(row)) waiting += 1;
    }

    if (running !== this.told) {
      this.told = running;
      this.dispatchEvent(new Running(running));
    }

    if (waiting !== this.toldWaiting) {
      this.toldWaiting = waiting;
      this.dispatchEvent(new Waiting(waiting));
    }
  }
}

customElements.define("upkeep-sessions", Sessions);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-sessions": Sessions;
  }
}
