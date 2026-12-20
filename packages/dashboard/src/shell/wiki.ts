/**
 * The wiki page sheet, `<upkeep-wiki>`: one page, read with `wiki.page`, as
 * its Markdown on Groundwork's `gw-markdown`, with the decisions recorded on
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
import { css, html, LitElement, nothing } from "lit";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { openContext, remoteContext } from "./contexts.ts";

type Shown =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly path: WikiPath }
  | { readonly kind: "page"; readonly path: WikiPath; readonly page: Page }
  | { readonly kind: "missing"; readonly path: WikiPath }
  | { readonly kind: "failed"; readonly path: WikiPath };

export class WikiSheet extends LitElement {
  static override readonly properties = { shown: { state: true } };

  static override readonly styles = css`
    :host {
      display: block;
      padding: 0 var(--gw-space-4) var(--gw-space-4);
      color: var(--gw-color-text-primary);
    }

    h2,
    h3 {
      margin-block: 0 var(--gw-space-2);
      color: var(--gw-color-text-strong);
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
        return html`<gw-empty-state heading="No page open"
          >Open a page from a coordinator's knowledge list or from the command
          menu.</gw-empty-state
        >`;
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label=${`Loading ${shown.path}`}
        ></gw-skeleton-lines>`;
      case "missing":
        return html`<gw-alert tone="warning"
          >${shown.path} isn't in the wiki.</gw-alert
        >`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for ${shown.path}.</gw-alert
        >`;
      case "page":
        // A page that opens with its own H1 already says its title
        return html`<article data-path=${shown.path}>
          ${
            /^\s*#\s/.test(shown.page.markdown)
              ? nothing
              : html`<h2>${shown.page.entry.title}</h2>`
          }
          <gw-markdown .content=${shown.page.markdown}></gw-markdown>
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
