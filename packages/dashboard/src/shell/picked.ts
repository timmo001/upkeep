/**
 * Which one of a sheet's list is picked, for a sheet that is a list with a page
 * for each (Decisions, Review, Reports, the wiki page): `gw-split-layout` lays
 * the two out, this keeps the one picked in the address under `param` and the
 * history entries for the narrow screen's two pages. There picking one adds an
 * entry, so Back, the chevron and Escape return to the list with the focus on
 * its row and its scroll where it was; on a wide screen the list and the page
 * sit side by side, so picking writes over the entry and the arrow keys never
 * add one. The address names the one picked only while its sheet is open.
 *
 * The sheet's layout takes `page`, `onBack` and `onBeforeFocus`.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import type { ReactiveController, ReactiveControllerHost } from "lit";
import { carryWidth, type Drawn, Leaving, pagedQuery } from "./split-pages.ts";
import { pushRow } from "./entry.ts";

export interface PickedHost extends ReactiveControllerHost, HTMLElement {
  readonly updateComplete: Promise<boolean>;
  readonly renderRoot: HTMLElement | DocumentFragment;
}

export interface PickedOptions {
  /** The address parameter that names the one picked. */
  readonly param: string;
  /** The sheet's own id in the address, which the parameter lives and dies with. */
  readonly sheet: string;
  /** What the history entry a list pushes is marked with, so Back can step back to it. */
  readonly mark: string;
  /** The layout's `storage-key`, for a width kept before it. */
  readonly widthKey: string;
  /** A row of the list, for the focus to return to. */
  readonly row: (id: string) => HTMLElement | null | undefined;
  /** What scrolls in the list, to put it back where it was. */
  readonly list: () => HTMLElement | null | undefined;
  /** Where the focus goes as a page opens on a narrow screen: the page's own answer, else its Back chevron. */
  readonly enter: () =>
    HTMLElement | null | undefined | Promise<HTMLElement | null | undefined>;
  /** The one picked changed, from a press, the keys or Back and Forward. */
  readonly changed?: (id: string | undefined) => void;
}

export type Page = "list" | "detail";

/** An element of a host's own render root, if there is one by that selector. */
export const within = (host: PickedHost, selector: string) => {
  const found = host.renderRoot.querySelector(selector);

  return found instanceof HTMLElement ? found : undefined;
};

export class Picked implements ReactiveController {
  private chosen: string | undefined;
  private isNarrow: boolean;
  private returnTo: string | undefined;
  private listScroll = 0;
  private entering = false;
  /** Whether the one picked was picked for the page (`select`), not by the user. */
  private automatic = false;
  /** The layout's `toggle` listener, and the page as it travels away. */
  readonly leaving: Leaving;

  private readonly screen = window.matchMedia(pagedQuery);
  private readonly bottom = window.matchMedia(sheetQuery());

  constructor(
    private readonly host: PickedHost,
    private readonly options: PickedOptions,
  ) {
    this.chosen = this.addressed();
    this.isNarrow = this.screen.matches;
    carryWidth(options.widthKey);
    this.leaving = new Leaving(host);
    host.addController(this);
  }

  /** The one picked. */
  get selected() {
    return this.chosen;
  }

  /** Whether the list and the page are pages of their own. */
  get narrow() {
    return this.isNarrow;
  }

  /** The pane that shows where only one does. */
  get page(): Page {
    return this.chosen === undefined ? "list" : "detail";
  }

  /** The page to draw in the layout's detail, `of` naming whose it is where the sheet has more than one layout. */
  draw(detail: Drawn, of?: string) {
    return this.leaving.draw(
      this.isNarrow && this.chosen === undefined,
      detail,
      of,
    );
  }

  hostConnected() {
    this.screen.addEventListener("change", this.onScreen);
    this.bottom.addEventListener("change", this.onScreen);
    window.addEventListener("popstate", this.onPop);
    this.onScreen();
  }

