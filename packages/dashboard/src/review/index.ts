/**
 * The Review sheet, `<upkeep-review>`: one held item opened to look at what
 * approving it would do, at `?sheet=review&held=<id>`. It is a wide sheet
 * (about three quarters of the window up to a cap) still over the page, from
 * the side on a desktop and from the bottom on a phone, as the shell's `gw-sheet` does for every sheet.
 *
 * What is to be looked at is a list on the left and the one picked on the
 * right (`gw-split-layout`, with `Picked` keeping the pick in the address as
 * `change`), and what answers the item, its Approve and the rest, is at the
 * top with what the item is, never under a long list. A narrow screen shows
 * the list, and the one picked as a page of its own with a chevron back to
 * it; the summary then leads the list.
 *
 * For a wiki change (a batch of proposals) the list is who proposed what: the
 * proposals grouped by page, a row for each with what it says in a line, and
 * the one picked is its why, who by and a diff of the page as it reads now
 * against the page as Approve leaves it, with its own Approve and Reject (an
 * approved one is queued to land on the next filing, without answering the
 * item). Proposals land one after another and each replaces its entry, so
 * ones that replace the same entry overwrite each other: they're grouped
 * under a plain warning with a row for what Approve all would write, and
 * Approve all stays off while any such group is in the batch (Reject still
 * works, on each change or on all). A lone proposal (a batch of one, or one
 * left after rejecting the rest) names its page once and has no Reject of its
 * own, as Reject all is at the top. A diff draws only for the one picked, so
 * a batch of ninety stays quick. Once the last proposal is decided the sheet
 * closes with one toast.
 *
 * A code or skill review shows the change the server keeps for it
 * (`held.detail`): its files are the list, and the page beside it is the facts,
 * the builder's summary and the reviewer's notes above the diff of every file,
 * each in a fold of its own (`<upkeep-diff>`, which draws a file once it's
 * open), where pressing a file in the list opens its fold and scrolls to it.
 * Its answers
 * are the item's own; the ones that take a note (Request changes, Send back)
 * open a field for it first. Any other held item has no list to look at, so
 * it is the one column it reads best as: its title, the whole summary as
 * Markdown and its choices.
 *
 * Keys: Esc closes the page on a narrow screen, then the sheet, j and k (and
 * the arrows) move between the rows, Enter picks one, and the focus starts on
 * the first proposal, or on a review's heading: never on an answer, so Enter
 * on opening can't push, drop or send anything.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-action-button.ts";
import { GwActionButton } from "@timmo001/groundwork-ui/gw-action-button.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { Choice, Held, ReviewDetail } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { Page, Proposal } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import { DateTime, Effect } from "effect";
import { css, html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { repeat } from "lit/directives/repeat.js";
import { HeldAnswers, type AnswerHost } from "../decisions/answers.ts";
import { ageText, categoryOf, isPull, kindLabel } from "../decisions/view.ts";
import { phCaretLeft, phCheck, phX } from "../icons.ts";
import { moreButton, type RowAction, RowMenu } from "../row-menu.ts";
import "../diff/index.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import { movingContext } from "../shell/moves.ts";
import { storedToken, tokenKey } from "../shell/token.ts";
import { Picked, within } from "../shell/picked.ts";
import type { Remote } from "../shell/remote.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { splitLayoutStyles } from "../shell/split-pages.ts";
import "../pull/index.ts";
import { memoised } from "../live/support.ts";
import { namesOf } from "../sessions/moves.ts";
import { Sheet, sheetStyles, type Services } from "../search/sheet.ts";
import {
  changeDiff,
  changeSummary,
  fileCounts,
  filesHeading,
  filesOfChange,
} from "./code.ts";
import { followLink } from "../decisions/links.ts";
import { followGithubLink } from "../shell/github-link.ts";
import { apply, chainOf, land, unified, wholePage } from "./diff.ts";
import { type Noted, type NoteOption } from "./note.ts";
import "./note.ts";
import { clustersOf, pagesOf, summaryOf, type Cluster } from "./proposals.ts";

/** A review's change as the server keeps it, while it's read. */
type Code =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly detail: ReviewDetail }
  | { readonly kind: "none" }
  | { readonly kind: "failed" };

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

const noMachines: ReadonlyArray<Machine> = [];

/** Fields and controls that own their keys: j and k leave them alone. */
const owns =
  "input, textarea, select, gw-input, gw-menu-button, gw-segmented, [contenteditable]";

/** What the item is called on its line: a skill change says so, whatever kind it was held as. */
const labelOf = (item: Held) =>
  categoryOf(item) === "skill" ? "Skill change" : kindLabel[item.kind];

/** A page's proposals gathered by what they replace, in the order they land. */
type Layout = ReadonlyArray<
  readonly [WikiPath, ReadonlyArray<Cluster<Proposal>>]
>;

/** The page as each proposal finds it, landing one after another on what the last wrote. */
interface Chain {
  readonly read: Read;
  readonly key: string;
  readonly before: ReadonlyMap<string, string>;
}

const dangerous = /^(reject|drop|deny|decline)/;

/** The answers that send the change back with a note. */
const noted = /^(revise|send-back|rework)/;

/** What each way of requesting changes is called on its submit button. */
const submitLabels = {
  "revise-resume": "Resume the builder",
  "revise-fresh": "Start fresh",
} as const satisfies Record<string, string>;

const submitLabel = (id: string, fallback: string) =>
  Object.entries(submitLabels).find(([known]) => known === id)?.[1] ?? fallback;

/** The answers that act on the item rather than turn it down, by name. */
const actingLabels = (item: Held) =>
  item.choices
    .filter((choice) => !dangerous.test(choice.id))
    .map((choice) => choice.label)
    .join(" and ");

/** What the item's footer can do about a change whose diff isn't kept, said without naming a button it doesn't have. */
const noDiffOffer = (item: Held) => {
  if (item.choices.length === 0) return "Dismiss clears it.";

  return item.choices.some((choice) => choice.id === "approve")
    ? "Approve doesn't land it."
    : `${item.choices.map((choice) => choice.label).join(" and ")} answer it as it is.`;
};

const steps = new Map([
  ["j", 1],
  ["k", -1],
  ["ArrowDown", 1],
  ["ArrowUp", -1],
]);

/** What a row is called: its proposal's id, its file's path, or the entry its result is for. */
const rowName = (row: HTMLElement) =>
  row.dataset["proposal"] ?? row.dataset["file"] ?? row.dataset["result"];

