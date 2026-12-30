/**
 * The state the whole page shares, as Lit contexts (`@lit/context`): an area
 * reads what it needs with a `ContextConsumer` instead of being handed it
 * through every element between. Each context carries one thing, so a change
 * redraws only the elements that read it.
 *
 * Rules every area keeps, so the page stays fast as it fills up:
 * - Shared state goes in a context, never in a module-level variable.
 * - Derived values are memoised on their inputs, not recomputed per render.
 * - Subscribe to the smallest stream that answers the question (one
 *   session's messages, one coordinator's live items), never to a whole list
 *   to pick one row out of it.
 * - Streams are applied incrementally: an upsert changes one row; nothing
 *   refetches or redraws the whole list.
 */
import { createContext } from "@lit/context";
import type { GwMenuButton } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type {
  AutomationId,
  CoordinatorId,
  HeldId,
  LogEntryId,
  RunId,
  RepoSlug,
  SessionId,
  WikiPath,
  WorkId,
} from "@upkeep/api/ids";
import type { Sending } from "../light/sending.ts";
import type { SectionId } from "../settings/sections.ts";
import type { AreaId, SheetId } from "./registry.ts";
import type { Remote } from "./remote.ts";

/** The server's base URL: the page's own origin, or `?server=` in tests and dev. */
export const serverContext = createContext<string>(Symbol("upkeep.server"));

/**
 * The services, over RPC to the server; absent until the page is paired.
 * Every area runs its calls and streams on this one runtime.
 */
export const remoteContext = createContext<Remote | undefined>(
  Symbol("upkeep.remote"),
);

/**
 * The coordinator whose chat is open, kept in the page's `?coordinator=`,
 * and the session the chat shows. With no session the chat shows the
 * coordinator's own; with one, that worker's transcript, read-only, while
 * the composer still addresses the coordinator.
 *
 * `select` opens a coordinator's chat and clears the session. To show
 * another coordinator's session (from Search), `select` it, then
 * `selectSession`: both act on the page's current selection, never on the
 * value they came from. Given the coordinator too, `selectSession` moves to
 * both as one step for Back.
 */
export interface Selected {
  readonly coordinator: CoordinatorId;
  readonly session: SessionId | undefined;
  readonly select: (coordinator: CoordinatorId) => void;
  readonly selectSession: (
    session: SessionId | undefined,
    coordinator?: CoordinatorId,
  ) => void;
}

export const selectedContext = createContext<Selected>(
  Symbol("upkeep.selected"),
);

/**
 * The header's place for the open chat's own controls (About, Start fresh,
 * Compact, the session menu): the page's one header holds them between the
 * jump button and the app's, and the chat draws into this element, so its
 * state stays in the chat. Absent until the page has drawn the header.
 */
export const sessionBarContext = createContext<HTMLElement | undefined>(
  Symbol("upkeep.session-bar"),
);

/**
 * Hands the header the open chat's ⋮ button, which takes the header's actions
 * that don't fit, and undefined once it goes.
 */
export const headerMenuContext = createContext<
  ((menu: GwMenuButton | undefined) => void) | undefined
>(Symbol("upkeep.header-menu"));

/**
 * The sheet header's place for the open sheet's own controls, which the sheet
 * draws into, as the chat does with the page's header. Just ask's Start from
 * scratch goes there.
 */
export const sheetActionsContext = createContext<HTMLElement | undefined>(
  Symbol("upkeep.sheet-actions"),
);

/**
 * Just ask's messages on their way, for the sheet: it makes a new element each
 * time it opens, and a send has to outlast that. Absent on a page of its own,
 * which keeps its own.
 */
export const sendingContext = createContext<Sending | undefined>(
  Symbol("upkeep.sending"),
);

/**
 * How many agents are running, for the left column's header button. The
 * left column counts them from its own list and says so in an
 * `upkeep-running` event the page turns into this, so no second stream is
 * followed for it.
 */
export const runningContext = createContext<number>(Symbol("upkeep.running"));

/** The event the left column raises when its running count changes. */
export class Running extends Event {
  constructor(readonly count: number) {
    super("upkeep-running", { bubbles: true, composed: true });
  }
}

/**
 * How many agent starts are waiting for a machine with room, for the Machines
 * card and popover: counted and said by the left column the same way, as
 * `upkeep-waiting`.
 */
export const waitingContext = createContext<number>(Symbol("upkeep.waiting"));

/** The event the left column raises when its waiting count changes. */
export class Waiting extends Event {
  constructor(readonly count: number) {
    super("upkeep-waiting", { bubbles: true, composed: true });
  }
}

