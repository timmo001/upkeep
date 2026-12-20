/**
 * The Review sheet, `<upkeep-review>`: one held item opened to look at what
 * approving it would do, at `?sheet=review&held=<id>`. It opens from the same
 * side as Decisions on a desktop and from the bottom on a phone, as the
 * shell's `gw-sheet` does for every sheet.
 *
 * For a wiki change (a batch of proposals) it shows who proposed what: the
 * coordinator, how many changes and to which pages, then a panel for each
 * proposal, grouped by page, with `why` and `by` and a diff of the page's
 * section as it reads now against how it would read with the proposal. The
 * small ones start open (the first few), and a panel draws only when it opens,
 * so a batch of ninety stays quick. Each proposal can be rejected on its own;
 * Approve all and Reject all, kept at the foot, answer the held item. Once the
 * last proposal is rejected the sheet closes with one toast.
 *
 * Any other held item shows what it has: its title, the whole summary as
 * Markdown and its choices, and says plainly when there's no change to show
 * yet. `filesOf` is where a code or skill review's per-file diffs will be
 * drawn from, once the server keeps them.
 *
 * Keys: Esc closes, j and k move between proposals, and the focus starts on
 * the first one.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { Held } from "@upkeep/api/held/Schema";
import type { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import type { Page, Proposal } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import { DateTime, Effect } from "effect";
import { css, html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { HeldAnswers, type AnswerHost } from "../decisions/answers.ts";
import { announce } from "../decisions/toast.ts";
import { ageText, categoryOf, kindLabel } from "../decisions/view.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import { Sheet, sheetStyles, type Services } from "../search/sheet.ts";
import { changeOf, unified } from "./diff.ts";

/** A file's patch in a code or skill review. */
export interface FileChange {
  readonly path: string;
  readonly patch: string;
}

/**
 * The per-file diffs of a code or skill review. The server doesn't keep a
 * review's patch yet (it comes in the server release), so there are none to
 * draw; this is where they'll come from once `Held` carries them.
 */
export const filesOf = (_item: Held): ReadonlyArray<FileChange> => [];

type Loaded =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly proposals: ReadonlyArray<Proposal> }
  | { readonly kind: "failed" };

type Read =
  | { readonly kind: "loading" }
  | { readonly kind: "found"; readonly page: Page }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

const reading: Read = { kind: "loading" };

/** How many small proposals start open, so a long batch opens quickly. */
const openAtMost = 5;

/** A proposal this short is small enough to start open. */
const smallLines = 10;

/** Fields and controls that own their keys: j and k leave them alone. */
const owns =
  "input, textarea, select, gw-input, gw-menu-button, gw-segmented, gw-code, [contenteditable]";

/** What the item is called on its line: a skill change says so, whatever kind it was held as. */
const labelOf = (item: Held) =>
  categoryOf(item) === "skill" ? "Skill change" : kindLabel[item.kind];

type Groups = ReadonlyArray<readonly [WikiPath, ReadonlyArray<Proposal>]>;

/** The proposals by page, in the order each page first comes up. */
const groupsOf = (proposals: ReadonlyArray<Proposal>): Groups => {
  const groups = new Map<WikiPath, Array<Proposal>>();

  for (const proposal of proposals) {
    const group = groups.get(proposal.path);

    if (group === undefined) groups.set(proposal.path, [proposal]);
    else group.push(proposal);
  }

  return [...groups.entries()];
};

const dangerous = /^(reject|drop|deny|decline)/;

const steps = new Map([
  ["j", 1],
  ["k", -1],
]);

export class Review extends Sheet implements AnswerHost {
  static override readonly properties = {
    needing: { state: true },
    loaded: { state: true },
    pages: { state: true },
    rejected: { state: true },
    rejecting: { state: true },
    names: { state: true },
    done: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        display: flex;
        flex: 1 0 auto;
        flex-direction: column;
        margin: calc(var(--gw-space-4) * -1);
        padding: 0;
      }

      .top {
        display: grid;
        gap: var(--gw-space-2);
        padding: var(--gw-space-4) var(--gw-space-4) var(--gw-space-2);
      }

      .who {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .pages {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
      }

      .list {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-2) var(--gw-space-4) var(--gw-space-4);
      }