export class Review extends Sheet implements AnswerHost {
  static override readonly properties = {
    needing: { state: true },
    loaded: { state: true },
    code: { state: true },
    pages: { state: true },
    rejected: { state: true },
    queued: { state: true },
    names: { state: true },
    done: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-height: 0;
        padding: 0;
      }

      /* A bottom sheet has no height of its own to fill: the lists scroll in what it allows */
      :host([data-bottom]) {
        flex: none;
        block-size: var(
          --gw-sheet-body-height,
          calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
        );
      }

      /* What the item is, and what answers it: at the top, never under a long list */
      .top {
        display: flex;
        flex: none;
        flex-wrap: wrap;
        gap: var(--gw-space-2) var(--gw-space-4);
        align-items: flex-start;
        justify-content: space-between;
        padding: var(--gw-space-3) var(--gw-space-4);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .heading {
        display: grid;
        flex: 1 1 18rem;
        gap: var(--gw-space-1);
        min-width: 0;
      }

      .heading h3 {
        margin: 0;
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

      ${splitLayoutStyles}

      .rows {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        align-content: start;
        block-size: 100%;
        overflow: hidden auto;
        overscroll-behavior: contain;
        padding: var(--gw-space-2) 0 var(--gw-space-4);
      }

      .group {
        display: grid;
        gap: var(--gw-space-1);
      }

      .group h4 {
        margin: 0;
        padding: 0 var(--gw-space-3);
        color: var(--gw-color-text-secondary);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        overflow-wrap: anywhere;
      }

      ul {
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .row {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
        align-items: center;
        justify-content: space-between;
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

      .row .name {
        flex: 1 1 10rem;
        min-width: 0;
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      /* A file's path reads as the path it is */
      .row[data-file] .name {
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
      }

      .row .sub {
        flex: 1 0 100%;
        overflow: hidden;
        font-size: var(--gw-font-size-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* A change's ⋮ sits in its row's top corner, so the lines keep their width */
      .row[data-proposal]:has([data-menu-trigger]) {
        position: relative;
        padding-inline-end: calc(var(--gw-space-3) + 2.5rem);
      }

      .row > [data-menu-trigger] {
        position: absolute;
        inset-block-start: var(--gw-space-1);
        inset-inline-end: var(--gw-space-2);
      }

      @media (hover: hover) and (not (any-pointer: coarse)) {
        .row:not(:hover, :focus-within, [aria-current="true"], [data-menu-open])
          > [data-menu-trigger] {
          opacity: 0;
        }
      }

      .row[data-menu-open]:not([aria-current="true"]) {
        background: var(--gw-color-fill-neutral-hovered);
      }

      /* The menu stops a hold selecting its rows; what's only read stays selectable */
      .group h4,
      .clash > gw-alert {
        -webkit-user-select: text;
        user-select: text;
      }

      .back {
        justify-self: start;
      }

      .page {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        align-content: start;
        padding-block: var(--gw-space-3);
      }

      /* On a narrow screen the summary opens the list, so it takes the inset a detail has */
      .rows > .summary {
        padding-inline: var(--gw-space-3);
      }

      .files-heading {
        margin: 0;
        padding: var(--gw-space-2) var(--gw-space-3) 0;
      }

      .detail {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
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

      .detail h4 {
        margin: 0;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: baseline;
      }

      .body {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
      }

      .recommended {
        color: var(--gw-color-text-secondary);
      }

      /* A code review's facts, commits and files */
      gw-facts {
        --gw-facts-label-width: 7rem;
      }

      /* A place in the facts reads as the text it is, flush with the other values */
      gw-facts gw-button[data-open] {
        margin-inline-start: calc(-1 * var(--gw-space-4));
        margin-block: calc(-1 * var(--gw-space-2));
      }

      /* The heading only receives the focus on opening, as somewhere to start from; it isn't a control. Nor is the review, which holds it once the item has gone */
      h3[data-title]:focus,
      :host(:focus) {
        outline: none;
      }

      code {
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
        overflow-wrap: anywhere;
      }

      .commits {
        display: grid;
        gap: var(--gw-space-1);
      }

      .commit-link {
        color: var(--gw-color-link);
      }

      .commit-link:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-width);
      }

      .muted {
        color: var(--gw-color-text-secondary);
      }

      /* The error keeps its lines: a command's output, or the commits the change has now */
      .error-text {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      footer {
        display: flex;
        flex: 0 1 auto;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        justify-content: flex-end;
      }

      footer .apart {
        margin-inline-start: var(--gw-space-2);
      }

      footer .reason {
        flex: 1 0 100%;
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
        text-align: end;
      }

      footer .reason[data-failed] {
        color: var(--gw-color-danger);
      }

      /* A long error wraps under its button instead of widening it */
      .actions gw-action-button::part(error) {
        max-width: 14rem;
      }

      .clash {
        display: grid;
        gap: var(--gw-space-2);
        min-width: 0;
        padding: var(--gw-space-2) 0 0;
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .clash > gw-alert,
      .clash > gw-button {
        margin: 0 var(--gw-space-3);
      }

      .clash > gw-button {
        justify-self: start;
      }

      .clash > gw-button[aria-current="true"] {
        outline: var(--gw-focus-width) solid var(--gw-color-border-accent);
      }

      gw-alert,
      gw-empty-state {
        margin: var(--gw-space-4);
      }

      .detail gw-alert,
      .clash gw-alert,
      .page gw-alert,
      .body gw-alert {
        margin: 0;
      }

      .clash > gw-alert {
        margin: 0 var(--gw-space-3);
      }

      .body {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
      }

      .recommended {
        color: var(--gw-color-text-secondary);
        margin: 0;
      }

      gw-skeleton-lines {
        margin: var(--gw-space-4);
      }
    `,
  ];

  declare private needing: OpenHeld;
  declare private loaded: Loaded;
  declare private code: Code;
  declare private pages: ReadonlyMap<WikiPath, Read>;
  declare private rejected: ReadonlySet<string>;
  /** The proposals approved on their own, queued to land on the next filing. */
  declare private queued: ReadonlySet<string>;
  /** The approvals and rejections in flight, so a button drawn again waits on the same one. */
  private readonly deciding = new Map<string, Promise<void>>();
  declare private names: ReadonlyMap<CoordinatorId, string>;
  declare private done: boolean;

  private readonly answers = new HeldAnswers(this);

  get holdsText() {
    return (
      this.answers.holdsText ||
      this.renderRoot.querySelector("upkeep-pull")?.unsent === true
    );
  }
  /** The item last shown, kept while it's being answered though the feed has dropped it. */
  private last: Held | undefined;
  /** The item the proposals were read for. */
  private loadedFor: string | undefined;
  /** The item the change was read for. */
  private codeFor: string | undefined;
  /** The rows as the last update drew them, for finding the one next to a row that has gone. */
  private lastOrder: ReadonlyArray<string> = [];
  /** The row the keys last reached, which a Tab into the list lands on. */
  private reached: string | undefined;
  /** The file the diff was last taken to, so one picked by the address is taken there once the diff is drawn. */
  private revealed: string | undefined;
  private readonly chains = new Map<WikiPath, Chain>();
  private readonly diffs = new Map<
    string,
    { readonly chain: Chain; readonly value: ReturnType<typeof unified> }
  >();
  private sheet: GwSheet | null = null;
  private placing = true;
  /** The pull request whose card was shown last. */
  private pulled: string | undefined;
  private opening = false;
  private hadFocus = false;

  private readonly picked = new Picked(this, {
    param: "change",
    sheet: "review",
    mark: "upkeepReviewFromList",
    widthKey: "upkeep.review.list.width",
    // A row answered elsewhere leaves the first of what's left to come back to
    row: (id) =>
      this.proposalRow(id) ?? this.proposalRow(this.order()[0] ?? ""),
    enter: () => within(this, "[data-back]"),
  });

  constructor() {
    super();
    this.needing = { items: [], connection: "unpaired" };
    this.loaded = { kind: "loading" };
    this.code = { kind: "loading" };
    this.pages = new Map();
    this.rejected = new Set();
    this.queued = new Set();
    this.names = new Map();
    this.done = false;

    this.addEventListener("click", (event) =>
      followGithubLink(event, this.open.value),
    );
    this.addEventListener("keydown", this.onKey);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  /** The machines' names, one slot memoised on the machines list. */
  private readonly machineNames = memoised(namesOf);

  protected override opened(remote: Remote) {
    this.loadedFor = undefined;
    this.codeFor = undefined;
    this.revealed = undefined;
    this.chains.clear();
    this.diffs.clear();
    this.pages = new Map();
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
      history.replaceState(history.state, "", url);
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
            (each) =>
              each.kind === "wiki-change" ||
              each.kind === "review" ||
              isPull(each),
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

  /** What j and k move between: a wiki batch's proposals, or a review's files. */
  private order() {
    if (this.code.kind === "ready" && this.item()?.kind === "review")
      return filesOfChange(this.code.detail).map((file) => file.path);

    return this.layout().flatMap(([, clusters]) =>
      clusters.flatMap((cluster) => cluster.proposals.map(({ id }) => id)),
    );
  }

  /** The entries with several changes that replace each other, each with the id its result is picked by. */
  private results() {
    return this.layout().flatMap(([path, clusters]) =>
      clusters
        .filter((cluster) => cluster.proposals.length > 1)
        .map((cluster) => ({ id: `${path}|${cluster.key}`, path, cluster })),
    );
  }

  /** The proposals still to decide: those queued on their own are decided already, though they stay in the list. */
  private undecided() {
    return this.order().filter((id) => !this.queued.has(id));
  }

  /** The proposals still to decide, in the order they land. */
  private visible(): ReadonlyArray<Proposal> {
    return this.loaded.kind === "ready"
      ? this.loaded.proposals.filter(
          (proposal) => !this.rejected.has(proposal.id),
        )
      : [];
  }

  /** The proposals still to decide, by page and by what they replace. */
  private layout(): Layout {
    return pagesOf(this.visible()).map(
      ([path, group]) => [path, clustersOf(group)] as const,
    );
  }

  /** How many entries have several changes that replace each other. */
  private clashes(layout: Layout) {
    return layout.reduce(
      (sum, [, clusters]) =>
        sum + clusters.filter((cluster) => cluster.proposals.length > 1).length,
      0,
    );
  }

  /** The row of a proposal, a file or an entry's result, found by its name. */
  private proposalRow(id: string) {
    const found = Array.from(
      this.renderRoot.querySelectorAll(
        "[data-proposal], [data-file], [data-result]",
      ),
    ).find((row) => row instanceof HTMLElement && rowName(row) === id);

    return found instanceof HTMLElement ? found : undefined;
  }

  private focusProposal(id: string) {
    this.reached = id;
    void this.updateComplete.then(() => {
      const row = this.proposalRow(id);

      row?.focus();
      row?.scrollIntoView({ block: "nearest" });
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
    this.queued = new Set();
    this.loaded = { kind: "loading" };

    this.calls.run(
      remote,
      Effect.flatMap(Wiki.Service, (wiki) => wiki.proposals()).pipe(
        Effect.match({
          onSuccess: (all) => {
            // Those approved on their own stay in the batch, queued
            const proposals = all.filter(
              (proposal) =>
                proposal.held === item.id &&
                (proposal.state === "held" || proposal.state === "queued"),
            );

            this.queued = new Set(
              proposals
                .filter((proposal) => proposal.state === "queued")
                .map((proposal) => proposal.id),
            );

            this.loaded = { kind: "ready", proposals };

            // A whole page is labelled by whether it exists, which is read before it's opened
            for (const proposal of proposals)
              if (proposal.kind === "new-page") this.ensurePage(proposal.path);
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

  /** Reads a review's change the first time the item is shown, apart from the list so the list stays small. */
  private readChange(item: Held | undefined) {
    const remote = this.remote.value;

    if (
      item === undefined ||
      remote === undefined ||
      item.kind !== "review" ||
      this.codeFor === item.id
    )
      return;

    this.codeFor = item.id;
    this.revealed = undefined;
    this.code = { kind: "loading" };

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.detail({ held: item.id }),
      ).pipe(
        Effect.match({
          onSuccess: (detail): Code =>
            detail === null ? { kind: "none" } : { kind: "ready", detail },
          onFailure: (): Code => ({ kind: "failed" }),
        }),
        Effect.catchCause(() => Effect.succeed<Code>({ kind: "failed" })),
        Effect.tap((read) =>
          Effect.sync(() => {
            if (this.codeFor === item.id) this.code = read;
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

  /** A page's proposals still to decide, in the order they land. */
  private rowsOf(path: WikiPath) {
    return this.visible().filter((proposal) => proposal.path === path);
  }

  /** The page as each of its proposals finds it: today's, then each landing on what the last wrote. */
  private chainFor(path: WikiPath, read: Read): Chain {
    const rows = this.rowsOf(path);
    const key = rows.map(({ id }) => id).join(",");
    const known = this.chains.get(path);

    if (known !== undefined && known.read === read && known.key === key)
      return known;

    const { before } = chainOf(
      read.kind === "found" ? read.page.markdown : "",
      rows,
    );

    const chain: Chain = { read, key, before };

    this.chains.set(path, chain);

    return chain;
  }

  /** One proposal's change: the page as it finds it against the page it leaves, worked out once per chain. */
  private diffOf(proposal: Proposal, read: Read) {
    const chain = this.chainFor(proposal.path, read);
    const known = this.diffs.get(proposal.id);

    if (known !== undefined && known.chain === chain) return known.value;

    const before = chain.before.get(proposal.id) ?? "";

    const value = unified(
      proposal.path,
      wholePage(before, apply(before, proposal)),
    );

    this.diffs.set(proposal.id, { chain, value });

    return value;
  }

  /** What Approve all writes for an entry: the page as its first change finds it against the page after all of them land. */
  private resultOf(path: WikiPath, cluster: Cluster<Proposal>, read: Read) {
    const chain = this.chainFor(path, read);
    const id = `${path}|${cluster.key}`;
    const known = this.diffs.get(id);

    if (known !== undefined && known.chain === chain) return known.value;

    const before = chain.before.get(cluster.proposals[0]?.id ?? "") ?? "";

    const value = unified(
      path,
      wholePage(before, land(before, cluster.proposals)),
    );

    this.diffs.set(id, { chain, value });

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
  private patchView(
    value: { readonly patch: string } | undefined,
    unchanged: string,
  ) {
    if (value === undefined)
      return html`<gw-skeleton-lines
        lines="4"
        aria-busy="true"
        aria-label="Reading the page"
      ></gw-skeleton-lines>`;

    if (value.patch === "")
      return html`<p class="recommended" data-unchanged>${unchanged}</p>`;

    return html`<upkeep-diff copy .patch=${value.patch}></upkeep-diff>`;
  }

  private detail(proposal: Proposal) {
    const read = this.pages.get(proposal.path) ?? reading;

    const value =
      read.kind === "loading" ? undefined : this.diffOf(proposal, read);

    const only = this.visible().length === 1;
    const queued = this.queued.has(proposal.id);

    return html`<div class="detail" data-detail=${proposal.id}>
      <div class="actions">
        <h4>${this.headingOf(proposal)}</h4>
        ${
          queued
            ? html`<gw-chip
                size="small"
                tone="success"
                data-queued=${proposal.id}
                >Queued to land</gw-chip
              >`
            : only
              ? nothing
              : keyed(
                  proposal.id,
                  html`<gw-action-button
                      size="small"
                      appearance="outlined"
                      data-approve=${proposal.id}
                      .action=${() => this.approve(proposal)}
                      >Approve</gw-action-button
                    ><gw-action-button
                      size="small"
                      appearance="outlined"
                      variant="danger"
                      data-reject=${proposal.id}
                      .action=${() => this.reject(proposal)}
                      >Reject</gw-action-button
                    >`,
                )
        }
      </div>
      <dl>
        <dt>Why</dt>
        <dd>${proposal.why}</dd>
        <dt>By</dt>
        <dd>
          ${this.marked(proposal.by.coordinator)} · ${proposal.kind}
          ${
            value === undefined
              ? nothing
              : html`·
                  <span data-counts>+${value.added} −${value.removed}</span>`
          }
        </dd>
      </dl>
      ${this.note(read)}
      ${this.patchView(value, "The page already says this: approving it changes nothing.")}
    </div>`;
  }

  /** What Approve all leaves an entry reading as, when several changes replace it. */
  private resultDetail(path: WikiPath, cluster: Cluster<Proposal>) {
    const read = this.pages.get(path) ?? reading;

    const value =
      read.kind === "loading" ? undefined : this.resultOf(path, cluster, read);

    return html`<div
      class="detail"
      data-result-detail=${`${path}|${cluster.key}`}
    >
      ${this.note(read)}
      ${this.patchView(value, "The page already says this: approving them changes nothing.")}
    </div>`;
  }

  /** What a proposal is called on its panel: its entry, or for a whole page whether it's new or replaces one. */
  private headingOf(proposal: Proposal) {
    if (proposal.kind !== "new-page")
      return proposal.heading ?? "The page's body";

    const read = this.pages.get(proposal.path);

    if (read?.kind === "found") return "Replaces the whole page";

    return read?.kind === "missing" ? "New page" : "A whole page";
  }

  private marked(id: CoordinatorId) {
    return withMark(
      markFor(this.marks.value, id, this.nameOf(id)),
      this.nameOf(id),
    );
  }

  private nameOf(id: CoordinatorId) {
    return this.names.get(id) ?? id;
  }

  /** The change is rejected, by this sheet or elsewhere: it leaves the list, and the sheet closes with the last. */
  private rejectedNow(proposal: Proposal, focus: string | undefined) {
    this.rejected = new Set(this.rejected).add(proposal.id);

    if (this.undecided().length === 0) this.conclude();
    else if (focus !== undefined) this.moveTo(focus);
  }

  /** The change is queued to land: it stays in the list, decided, and the sheet closes with the last. */
  private queuedNow(proposal: Proposal, focus: string | undefined) {
    this.queued = new Set(this.queued).add(proposal.id);

    if (this.undecided().length === 0) this.conclude();
    else if (focus !== undefined) this.moveTo(focus);
  }

  /** A change was decided on its page: the next one is picked on a wide screen, and takes the focus. */
  private moveTo(id: string) {
    if (!this.picked.narrow) this.picked.select(id);

    this.focusProposal(id);
  }

  /** Whether the change is where the user is: picked, or its row has the focus. */
  private atProposal(id: string) {
    return (
      this.picked.selected === id ||
      this.proposalRow(id)?.matches(":focus-within") === true
    );
  }

  /** What the sheet's one closing toast says: how many changes were queued and how many rejected, when it was both. */
  private conclude() {
    const queued = this.queued.size;
    const rejected = this.rejected.size;
    const title = this.last?.title ?? "every change in this batch";

    toast(
      queued > 0 && rejected > 0
        ? `Queued to land: ${queued}, rejected: ${rejected}`
        : queued > 0
          ? `Queued to land: ${title}`
          : `Rejected: ${title}`,
      { tone: "success", key: "review" },
    );
    this.finish();
  }

  /** The menu of a change's row: what its page's own buttons do, when it has them. */
  private readonly rowMenu = new RowMenu((row) => {
    const proposal = this.visible().find(
      (each) => each.id === row.getAttribute("data-proposal"),
    );

    return proposal === undefined
      ? undefined
      : {
          name: this.headingOf(proposal),
          actions: this.menuActions(proposal),
        };
  });

  /** Approve and Reject for one change, while the batch holds others and it isn't queued yet. */
  private menuActions(proposal: Proposal): ReadonlyArray<RowAction> {
    if (this.visible().length === 1 || this.queued.has(proposal.id)) return [];

    return [
      {
        value: "approve",
        label: "Approve",
        icon: phCheck,
        run: () => this.fromMenu("approve", proposal),
      },
      {
        value: "reject",
        label: "Reject",
        icon: phX,
        danger: true,
        run: () => this.fromMenu("reject", proposal),
      },
    ];
  }

  /** Presses the change's own button when it's in view, so why it didn't work shows under it; else a toast says it. */
  private fromMenu(verb: "approve" | "reject", proposal: Proposal) {
    const button = this.renderRoot.querySelector(
      `[data-${verb}="${proposal.id}"]`,
    );

    if (button instanceof GwActionButton && button.checkVisibility()) {
      void button.run();

      return;
    }

    void this[verb](proposal).catch((error: Error) =>
      toast(error.message, { tone: "danger", key: "review" }),
    );
  }

  private reject(proposal: Proposal) {
    const order = this.undecided();
    const at = order.indexOf(proposal.id);
    const next = order[at + 1] ?? order[at - 1];

    const held = this.atProposal(proposal.id);

    const gone = () => {
      this.rejectedNow(proposal, held && next !== undefined ? next : undefined);

      return undefined;
    };

    return this.decide(
      "reject",
      proposal,
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.reject({ proposal: proposal.id }),
      ).pipe(
        Effect.map(gone),
        // Already rejected, landed or deleted elsewhere: it's gone either way
        Effect.catchTag("ProposalNotFound", () => Effect.sync(gone)),
        Effect.catchCause(() =>
          Effect.succeed(
            "The server didn't answer, so the change isn't rejected. Try again.",
          ),
        ),
      ),
    );
  }

  /** Approves one change on its own: it's queued to land on the next filing, and the item closes once every change in it is decided. */
  private approve(proposal: Proposal) {
    const order = this.undecided();
    const at = order.indexOf(proposal.id);
    const next = order[at + 1] ?? order[at - 1];

    const held = this.atProposal(proposal.id);

    const queued = () => {
      this.queuedNow(proposal, held && next !== undefined ? next : undefined);

      return undefined;
    };

    return this.decide(
      "approve",
      proposal,
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.approve({ proposal: proposal.id }),
      ).pipe(
        Effect.map(queued),
        // Not approved: show what the change really is now
        Effect.catchTag("NotApproved", () =>
          Effect.flatMap(Wiki.Service, (wiki) => wiki.proposals()).pipe(
            Effect.map((all) => {
              const now = all.find((each) => each.id === proposal.id);

              if (now?.state === "queued") return queued();

              // Rejected or landed elsewhere: gone from the sheet either way
              if (now === undefined) {
                this.rejectedNow(
                  proposal,
                  held && next !== undefined ? next : undefined,
                );

                return undefined;
              }

              return "This change can't be approved on its own any more: its batch was answered.";
            }),
          ),
        ),
        Effect.catchTag("ProposalNotFound", () => Effect.sync(queued)),
        Effect.catchCause(() =>
          Effect.succeed(
            "The server didn't answer, so the change isn't approved. Try again.",
          ),
        ),
      ),
    );
  }

  /**
   * Runs one change's approval or rejection for its button, which shows under
   * itself why it didn't work: `effect` answers with that, or nothing when it
   * did. A toast says it instead when the button has gone by then.
   */
  private decide(
    verb: "approve" | "reject",
    proposal: Proposal,
    effect: Effect.Effect<string | undefined, never, Services>,
  ) {
    const key = `${verb} ${proposal.id}`;
    const running = this.deciding.get(key);

    if (running !== undefined) return running;

    const remote = this.remote.value;

    const answered =
      remote === undefined
        ? Promise.resolve(
            `The server didn't answer, so the change isn't ${verb === "approve" ? "approved" : "rejected"}. Try again.`,
          )
        : remote.runPromise(effect);

    const run = answered
      .finally(() => this.deciding.delete(key))
      .then((why) => {
        if (why === undefined) return;

        if (
          this.renderRoot.querySelector(`[data-${verb}="${proposal.id}"]`) ===
          null
        )
          toast(why, { tone: "danger", key: "review" });

        throw new Error(why);
      });

    this.deciding.set(key, run);

    return run;
  }

  /** Puts the focus on the first proposal (or the item's main answer), once the sheet has opened; a person who has already put it in the sheet keeps it. */
  private place() {
    if (!this.placing) return;

    if (this.matches(":focus-within")) {
      this.placing = false;

      return;
    }

    const wiki = this.item()?.kind === "wiki-change";
    const first = wiki ? this.undecided()[0] : undefined;

    // The proposals are still being read: the first of them is where the focus goes
    if (first === undefined && wiki && this.loaded.kind === "loading") return;

    // Anything else starts on the item's heading: an answer is never where the focus lands, so Enter on open can't push, drop or send anything
    const target =
      first === undefined
        ? this.renderRoot.querySelector("[data-title]")
        : this.proposalRow(first);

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

  /** A row is picked, as the pointer or Enter does; a file's pick also takes the diff to that file's fold. */
  private openRow(id: string) {
    this.picked.pick(id);

    if (this.item()?.kind === "review") this.revealFile(id);
  }

  /** Opens a file's fold in the diff and scrolls to it, once the page has shown it. */
  private revealFile(path: string) {
    this.revealed = path;

    void this.updateComplete.then(() =>
      this.renderRoot.querySelector("upkeep-diff")?.reveal(path),
    );
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing)
      return;

    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    // Escape closes the page on a narrow screen before it closes the sheet, unless a field or a menu has it
    if (
      event.key === "Escape" &&
      !path.some((target) =>
        target.matches(
          "input, textarea, select, gw-input, gw-menu-button, gw-segmented, upkeep-review-note, [contenteditable]",
        ),
      )
    ) {
      this.picked.escape(event);

      return;
    }

    if (path.some((target) => target.matches(owns))) return;

    const row = path.find(
      (target) =>
        target instanceof HTMLElement &&
        (target.dataset["proposal"] !== undefined ||
          target.dataset["file"] !== undefined ||
          target.dataset["result"] !== undefined),
    );

    const id = row instanceof HTMLElement ? rowName(row) : undefined;

    if (
      id !== undefined &&
      (event.key === "Enter" || event.key === " ") &&
      row instanceof HTMLLIElement
    ) {
      this.openRow(id);
      event.preventDefault();

      return;
    }

    const step = steps.get(event.key);

    // The arrows scroll a page: they move between rows only from a row
    if (
      step === undefined ||
      (event.key.startsWith("Arrow") && id === undefined)
    )
      return;

    const order = this.order();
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
    this.hadFocus = this.matches(":focus-within");

    const item = this.item();
    const target = this.open.value?.target;

    // A jump carries the item; the address keeps it for a reload
    if (target?.area === "review" && item !== undefined) {
      const url = new URL(location.href);

      if (url.searchParams.get("held") !== item.id) {
        url.searchParams.set("held", item.id);
        history.replaceState(history.state, "", url);
      }
    }

    this.sync(item);
    this.readChange(item);
    this.reconcile(item);
  }

  /** Keeps one picked where the screen is wide, and one that's gone to the next. */
  private reconcile(item: Held | undefined) {
    const wiki = item?.kind === "wiki-change";

    const ready = wiki
      ? this.loaded.kind === "ready"
      : this.code.kind === "ready";

    if (item === undefined || !ready) return;

    const order = this.order();
    const valid = [...order, ...this.results().map((each) => each.id)];
    const chosen = this.picked.selected;

    if (chosen !== undefined && !valid.includes(chosen)) {
      if (this.picked.narrow) this.picked.back();
      else {
        const at = this.lastOrder.indexOf(chosen);

        this.picked.select(
          at < 0
            ? order[0]
            : [
                ...this.lastOrder.slice(at + 1),
                ...this.lastOrder.slice(0, at).toReversed(),
              ].find((id) => order.includes(id)),
        );
      }
    } else if (chosen === undefined && !this.picked.narrow)
      this.picked.select(order[0]);

    this.lastOrder = order;

    // The page of the one picked is read before its diff draws
    const now = this.picked.selected;

    if (wiki && now !== undefined) {
      const proposal = this.visible().find((each) => each.id === now);
      const result = this.results().find((each) => each.id === now);

      const path = proposal?.path ?? result?.path;

      if (path !== undefined) this.ensurePage(path);
    }
  }

  override updated() {
    this.toggleAttribute("data-narrow", this.picked.narrow);

    this.takeToPicked();

    if (this.hadFocus) this.keepFocus();


    if (this.opening) return;

    this.place();
  }

  /**
   * What had the focus was answered or landed somewhere else: it goes to what
   * is there now, not to the page.
   */
  private keepFocus() {
    if (document.activeElement !== document.body) return;

    const next = this.picked.narrow ? this.order()[0] : this.picked.selected;

    if (this.item() !== undefined && next !== undefined) {
      this.focusProposal(next);

      return;
    }

    // Nothing here to take it yet: the review itself holds it until it leaves
    this.tabIndex = -1;
    this.addEventListener("blur", () => this.removeAttribute("tabindex"), {
      once: true,
    });
    this.focus({ preventScroll: true });
  }

  /** A file the address names is where the diff starts, unless it's the first: the diff opens at the top, under the summary. */
  private takeToPicked() {
    const chosen = this.picked.selected;

    if (
      this.revealed !== undefined ||
      this.code.kind !== "ready" ||
      chosen === undefined ||
      this.renderRoot.querySelector("upkeep-diff") === null
    )
      return;

    const first = filesOfChange(this.code.detail)[0]?.path;

    if (chosen === first) this.revealed = chosen;
    else this.revealFile(chosen);
  }

  /** The answers that take a note, as the one button that opens its field. */
  private noteButton(item: Held, choices: ReadonlyArray<Choice>) {
    const options: ReadonlyArray<NoteOption> = choices.map((choice) => ({
      id: choice.id,
      label: submitLabel(choice.id, choice.label),
    }));

    const label = choices.some((choice) => choice.id.startsWith("revise"))
      ? "Request changes"
      : (choices[0]?.label ?? "Send back");

    return html`<upkeep-review-note
      data-answer-note
      label=${label}
      .options=${options}
      ?busy=${this.answers.busy.has(item.id)}
      .text=${this.answers.drafts.get(item.id) ?? ""}
      @draft=${(event: CustomEvent<string>) => {
        this.answers.draft(item.id, event.detail);
      }}
      @noted=${(event: CustomEvent<Noted>) => {
        const { choice, text } = event.detail;

        this.answers.answer(item, {
          choice,
          ...(text !== "" && { text }),
        });
      }}
    ></upkeep-review-note>`;
  }

  /** The answers that take a note and send the change back: Request changes, Send back, Send back to the builder. */
  private takesNote(item: Held) {
    return item.choices.filter((choice) => noted.test(choice.id));
  }

  private footer(item: Held, clashes: number) {
    const busy = this.answers.busy.has(item.id);
    const sendBack = this.takesNote(item);

    const buttons = item.choices.flatMap((choice) => {
      const recommended = item.recommendation === choice.id;
      const danger = dangerous.test(choice.id);
      const blocked = clashes > 0 && !danger;

      if (sendBack.includes(choice))
        return choice === sendBack[0] ? [this.noteButton(item, sendBack)] : [];

      return [
        html`<gw-button
          class=${danger ? "apart" : ""}
          appearance=${recommended ? "accent" : danger ? "outlined" : "filled"}
          variant=${recommended ? "brand" : danger ? "danger" : "neutral"}
          data-answer=${choice.id}
          ?loading=${busy}
          ?disabled=${blocked}
          @click=${() => {
            if (!blocked) this.answers.answer(item, { choice: choice.id });
          }}
          >${choice.label}</gw-button
        >`,
      ];
    });

    return html`<footer data-footer>
      ${
        clashes > 0
          ? html`<p class="reason" data-blocked>
              ${actingLabels(item)} is off while
              ${clashes === 1 ? "one entry has" : `${clashes} entries have`}
              changes that replace each other: it would keep only the last of
              each. Reject the ones to leave out first.
            </p>`
          : nothing
      }
      ${
        this.answers.failures.has(item.id)
          ? html`<p class="reason" data-failed role="alert">
              ${this.answers.failures.get(item.id)}
            </p>`
          : nothing
      }
      ${
        item.choices.length > 0
          ? buttons
          : html`<gw-button
              appearance="outlined"
              variant="neutral"
              data-answer-text
              data-dismiss
              ?loading=${busy}
              @click=${() => this.answers.answer(item, { dismiss: true })}
              >Dismiss</gw-button
            >`
      }
    </footer>`;
  }

  /** What the item is and what answers it, at the top: its line, a heading, what it holds, and the item's own answers. */
  private top(item: Held, layout: Layout | undefined, clashes: number) {
    const wiki = layout !== undefined;

    const count = (layout ?? []).reduce(
      (sum, [, clusters]) =>
        sum +
        clusters.reduce(
          (inner, cluster) => inner + cluster.proposals.length,
          0,
        ),
      0,
    );

    const shown = (layout ?? []).slice(0, 6);

    const recommended =
      item.choices.find((choice) => choice.id === item.recommendation)?.label ??
      item.recommendation;

    return html`<div class="top" data-top>
      <div class="heading">
        <span class="who"
          >${this.marked(item.coordinator)} · ${labelOf(item)} ·
          ${ageText(Date.now(), DateTime.toEpochMillis(item.createdAt))}</span
        >
        <h3 data-title tabindex="-1">
          ${
            wiki
              ? html`${count} ${count === 1 ? "change" : "changes"} to
                ${layout.length} ${layout.length === 1 ? "page" : "pages"}`
              : item.title
          }
        </h3>
        ${
          wiki
            ? html`<div class="pages" data-pages>
                ${shown.map(([path]) => html`<gw-chip size="small">${path}</gw-chip>`)}
                ${
                  layout.length > shown.length
                    ? html`<gw-chip size="small" tone="neutral"
                        >+${layout.length - shown.length} more</gw-chip
                      >`
                    : nothing
                }
              </div>`
            : recommended === undefined
              ? nothing
              : html`<p class="recommended" data-recommendation>
                  Recommended: ${recommended}
                </p>`
        }
      </div>
      ${this.footer(item, clashes)}
    </div>`;
  }

  /** The way back from a page to the list on a narrow screen. */
  private back(label: string) {
    return this.picked.narrow
      ? html`<gw-button
          class="back"
          size="small"
          appearance="plain"
          variant="neutral"
          labels="hide"
          label=${label}
          title=${label}
          icon=${phCaretLeft}
          data-back
          @click=${() => this.picked.back()}
          >${label}</gw-button
        >`
      : nothing;
  }

  /** The props every row shares: what it is called, whether it's the one picked, and what pressing it does. */
  private rowProps(id: string) {
    return {
      current: this.picked.selected === id ? "true" : "false",
      tab:
        (this.reached ?? this.picked.selected ?? this.order()[0]) === id
          ? 0
          : -1,
    };
  }

  /** One proposal's row: what it is in a line, and that it's queued to land once the server has it. */
  private proposalItem(proposal: Proposal, heading: string) {
    const queued = this.queued.has(proposal.id);
    const { current, tab } = this.rowProps(proposal.id);

    return html`<li
      class="row"
      data-proposal=${proposal.id}
      aria-current=${current}
      tabindex=${tab}
      @focus=${() => {
        this.reached = proposal.id;
      }}
      @click=${() => this.openRow(proposal.id)}
    >
      <span class="name">${heading}</span>
      ${queued ? html`<gw-chip size="small" tone="success">Queued to land</gw-chip>` : nothing}
      <span class="sub muted">${summaryOf(proposal.text)}</span>
      ${this.menuActions(proposal).length === 0 ? nothing : moreButton}
    </li>`;
  }

  /** Changes that replace the same entry: said plainly, with what Approve all would write and each change under it. */
  private clash(path: WikiPath, cluster: Cluster<Proposal>) {
    const count = cluster.proposals.length;
    const key = `${path}|${cluster.key}`;

    return html`<li class="clash" data-clash=${key}>
      <gw-alert tone="warning" data-clash-note
        >${
          cluster.key === ""
            ? `These ${count} changes each replace the whole page, or come before one that does.`
            : `These ${count} changes all replace the same section, ${cluster.key}.`
        }
        Approve all would keep only the last one.</gw-alert
      >
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-result=${key}
        aria-current=${this.picked.selected === key ? "true" : "false"}
        @click=${() => this.openRow(key)}
        >What Approve all would write</gw-button
      >
      <ul class="members">
        ${repeat(
          cluster.proposals,
          (proposal) => proposal.id,
          (proposal, at) =>
            this.proposalItem(
              proposal,
              `${this.headingOf(proposal)} · ${at + 1} of ${count}`,
            ),
        )}
      </ul>
    </li>`;
  }

  /** What Approve all leaves an entry reading as, or a proposal's own page, for the one picked. */
  private pickedProposal() {
    const chosen = this.picked.selected;
    const proposal = this.visible().find((each) => each.id === chosen);

    if (proposal !== undefined) return this.detail(proposal);

    const result = this.results().find((each) => each.id === chosen);

    return result === undefined
      ? nothing
      : this.resultDetail(result.path, result.cluster);
  }

  /** The batch: its proposals by page as the list, and the one picked beside it. */
  private proposals(item: Held, layout: Layout) {
    const single = this.visible().length === 1;
    const chosen = this.picked.selected;
    const connected = this.loaded.kind === "ready";

    return html`<gw-split-layout
      page=${this.picked.page}
      storage-key="upkeep.review.list.width"
      list-label="Proposed changes"
      detail-label="Proposed change"
      @back=${this.picked.onBack}
      @before-focus=${this.picked.onBeforeFocus}
      @toggle=${this.picked.leaving.onToggle}
    >
      <div class="rows" slot="list" data-list data-proposals>
        <gw-context-menu
          targets="li[data-proposal]"
          @open=${this.rowMenu.open}
          @select=${this.rowMenu.select}
        >
          ${repeat(
            layout,
            ([path]) => path,
            ([path, clusters]) =>
              html`<section class="group" data-page=${path}>
                ${single ? nothing : html`<h4>${path}</h4>`}
                <ul>
                  ${repeat(
                    clusters,
                    (cluster) => cluster.proposals[0]?.id ?? cluster.key,
                    (cluster) => {
                      const [only] = cluster.proposals;

                      return cluster.proposals.length === 1 &&
                        only !== undefined
                        ? this.proposalItem(only, this.headingOf(only))
                        : this.clash(path, cluster);
                    },
                  )}
                </ul>
              </section>`,
          )}
        </gw-context-menu>
      </div>
      <div class="page" slot="detail" data-page-of=${chosen ?? ""}>
        ${this.picked.draw(
          html`${this.back("Back to the changes")}
          ${
            connected && chosen === undefined
              ? html`<p class="muted">Pick a change to read it.</p>`
              : this.pickedProposal()
          }`,
          item.id,
        )}
      </div>
    </gw-split-layout>`;
  }

  private batch(item: Held) {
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
        const layout = this.layout();

        if (layout.length === 0)
          return html`<gw-empty-state heading="Nothing left to review"
            >${item.title} has no proposals waiting.</gw-empty-state
          >`;

        return this.proposals(item, layout);
      }
    }
  }

  /** A code review's change: its files as the list, and the summary above the diff of the one picked. */
  private codeSplit(item: Held, detail: ReviewDetail) {
    const files = filesOfChange(detail);
    const chosen = this.picked.selected;

    const summary = html`<div class="summary" data-summary>
      ${changeSummary(
        item,
        detail,
        {
          coordinator: this.marked(item.coordinator),
          repo: withMark(
            markFor(this.marks.value, detail.repo, detail.repo),
            detail.repo,
          ),
        },
        (link) =>
          followLink(
            link,
            item.coordinator,
            this.open.value,
            this.selected.value,
          ),
        this.machineNames(this.moving.value?.machines ?? noMachines),
      )}
    </div>`;

    return html`<gw-split-layout
      page=${this.picked.page}
      storage-key="upkeep.review.list.width"
      list-label="Changed files"
      detail-label="Diff"
      @back=${this.picked.onBack}
      @before-focus=${this.picked.onBeforeFocus}
      @toggle=${this.picked.leaving.onToggle}
    >
      <div class="rows" slot="list" data-list>
        ${this.picked.narrow ? summary : nothing}
        <h4 class="files-heading muted" data-files-heading>
          ${filesHeading(detail, files.length)}
        </h4>
        <ul data-files>
          ${repeat(
            files,
            (each) => each.path,
            (each) => {
              const { current, tab } = this.rowProps(each.path);

              return html`<li
                class="row"
                data-file=${each.path}
                aria-current=${current}
                tabindex=${tab}
                @focus=${() => {
                  this.reached = each.path;
                }}
                @click=${() => this.openRow(each.path)}
              >
                <span class="name">${each.path}</span>${fileCounts(each)}
              </li>`;
            },
          )}
        </ul>
      </div>
      <div class="page" slot="detail" data-page-of=${chosen ?? ""}>
        ${this.picked.draw(
          html`${this.back("Back to the files")}
          ${this.picked.narrow ? nothing : summary} ${changeDiff(detail)}`,
          item.id,
        )}
      </div>
    </gw-split-layout>`;
  }

  /** What a code or skill review shows: its change as the server keeps it, or why there's none. */
  private changes(item: Held) {
    if (item.kind !== "review")
      return categoryOf(item) === "skill"
        ? html`<gw-alert tone="info" data-no-change
            >Upkeep didn't keep this change's diff, so there's nothing to look
            at. ${noDiffOffer(item)}</gw-alert
          >`
        : nothing;

    switch (this.code.kind) {
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Reading the change"
        ></gw-skeleton-lines>`;
      case "failed":
        return html`<gw-alert tone="danger" urgent data-problem
          >The server didn't answer for this change.</gw-alert
        >`;
      case "none":
        return html`<gw-alert tone="info" data-no-change
          >Upkeep didn't keep this change's diff, so there's nothing to look at.
          ${noDiffOffer(item)}</gw-alert
        >`;
      case "ready":
        return this.codeSplit(item, this.code.detail);
    }
  }

  /** What a review with no files to pick between, and any other held item, shows: its summary and what it would do, in the one column. */
  private plain(item: Held) {
    const ready = item.kind === "review" && this.code.kind === "ready";

    return ready
      ? this.changes(item)
      : html`<div class="body" data-plain>
          ${
            item.kind === "review"
              ? nothing
              : html`<gw-markdown .content=${item.summary}></gw-markdown>`
          }
          ${this.changes(item)}
        </div>`;
  }

  override render() {
    if (this.done) return nothing;

    const item = this.item();
    const wanted = this.wanted();

    // Signed out there's nothing to wait for, whichever kind of review it is. A
    // comment already typed stays
    if (
      item === undefined &&
      !this.holdsText &&
      (this.needing.connection === "refused" ||
        storedToken(localStorage.getItem(tokenKey)) === undefined)
    )
      return html`<div class="body" data-plain>
        <gw-alert tone="warning" data-unpaired>
          This browser isn't paired with Upkeep, so it can't show what's
          waiting. To pair it, set a dashboard token as
          <code>upkeep.token</code> in its local storage for this address, then
          reload this page.
        </gw-alert>
      </div>`;

    // A pull request's card reads and answers itself, and stays once answered
    const pull =
      (item !== undefined && isPull(item)) ||
      (this.code.kind === "ready" && this.code.detail.pull !== undefined);

    const id = wanted ?? item?.id ?? this.pulled;

    if (id !== undefined && (pull || item === undefined)) {
      // Opened without naming it, it's still this one once it's answered
      this.pulled = id;

      return keyed(id, html`<upkeep-pull .held=${id}></upkeep-pull>`);
    }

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

    const wiki = item.kind === "wiki-change";
    const layout = wiki ? this.layout() : [];

    return html`${this.top(
      item,
      layout.length > 0 ? layout : undefined,
      wiki ? this.clashes(layout) : 0,
    )}
    ${wiki ? this.batch(item) : this.plain(item)}`;
  }
}

if (customElements.get("upkeep-review") === undefined)
  customElements.define("upkeep-review", Review);
