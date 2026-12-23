/**
 * Which one of a sheet's list is picked, for a sheet that is a list with a page
 * for each (Decisions, Review, Reports, the wiki page): `<upkeep-split>` lays
 * the two out, this keeps the one picked in the address under `param` and
 * says which of them fills the sheet on a narrow screen, where picking one is
 * a page of its own. There picking one adds a history entry, so Back, the
 * chevron and Escape return to the list with the focus on its row and its
 * scroll where it was; on a wide screen the list and the page sit side by
 * side, so picking writes over the entry and the arrow keys never add one. The
 * address names the one picked only while its sheet is open.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { withViewTransition } from "@timmo001/groundwork-ui/motion.ts";
import type { ReactiveController, ReactiveControllerHost } from "lit";
import { splitNarrowQuery } from "./split.ts";
import { pushDetail } from "./entry.ts";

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

  private readonly screen = window.matchMedia(splitNarrowQuery);
  private readonly bottom = window.matchMedia(sheetQuery());

  constructor(
    private readonly host: PickedHost,
    private readonly options: PickedOptions,
  ) {
    this.chosen = this.addressed();
    this.isNarrow = this.screen.matches;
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

  /** Which page fills the sheet; none while the two sit side by side. */
  get page(): Page | undefined {
    return this.isNarrow
      ? this.chosen === undefined
        ? "list"
        : "detail"
      : undefined;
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
    const { row, list, enter } = this.options;

    // The list was hidden behind the page: its scroll and its row come back with it
    if (
      this.isNarrow &&
      this.chosen === undefined &&
      this.returnTo !== undefined
    ) {
      const scroller = list();

      if (scroller !== null && scroller !== undefined)
        scroller.scrollTop = this.listScroll;

      row(this.returnTo)?.focus({ preventScroll: true });
      this.returnTo = undefined;
    }

    // The page holds the focus, so Escape reaches it
    if (this.entering && this.isNarrow && this.chosen !== undefined) {
      this.entering = false;
      void Promise.resolve(enter()).then((found) => found?.focus());
    }
  }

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

    if (asked !== this.chosen)
      this.show(asked, asked === undefined ? "gw-back" : "gw-forward");
  };

  /** What picking or leaving one shows: on a narrow screen the list and the page swap as pages. */
  private show(id: string | undefined, type: "gw-forward" | "gw-back") {
    this.automatic = false;

    const change = () => {
      this.chosen = id;
      this.options.changed?.(id);
      this.host.requestUpdate();
    };

    if (!this.isNarrow) {
      change();

      return;
    }

    if (id === undefined) this.returnTo = this.chosen;
    else this.listScroll = this.options.list()?.scrollTop ?? this.listScroll;

    this.entering = id !== undefined;

    void withViewTransition(
      async () => {
        change();
        await this.host.updateComplete;
      },
      { types: [type] },
    );
  }

  /** One is picked from the list or by a jump: on a narrow screen it takes an entry of its own to go back through. */
  pick(id: string) {
    this.automatic = false;

    if (id === this.chosen) return;

    const url = new URL(location.href);

    url.searchParams.set(this.options.param, id);

    if (this.isNarrow && this.chosen === undefined)
      pushDetail({ [this.options.mark]: true }, url);
    else history.replaceState(history.state, "", url);

    this.show(id, "gw-forward");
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
    this.show(undefined, "gw-back");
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
