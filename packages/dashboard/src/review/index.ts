/**
 * The Review sheet, `<upkeep-review>`: one held item opened to look at what
 * approving it would do, at `?sheet=review&held=<id>`. It opens from the same
 * side as Decisions on a desktop and from the bottom on a phone, as the
 * shell's `gw-sheet` does for every sheet.
 *
 * For a wiki change (a batch of proposals) it shows who proposed what: the
 * coordinator, how many changes and to which pages, then a panel for each
 * proposal, grouped by page, with `why` and `by` and a diff of the page as it
 * reads now against the page as Approve leaves it. Proposals land one after
 * another and each replaces its entry, so ones that replace the same entry
 * overwrite each other: they're grouped under a plain warning with the diff
 * of what Approve all would write, and Approve all stays off while any such
 * group is in the batch (Reject still works, on each change or on all). The
 * first proposal starts open, and the small ones (the first few), so there is
 * always something to look at; a lone proposal (a batch of one, or one left
 * after rejecting the rest) is open whatever its size, with its diff running
 * the sheet's height and no Reject of its own, as Reject all is at the foot.
 * A panel draws only when it opens, so a batch of ninety stays quick. Each
 * proposal can be approved or rejected on its own (an approved one is queued
 * to land on the next filing, without answering the item);
 * Approve all and Reject all, kept at the foot, answer the held item. Once the
 * last proposal is decided the sheet closes with one toast.
 *
 * A code or skill review shows the change the server keeps for it
 * (`held.detail`): the facts, the builder's summary and the reviewer's notes,
 * then a folded panel for each file with its diff, drawn only when it opens.
 * Its footer is the item's own answers; the ones that take a note (Request
 * changes, Send back) open a field for it first. Any other held item shows
 * what it has: its title, the whole summary as Markdown and its choices.
 *
 * Keys: Esc closes, j and k move between proposals (or a review's files), and
 * the focus starts on the first proposal, or on a review's heading: never on
 * an answer, so Enter on opening can't push, drop or send anything.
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
import type { Choice, Held, ReviewDetail } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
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
import { changeView, drawnOf } from "./code.ts";
import { followLink } from "../decisions/links.ts";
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

/** How many small proposals start open, so a long batch opens quickly. */
const openAtMost = 5;

/** A proposal this short is small enough to start open. */
const smallLines = 10;

/** Fields and controls that own their keys: j and k leave them alone. */
const owns =
  "input, textarea, select, gw-input, gw-menu-button, gw-segmented, gw-code, [contenteditable]";

/** A diff's find panel, which closes on Escape before the sheet does. */
const panel = ".cm-panels, .cm-search";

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

/** How many entries with several changes start with what Approve all writes for them open. */
const clashesOpen = 3;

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
]);

/** What a row is called: its proposal's id, or its file's path. */
const rowName = (row: HTMLElement) =>
  row.dataset["proposal"] ?? row.dataset["file"];

