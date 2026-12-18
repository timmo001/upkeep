/**
 * The one page, `<upkeep-app>`: the coordinators on the left, the chat in
 * the middle, the coordinator's rail on the right, and a sheet over them
 * when one is open. It provides the page's contexts and loads each area as
 * it's shown. Nothing here unmounts the chat: sheets open over it.
 */
import { ContextProvider } from "@lit/context";
import { css, html, LitElement, nothing } from "lit";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import {
  type Open,
  openContext,
  serverContext,
  serverUrl,
} from "./contexts.ts";
import { type Area, areasIn, type Place, sheet } from "./registry.ts";

const element = (area: Area) =>
  staticHtml`<${unsafeStatic(area.tag)}></${unsafeStatic(area.tag)}>`;

export class App extends LitElement {
  static override readonly properties = { open: { state: true } };

  static override readonly styles = css`
    :host {
      display: grid;
      grid-template-columns: minmax(14rem, 1fr) minmax(0, 3fr) minmax(
          16rem,
          1.2fr
        );
      height: 100dvh;
      overflow: hidden;
    }

    .place {
      min-width: 0;
      overflow: auto;
    }

    .sheet {
      position: fixed;
      inset: auto 0 0 0;
      max-height: 85dvh;
      overflow: auto;
      background: var(--gw-color-surface-raised, Canvas);
    }
  `;

  declare private open: string | undefined;

  private readonly openProvider = new ContextProvider(this, {
    context: openContext,
  });

  constructor() {
    super();
    this.open = new URL(location.href).searchParams.get("sheet") ?? undefined;
    new ContextProvider(this, {
      context: serverContext,
      initialValue: serverUrl(location),
    });
    this.provideOpen();
  }

  override connectedCallback() {
    super.connectedCallback();

    for (const place of ["left", "main", "right"] as const) {
      for (const area of areasIn(place)) void area.load();
    }

    void sheet(this.open)?.load();
  }

  private provideOpen() {
    const value: Open = {
      sheet: this.open,
      open: (id) => {
        const url = new URL(location.href);

        if (id === undefined) url.searchParams.delete("sheet");
        else url.searchParams.set("sheet", id);

        history.replaceState(null, "", url);
        this.open = id;
        this.provideOpen();
        void sheet(id)?.load();
      },
    };

    this.openProvider.setValue(value);
  }

  private place(place: Place) {
    return html`<div class="place" data-place=${place}>
      ${areasIn(place).map(element)}
    </div>`;
  }

  override render() {
    const open = sheet(this.open);

    return html`
      ${this.place("left")} ${this.place("main")} ${this.place("right")}
      ${
        open === undefined
          ? nothing
          : html`<div class="sheet" role="dialog" aria-label=${open.title}>
              ${element(open)}
            </div>`
      }
    `;
  }
}

customElements.define("upkeep-app", App);