      .group {
        display: grid;
        gap: var(--gw-space-2);
      }

      .group h4 {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        overflow-wrap: anywhere;
      }

      .item {
        scroll-margin-block: var(--gw-space-4) 5rem;
      }

      gw-expansion::part(description) {
        display: -webkit-box;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }

      /* Open, the panel says why in full below */
      gw-expansion[open]::part(description) {
        display: none;
      }

      .detail {
        display: grid;
        gap: var(--gw-space-3);
        min-width: 0;
      }

      .detail dl {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: var(--gw-space-1) var(--gw-space-3);
        margin: 0;
      }

      .detail dt {
        color: var(--gw-color-text-secondary);
      }

      .detail dd {
        margin: 0;
        overflow-wrap: anywhere;
      }

      gw-code {
        --gw-code-max-height: 24rem;
      }

      .body {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
      }

      .recommended {
        color: var(--gw-color-text-secondary);
      }

      /* Holds its place at the foot while the list scrolls, down to the sheet's own padding so nothing shows below it */
      footer {
        position: sticky;
        inset-block-end: calc(var(--gw-space-4) * -1);
        z-index: 1;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
        margin-block-start: auto;
        padding: var(--gw-space-3) var(--gw-space-4);
        background: var(--gw-color-surface-default);
        border-block-start: 1px solid var(--gw-color-border-quiet);
      }

      footer .apart {
        margin-inline-start: auto;
      }

      gw-alert,
      gw-empty-state {
        margin: var(--gw-space-4);
      }

      .body gw-alert {
        margin: 0;
      }