/** The chat header asks the left column to select every session titled like this one: it enters selection with them ticked. */
export class SelectLike extends Event {
  constructor(readonly session: SessionId) {
    super("upkeep-select-like", { bubbles: true, composed: true });
  }
}

/**
 * What an area can be opened at, for the jumps between areas: Work to Now,
 * Automations to the Log, the chat and GitHub to an item in Decisions, the
 * rail and the command menu to a wiki page. An area not named here opens as it is.
 */
export interface Params {
  readonly live: { readonly work?: WorkId; readonly key?: string };
  readonly log: {
    readonly automation?: AutomationId;
    readonly run?: RunId;
    readonly entry?: LogEntryId;
  };
  readonly automations: { readonly automation?: AutomationId };
  readonly settings: { readonly section?: SectionId };
  readonly commits: {
    readonly coordinator?: CoordinatorId;
    readonly repo?: RepoSlug;
    /** The commit to show. */
    readonly commit?: { readonly repo: RepoSlug; readonly sha: string };
    /** The comparison to show, in place of a commit. */
    readonly range?: {
      readonly repo: RepoSlug;
      readonly base: string;
      readonly head: string;
    };
    /** Only the commits made after this, with each repository's changes since. */
    readonly since?: number;
  };
  readonly "pull-requests": {
    /** The pull request or issue to show, by its page on GitHub, on the sheet or not. */
    readonly item?: string;
  };
  readonly work: {
    readonly work?: WorkId;
    readonly coordinator?: CoordinatorId;
  };
  readonly decisions: {
    readonly held?: HeldId;
    readonly coordinator?: CoordinatorId;
  };
  readonly review: { readonly held?: HeldId };
  readonly report: { readonly id?: string };
  readonly wiki: { readonly path: WikiPath };
}

export type ParamsOf<A extends AreaId> = A extends keyof Params
  ? Params[A]
  : Readonly<Record<string, never>>;

/** Where the last jump went, and what it opened there. */
export type Target = {
  readonly [A in AreaId]: { readonly area: A; readonly params: ParamsOf<A> };
}[AreaId];

/** The areas that can be opened with nothing to carry: every one but a wiki page. */
export type Bare = {
  readonly [A in AreaId]: Record<never, never> extends ParamsOf<A> ? A : never;
}[AreaId];

/**
 * Which sheet is open over the page, kept in the page's `?sheet=`, and the
 * jump that opened an area, if one did.
 *
 * `open` takes any area: by id (`open("decisions")`), or with what it
 * carries (`open({ area: "wiki", params: { path } })`,
 * `open({ area: "log", params: { automation } })`). A sheet opens over the
 * chat; any other area closes the sheet and is brought into view: a column
 * docked beside the chat is opened if it was collapsed, one that's a sheet at
 * this width is opened as its drawer. The jump lands in `target`, which an
 * area reads when it's the one named (`target?.area === "log"`): the Log
 * opened at an automation filters to it, Now at a piece of work to that
 * work. `close` closes the sheet and any drawer.
 *
 * The left and right columns are docked beside the chat on a desktop, each
 * collapsible, and sheets from their own edge on a narrow screen. `drawers`
 * is the sides that are sheets at this width, `drawer` the one showing, and
 * `collapsed` the docked sides that are collapsed. `toggle` collapses or
 * expands a docked side and opens or closes a sheet side, so the header's
 * button for each does the right thing at any width.
 */
export type Drawer = "left" | "right";

/** The keys that collapse and expand each column. */
export const columnKeys: Readonly<Record<Drawer, string>> = {
  left: "[",
  right: "]",
};

export interface Open {
  readonly sheet: SheetId | undefined;
  readonly drawer: Drawer | undefined;
  readonly drawers: ReadonlyArray<Drawer>;
  readonly collapsed: ReadonlyArray<Drawer>;
  readonly toggle: (side: Drawer) => void;
  readonly target: Target | undefined;
  readonly open: (to: Bare | Target) => void;
  readonly close: () => void;
  /**
   * Runs `move` once what the open sheet holds is let go, or at once when it
   * holds nothing. A pick that changes the chat and then leaves the sheet goes
   * through it, so nothing changes before the person has answered.
   */
  readonly leaveThen: (move: () => void) => void;
}

export const openContext = createContext<Open>(Symbol("upkeep.open"));

export const serverUrl = (location: Location) =>
  new URL(location.href).searchParams.get("server") ?? location.origin;

/**
 * How the page reaches the server: its one socket, or plain HTTP when the
 * page asks with `?rpc=http`, for a host that carries no WebSockets, as
 * Tear's browser suites' doesn't.
 */
export type Transport = "socket" | "http";

export const transportOf = (location: Location): Transport =>
  new URL(location.href).searchParams.get("rpc") === "http" ? "http" : "socket";