  hostDisconnected() {
    this.screen.removeEventListener("change", this.onScreen);
    this.bottom.removeEventListener("change", this.onScreen);
    window.removeEventListener("popstate", this.onPop);

    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== this.options.sheet) {
      url.searchParams.delete(this.options.param);
      history.replaceState(history.state, "", url);
    }
  }

  hostUpdated() {
    // Another was picked from the page: the page keeps the focus, so Escape reaches it
    if (this.entering && this.isNarrow && this.chosen !== undefined) {
      this.entering = false;
      this.enter();
    }
  }

  private enter() {
    void Promise.resolve(this.options.enter()).then((found) => found?.focus());
  }

  readonly onBack = (event: Event) => {
    if (event.target !== event.currentTarget) return;

    event.preventDefault();
    this.back();
  };

  /** The layout is about to move the focus: the page's own answer on the way in, the row on the way back. */
  readonly onBeforeFocus = (
    event: CustomEvent<{ readonly page: Page }>,
  ): void => {
    if (event.target !== event.currentTarget) return;

    if (event.detail.page === "detail") {
      // After the layout has put the focus on the page
      this.entering = false;
      queueMicrotask(() => this.enter());

      return;
    }

    const id = this.returnTo;

    if (id === undefined) return;

    event.preventDefault();

    const scroller = this.options.list();

    if (scroller !== null && scroller !== undefined)
      scroller.scrollTop = this.listScroll;

    this.options.row(id)?.focus({ preventScroll: true });
    this.returnTo = undefined;
  };

  private readonly onScreen = () => {
    const was = this.isNarrow;

    this.isNarrow = this.screen.matches;
    this.host.toggleAttribute("data-bottom", this.bottom.matches);

    // What a wide screen picked for itself isn't one the user asked for: a narrow one opens on the list
    if (!was && this.isNarrow && this.automatic && this.chosen !== undefined)
      this.select(undefined);

    this.host.requestUpdate();
  };

  private addressed() {
    return (
      new URL(location.href).searchParams.get(this.options.param) ?? undefined
    );
  }

  private pushedByList() {
    return Object.entries(Object(history.state)).some(
      ([key, value]) => key === this.options.mark && value === true,
    );
  }

  /** Back and Forward: the address says which is picked, and the history entry already is. */
  private readonly onPop = () => {
    if (new URL(location.href).searchParams.get("sheet") !== this.options.sheet)
      return;

    const asked = this.addressed();

    if (asked !== this.chosen) this.show(asked);
  };

  /** What picking or leaving one shows, noting where to come back to while the list is out of sight. */
  private show(id: string | undefined) {
    this.automatic = false;

    if (this.isNarrow) {
      if (id === undefined) this.returnTo = this.chosen;
      else this.listScroll = this.options.list()?.scrollTop ?? this.listScroll;

      // Coming from the list, the layout says when the page can take the focus
      this.entering = id !== undefined && this.chosen !== undefined;
    }

    this.chosen = id;
    this.options.changed?.(id);
    this.host.requestUpdate();
  }

  /** One is picked from the list or by a jump: on a narrow screen it takes an entry of its own to go back through. */
  pick(id: string) {
    this.automatic = false;

    if (id === this.chosen) return;

    const url = new URL(location.href);

    url.searchParams.set(this.options.param, id);

    if (this.isNarrow && this.chosen === undefined)
      pushRow({ [this.options.mark]: true }, url);
    else history.replaceState(history.state, "", url);

    this.show(id);
  }

  /** One is picked for the page to show, with no entry and no page change: the first on a wide screen, the next after one is answered. */
  select(id: string | undefined) {
    if (id === this.chosen) return;

    const url = new URL(location.href);

    if (id === undefined) url.searchParams.delete(this.options.param);
    else url.searchParams.set(this.options.param, id);

    history.replaceState(history.state, "", url);
    this.chosen = id;
    this.automatic = id !== undefined;
    this.options.changed?.(id);
    this.host.requestUpdate();
  }

  /** Back to the list: a step back through history when the list pushed the page, else the list takes the entry's place. */
  back() {
    if (this.chosen === undefined) return;

    if (this.pushedByList()) {
      history.back();

      return;
    }

    const url = new URL(location.href);

    url.searchParams.delete(this.options.param);
    history.replaceState(history.state, "", url);
    this.show(undefined);
  }

  /** Escape closes the page before it closes the sheet, which hears the key after this: true when it did. */
  escape(event: KeyboardEvent) {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      !this.isNarrow ||
      this.chosen === undefined
    )
      return false;

    event.preventDefault();
    event.stopPropagation();
    this.back();

    return true;
  }
}
