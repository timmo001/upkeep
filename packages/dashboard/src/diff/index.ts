/**
 * `<upkeep-diff>`: the one way the dashboard draws a diff. A unified diff
 * comes out file by file, each in a fold with its path, what sem-jiff found
 * in it (N to read, M to skim) and its added and removed lines, drawn by
 * `@pierre/diffs`, the library Plannotator's diff viewer is built on (in its
 * build that draws semantic diffs). A file sem-jiff read is drawn
 * semantically by default, with moved, renamed and reformatted code labelled
 * and folded; the plain view is the line diff, and `controls` puts the
 * Semantic / Plain switch above, remembered on this device. A small file
 * starts open, a big or generated one folded, and a file is only drawn once
 * it's open and near the screen, so a large diff pays for what's looked at.
 * The library loads on first use. It is drawn in Groundwork's colours and
 * type, in the page's light or dark scheme, and wraps at any width.
 *
 * `explained` gives a change its line notes: each is drawn under its last
 * line, or above the file when the view doesn't draw that line, and a file
 * with notes starts open.
 *
 * `reveal(name)` opens a file's fold and scrolls to it, for a list of the
 * files beside it. `copy` puts a Copy button above the files, for the whole
 * patch. There is no find of its own: the browser's finds in every file
 * drawn, and a file opens (and draws) when it is revealed or opened.
 */
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import {
  CopyFeedback,
  copiedIcon,
  copyIcon,
} from "@timmo001/groundwork-ui/copy.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import type { ReviewNote } from "@upkeep/api/held/Schema";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  render,
} from "lit";
import { page } from "../shell/theme.ts";
import {
  type CommentSlot,
  Fields,
  keyboardLines,
  type LineComment,
  type LineSpot,
  spotKey,
} from "./comments.ts";
import { type ExplainedFile, noteCard } from "./notes.ts";
import { type Part, partsOf } from "./parts.ts";

/** Where this browser keeps which way diffs draw. */
const viewKey = "upkeep.diff.view";

/** The ways a diff draws, the semantic one first, as the default. */
const views = [
  {
    value: "semantic",
    label: "Semantic",
    description:
      "What sem-jiff makes of it: moved, renamed and reformatted code labelled and folded, so the real edits stand out",
  },
  {
    value: "plain",
    label: "Plain",
    description: "The line diff, every added and removed line",
  },
] as const;

type View = (typeof views)[number]["value"];

/** Why Semantic can't be picked for a change sem-jiff has not read. */
const noSemantic = "There's no Semantic view of this change";

/** sem-jiff's semantic diff of one file it read: both whole texts, the patch its operations sit on, and what it found. */
export interface SemanticFile {
  readonly path: string;
  readonly oldPath: string;
  readonly oldText: string;
  readonly newText: string;
  readonly patch: string;
  readonly operations: ReadonlyArray<unknown>;
  readonly folds: ReadonlyArray<unknown>;
  /** How many operations change what the code does. */
  readonly read: number;
  /** How many keep its meaning, such as a move, a rename or a reformat. */
  readonly skim: number;
}

/** Groundwork's colours and type, for the library's own variables: set on the shadow root's host, over its theme. */
const groundwork = `
  :host {
    --diffs-light-bg: var(--gw-color-surface-lower);
    --diffs-dark-bg: var(--gw-color-surface-lower);
    --diffs-light: var(--gw-color-text-primary);
    --diffs-dark: var(--gw-color-text-primary);
    --diffs-font-family: var(--gw-font-mono);
    --diffs-font-size: var(--gw-font-size-s);
    --diffs-addition-color-override: var(--gw-color-success);
    --diffs-deletion-color-override: var(--gw-color-danger);
  }
`;