      gw-skeleton-lines {
        margin: var(--gw-space-4);
      }
    `,
  ];

  declare private needing: OpenHeld;
  declare private loaded: Loaded;
  declare private pages: ReadonlyMap<WikiPath, Read>;
  declare private rejected: ReadonlySet<string>;
  declare private rejecting: ReadonlySet<string>;
  declare private names: ReadonlyMap<CoordinatorId, string>;
  declare private done: boolean;

  private readonly answers = new HeldAnswers(this);
  /** The item last shown, kept while it's being answered though the feed has dropped it. */
  private last: Held | undefined;
  /** The item the proposals were read for. */
  private loadedFor: string | undefined;
  /** The proposals that start open: the first few small ones, decided once as they load. */
  private openAtStart: ReadonlySet<string> = new Set();
  private readonly draws = new Map<string, (target: HTMLElement) => void>();
  private readonly targets = new Map<string, HTMLElement>();
  private readonly diffs = new Map<
    string,
    { readonly page: Read; readonly value: ReturnType<typeof unified> }
  >();
  private sheet: GwSheet | null = null;
  private placing = true;
  private opening = false;

  constructor() {
    super();
    this.needing = { items: [], connection: "unpaired" };
    this.loaded = { kind: "loading" };
    this.pages = new Map();
    this.rejected = new Set();
    this.rejecting = new Set();
    this.names = new Map();
    this.done = false;

    this.addEventListener("keydown", this.onKey);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  protected override opened(remote: Remote) {
    this.loadedFor = undefined;
    this.draws.clear();
    this.calls.run(
      remote,
      Effect.flatMap(Coordinators.Service, (coordinators) =>
        coordinators.list(),
      ).pipe(
        Effect.tap((list) =>
          Effect.sync(() => {
            this.names = new Map(list.map((each) => [each.id, each.name]));
          }),
        ),
        Effect.ignore,
      ),
    );
  }

  override connectedCallback() {
    super.connectedCallback();
    const sheet = this.closest("gw-sheet");

    this.sheet = sheet instanceof GwSheet ? sheet : null;
    this.opening = this.sheet !== null && !this.sheet.open;
    this.sheet?.addEventListener("keydown", this.onSheetKey);
    this.sheet?.addEventListener("focusin", this.onSheetFocus);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.sheet?.removeEventListener("keydown", this.onSheetKey);
    this.sheet?.removeEventListener("focusin", this.onSheetFocus);

    // The address names the item only while its sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "review") {
      url.searchParams.delete("held");
      history.replaceState(null, "", url);
    }
  }

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  /** Answering the item closes the sheet, once its toast has said what came of it. */
  async depart(_id: string, remove: () => void | Promise<void>) {
    await remove();
    this.finish();
  }

  private finish() {
    this.done = true;
    this.open.value?.close();
  }

  /** The item he asked for: by the jump that opened the sheet, else the address, else the first open one a review is for. */
  private wanted() {
    const target = this.open.value?.target;

    return target?.area === "review"
      ? target.params.held
      : (new URL(location.href).searchParams.get("held") ?? undefined);
  }

  private item(): Held | undefined {
    const wanted = this.wanted();
    const items = this.needing.items;

    const found =
      wanted === undefined
        ? items.find(
            (each) => each.kind === "wiki-change" || each.kind === "review",
          )
        : items.find((each) => each.id === wanted);

    if (found !== undefined) {
      this.last = found;

      return found;
    }

    return this.last !== undefined && this.answers.busy.has(this.last.id)
      ? this.last
      : undefined;
  }

  private order() {
    return this.visible().flatMap(([, group]) =>
      group.map((proposal) => proposal.id),
    );
  }

  private visible(): Groups {
    return this.loaded.kind === "ready"
      ? groupsOf(
          this.loaded.proposals.filter(
            (proposal) => !this.rejected.has(proposal.id),
          ),
        )
      : [];
  }

  private proposalRow(id: string) {
    return this.renderRoot.querySelector(`li[data-proposal="${id}"]`);
  }

  private focusProposal(id: string) {
    void this.updateComplete.then(() => {
      const row = this.proposalRow(id);

      const summary = row
        ?.querySelector("gw-expansion")
        ?.shadowRoot?.querySelector("summary");

      if (summary instanceof HTMLElement) {
        summary.focus();
        row?.scrollIntoView({ block: "nearest" });
      }
    });
  }

  /** Reads the batch's proposals the first time the item is shown. */
  private sync(item: Held | undefined) {
    const remote = this.remote.value;

    if (
      item === undefined ||
      remote === undefined ||
      item.kind !== "wiki-change" ||
      this.loadedFor === item.id
    )
      return;

    this.loadedFor = item.id;
    this.rejected = new Set();
    this.loaded = { kind: "loading" };

    this.calls.run(
      remote,
      Effect.flatMap(Wiki.Service, (wiki) => wiki.proposals()).pipe(
        Effect.match({
          onSuccess: (all) => {
            const proposals = all.filter(
              (proposal) =>
                proposal.held === item.id && proposal.state === "held",
            );

            this.openAtStart = new Set(
              proposals
                .filter(
                  (proposal) => proposal.text.split("\n").length <= smallLines,
                )
                .slice(0, openAtMost)
                .map((proposal) => proposal.id),
            );
            this.loaded = { kind: "ready", proposals };
          },
          onFailure: () => {
            this.loaded = { kind: "failed" };
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.loaded = { kind: "failed" };
          }),
        ),
      ),
    );
  }

  /** Reads a page the first time one of its proposals draws. */
  private ensurePage(path: WikiPath) {
    const remote = this.remote.value;

    if (this.pages.has(path) || remote === undefined) return;

    const set = (read: Read) => {
      this.pages = new Map(this.pages).set(path, read);

      for (const proposal of this.loaded.kind === "ready"
        ? this.loaded.proposals
        : [])
        if (proposal.path === path) this.paint(proposal);
    };

    set(reading);
    this.calls.run(
      remote,
      Effect.flatMap(Wiki.Service, (wiki) => wiki.page({ path })).pipe(
        Effect.match({
          onSuccess: (page): Read => ({ kind: "found", page }),
          onFailure: (): Read => ({ kind: "missing" }),
        }),
        Effect.catchCause(() => Effect.succeed<Read>({ kind: "failed" })),
        Effect.tap((read) => Effect.sync(() => set(read))),
      ),
    );
  }

  /** The section as it reads now against how it would read with the proposal, worked out once per page read. */
  private diffOf(proposal: Proposal, read: Read) {
    const known = this.diffs.get(proposal.id);

    if (known !== undefined && known.page === read) return known.value;

    const value = unified(
      proposal.path,
      changeOf(
        read.kind === "found" ? read.page.markdown : undefined,
        proposal.heading,
        proposal.text,
      ),
    );

    this.diffs.set(proposal.id, { page: read, value });

    return value;
  }

  /** What the page's read says, when it isn't the page itself. */
  private note(read: Read) {
    switch (read.kind) {
      case "missing":
        return html`<gw-alert tone="info"
          >This page isn't in the wiki yet, so the whole proposal is
          new.</gw-alert
        >`;
      case "failed":
        return html`<gw-alert tone="warning"
          >The server didn't answer for this page, so only the new text
          shows.</gw-alert
        >`;
      case "loading":
      case "found":
        return nothing;
    }
  }

  /** The diff, or what stands in for it while the page is read and when there's nothing to change. */
  private change(proposal: Proposal, read: Read) {
    if (read.kind === "loading")
      return html`<gw-skeleton-lines
        lines="4"
        aria-busy="true"
        aria-label="Reading the page"
      ></gw-skeleton-lines>`;

    const { patch } = this.diffOf(proposal, read);

    if (patch === "")
      return html`<p class="recommended" data-unchanged>
        The page already says this: approving it changes nothing.
      </p>`;

    return html`<gw-code
      diff
      wrap
      storage-key="upkeep.review.wrap"
      label=${`The change to ${proposal.heading ?? proposal.path}`}
      .content=${patch}
    ></gw-code>`;
  }

  private detail(proposal: Proposal) {
    const read = this.pages.get(proposal.path) ?? reading;

    const counts =
      read.kind === "loading" ? undefined : this.diffOf(proposal, read);

    return html`<div class="detail" data-detail=${proposal.id}>
      <dl>
        <dt>Why</dt>
        <dd>${proposal.why}</dd>
        <dt>By</dt>
        <dd>
          ${this.nameOf(proposal.by.coordinator)} · ${proposal.kind}
          ${
            counts === undefined
              ? nothing
              : html`·
                  <span data-counts>+${counts.added} −${counts.removed}</span>`
          }
        </dd>
      </dl>
      ${this.note(read)} ${this.change(proposal, read)}
    </div>`;
  }

  private paint(proposal: Proposal) {
    const target = this.targets.get(proposal.id);

    if (target !== undefined && target.isConnected)
      render(this.detail(proposal), target);
  }

  /** One draw function per proposal, so a redraw of the list never makes a panel draw again. */
  private drawFor(proposal: Proposal) {
    const known = this.draws.get(proposal.id);

    if (known !== undefined) return known;

    const draw = (target: HTMLElement) => {
      this.targets.set(proposal.id, target);
      void import("@timmo001/groundwork-ui/define/gw-code.ts");
      this.paint(proposal);
      this.ensurePage(proposal.path);
    };

    this.draws.set(proposal.id, draw);

    return draw;
  }

  private nameOf(id: CoordinatorId) {
    return this.names.get(id) ?? id;
  }

  private reject(proposal: Proposal) {
    if (this.rejecting.has(proposal.id)) return;

    const order = this.order();
    const at = order.indexOf(proposal.id);
    const next = order[at + 1] ?? order[at - 1];

    const held =
      this.proposalRow(proposal.id)?.matches(":focus-within") === true;

    const flag = (on: boolean) => {
      const set = new Set(this.rejecting);

      if (on) set.add(proposal.id);
      else set.delete(proposal.id);

      this.rejecting = set;
    };

    const gone = () => {
      this.rejected = new Set(this.rejected).add(proposal.id);

      if (this.order().length === 0) {
        announce(
          `Rejected: ${this.last?.title ?? "every change in this batch"}`,
          "success",
        );
        this.finish();
      } else if (held && next !== undefined) this.focusProposal(next);
    };

    flag(true);
    this.run(
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.reject({ proposal: proposal.id }),
      ).pipe(
        Effect.match({ onSuccess: gone, onFailure: gone }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            announce(
              "The server didn't answer. Try rejecting it again.",
              "danger",
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => flag(false))),
      ),
    );
  }

  /** Puts the focus on the first proposal (or the item's main answer), once the sheet has opened; a person who has already put it in the sheet keeps it. */
  private place() {
    if (!this.placing) return;

    if (this.matches(":focus-within")) {
      this.placing = false;

      return;
    }

    const first = this.order()[0];

    // The proposals are still being read: the first of them is where the focus goes
    if (
      first === undefined &&
      this.item()?.kind === "wiki-change" &&
      this.loaded.kind === "loading"
    )
      return;

    const target =
      first === undefined
        ? this.renderRoot.querySelector("footer gw-button")
        : this.proposalRow(first)
            ?.querySelector("gw-expansion")
            ?.shadowRoot?.querySelector("summary");

    if (!(target instanceof HTMLElement)) return;

    target.focus({ preventScroll: true });
    this.placing = !this.matches(":focus-within");
  }

  /** gw-sheet puts the focus on its close button as it opens, so that is when the proposals take it. */
  private readonly onSheetFocus = (event: FocusEvent) => {
    if (
      !event
        .composedPath()
        .some((target) => target instanceof Element && target.matches(".close"))
    )
      return;

    this.opening = false;
    this.place();
  };

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing)
      return;

    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    if (path.some((target) => target.matches(owns))) return;

    const step = steps.get(event.key);

    if (step === undefined) return;

    const order = this.order();

    const row = path.find(
      (target) =>
        target instanceof HTMLElement &&
        target.dataset["proposal"] !== undefined,
    );

    const id = row instanceof HTMLElement ? row.dataset["proposal"] : undefined;
    const at = id === undefined ? -1 : order.indexOf(id);

    const next =
      order[at === -1 ? (step === 1 ? 0 : order.length - 1) : at + step];

    event.preventDefault();

    if (next !== undefined) this.focusProposal(next);
  };

  /** Keys from the sheet's own header (its close button), which are outside this element. */
  private readonly onSheetKey = (event: KeyboardEvent) => {
    if (!event.composedPath().includes(this)) this.onKey(event);
  };

  override willUpdate() {
    const item = this.item();
    const target = this.open.value?.target;

    // A jump carries the item; the address keeps it for a reload
    if (target?.area === "review" && item !== undefined) {
      const url = new URL(location.href);

      if (url.searchParams.get("held") !== item.id) {
        url.searchParams.set("held", item.id);
        history.replaceState(null, "", url);
      }
    }

    this.sync(item);
  }

  override updated() {
    if (this.opening) return;

    this.place();
  }

  private footer(item: Held) {
    const busy = this.answers.busy.has(item.id);

    const buttons = item.choices.map((choice) => {
      const recommended = item.recommendation === choice.id;
      const danger = dangerous.test(choice.id);

      return html`<gw-button
        class=${danger ? "apart" : ""}
        appearance=${recommended ? "accent" : danger ? "outlined" : "filled"}
        variant=${recommended ? "brand" : danger ? "danger" : "neutral"}
        data-answer=${choice.id}
        ?loading=${busy}
        @click=${() => this.answers.answer(item, { choice: choice.id })}
        >${choice.label}</gw-button
      >`;
    });

    return html`<footer data-footer>
      ${
        item.choices.length > 0
          ? buttons
          : html`<gw-button
              appearance="outlined"
              variant="neutral"
              data-answer-text
              data-dismiss
              ?loading=${busy}
              @click=${() => this.answers.answer(item, { text: "Dismissed" })}
              >Dismiss</gw-button
            >`
      }
    </footer>`;
  }

  private header(item: Held, groups: Groups) {
    const count = groups.reduce((sum, [, group]) => sum + group.length, 0);
    const shown = groups.slice(0, 6);

    return html`<div class="top" data-top>
      <span class="who"
        >${this.nameOf(item.coordinator)} · ${labelOf(item)} ·
        ${ageText(Date.now(), DateTime.toEpochMillis(item.createdAt))}</span
      >
      <h3 data-title>
        ${count} ${count === 1 ? "change" : "changes"} to ${groups.length}
        ${groups.length === 1 ? "page" : "pages"}
      </h3>
      <div class="pages" data-pages>
        ${shown.map(([path]) => html`<gw-chip size="small">${path}</gw-chip>`)}
        ${
          groups.length > shown.length
            ? html`<gw-chip size="small" tone="neutral"
                >+${groups.length - shown.length} more</gw-chip
              >`
            : nothing
        }
      </div>
    </div>`;
  }

  private proposals(item: Held) {
    switch (this.loaded.kind) {
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Reading the proposals"
        ></gw-skeleton-lines>`;
      case "failed":
        return html`<gw-alert tone="danger" urgent data-problem
          >The server didn't answer for this batch's proposals.</gw-alert
        >`;
      case "ready": {
        const groups = this.visible();

        if (groups.length === 0)
          return html`<gw-empty-state heading="Nothing left to review"
            >${item.title} has no proposals waiting.</gw-empty-state
          >`;

        return html`${this.header(item, groups)}
          <div class="list" data-proposals>
            ${repeat(
              groups,
              ([path]) => path,
              ([path, group]) =>
                html`<section class="group" data-page=${path}>
                  <h4>${path}</h4>
                  <ul class="stack">
                    ${repeat(
                      group,
                      (proposal) => proposal.id,
                      (proposal) =>
                        html`<li class="item" data-proposal=${proposal.id}>
                          <gw-expansion
                            heading=${proposal.heading ?? "The page's body"}
                            description=${proposal.why}
                            ?open=${this.openAtStart.has(proposal.id)}
                            .draw=${this.drawFor(proposal)}
                            @toggle=${(event: Event) => event.stopPropagation()}
                          >
                            <gw-button
                              slot="actions"
                              size="small"
                              appearance="outlined"
                              variant="danger"
                              data-reject=${proposal.id}
                              ?loading=${this.rejecting.has(proposal.id)}
                              @click=${() => this.reject(proposal)}
                              >Reject</gw-button
                            >
                          </gw-expansion>
                        </li>`,
                    )}
                  </ul>
                </section>`,
            )}
          </div>`;
      }
    }
  }

  /** Where a code or skill review's files go, or why there are none to show yet. */
  private changes(item: Held) {
    const files = filesOf(item);

    if (files.length > 0) return this.fileList(files);

    if (item.kind === "review" || categoryOf(item) === "skill")
      return html`<gw-alert tone="info" data-no-change
        >Upkeep didn't keep this change's diff; Approve doesn't land it
        yet.</gw-alert
      >`;

    return nothing;
  }

  /** What any other held item has: its title, the whole summary and what it would do. */
  private plain(item: Held) {
    const recommended =
      item.choices.find((choice) => choice.id === item.recommendation)?.label ??
      item.recommendation;

    return html`<div class="body" data-plain>
      <span class="who"
        >${this.nameOf(item.coordinator)} · ${labelOf(item)} ·
        ${ageText(Date.now(), DateTime.toEpochMillis(item.createdAt))}</span
      >
      <h3 data-title>${item.title}</h3>
      <gw-markdown .content=${item.summary}></gw-markdown>
      ${
        recommended === undefined
          ? nothing
          : html`<p class="recommended" data-recommendation>
              Recommended: ${recommended}
            </p>`
      }
      ${this.changes(item)}
    </div>`;
  }

  /** The per-file diffs of a code or skill review, one panel each, drawn when it opens. */
  private fileList(files: ReadonlyArray<FileChange>) {
    return html`<div class="list" data-files>
      ${files.map(
        (file) =>
          html`<gw-expansion
            heading=${file.path}
            .draw=${(target: HTMLElement) => {
              void import("@timmo001/groundwork-ui/define/gw-code.ts");
              render(
                html`<gw-code
                  diff
                  wrap
                  storage-key="upkeep.review.wrap"
                  label=${`The change to ${file.path}`}
                  .content=${file.patch}
                ></gw-code>`,
                target,
              );
            }}
          ></gw-expansion>`,
      )}
    </div>`;
  }

  override render() {
    if (this.done) return nothing;

    const item = this.item();

    if (item === undefined)
      return this.needing.connection === "connected"
        ? html`<gw-empty-state heading="Nothing waiting here" data-gone
            >This item has been answered, or it's gone. Decisions lists what is
            waiting.</gw-empty-state
          >`
        : html`<gw-skeleton-lines
            lines="6"
            aria-busy="true"
            aria-label="Loading the item"
          ></gw-skeleton-lines>`;

    return html`${item.kind === "wiki-change" ? this.proposals(item) : this.plain(item)}
    ${this.footer(item)}`;
  }
}

if (customElements.get("upkeep-review") === undefined)
  customElements.define("upkeep-review", Review);
