/**
 * The Reports sheet, `<upkeep-report>`: one report the Log keeps, at
 * `?sheet=report&id=<id>`, drawn as the page `@upkeep/report-page` makes of
 * it, in a frame so the page's own styles and script stay apart from the
 * dashboard's. It opens behind the dashboard's own sign-in, from the link in a
 * run's Log entry or the Inbox message. With no id it lists the newest reports
 * to pick from. A report has no page outside the dashboard.
 */
import { ContextConsumer } from "@lit/context";
import type { Report } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import { render } from "@upkeep/report-page";
import { DateTime, Effect, Fiber } from "effect";
import { css, html, LitElement } from "lit";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { openContext, remoteContext } from "../shell/contexts.ts";

type Shown =
  | { readonly kind: "loading" }
  | { readonly kind: "list"; readonly reports: ReadonlyArray<Report> }
  | {
      readonly kind: "report";
      readonly report: Report;
      /** The page as a blob the frame loads, so its 1.5 MB isn't an attribute on the element. */
      readonly url: string;
    }
  | { readonly kind: "missing"; readonly id: string }
  | { readonly kind: "failed" };

/** How many reports the list offers. */
const listed = 20;

export class ReportSheet extends LitElement {
  static override readonly properties = { shown: { state: true } };

  static override readonly styles = css`
    :host {
      display: block;
      padding: 0 var(--gw-space-4) var(--gw-space-4);
      color: var(--gw-color-text-primary);
    }

    iframe {
      display: block;
      width: 100%;
      height: calc(100dvh - 8rem);
      border: 1px solid var(--gw-color-border-normal);
      border-radius: var(--gw-radius-panel);
      background: var(--gw-color-surface-raised);
    }

    ul {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: var(--gw-space-2);
    }

    button {
      all: unset;
      box-sizing: border-box;
      display: grid;
      gap: var(--gw-space-1);
      width: 100%;
      min-height: 2.75rem;
      padding: var(--gw-space-3);
      cursor: pointer;
      background: var(--gw-color-surface-raised);
      border: 1px solid var(--gw-color-border-normal);
      border-radius: var(--gw-radius-control);
    }

    button:focus-visible {
      outline: 2px solid var(--gw-color-border-focus);
    }

    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }
  `;

  declare private shown: Shown;

  private loading: Fiber.Fiber<void> | undefined;

  private loadedFor: string | undefined;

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
    this.shown = { kind: "loading" };
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.cancel();

    // The address names the report only while its sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "report") {
      url.searchParams.delete("id");
      history.replaceState(history.state, "", url);
    }
  }

  private cancel() {
    if (this.loading !== undefined)
      void Effect.runFork(Fiber.interrupt(this.loading));

    this.loading = undefined;
    this.release();
  }

  /** Lets go of the page the frame was showing. */
  private release() {
    if (this.shown.kind === "report") URL.revokeObjectURL(this.shown.url);
  }

  /** The report he asked for: by the jump that opened the sheet, else the address, else none. */
  private wanted() {
    const target = this.open.value?.target;

    return target?.area === "report"
      ? target.params.id
      : (new URL(location.href).searchParams.get("id") ?? undefined);
  }

  private load() {
    const remote = this.remote.value;
    const id = this.wanted();
    const key = id ?? "";

    if (remote === undefined || this.loadedFor === key) return;

    this.loadedFor = key;
    this.cancel();
    this.shown = { kind: "loading" };

    const url = new URL(location.href);

    if (id === undefined) url.searchParams.delete("id");
    else url.searchParams.set("id", id);

    history.replaceState(history.state, "", url);

    const show = (shown: Shown) => {
      this.shown = shown;
    };

    this.loading = remote.runFork(
      Effect.flatMap(Log.Service, (log) =>
        id === undefined
          ? Effect.map(log.reports({ limit: listed }), (reports): Shown => ({
              kind: "list",
              reports,
            }))
          : log.report({ id }).pipe(
              Effect.match({
                onSuccess: (report): Shown => ({
                  kind: "report",
                  report,
                  url: URL.createObjectURL(
                    new Blob([render(report)], { type: "text/html" }),
                  ),
                }),
                onFailure: (): Shown => ({ kind: "missing", id }),
              }),
            ),
      ).pipe(
        Effect.tap((shown) => Effect.sync(() => show(shown))),
        Effect.catchCause(() => Effect.sync(() => show({ kind: "failed" }))),
        Effect.asVoid,
      ),
    );
  }

  override render() {
    const shown = this.shown;

    switch (shown.kind) {
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Loading the report"
        ></gw-skeleton-lines>`;
      case "missing":
        return html`<gw-alert tone="warning"
          >${shown.id} isn't in the Log.</gw-alert
        >`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for the report.</gw-alert
        >`;
      case "list":
        return shown.reports.length === 0
          ? html`<gw-empty-state heading="No reports yet"
              >A report a run makes is kept here, and opens from its Log
              entry.</gw-empty-state
            >`
          : html`<ul>
              ${shown.reports.map(
                (report) =>
                  html`<li>
                    <button
                      type="button"
                      @click=${() =>
                        this.open.value?.open({
                          area: "report",
                          params: { id: report.id },
                        })}
                    >
                      <strong>${report.title}</strong>
                      <span class="muted"
                        >${DateTime.formatIso(report.at)
                          .slice(0, 16)
                          .replace("T", " ")}</span
                      >
                    </button>
                  </li>`,
              )}
            </ul>`;
      case "report":
        return html`<iframe
          data-report=${shown.report.id}
          title=${shown.report.title}
          sandbox="allow-scripts"
          src=${shown.url}
        ></iframe>`;
    }
  }
}

if (customElements.get("upkeep-report") === undefined)
  customElements.define("upkeep-report", ReportSheet);