export class Review extends Sheet implements AnswerHost {
  static override readonly properties = {
    needing: { state: true },
    loaded: { state: true },
    code: { state: true },
    pages: { state: true },
    rejected: { state: true },
    rejecting: { state: true },
    queued: { state: true },
    approving: { state: true },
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

      /* One line: what the change is */
      gw-expansion::part(description) {
        display: -webkit-box;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 1;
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

      /* The only change has the sheet's whole height: the sheet scrolls, not a box inside it */
      .list[data-single] gw-code {
        --gw-code-max-height: none;
      }

      .body {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
      }

      .recommended {
        color: var(--gw-color-text-secondary);
      }

      /* A code review's facts, commits and files */
      .body gw-facts {
        --gw-facts-label-width: 7rem;
      }

      /* A place in the facts reads as the text it is, flush with the other values */
      .body gw-facts gw-button[data-open] {
        margin-inline-start: calc(-1 * var(--gw-space-4));
        margin-block: calc(-1 * var(--gw-space-2));
      }

      /* The heading only receives the focus on opening, as somewhere to start from; it isn't a control */
      h3[data-title]:focus {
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

      h4.files {
        margin: var(--gw-space-2) 0 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
      }

      .muted {
        color: var(--gw-color-text-secondary);
      }

      /* The error keeps its lines: a command's output, or the commits the change has now */
      .error-text {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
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

      footer .reason {
        flex: 1 0 100%;
        order: -1;
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .clash {
        display: grid;
        gap: var(--gw-space-2);
        min-width: 0;
        padding: var(--gw-space-2);
        border: 1px solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-panel);
      }

      .members {
        padding-inline-start: var(--gw-space-3);
      }

      gw-alert,
      gw-empty-state {
        margin: var(--gw-space-4);
      }

      .detail gw-alert,
      .clash gw-alert,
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
  declare private code: Code;
  declare private pages: ReadonlyMap<WikiPath, Read>;
  declare private rejected: ReadonlySet<string>;
  declare private rejecting: ReadonlySet<string>;
  /** The proposals approved on their own, queued to land on the next filing. */
  declare private queued: ReadonlySet<string>;
  declare private approving: ReadonlySet<string>;
  declare private names: ReadonlyMap<CoordinatorId, string>;
  declare private done: boolean;

  private readonly answers = new HeldAnswers(this);
  /** The item last shown, kept while it's being answered though the feed has dropped it. */
  private last: Held | undefined;
  /** The item the proposals were read for. */
  private loadedFor: string | undefined;
  /** The item the change was read for. */
  private codeFor: string | undefined;
  /** The proposals that start open: the first few small ones, decided once as they load. */
  private openAtStart: ReadonlySet<string> = new Set();
  /** The entries with several changes whose result starts open, as `path|entry`. */
  private openClashes: ReadonlySet<string> = new Set();
  private readonly draws = new Map<string, (target: HTMLElement) => void>();
  private readonly targets = new Map<string, HTMLElement>();
  private readonly chains = new Map<WikiPath, Chain>();
  private readonly diffs = new Map<
    string,
    { readonly chain: Chain; readonly value: ReturnType<typeof unified> }
  >();
  private sheet: GwSheet | null = null;
  private placing = true;
  private opening = false;

  constructor() {
    super();
    this.needing = { items: [], connection: "unpaired" };
    this.loaded = { kind: "loading" };
    this.code = { kind: "loading" };
    this.pages = new Map();
    this.rejected = new Set();
    this.rejecting = new Set();
    this.queued = new Set();
    this.approving = new Set();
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
    this.codeFor = undefined;
    this.draws.clear();
    this.targets.clear();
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

  /** What j and k move between: a wiki batch's proposals, or a review's file panels. */
  private order() {
    if (this.code.kind === "ready" && this.item()?.kind === "review")
      return drawnOf(this.code.detail).files.map((file) => file.path);

    return this.layout().flatMap(([, clusters]) =>
      clusters.flatMap((cluster) => cluster.proposals.map(({ id }) => id)),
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

  /** The row of a proposal or of a file's panel, found by its name. */
  private proposalRow(id: string) {
    return Array.from(
      this.renderRoot.querySelectorAll("li[data-proposal], li[data-file]"),
    ).find((row) => row instanceof HTMLElement && rowName(row) === id);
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

            const layout = pagesOf(proposals).map(
              ([path, group]) => [path, clustersOf(group)] as const,
            );

            const clashes = layout.flatMap(([path, clusters]) =>
              clusters
                .filter((cluster) => cluster.proposals.length > 1)
                .map((cluster) => `${path}|${cluster.key}`),
            );

            const small = layout
              .flatMap(([, clusters]) =>
                clusters
                  .filter((cluster) => cluster.proposals.length === 1)
                  .flatMap((cluster) => cluster.proposals),
              )
              .filter(
                (proposal) => proposal.text.split("\n").length <= smallLines,
              )
              .slice(0, openAtMost);

            const first = layout[0]?.[1][0]?.proposals[0];

            this.openAtStart = new Set(
              [first, ...small].flatMap((proposal) =>
                proposal === undefined ? [] : [proposal.id],
              ),
            );
            this.openClashes = new Set(clashes.slice(0, clashesOpen));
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
      this.repaint(path);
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

  /** Draws again whatever is open for a page: its proposals and what Approve all writes for each entry. */
  private repaint(path: WikiPath) {
    const rows = this.loaded.kind === "ready" ? this.loaded.proposals : [];

    for (const proposal of rows)
      if (proposal.path === path && !this.rejected.has(proposal.id))
        this.paint(proposal);

    for (const cluster of this.clustersFor(path))
      this.paintResult(path, cluster);
  }

  private clustersFor(path: WikiPath) {
    return clustersOf(this.rowsOf(path));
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
    label: string,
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

    return html`<gw-code
      diff
      wrap
      storage-key="upkeep.review.wrap"
      label=${label}
      .content=${value.patch}
    ></gw-code>`;
  }

  private detail(proposal: Proposal) {
    const read = this.pages.get(proposal.path) ?? reading;

    const value =
      read.kind === "loading" ? undefined : this.diffOf(proposal, read);

    return html`<div class="detail" data-detail=${proposal.id}>
      <dl>
        <dt>Why</dt>
        <dd>${proposal.why}</dd>
        <dt>By</dt>
        <dd>
          ${this.nameOf(proposal.by.coordinator)} · ${proposal.kind}
          ${
            value === undefined
              ? nothing
              : html`·
                  <span data-counts>+${value.added} −${value.removed}</span>`
          }
        </dd>
      </dl>
      ${this.note(read)}
      ${this.patchView(
        value,
        `The change to ${proposal.heading ?? proposal.path}`,
        "The page already says this: approving it changes nothing.",
      )}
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
      ${this.patchView(
        value,
        `What approving ${cluster.key === "" ? "the page's changes" : cluster.key} writes`,
        "The page already says this: approving them changes nothing.",
      )}
    </div>`;
  }

  private paint(proposal: Proposal) {
    const target = this.targets.get(proposal.id);

    if (target !== undefined && target.isConnected)
      render(this.detail(proposal), target);
  }

  private paintResult(path: WikiPath, cluster: Cluster<Proposal>) {
    const target = this.targets.get(`${path}|${cluster.key}`);

    if (target !== undefined && target.isConnected)
      render(this.resultDetail(path, cluster), target);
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

  /** The same for what Approve all writes for an entry. */
  private drawResultFor(path: WikiPath, key: string) {
    const id = `${path}|${key}`;
    const known = this.draws.get(id);

    if (known !== undefined) return known;

    const draw = (target: HTMLElement) => {
      this.targets.set(id, target);
      void import("@timmo001/groundwork-ui/define/gw-code.ts");
      this.ensurePage(path);

      const cluster = this.clustersFor(path).find((each) => each.key === key);

      if (cluster !== undefined) this.paintResult(path, cluster);
    };

    this.draws.set(id, draw);

    return draw;
  }

  /** What a proposal is called on its panel: its entry, or for a whole page whether it's new or replaces one. */
  private headingOf(proposal: Proposal) {
    if (proposal.kind !== "new-page")
      return proposal.heading ?? "The page's body";

    const read = this.pages.get(proposal.path);

    if (read?.kind === "found") return "Replaces the whole page";

    return read?.kind === "missing" ? "New page" : "A whole page";
  }

  private nameOf(id: CoordinatorId) {
    return this.names.get(id) ?? id;
  }

  /** The change is rejected, by this sheet or elsewhere: it leaves the list, and the sheet closes with the last. */
  private rejectedNow(proposal: Proposal, focus: string | undefined) {
    this.rejected = new Set(this.rejected).add(proposal.id);
    this.repaint(proposal.path);

    if (this.undecided().length === 0) this.conclude();
    else if (focus !== undefined) this.focusProposal(focus);
  }

  /** The change is queued to land: it stays in the list, decided, and the sheet closes with the last. */
  private queuedNow(proposal: Proposal, focus: string | undefined) {
    this.queued = new Set(this.queued).add(proposal.id);

    if (this.undecided().length === 0) this.conclude();
    else if (focus !== undefined) this.focusProposal(focus);
  }

  /** What the sheet's one closing toast says: how many changes were queued and how many rejected, when it was both. */
  private conclude() {
    const queued = this.queued.size;
    const rejected = this.rejected.size;
    const title = this.last?.title ?? "every change in this batch";

    announce(
      queued > 0 && rejected > 0
        ? `Queued to land: ${queued}, rejected: ${rejected}`
        : queued > 0
          ? `Queued to land: ${title}`
          : `Rejected: ${title}`,
      "success",
    );
    this.finish();
  }

  private reject(proposal: Proposal) {
    if (this.rejecting.has(proposal.id)) return;

    const order = this.undecided();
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

    const gone = () =>
      this.rejectedNow(proposal, held && next !== undefined ? next : undefined);

    flag(true);
    this.run(
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.reject({ proposal: proposal.id }),
      ).pipe(
        Effect.map(gone),
        // Already rejected, landed or deleted elsewhere: it's gone either way
        Effect.catchTag("ProposalNotFound", () => Effect.sync(gone)),
        Effect.catchCause(() =>
          Effect.sync(() =>
            announce(
              "The server didn't answer, so the change isn't rejected. Try again.",
              "danger",
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => flag(false))),
      ),
    );
  }

  /** Approves one change on its own: it's queued to land on the next filing, and the item closes once every change in it is decided. */
  private approve(proposal: Proposal) {
    if (this.approving.has(proposal.id)) return;

    const order = this.undecided();
    const at = order.indexOf(proposal.id);
    const next = order[at + 1] ?? order[at - 1];

    const held =
      this.proposalRow(proposal.id)?.matches(":focus-within") === true;

    const flag = (on: boolean) => {
      const set = new Set(this.approving);

      if (on) set.add(proposal.id);
      else set.delete(proposal.id);

      this.approving = set;
    };

    const queued = () =>
      this.queuedNow(proposal, held && next !== undefined ? next : undefined);

    flag(true);
    this.run(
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
              if (now === undefined)
                return this.rejectedNow(
                  proposal,
                  held && next !== undefined ? next : undefined,
                );

              announce(
                "This change can't be approved on its own any more: its batch was answered.",
                "danger",
              );
            }),
          ),
        ),
        Effect.catchTag("ProposalNotFound", () => Effect.sync(queued)),
        Effect.catchCause(() =>
          Effect.sync(() =>
            announce(
              "The server didn't answer, so the change isn't approved. Try again.",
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

    const wiki = this.item()?.kind === "wiki-change";
    const first = wiki ? this.undecided()[0] : undefined;

    // The proposals are still being read: the first of them is where the focus goes
    if (first === undefined && wiki && this.loaded.kind === "loading") return;

    // Anything else starts on the item's heading: an answer is never where the focus lands, so Enter on open can't push, drop or send anything
    const target =
      first === undefined
        ? this.renderRoot.querySelector("[data-title]")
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

    // Escape in a diff's find panel closes the panel (gw-code's own key handling does that); it must not also close the sheet
    if (
      event.key === "Escape" &&
      path.some((target) => target.matches(panel))
    ) {
      event.stopPropagation();

      return;
    }

    if (path.some((target) => target.matches(owns))) return;

    const step = steps.get(event.key);

    if (step === undefined) return;

    const order = this.order();

    const row = path.find(
      (target) =>
        target instanceof HTMLElement &&
        (target.dataset["proposal"] !== undefined ||
          target.dataset["file"] !== undefined),
    );

    const id = row instanceof HTMLElement ? rowName(row) : undefined;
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
        history.replaceState(history.state, "", url);
      }
    }

    this.sync(item);
    this.readChange(item);
  }

  override updated() {
    if (this.opening) return;

    this.place();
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

  private header(item: Held, layout: Layout) {
    const count = layout.reduce(
      (sum, [, clusters]) =>
        sum +
        clusters.reduce(
          (inner, cluster) => inner + cluster.proposals.length,
          0,
        ),
      0,
    );

    const shown = layout.slice(0, 6);

    return html`<div class="top" data-top>
      <span class="who"
        >${this.nameOf(item.coordinator)} · ${labelOf(item)} ·
        ${ageText(Date.now(), DateTime.toEpochMillis(item.createdAt))}</span
      >
      <h3 data-title>
        ${count} ${count === 1 ? "change" : "changes"} to ${layout.length}
        ${layout.length === 1 ? "page" : "pages"}
      </h3>
      <div class="pages" data-pages>
        ${shown.map(([path]) => html`<gw-chip size="small">${path}</gw-chip>`)}
        ${
          layout.length > shown.length
            ? html`<gw-chip size="small" tone="neutral"
                >+${layout.length - shown.length} more</gw-chip
              >`
            : nothing
        }
      </div>
    </div>`;
  }

  /** One proposal's panel: what it is in a line, the Approve and Reject (or that it's queued to land), and its why and diff when it opens. */
  private proposalItem(proposal: Proposal, heading: string) {
    const only = this.visible().length === 1;
    const queued = this.queued.has(proposal.id);

    return html`<li class="item" data-proposal=${proposal.id}>
      <gw-expansion
        heading=${heading}
        description=${summaryOf(proposal.text)}
        ?open=${only || this.openAtStart.has(proposal.id)}
        .draw=${this.drawFor(proposal)}
        @toggle=${(event: Event) => event.stopPropagation()}
      >
        ${
          queued
            ? html`<gw-chip
                slot="actions"
                size="small"
                tone="success"
                data-queued=${proposal.id}
                >Queued to land</gw-chip
              >`
            : only
              ? nothing
              : html`<gw-button
                    slot="actions"
                    size="small"
                    appearance="outlined"
                    data-approve=${proposal.id}
                    ?loading=${this.approving.has(proposal.id)}
                    @click=${() => this.approve(proposal)}
                    >Approve</gw-button
                  ><gw-button
                    slot="actions"
                    size="small"
                    appearance="outlined"
                    variant="danger"
                    data-reject=${proposal.id}
                    ?loading=${this.rejecting.has(proposal.id)}
                    @click=${() => this.reject(proposal)}
                    >Reject</gw-button
                  >`
        }
      </gw-expansion>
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
      <gw-expansion
        heading="What Approve all would write"
        ?open=${this.openClashes.has(key)}
        .draw=${this.drawResultFor(path, cluster.key)}
        @toggle=${(event: Event) => event.stopPropagation()}
      ></gw-expansion>
      <ul class="stack members">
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
        const layout = this.layout();
        const single = this.visible().length === 1;

        if (layout.length === 0)
          return html`<gw-empty-state heading="Nothing left to review"
            >${item.title} has no proposals waiting.</gw-empty-state
          >`;

        return html`${this.header(item, layout)}
          <div class="list" data-proposals ?data-single=${single}>
            ${repeat(
              layout,
              ([path]) => path,
              ([path, clusters]) =>
                html`<section class="group" data-page=${path}>
                  ${single ? nothing : html`<h4>${path}</h4>`}
                  <ul class="stack">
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
          </div>`;
      }
    }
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
        return changeView(
          item,
          this.code.detail,
          this.nameOf(item.coordinator),
          (link) =>
            followLink(
              link,
              item.coordinator,
              this.open.value,
              this.selected.value,
            ),
        );
    }
  }

  /** What any other held item has: its title, the whole summary and what it would do. */
  private plain(item: Held) {
    const recommended =
      item.choices.find((choice) => choice.id === item.recommendation)?.label ??
      item.recommendation;

    const ready = item.kind === "review" && this.code.kind === "ready";

    return html`<div class="body" data-plain>
      <span class="who"
        >${this.nameOf(item.coordinator)} · ${labelOf(item)} ·
        ${ageText(Date.now(), DateTime.toEpochMillis(item.createdAt))}</span
      >
      <h3 data-title tabindex="-1">${item.title}</h3>
      ${ready ? nothing : html`<gw-markdown .content=${item.summary}></gw-markdown>`}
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

    const clashes =
      item.kind === "wiki-change" ? this.clashes(this.layout()) : 0;

    return html`${item.kind === "wiki-change" ? this.proposals(item) : this.plain(item)}
    ${this.footer(item, clashes)}`;
  }
}

if (customElements.get("upkeep-review") === undefined)
  customElements.define("upkeep-review", Review);