/** The scheme the page is drawn in, which the library's colours follow. */
const schemeOf = (host: Element) => {
  const scheme = getComputedStyle(host).colorScheme;

  if (scheme.includes("dark") && !scheme.includes("light")) return "dark";

  if (scheme.includes("light") && !scheme.includes("dark")) return "light";

  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

const storage = getStorage();

/** What drew a file: how to take it down, and to follow the page's scheme. */
interface Drawn {
  /** Draws the file again with the comment fields there are now. */
  readonly annotate: () => void;
  readonly cleanUp: () => void;
  readonly setThemeType: (scheme: "dark" | "light") => void;
}

/** A file taken to be drawn, which nothing has drawn yet. */
const undrawn: Drawn = {
  annotate: () => {},
  cleanUp: () => {},
  setThemeType: () => {},
};

/** Where the library slots a note: its side as the library names it, and its last line. */
const annotationOf = (note: ReviewNote) => ({
  side: note.side === "new" ? ("additions" as const) : ("deletions" as const),
  lineNumber: note.lineEnd,
});

export class UpkeepDiff extends LitElement {
  static override readonly properties = {
    patch: {},
    name: {},
    semantic: { attribute: false },
    explained: { attribute: false },
    controls: { type: Boolean },
    commentable: { type: Boolean },
    comments: { attribute: false },
    copy: { type: Boolean },
    fromGithub: { type: Boolean, attribute: "from-github" },
    view: { state: true },
    opened: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      min-width: 0;
      max-width: 100%;
    }

    .tools {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2);
      align-items: center;
    }

    .tools .description {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs);
    }

    .tools .copy {
      margin-inline-start: auto;
    }

    details {
      min-width: 0;
      overflow: hidden;
      border: var(--gw-border-width) solid var(--gw-color-border-quiet);
      border-radius: var(--gw-radius-m);
      scroll-margin-block-start: var(--gw-space-2);
    }

    summary {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-1) var(--gw-space-2);
      align-items: center;
      min-height: var(--gw-target-min, 2.25rem);
      padding: var(--gw-space-1) var(--gw-space-3);
      background: var(--gw-color-surface-raised);
      cursor: pointer;
      font-family: var(--gw-font-mono);
      font-size: var(--gw-font-size-xs);
    }

    summary:focus-visible {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    .name {
      flex: 1 1 12rem;
      min-width: 0;
      color: var(--gw-color-text-strong);
      overflow-wrap: anywhere;
    }

    .added {
      color: var(--gw-color-success);
    }

    .removed {
      color: var(--gw-color-danger);
    }

    .found {
      color: var(--gw-color-text-secondary);
      font-family: var(--gw-font-sans);
    }

    .code {
      min-width: 0;
      min-height: 3rem;
      border-block-start: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .code .raw {
      margin: 0;
      padding: var(--gw-space-3);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      font-family: var(--gw-font-mono);
      font-size: var(--gw-font-size-s);
    }

    .kept,
    gw-alert {
      margin: var(--gw-space-3);
    }

    .kept {
      color: var(--gw-color-text-secondary);
    }

    .about {
      padding: var(--gw-space-2) var(--gw-space-3);
      border-block-start: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
      font-size: var(--gw-font-size-s);
    }

    .unplaced:empty {
      display: none;
    }

    .line-comment {
      padding: var(--gw-space-2);
      font-family: var(--gw-font-family);
    }
    .line-comment textarea {
      display: block;
      box-sizing: border-box;
      width: 100%;
      font: inherit;
      color: inherit;
      background: var(--gw-color-surface-default);
      border: 1px solid var(--gw-color-accent);
      border-radius: var(--gw-radius-s);
      padding: var(--gw-space-2);
      resize: vertical;
    }
    .unplaced {
      border-block-start: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    /* Slotted into the library's lines, which are set in monospace */
    gw-alert[data-note] {
      margin: var(--gw-space-1) var(--gw-space-2);
      font-family: var(--gw-font-sans);
      line-height: 1.5;
      overflow-wrap: anywhere;
      white-space: normal;
    }

    gw-alert[data-note] p {
      margin: 0;
    }

    gw-alert[data-note] p + p {
      margin-block-start: var(--gw-space-1);
    }

    gw-alert[data-note] .at,
    gw-alert[data-note] .source {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs);
    }

    gw-alert[data-note] a {
      color: var(--gw-color-text-link, var(--gw-color-accent));
    }
  `;

  /** The unified diff, as `git diff`, `git format-patch` or an edit tool gives it. */
  declare patch: string;

  /** What a diff with no file header of its own is called. */
  declare name: string;

  /** sem-jiff's semantic diff of each file it read, by path. */
  declare semantic: ReadonlyArray<SemanticFile>;

  /** What each file of a change that comes explained says, and its line notes. */
  declare explained: ReadonlyArray<ExplainedFile>;

  /** Puts the Semantic / Plain switch above the files. */
  declare controls: boolean;
  /**
   * Pressing a line, or Enter on it, says so with a `line-pressed` event naming
   * the file, side and line.
   */
  declare commentable: boolean;
  /** The comments with a field under their line; typing in one says `comment-typed`. */
  declare comments: ReadonlyArray<LineComment>;

  readonly #fields = new Fields((comment) =>
    this.dispatchEvent(new CustomEvent("comment-typed", { detail: comment })),
  );

  #press(spot: LineSpot) {
    this.dispatchEvent(new CustomEvent("line-pressed", { detail: spot }));
  }

  /** Puts the caret in a comment's field, once it's drawn. */
  focusComment(spot: LineSpot) {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => this.#fields.focus(spot)),
    );
  }

  /** Puts a Copy button above the files, which copies the whole patch. */
  declare copy: boolean;

  /** The diff is read from GitHub, not held by Upkeep, so a file left out of it has no worktree to land from. */
  declare fromGithub: boolean;

  declare private view: View;

  /** The folds open now, by their place in the diff; what is drawn stays drawn when its fold is closed. */
  declare private opened: ReadonlySet<number>;

  constructor() {
    super();
    this.patch = "";
    this.name = "the change";
    this.semantic = [];
    this.explained = [];
    this.controls = false;
    this.commentable = false;
    this.comments = [];
    this.copy = false;
    this.fromGithub = false;
    this.view = storage.get(viewKey) === "plain" ? "plain" : "semantic";
    this.opened = new Set();
  }

  #parts: ReadonlyArray<Part> = [];

  readonly #copying = new CopyFeedback(() => this.requestUpdate());

  /** What drew each file, by its place, so it's cleaned up with the page and follows its scheme. */
  readonly #drawn = new Map<number, Drawn>();

  /** Counts every clearing of what's drawn, so a draw still waiting on the library knows it was cleared. */
  #generation = 0;

  /** Draws a file once its fold is open and near the screen. */
  readonly #near = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !(entry.target instanceof HTMLElement))
          continue;

        const at = Number(entry.target.dataset["at"]);
        const part = this.#parts[at];

        this.#near.unobserve(entry.target);

        if (part !== undefined && !this.#drawn.has(at))
          void this.#draw(part, at, entry.target);
      }
    },
    { rootMargin: "600px 0px" },
  );

  #unsubscribe: (() => void) | undefined;

  /** The file revealed last, for a place to scroll to once its fold is open. */
  #revealing: number | undefined;

  /** Ends the hold on a revealed file, when there is one. */
  #release: (() => void) | undefined;

  override connectedCallback() {
    super.connectedCallback();

    this.#unsubscribe = page.subscribe(() => {
      requestAnimationFrame(() => {
        for (const drawn of this.#drawn.values())
          drawn.setThemeType(schemeOf(this));
      });
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#release?.();
    this.#near.disconnect();
    this.#clear();
  }

  override willUpdate(changed: PropertyValues) {
    if (
      changed.has("patch") ||
      changed.has("name") ||
      changed.has("explained")
    ) {
      this.#clear();
      this.#parts = partsOf(this.patch, this.name);

      this.opened = new Set(
        this.#parts.flatMap((part, at) =>
          part.open || this.#notesOf(part).length > 0 ? [at] : [],
        ),
      );
    }

    // Each open file is drawn again the other way
    if (changed.has("view") || changed.has("semantic")) this.#clear();
  }

  override updated(changed: PropertyValues) {
    this.#near.disconnect();

    if (changed.has("comments")) {
      this.#fields.keep(this.comments);

      // A redraw only where a field comes or goes, never as one is typed in
      const before: ReadonlyArray<LineComment> = changed.get("comments") ?? [];

      const keys = (list: ReadonlyArray<LineComment>) =>
        list.map(spotKey).sort().join("\n");

      if (keys(before) !== keys(this.comments))
        for (const drawn of this.#drawn.values()) drawn.annotate();
    }

    for (const at of this.opened) {
      if (this.#drawn.has(at)) continue;

      const target = this.renderRoot.querySelector(`.code[data-at="${at}"]`);

      if (target instanceof HTMLElement) this.#near.observe(target);
    }

    if (this.#revealing !== undefined) {
      this.#scrollTo(this.#revealing);
      this.#hold(this.#revealing);
      this.#revealing = undefined;
    }
  }

  #scrollTo(at: number) {
    this.renderRoot
      .querySelector(`details[data-at="${at}"]`)
      ?.scrollIntoView({ block: "start" });
  }

  /**
   * Keeps a revealed file at the top while the files above it draw and grow,
   * until the reader scrolls or a moment has passed.
   */
  #hold(at: number) {
    this.#release?.();

    const resized = new ResizeObserver(() => this.#scrollTo(at));
    const timer = setTimeout(() => this.#release?.(), 1500);
    const reader = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

    const release = () => {
      resized.disconnect();
      clearTimeout(timer);

      for (const kind of reader)
        window.removeEventListener(kind, release, true);

      this.#release = undefined;
    };

    for (const kind of reader)
      window.addEventListener(kind, release, { capture: true, passive: true });

    resized.observe(this);
    this.#release = release;
  }

  /** Opens a file's fold, and scrolls it into view. */
  reveal(name: string) {
    const at = this.#parts.findIndex((part) => part.name === name);

    if (at === -1) return;

    this.setAttribute("data-revealed", name);
    this.#revealing = at;
    this.opened = new Set([...this.opened, at]);
    this.requestUpdate();
  }

  #clear() {
    this.#generation += 1;

    for (const drawn of this.#drawn.values()) drawn.cleanUp();

    this.#drawn.clear();
  }

  /**
   * The view that draws: the one chosen, or the plain one when there is no
   * semantic data to draw from, which leaves the choice kept for a change
   * that has some.
   */
  get #shown(): View {
    return this.semantic.length === 0 ? "plain" : this.view;
  }

  /** A file's semantic diff, when sem-jiff read it and the view wants it. */
  #semanticOf(part: Part) {
    return this.#shown === "semantic"
      ? this.semantic.find((each) => each.path === part.path)
      : undefined;
  }

  #explainedOf(part: Part) {
    return this.explained.find((each) => each.file === part.path);
  }

  #notesOf(part: Part) {
    return this.#explainedOf(part)?.notes ?? [];
  }

  /** The notes drawn above a file, whose lines its view doesn't draw. */
  #above(at: number, notes: ReadonlyArray<ReviewNote>) {
    const place = this.renderRoot.querySelector(`.unplaced[data-at="${at}"]`);

    if (place instanceof HTMLElement)
      render(
        notes.map((note) => noteCard(note, false)),
        place,
      );
  }

  /**
   * Draws one file's diff into its fold, loading the library the first time:
   * the semantic diff over both whole texts when there is one, as Plannotator
   * draws it, else the line diff. A diff the library can't read shows as its
   * text.
   */
  async #draw(part: Part, at: number, target: HTMLElement) {
    const generation = this.#generation;

    // Taken at once, so a second update doesn't draw it twice
    this.#drawn.set(at, undrawn);
    target.replaceChildren();

    try {
      const { FileDiff, parsePatchFiles, processFile } =
        await import("@pierre/diffs");

      // Cleared (a new view, patch or semantic diff) or taken off the page while the library loaded
      if (generation !== this.#generation) return;

      if (!this.isConnected) {
        this.#drawn.delete(at);

        return;
      }

      const semantic = this.#semanticOf(part);

      const drawnSemantically =
        semantic === undefined
          ? undefined
          : processFile(semantic.patch, {
              oldFile: { name: semantic.oldPath, contents: semantic.oldText },
              newFile: { name: semantic.path, contents: semantic.newText },
            });

      // The engine's patch must fit the texts; when it doesn't, the plain diff
      const semanticFile =
        drawnSemantically !== undefined && !drawnSemantically.isPartial
          ? Object.assign(drawnSemantically, {
              semanticOperations: semantic?.operations,
              semanticFolds: semantic?.folds,
            })
          : undefined;

      const files =
        semanticFile === undefined
          ? parsePatchFiles(part.patch).flatMap((each) => each.files)
          : [semanticFile];

      if (files.length === 0) throw new Error("No files in the diff");

      const notes = this.#notesOf(part);

      const annotations = () => [
        ...notes.map((note) => ({ ...annotationOf(note), metadata: note })),
        ...this.comments
          .filter((comment) => comment.path === part.path)
          .map(({ path, side, line }) => ({
            side:
              side === "old" ? ("deletions" as const) : ("additions" as const),
            lineNumber: line,
            metadata: { comment: true as const, path, side, line },
          })),
      ];

      const diffs = files.map((file) => {
        const holder = document.createElement("div");

        target.append(holder);

        const diff = new FileDiff<ReviewNote | CommentSlot>({
          diffStyle: "unified",
          overflow: "wrap",
          disableFileHeader: true,
          ...(this.commentable && {
            onLineClick: ({ annotationSide, lineNumber }) =>
              this.#press({
                path: part.path,
                side: annotationSide === "deletions" ? "old" : "new",
                line: lineNumber,
              }),
          }),
          themeType: schemeOf(this),
          unsafeCSS: this.commentable
            ? `${groundwork}
              [data-line] { cursor: pointer; }
              [data-line]:focus-visible {
                outline: 2px solid var(--gw-color-accent);
                outline-offset: -2px;
              }`
            : groundwork,
          renderAnnotation: ({ metadata }) => {
            if ("comment" in metadata)
              return this.#fields.field(
                metadata,
                this.comments.find(
                  (each) => spotKey(each) === spotKey(metadata),
                )?.text ?? "",
              );

            const card = document.createElement("div");

            render(noteCard(metadata, true), card);

            return card;
          },
          // A line folded or left out of this view has no slot, so its note goes above the file
          onPostRender: (container, _, phase) => {
            if (phase === "unmount" || generation !== this.#generation) return;

            if (this.commentable && container.shadowRoot !== null)
              keyboardLines(container.shadowRoot, part.path, (spot) =>
                this.#press(spot),
              );

            this.#above(
              at,
              notes.filter((note) => {
                const { side, lineNumber } = annotationOf(note);

                return (
                  container.shadowRoot?.querySelector(
                    `slot[name="annotation-${side}-${lineNumber}"]`,
                  ) == null
                );
              }),
            );
          },
        });

        diff.render({
          fileDiff: file,
          containerWrapper: holder,
          lineAnnotations: annotations(),
        });

        return diff;
      });

      this.#drawn.set(at, {
        annotate: () => {
          for (const each of diffs) {
            each.setLineAnnotations(annotations());
            each.rerender();
          }
        },
        cleanUp: () => {
          for (const each of diffs) each.cleanUp();
          this.#above(at, []);
        },
        setThemeType: (scheme) => {
          for (const each of diffs) each.setThemeType(scheme);
        },
      });
    } catch {
      if (generation !== this.#generation) return;

      const raw = document.createElement("pre");

      raw.className = "raw";
      raw.textContent = part.patch;
      target.replaceChildren(raw);
      this.#above(at, this.#notesOf(part));
    }
  }

  /**
   * What sem-jiff found in a file, as its header says it: how many changes
   * to read, which alter what the code does, and how many to skim, which
   * keep its meaning, such as a move, a rename or a reformat.
   */
  #found(part: Part) {
    const semantic = this.#semanticOf(part);

    if (semantic === undefined) return nothing;

    return html`<span
      class="found"
      title="What sem-jiff found: changes to read alter what the code does; changes to skim keep its meaning, such as a move, a rename or a reformat"
      >${semantic.read} to
      read${semantic.skim === 0 ? "" : `, ${semantic.skim} to skim`}</span
    >`;
  }

  /** Semantic or plain, with Semantic greyed out and its reason given when there is no sem-jiff data. */
  #switch() {
    const unavailable = this.semantic.length === 0;

    return html`<gw-segmented
        size="small"
        label="Diff"
        .value=${this.#shown}
        .options=${views.map((view) => ({
          value: view.value,
          label: view.label,
          description:
            unavailable && view.value === "semantic"
              ? noSemantic
              : view.description,
          disabled: unavailable && view.value === "semantic",
        }))}
        @change=${(event: Event) => {
          const value =
            event.currentTarget instanceof GwSegmented
              ? event.currentTarget.value
              : "";

          const chosen = views.find((view) => view.value === value);

          if (chosen === undefined) return;

          this.view = chosen.value;
          storage.set(viewKey, chosen.value);
        }}
      ></gw-segmented>
      ${
        this.semantic.length === 0
          ? html`<span class="description">${noSemantic}</span>`
          : nothing
      }`;
  }

  /** What the Copy button says: Copy, then what came of it for a moment. */
  #copyLabel() {
    const { state } = this.#copying;

    if (state === "copied") return "Copied";

    return state === "failed" ? "Couldn't copy" : "Copy";
  }

  /** Copies the whole patch. */
  #copyButton() {
    const state = this.#copying.state;

    return html`<gw-button
      class="copy"
      size="small"
      appearance="outlined"
      variant="neutral"
      icon=${state === "copied" ? copiedIcon : copyIcon}
      data-copy
      @click=${() => void this.#copying.copy(this.patch)}
      >${this.#copyLabel()}</gw-button
    >`;
  }

  #tools() {
    return html`<div class="tools" data-tools>
      ${this.controls ? this.#switch() : nothing}
      ${this.copy ? this.#copyButton() : nothing}
    </div>`;
  }

  #fold(part: Part, at: number) {
    const explained = this.#explainedOf(part);
    const count = explained?.notes.length ?? 0;

    return html`<details
      data-at=${at}
      data-name=${part.name}
      ?open=${this.opened.has(at)}
      @toggle=${(event: Event) => {
        if (!(event.currentTarget instanceof HTMLDetailsElement)) return;

        const open = event.currentTarget.open;

        if (open === this.opened.has(at)) return;

        const next = new Set(this.opened);

        if (open) next.add(at);
        else next.delete(at);

        this.opened = next;
      }}
    >
      <summary>
        <span class="name" title=${part.name}>${part.name}</span>
        ${this.#found(part)}
        ${
          count === 0
            ? nothing
            : html`<span class="found" data-note-count
                >${count} ${count === 1 ? "note" : "notes"}</span
              >`
        }
        <span class="added">+${part.additions}</span>
        <span class="removed">−${part.deletions}</span>
      </summary>
      ${
        part.warning === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-unreadable
              >${part.warning}</gw-alert
            >`
      }
      ${
        explained === undefined
          ? nothing
          : html`<div class="about" data-about>
              <gw-markdown .content=${explained.summary}></gw-markdown>
            </div>`
      }
      ${
        part.note === undefined
          ? html`<div class="unplaced" data-at=${at}></div>
              <div class="code" data-at=${at}></div>`
          : html`<p class="kept" data-kept-none>
              ${
                this.fromGithub
                  ? `Not shown: ${part.note}.`
                  : `Upkeep kept none of this file: ${part.note}. It lands from the kept worktree.`
              }
            </p>`
      }
    </details>`;
  }

  override render() {
    return html`${this.controls || this.copy ? this.#tools() : nothing}
    ${this.#parts.map((part, at) => this.#fold(part, at))}`;
  }
}

if (customElements.get("upkeep-diff") === undefined)
  customElements.define("upkeep-diff", UpkeepDiff);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-diff": UpkeepDiff;
  }
}
