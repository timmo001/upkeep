/**
 * The wiki page sheet, `<upkeep-wiki>`: one page, read with `wiki.page`, as
 * its Markdown through `marked` then `xss`, with the decisions recorded on
 * it. It's the shell's own, as the About popover's knowledge list and the
 * command menu both open pages here, with
 * `open({ area: "wiki", params: { path } })`. The wiki tree browser is gone and
 * isn't rebuilt: pages open from links, the command menu and the knowledge
 * lists.
 */
import { ContextConsumer } from "@lit/context";
import type { WikiPath } from "@upkeep/api/ids";
import type { Page } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import { Effect, Fiber } from "effect";
import { css, html, LitElement } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { Marked } from "marked";
import * as xss from "xss";
import { openContext, remoteContext } from "./contexts.ts";

type Shown =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly path: WikiPath }
  | { readonly kind: "page"; readonly path: WikiPath; readonly page: Page }
  | { readonly kind: "missing"; readonly path: WikiPath }
  | { readonly kind: "failed"; readonly path: WikiPath };

const marked = new Marked({ gfm: true });
const filter = new xss.FilterXSS();

export class WikiSheet extends LitElement {
  static override readonly properties = { shown: { state: true } };

  static override readonly styles = css`
    :host {
      display: block;
      padding: 0 1rem 1rem;
    }

    .body {
      overflow-wrap: anywhere;
    }
  `;

  declare private shown: Shown;

  private loading: Fiber.Fiber<void> | undefined;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => this.load(),
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
    callback: () => this.load(),
  });

  constructor() {
    super();
    this.shown = { kind: "none" };
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.cancel();
  }

  private cancel() {
    if (this.loading !== undefined)
      void Effect.runFork(Fiber.interrupt(this.loading));

    this.loading = undefined;
  }

  private load() {
    const target = this.open.value?.target;
    const path = target?.area === "wiki" ? target.params.path : undefined;
    const remote = this.remote.value;

    if (path === undefined) {
      this.cancel();
      this.shown = { kind: "none" };

      return;
    }

    if (this.shown.kind !== "none" && this.shown.path === path) return;

    this.cancel();
    this.shown = { kind: "loading", path };

    if (remote === undefined) return;

    const show = (shown: Shown) => {
      this.shown = shown;
    };

    this.loading = remote.runFork(
      Effect.flatMap(Wiki.Service, (wiki) => wiki.page({ path })).pipe(
        Effect.match({
          onSuccess: (page) => show({ kind: "page", path, page }),
          onFailure: () => show({ kind: "missing", path }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", path })),
        ),
      ),
    );
  }

  override render() {
    const shown = this.shown;

    switch (shown.kind) {
      case "none":
        return html`<p>
          Open a page from a coordinator's knowledge list or from the command
          menu.
        </p>`;
      case "loading":
        return html`<p aria-busy="true">Loading ${shown.path}</p>`;
      case "missing":
        return html`<p>${shown.path} isn't in the wiki.</p>`;
      case "failed":
        return html`<p>The server didn't answer for ${shown.path}.</p>`;
      case "page":
        return html`<article data-path=${shown.path}>
          <h2>${shown.page.entry.title}</h2>
          <div class="body">
            ${unsafeHTML(
              filter.process(
                marked.parse(shown.page.markdown, { async: false }),
              ),
            )}
          </div>
          ${
            shown.page.decisions.length === 0
              ? ""
              : html`<h3>Decisions</h3>
                  <ul>
                    ${shown.page.decisions.map(
                      (decision) => html`<li>${decision.heading}</li>`,
                    )}
                  </ul>`
          }
        </article>`;
    }
  }
}

if (customElements.get("upkeep-wiki") === undefined)
  customElements.define("upkeep-wiki", WikiSheet);
