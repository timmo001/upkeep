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
import type { CoordinatorId } from "@upkeep/api/ids";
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

/** The coordinator whose chat is open, kept in the page's `?coordinator=`. */
export interface Selected {
  readonly coordinator: CoordinatorId;
  readonly select: (coordinator: CoordinatorId) => void;
}

export const selectedContext = createContext<Selected>(
  Symbol("upkeep.selected"),
);

/** Which sheet is open over the page, if any, kept in the page's `?sheet=`. */
export interface Open {
  readonly sheet: string | undefined;
  readonly open: (sheet: string | undefined) => void;
}

export const openContext = createContext<Open>(Symbol("upkeep.open"));

export const serverUrl = (location: Location) =>
  new URL(location.href).searchParams.get("server") ?? location.origin;
