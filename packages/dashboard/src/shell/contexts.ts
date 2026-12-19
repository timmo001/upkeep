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
import type {
  AutomationId,
  CoordinatorId,
  HeldId,
  LogEntryId,
  RunId,
  SessionId,
  WikiPath,
  WorkId,
} from "@upkeep/api/ids";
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
 * value they came from.
 */
export interface Selected {
  readonly coordinator: CoordinatorId;
  readonly session: SessionId | undefined;
  readonly select: (coordinator: CoordinatorId) => void;
  readonly selectSession: (session: SessionId | undefined) => void;
}

export const selectedContext = createContext<Selected>(
  Symbol("upkeep.selected"),
);

/**
 * What an area can be opened at, for the jumps between areas: Work to Now,
 * Automations to the Log, the chat and GitHub to an item in Decisions, the
 * rail and Search to a wiki page. An area not named here opens as it is.
 */
export interface Params {
  readonly live: { readonly work?: WorkId; readonly key?: string };
  readonly log: {
    readonly automation?: AutomationId;
    readonly run?: RunId;
    readonly entry?: LogEntryId;
  };
  readonly automations: { readonly automation?: AutomationId };
  readonly work: { readonly work?: WorkId };
  readonly decisions: { readonly held?: HeldId };
  readonly search: { readonly query?: string };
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
 * chat; any other area closes the sheet and is brought into view, its drawer
 * opened on narrow and phone screens. The jump lands in `target`, which an
 * area reads when it's the one named (`target?.area === "log"`): the Log
 * opened at an automation filters to it, Now at a piece of work to that
 * work. `close` closes the sheet and any drawer, and gives focus back to
 * where it was before the sheet opened. `drawer` is the side whose drawer
 * is showing on a narrow or phone screen, so the header's drawer buttons can
 * close what they opened.
 */
export type Drawer = "left" | "right";

export interface Open {
  readonly sheet: SheetId | undefined;
  readonly drawer: Drawer | undefined;
  readonly target: Target | undefined;
  readonly open: (to: Bare | Target) => void;
  readonly close: () => void;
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
