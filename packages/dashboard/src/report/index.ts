/**
 * The Reports sheet, `<upkeep-report>`: the reports the Log keeps, at
 * `?sheet=report&id=<id>`, in a wide sheet still over the page. The
 * newest are a list on the left, 20 at a time with how many there are in all,
 * as titles and local times, and the one picked is on the right, drawn as the
 * page `@upkeep/report-page` makes of it, in a frame so the page's own styles
 * and script stay apart from the dashboard's. A wide screen opens on the
 * newest, or the one the link names; a narrow one shows the list, and the
 * report as a page of its own. A report's body loads only when it is picked.
 * It opens behind the dashboard's own sign-in, from the link in a run's Log
 * entry or the Inbox message. On a narrow screen opening one from the list
 * takes a history entry of its own, so the header's Back to the list, Esc and
 * the browser's Back all return to it (`Picked` keeps that). A report has no
 * page outside the dashboard.
 *
 * The frame is sandboxed and loaded from a `blob:` address, where a link to the
 * dashboard goes nowhere and a site that refuses frames leaves a broken page,
 * so the frame posts a press on a web link to the sheet: a report opens here,
 * any other address of the dashboard's takes the page there, and one elsewhere
 * opens outside. Every other link is the frame's own.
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
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { openOutside } from "../android-app.ts";
import { phCaretLeft } from "../icons.ts";
import { openContext, remoteContext } from "../shell/contexts.ts";
import { githubTargetOf } from "../shell/github-link.ts";
import { Picked, within } from "../shell/picked.ts";
import { followAddress } from "../shell/route.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { splitLayoutStyles } from "../shell/split-pages.ts";

type Listing =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly reports: ReadonlyArray<ReportListing>;
      readonly total: number;
      readonly paging: boolean;
    }
  | { readonly kind: "failed" };

type Shown =
  | { readonly kind: "none" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "report";
      readonly report: Report;
      /** The page as a blob the frame loads, so its 1.5 MB isn't an attribute on the element. */
      readonly url: string;
      /** Written into that page, so a message can be told from one of a page the frame has since left for. */
      readonly key: string;
    }
  | { readonly kind: "missing"; readonly id: string }
  | { readonly kind: "failed" };

/** What the frame posts when a web link is pressed in it. */
const Followed = Schema.Struct({
  upkeepReportLink: Schema.String,
  /** The key of the frame's page. */
  key: Schema.String,
  /** A plain press, with no key held. */
  plain: Schema.Boolean,
});

const decodeFollowed = Schema.decodeUnknownOption(Followed);

/**
 * Added to the frame's page: posts a press on a web link rather than following
 * it. A modified or middle press on a link to `origin` stays the frame's.
 */
const linkScript = (origin: string, key: string) => `<script>
// A middle press arrives as \`auxclick\`, and so does a right one, which is the menu's
for (const type of ["click", "auxclick"])
  addEventListener(type, (event) => {
    if (event.defaultPrevented || event.button > 1) return;

    const href = event.target.closest?.("a[href]")?.getAttribute("href");

    if (!href || href.startsWith("#")) return;

    const url = URL.parse(href, ${JSON.stringify(origin)});

    if (url?.protocol !== "http:" && url?.protocol !== "https:") return;

    const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

    if (url.origin === ${JSON.stringify(origin)} && !plain) return;

    event.preventDefault();
    parent.postMessage({ upkeepReportLink: href, plain, key: ${JSON.stringify(key)} }, "*");
  });
</script>`;

/** How many reports the list adds at a time. */
const listed = 20;

