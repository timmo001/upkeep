/**
 * The Reports sheet, `<upkeep-report>`: one report the Log keeps, at
 * `?sheet=report&id=<id>`, drawn as the page `@upkeep/report-page` makes of
 * it, in a frame so the page's own styles and script stay apart from the
 * dashboard's. It opens behind the dashboard's own sign-in, from the link in a
 * run's Log entry or the Inbox message. With no id it lists the newest reports
 * to pick from, 20 at a time with how many there are in all, as titles and
 * local times: a report's body loads only when it opens. Opening one from the
 * list takes a history entry of its own, so the header's Back to the list and
 * the browser's Back both return to it. A report has no page outside the
 * dashboard.
 */
import { ContextConsumer } from "@lit/context";
import type { Report, ReportListing } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import { render } from "@upkeep/report-page";
import { DateTime, Effect, Fiber, Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { phArrowLeft } from "../icons.ts";
import { openContext, remoteContext } from "../shell/contexts.ts";

type Shown =
  | { readonly kind: "loading" }
  | {
      readonly kind: "list";
      readonly reports: ReadonlyArray<ReportListing>;
      readonly total: number;
      readonly paging: boolean;
    }
  | {
      readonly kind: "report";
      readonly report: Report;
      /** The page as a blob the frame loads, so its 1.5 MB isn't an attribute on the element. */
      readonly url: string;
    }
  | { readonly kind: "missing"; readonly id: string }
  | { readonly kind: "failed" };

/** How many reports the list adds at a time. */
const listed = 20;

/** Marks the history entry the list pushed on opening a report, so Back to the list can step back to it. */
const fromList = "upkeepReportFromList";

const pushedState = Schema.decodeUnknownOption(
  Schema.Struct({ [fromList]: Schema.Literal(true) }),
);

/** Whether the current history entry is one the list pushed on opening a report. */
const pushedByList = () => Option.isSome(pushedState(history.state));

const when = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export class ReportSheet extends LitElement {
  static override readonly properties = { shown: { state: true } };

  static override readonly styles = css`
    :host {
      display: block;
      padding: 0 var(--gw-space-4) var(--gw-space-4);
      color: var(--gw-color-text-primary);
    }

    header {
      position: sticky;
      top: 0;
      z-index: 1;
      display: flex;
      align-items: center;
      gap: var(--gw-space-3);
      padding-block: var(--gw-space-2);
      background: var(--gw-sheet-background, var(--gw-color-surface-overlay));
    }

    header strong {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    iframe {
      display: block;
      width: 100%;
      height: calc(100dvh - 11rem);
      border: 1px solid var(--gw-color-border-normal);
      border-radius: var(--gw-radius-panel);
      background: var(--gw-color-surface-raised);
    }

    ul {
      margin: 0 0 var(--gw-space-3);
      padding: 0;
      list-style: none;
      display: grid;
      gap: var(--gw-space-2);
    }

    gw-button.row {
      display: block;
    }

    gw-button.row::part(button) {
      width: 100%;
      height: auto;
      min-height: var(--gw-target-min);
      padding-block: var(--gw-space-2);
      justify-content: flex-start;
      text-align: start;
      white-space: normal;
    }

    .row span {
      display: grid;
      gap: var(--gw-space-1);
    }

    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }
  `;

  declare private shown: Shown;

  private loading: Fiber.Fiber<void> | undefined;

  private loadedFor: string | undefined;

  /** The jump this sheet last read its report from, so a Back to the list isn't read as that jump again. */
  private handled: unknown;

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

  /** The report asked for: by a jump that opened the sheet, else the address, else none. */
  private wanted() {
    const target = this.open.value?.target;

    if (target?.area === "report" && target !== this.handled) {
      this.handled = target;

      return target.params.id;
    }

    return new URL(location.href).searchParams.get("id") ?? undefined;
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
          ? Effect.map(log.reports({ limit: listed }), (found): Shown => ({
              kind: "list",
              reports: found.reports,
              total: found.total,
              paging: false,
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

  /** Adds the next 20 to the list. */
  private more() {
    const remote = this.remote.value;
    const shown = this.shown;

    if (remote === undefined || shown.kind !== "list" || shown.paging) return;

    this.shown = { ...shown, paging: true };

    this.loading = remote.runFork(
      Effect.flatMap(Log.Service, (log) =>
        log.reports({ limit: listed, offset: shown.reports.length }),
      ).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            this.shown = {
              kind: "list",
              reports: [...shown.reports, ...found.reports],
              total: found.total,
              paging: false,
            };
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.shown = { ...shown, paging: false };
          }),
        ),
        Effect.asVoid,
      ),
    );
  }

  /** A report from the list takes a history entry of its own, so Back returns to the list. */
  private pick(id: string) {
    const url = new URL(location.href);

    url.searchParams.set("id", id);
    history.pushState({ [fromList]: true }, "", url);
    this.load();
  }

  /** Back to the list: a step back through history when the list pushed this report, else the list takes the entry's place. */
  private back() {
    if (pushedByList()) {
      history.back();

      return;
    }

    const url = new URL(location.href);

    url.searchParams.delete("id");
    history.replaceState(history.state, "", url);
    this.load();
  }

  private bar(title: string) {
    return html`<header>
      <gw-button
        appearance="outlined"
        variant="neutral"
        size="small"
        data-action="back"
        icon=${phArrowLeft}
        @click=${() => this.back()}
        >All reports</gw-button
      >
      <strong>${title}</strong>
    </header>`;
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
        return html`${this.bar(shown.id)}<gw-alert tone="warning"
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
          : html`<p class="muted" data-count>
                ${shown.total === 1 ? "1 report" : `${shown.total} reports`}
              </p>
              <ul>
                ${shown.reports.map(
                  (report) =>
                    html`<li>
                      <gw-button
                        class="row"
                        appearance="outlined"
                        variant="neutral"
                        data-report-row=${report.id}
                        @click=${() => this.pick(report.id)}
                        ><span
                          ><strong>${report.title}</strong
                          ><span class="muted"
                            >${when.format(DateTime.toDate(report.at))}</span
                          ></span
                        ></gw-button
                      >
                    </li>`,
                )}
              </ul>
              ${
                shown.reports.length < shown.total
                  ? html`<gw-button
                      appearance="outlined"
                      variant="neutral"
                      size="small"
                      data-action="more"
                      ?loading=${shown.paging}
                      @click=${() => this.more()}
                      >Load more</gw-button
                    >`
                  : nothing
              }`;
      case "report":
        return html`${this.bar(shown.report.title)}<iframe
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
