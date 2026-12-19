/**
 * The one page, `<upkeep-app>`: the header across the top, the coordinators
 * on the left, the chat in the middle, the coordinator's rail on the right,
 * and a sheet over them when one is open. It provides the page's contexts
 * and loads each area as it's shown. Nothing here unmounts the chat: sheets
 * open over it, and on narrow and phone screens the right and then the left
 * column become drawers over it, drawn by CSS alone, so every area stays
 * mounted whatever the window's size.
 */
import { ContextProvider } from "@lit/context";
import { CoordinatorId, type SessionId } from "@upkeep/api/ids";
import { Option, Predicate, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import {
  type Bare,
  type Drawer,
  openContext,
  remoteContext,
  type Selected,
  selectedContext,
  serverContext,
  serverUrl,
  transportOf,
  type Target,
} from "./contexts.ts";
import "./header.ts";
import {
  type Area,
  areaOf,
  areasIn,
  isSheet,
  type Place,
  sheet,
  type SheetId,
} from "./registry.ts";
import { type Remote, remote, storedToken, tokenKey } from "./remote.ts";

const element = (area: Area) =>
  staticHtml`<${unsafeStatic(area.tag)}></${unsafeStatic(area.tag)}>`;

const general = Schema.decodeSync(CoordinatorId)("general");

const coordinatorIn = (url: URL) =>
  Option.getOrElse(
    Schema.decodeUnknownOption(CoordinatorId)(
      url.searchParams.get("coordinator"),
    ),
    () => general,
  );

/** The element focus is in, looking through shadow roots. */
const focused = () => {
  let active = document.activeElement;

  while (active?.shadowRoot?.activeElement != null)
    active = active.shadowRoot.activeElement;

  return active instanceof HTMLElement ? active : undefined;
};

/** A jump by id carries nothing. */
const targetOf = (to: Bare | Target): Target =>
  Predicate.isString(to) ? { area: to, params: {} } : to;

export class App extends LitElement {
  static override readonly properties = {
    sheetId: { state: true },
    drawer: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      height: 100dvh;
      overflow: hidden;
    }

    upkeep-header {
      box-sizing: border-box;
    }

    .body {
      position: relative;
      display: grid;
      grid-template-columns: minmax(14rem, 1fr) minmax(0, 3fr) minmax(
          16rem,
          1.2fr
        );
      min-height: 0;
    }

    .place {
      position: relative;
      min-width: 0;
      min-height: 0;
      overflow: auto;
    }

    .sheet {
      position: fixed;
      inset: auto 0 0 0;
      z-index: 2;
      max-height: 85dvh;
      overflow: auto;
      background: var(--gw-color-surface-raised, Canvas);
    }

    .sheet > header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.5rem 1rem;
    }

    .sheet h2 {
      margin: 0;
      font-size: 1rem;
    }

    @media (max-width: 1000px) {
      .body {
        grid-template-columns: minmax(12rem, 1fr) minmax(0, 3fr);
      }

      .place[data-place="right"] {
        display: none;
        position: absolute;
        inset: 0 0 0 auto;
        z-index: 1;
        width: min(24rem, 90vw);
        background: var(--gw-color-surface-raised, Canvas);
      }

      :host([data-drawer="right"]) .place[data-place="right"] {
        display: block;
      }
    }

    @media (max-width: 640px) {
      .body {
        grid-template-columns: minmax(0, 1fr);
      }

      .place[data-place="left"] {
        display: none;
        position: absolute;
        inset: 0 auto 0 0;
        z-index: 1;
        width: min(20rem, 85vw);
        background: var(--gw-color-surface-raised, Canvas);
      }

      :host([data-drawer="left"]) .place[data-place="left"] {
        display: block;
      }
    }
  `;

  declare private sheetId: SheetId | undefined;
  declare private drawer: Drawer | undefined;

  private target: Target | undefined;
  private coordinator: CoordinatorId;
  private session: SessionId | undefined;
  /** Where focus was when the open sheet opened, to give it back on close. */
  private returnFocus: HTMLElement | undefined;

  /** The runtime every area calls the server through, while the page is on screen. */
  private remote: Remote | undefined;
  private readonly connectTo: () => Remote | undefined;
  private readonly remoteProvider: ContextProvider<typeof remoteContext>;

  private readonly openProvider = new ContextProvider(this, {
    context: openContext,
  });

  private readonly selectedProvider = new ContextProvider(this, {
    context: selectedContext,
  });

  constructor() {
    super();

    const url = new URL(location.href);
    const asked = url.searchParams.get("sheet");

    this.sheetId = isSheet(asked) ? asked : undefined;
    this.coordinator = coordinatorIn(url);

    const server = serverUrl(location);
    const token = storedToken(localStorage.getItem(tokenKey));

    this.connectTo = () =>
      token === undefined
        ? undefined
        : remote(server, token, transportOf(location));
    this.remote = this.connectTo();

    new ContextProvider(this, {
      context: serverContext,
      initialValue: server,
    });
    this.remoteProvider = new ContextProvider(this, {
      context: remoteContext,
      initialValue: this.remote,
    });
    this.provideOpen();
    this.provideSelected();
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      (this.sheetId !== undefined || this.drawer !== undefined)
    ) {
      event.preventDefault();
      this.close();
    }
  };

  override connectedCallback() {
    super.connectedCallback();
    document.addEventListener("keydown", this.onKey);

    // Put back after being taken off the page: a fresh runtime, since the
    // last one was disposed with its socket
    if (this.remote === undefined) {
      this.remote = this.connectTo();
      this.remoteProvider.setValue(this.remote);
    }

    for (const place of ["left", "main", "right"] as const) {
      for (const area of areasIn(place)) void area.load();
    }

    void sheet(this.sheetId)?.load();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("keydown", this.onKey);

    // The runtime holds the socket and its reconnecting fibers
    void this.remote?.dispose();
    this.remote = undefined;
  }

  private readonly go = (to: Bare | Target) => {
    const target = targetOf(to);
    const found = areaOf(target.area);

    if (found === undefined) return;

    this.target = target;

    if (isSheet(target.area)) {
      if (this.sheetId === undefined) this.returnFocus = focused();

      this.setSheet(target.area);
      void found.load();
    } else {
      this.setSheet(undefined);
      this.returnFocus = undefined;
      this.drawer =
        found.place === "left" || found.place === "right"
          ? found.place
          : undefined;
      void this.updateComplete.then(() => this.reveal(found));
    }

    this.provideOpen();
  };

  private readonly close = () => {
    const giveBack = this.sheetId === undefined ? undefined : this.returnFocus;

    if (this.target !== undefined && isSheet(this.target.area))
      this.target = undefined;

    this.setSheet(undefined);
    this.drawer = undefined;
    this.returnFocus = undefined;
    this.provideOpen();

    if (giveBack?.isConnected === true)
      void this.updateComplete.then(() => giveBack.focus());
  };

  private setSheet(id: SheetId | undefined) {
    const url = new URL(location.href);

    if (id === undefined) url.searchParams.delete("sheet");
    else url.searchParams.set("sheet", id);

    history.replaceState(null, "", url);
    this.sheetId = id;
  }

  /** Scrolls an area into view inside its own column, never the page. */
  private reveal(area: Area) {
    const shown = this.renderRoot.querySelector(area.tag);

    if (!(shown instanceof HTMLElement)) return;

    const column = shown.parentElement;

    if (column !== null) column.scrollTop = shown.offsetTop;
  }

  private provideOpen() {
    this.openProvider.setValue({
      sheet: this.sheetId,
      drawer: this.drawer,
      target: this.target,
      open: this.go,
      close: this.close,
    });
  }

  private readonly select = (coordinator: CoordinatorId) => {
    const url = new URL(location.href);

    url.searchParams.set("coordinator", coordinator);
    history.replaceState(null, "", url);
    this.coordinator = coordinator;
    this.session = undefined;
    this.leaveLeftDrawer();
    this.provideSelected();
  };

  private readonly selectSession = (session: SessionId | undefined) => {
    this.session = session;
    this.leaveLeftDrawer();
    this.provideSelected();
  };

  /** Picking from the coordinators' drawer shows the chat it picked. */
  private leaveLeftDrawer() {
    if (this.drawer !== "left") return;

    this.drawer = undefined;
    this.provideOpen();
  }

  private provideSelected() {
    const value: Selected = {
      coordinator: this.coordinator,
      session: this.session,
      select: this.select,
      selectSession: this.selectSession,
    };

    this.selectedProvider.setValue(value);
  }

  private place(place: Place) {
    return html`<div class="place" data-place=${place}>
      ${areasIn(place).map(element)}
    </div>`;
  }

  override updated() {
    if (this.drawer === undefined) delete this.dataset["drawer"];
    else this.dataset["drawer"] = this.drawer;
  }

  override render() {
    const open = sheet(this.sheetId);

    return html`
      <upkeep-header></upkeep-header>
      <div class="body">
        ${this.place("left")} ${this.place("main")} ${this.place("right")}
      </div>
      ${
        open === undefined
          ? nothing
          : html`<section
              class="sheet"
              role="dialog"
              aria-label=${open.title}
              data-sheet=${open.id}
            >
              <header>
                <h2>${open.title}</h2>
                <button type="button" aria-label="Close" @click=${this.close}>
                  Close
                </button>
              </header>
              ${element(open)}
            </section>`
      }
    `;
  }
}

customElements.define("upkeep-app", App);