const when = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export class ReportSheet extends LitElement {
  static override readonly properties = {
    listing: { state: true },
    shown: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      min-height: 0;
      padding: 0;
      color: var(--gw-color-text-primary);
    }

    :host([data-bottom]) {
      flex: none;
      block-size: var(
        --gw-sheet-body-height,
        calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
      );
    }

    ${splitLayoutStyles}

    .list {
      display: flex;
      flex-direction: column;
      block-size: 100%;
      min-height: 0;
    }

    .count {
      flex: none;
      margin: 0;
      padding: var(--gw-space-2) var(--gw-space-3);
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .rows {
      flex: 1;
      min-height: 0;
      overflow: hidden auto;
      overscroll-behavior: contain;
      padding-block-end: var(--gw-space-4);
    }

    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    [data-action="more"] {
      margin: var(--gw-space-3);
    }

    .detail {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      block-size: 100%;
      min-height: 0;
    }

    [data-detail] {
      block-size: 100%;
      min-height: 0;
    }

    header {
      display: flex;
      align-items: center;
      gap: var(--gw-space-3);
      padding: var(--gw-space-2) 0;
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
      height: 100%;
      min-height: 0;
      border: 1px solid var(--gw-color-border-normal);
      border-radius: var(--gw-radius-panel);
      background: var(--gw-color-surface-raised);
    }

    .row {
      display: grid;
      gap: var(--gw-space-1);
      min-height: var(--gw-target-min, 2.25rem);
      padding: var(--gw-space-2) var(--gw-space-3);
      cursor: pointer;
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .row:hover {
      background: var(--gw-color-fill-neutral-hovered);
    }

    .row[aria-current="true"] {
      background: var(--gw-color-fill-accent-quiet);
    }

    .row:focus-visible {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    .title {
      color: var(--gw-color-text-strong);
      overflow-wrap: anywhere;
    }

    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }

    gw-alert,
    gw-empty-state,
    gw-skeleton-lines {
      margin: var(--gw-space-3);
    }
  `;

  declare private listing: Listing;
  declare private shown: Shown;

  private loadingList: Fiber.Fiber<void> | undefined;
  private loadingReport: Fiber.Fiber<void> | undefined;

  /** The report the frame was read for, so a redraw doesn't read it again. */
  private shownFor: string | undefined;

  /** The jump this sheet last took its report from, so a Back to the list isn't read as that jump again. */
  private handled: unknown;

  private sheet: GwSheet | null = null;

  /** A report link took the focus with the frame it was in, so the next report's page is given it. */
  private refocus = false;

  private readonly picked = new Picked(this, {
    param: "id",
    sheet: "report",
    mark: "upkeepReportFromList",
    widthKey: "upkeep.report.list.width",
    row: (id) => this.rowOf(id),
    list: () => within(this, ".rows"),
    enter: () => within(this, "[data-action=back]"),
  });

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => {
      this.loadList();
      this.requestUpdate();
    },
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
    callback: () => this.requestUpdate(),
  });

  constructor() {
    super();
    this.listing = { kind: "loading" };
    this.shown = { kind: "none" };
    this.addEventListener("keydown", this.onKey);
  }

  override connectedCallback() {
    super.connectedCallback();
    const sheet = this.closest("gw-sheet");

    this.sheet = sheet instanceof GwSheet ? sheet : null;
    this.sheet?.addEventListener("keydown", this.onSheetKey);
    window.addEventListener("message", this.onMessage);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.sheet?.removeEventListener("keydown", this.onSheetKey);
    window.removeEventListener("message", this.onMessage);
    this.cancel();

    // The address names the report only while its sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "report") {
      url.searchParams.delete("id");
      history.replaceState(history.state, "", url);
    }
  }

  private cancel() {
    for (const fiber of [this.loadingList, this.loadingReport])
      if (fiber !== undefined) void Effect.runFork(Fiber.interrupt(fiber));

    this.loadingList = undefined;
    this.loadingReport = undefined;
    this.release();
  }

  /** Lets go of the page the frame was showing. */
  private release() {
    if (this.shown.kind === "report") URL.revokeObjectURL(this.shown.url);
  }

  private rowOf(id: string) {
    const found = this.renderRoot.querySelector(`[data-report-row="${id}"]`);

    return found instanceof HTMLElement ? found : undefined;
  }

  private rows() {
    return this.listing.kind === "ready" ? this.listing.reports : [];
  }

  /** The row a Tab into the list lands on: the one picked, else the first. */
  private tabbable() {
    const ids = this.rows().map((report) => report.id);

    return ids.find((id) => id === this.picked.selected) ?? ids[0];
  }

  private loadList() {
    const remote = this.remote.value;

    if (remote === undefined || this.loadingList !== undefined) return;

    this.loadingList = remote.runFork(
      Effect.flatMap(Log.Service, (log) => log.reports({ limit: listed })).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            this.listing = {
              kind: "ready",
              reports: found.reports,
              total: found.total,
              paging: false,
            };
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.listing = { kind: "failed" };
          }),
        ),
        Effect.asVoid,
      ),
    );
  }

  /** Reads the report picked, the first time it is picked. */
  private loadReport(id: string | undefined) {
    const remote = this.remote.value;

    if (remote === undefined || this.shownFor === (id ?? "")) return;

    this.shownFor = id ?? "";

    if (this.loadingReport !== undefined)
      void Effect.runFork(Fiber.interrupt(this.loadingReport));

    this.loadingReport = undefined;
    this.release();

    if (id === undefined) {
      this.shown = { kind: "none" };

      return;
    }

    this.shown = { kind: "loading" };

    const show = (shown: Shown) => {
      this.shown = shown;
    };

    this.loadingReport = remote.runFork(
      Effect.flatMap(Log.Service, (log) => log.report({ id })).pipe(
        Effect.match({
          onSuccess: (report): Shown => {
            // Not `randomUUID`, which a page on plain HTTP hasn't
            const key = crypto.getRandomValues(new Uint32Array(4)).join("-");

            return {
              kind: "report",
              report,
              key,
              url: URL.createObjectURL(
                new Blob(
                  [
                    // In the head, so a link is never drawn before its listener
                    render(report).replace(
                      "<head>",
                      () => `<head>${linkScript(location.origin, key)}`,
                    ),
                  ],
                  { type: "text/html;charset=utf-8" },
                ),
              ),
            };
          },
          onFailure: (): Shown => ({ kind: "missing", id }),
        }),
        Effect.tap((shown) => Effect.sync(() => show(shown))),
        Effect.catchCause(() => Effect.sync(() => show({ kind: "failed" }))),
        Effect.asVoid,
      ),
    );
  }

  /** Adds the next 20 to the list. */
  private more() {
    const remote = this.remote.value;
    const listing = this.listing;

    if (remote === undefined || listing.kind !== "ready" || listing.paging)
      return;

    this.listing = { ...listing, paging: true };

    this.loadingList = remote.runFork(
      Effect.flatMap(Log.Service, (log) =>
        log.reports({ limit: listed, offset: listing.reports.length }),
      ).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            this.listing = {
              kind: "ready",
              reports: [...listing.reports, ...found.reports],
              total: found.total,
              paging: false,
            };
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.listing = { ...listing, paging: false };
          }),
        ),
        Effect.asVoid,
      ),
    );
  }

  /** A link pressed in the report's frame, and nothing from anywhere else. */
  private readonly onMessage = (event: MessageEvent) => {
    const shown = this.shown;
    const frame = within(this, "iframe");

    if (
      shown.kind !== "report" ||
      !(frame instanceof HTMLIFrameElement) ||
      event.source !== frame.contentWindow
    )
      return;

    const followed = decodeFollowed(event.data);

    if (Option.isNone(followed) || followed.value.key !== shown.key) return;

    const url = URL.parse(followed.value.upkeepReportLink, location.origin);

    // Only a web address is followed, whatever the frame posts
    if (url?.protocol !== "http:" && url?.protocol !== "https:") return;

    if (url.origin !== location.origin) {
      const target = followed.value.plain
        ? githubTargetOf(url.href)
        : undefined;

      const open = this.open.value;

      if (target === undefined || open === undefined) openOutside(url.href);
      else open.open(target);

      return;
    }

    const id = url.searchParams.get("id");

    if (
      url.pathname === location.pathname &&
      url.searchParams.get("sheet") === "report" &&
      id !== null
    ) {
      this.refocus = id !== this.picked.selected;
      this.picked.pick(id);

      return;
    }

    // Which server the page sends its token to stays as it is: a report can't name another
    for (const key of ["server", "rpc"]) {
      const current = new URLSearchParams(location.search).get(key);

      if (current === null) url.searchParams.delete(key);
      else url.searchParams.set(key, current);
    }

    followAddress(url);
  };

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      this.picked.escape(event);

      return;
    }

    const from = event
      .composedPath()
      .find(
        (target) =>
          target instanceof HTMLElement &&
          target.dataset["reportRow"] !== undefined,
      );

    if (!(from instanceof HTMLElement)) return;

    const id = from.dataset["reportRow"] ?? "";

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      this.picked.pick(id);

      return;
    }

    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    const ids = this.rows().map((report) => report.id);
    const next = ids[ids.indexOf(id) + (event.key === "ArrowDown" ? 1 : -1)];

    event.preventDefault();

    if (next !== undefined) this.rowOf(next)?.focus();
  };

  /** Keys from the sheet's own header (its close button), which are outside this element. */
  private readonly onSheetKey = (event: KeyboardEvent) => {
    if (!event.composedPath().includes(this)) this.onKey(event);
  };

  override willUpdate() {
    const target = this.open.value?.target;

    // A jump to a report: it is the one picked
    if (target?.area === "report" && target !== this.handled) {
      this.handled = target;

      if (target.params.id !== undefined) this.picked.pick(target.params.id);
    }

    // A wide screen always has one to show: the newest
    if (
      this.picked.selected === undefined &&
      !this.picked.narrow &&
      this.listing.kind === "ready"
    )
      this.picked.select(this.listing.reports[0]?.id);

    this.loadReport(this.picked.selected);
  }

  override updated() {
    this.toggleAttribute("data-narrow", this.picked.narrow);
    this.dataset["page"] = this.picked.narrow ? this.picked.page : "split";

    if (this.refocus && this.shown.kind !== "loading") {
      this.refocus = false;
      (within(this, "[data-action=back]") ?? within(this, "iframe"))?.focus();
    }
  }

  private bar(title: string) {
    return html`<header>
      ${
        this.picked.narrow
          ? html`<gw-button
              size="small"
              appearance="plain"
              variant="neutral"
              labels="hide"
              label="Back to the reports"
              title="Back to the reports"
              icon=${phCaretLeft}
              data-action="back"
              @click=${() => this.picked.back()}
              >Back to the reports</gw-button
            >`
          : nothing
      }
      <strong>${title}</strong>
    </header>`;
  }

  private rowsView() {
    const listing = this.listing;

    switch (listing.kind) {
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Loading the reports"
        ></gw-skeleton-lines>`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for the reports.</gw-alert
        >`;
      case "ready":
        return listing.reports.length === 0
          ? html`<gw-empty-state heading="No reports yet"
              >A report a run makes is kept here, and opens from its Log
              entry.</gw-empty-state
            >`
          : html`<p class="muted count" data-count>
                ${listing.total === 1 ? "1 report" : `${listing.total} reports`}
              </p>
              <div class="rows">
                <ul>
                  ${listing.reports.map(
                    (report) =>
                      html`<li
                        class="row"
                        data-report-row=${report.id}
                        aria-current=${
                          this.picked.selected === report.id ? "true" : "false"
                        }
                        tabindex=${this.tabbable() === report.id ? 0 : -1}
                        @click=${() => this.picked.pick(report.id)}
                      >
                        <span class="title">${report.title}</span>
                        <span class="muted"
                          >${when.format(DateTime.toDate(report.at))}</span
                        >
                      </li>`,
                  )}
                </ul>
                ${
                  listing.reports.length < listing.total
                    ? html`<gw-button
                        appearance="outlined"
                        variant="neutral"
                        size="small"
                        data-action="more"
                        ?loading=${listing.paging}
                        @click=${() => this.more()}
                        >Load more</gw-button
                      >`
                    : nothing
                }
              </div>`;
    }
  }

  private reportView() {
    const shown = this.shown;

    switch (shown.kind) {
      case "none":
        return nothing;
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Loading the report"
        ></gw-skeleton-lines>`;
      case "missing":
        return html`<div class="detail">
          ${this.bar(shown.id)}<gw-alert tone="warning"
            >${shown.id} isn't in the Log.</gw-alert
          >
        </div>`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for the report.</gw-alert
        >`;
      case "report":
        return html`<div class="detail">
          ${this.bar(shown.report.title)}<iframe
            data-report=${shown.report.id}
            title=${shown.report.title}
            sandbox="allow-scripts"
            src=${shown.url}
          ></iframe>
        </div>`;
    }
  }

  override render() {
    return html`<gw-split-layout
      page=${this.picked.page}
      storage-key="upkeep.report.list.width"
      list-label="Reports"
      detail-label="Report"
      @back=${this.picked.onBack}
      @before-focus=${this.picked.onBeforeFocus}
      @toggle=${this.picked.leaving.onToggle}
    >
      <div class="list" slot="list" data-list>${this.rowsView()}</div>
      <div slot="detail" data-detail>
        ${this.picked.draw(this.reportView())}
      </div>
    </gw-split-layout>`;
  }
}

if (customElements.get("upkeep-report") === undefined)
  customElements.define("upkeep-report", ReportSheet);
