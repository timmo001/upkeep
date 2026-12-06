/**
 * `upkeep-diff`: a pull request's unified diff, file by file, drawn by
 * `@pierre/diffs`, the library Plannotator's diff viewer is built on, in
 * Plannotator's build that draws semantic diffs. By default a file sem-jiff
 * read is drawn semantically, with moved, renamed and reformatted code
 * labelled and folded and a header saying what's to read and what's to skim;
 * the plain view is GitHub's line diff. Each file folds, a small one starting
 * open, and is only drawn once it's opened, so a page pays for the
 * highlighter only when there's a diff to read. The library loads on first
 * use.
 */
import type { Domain } from "@upkeep/api";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { shared } from "./ui.ts";

/** Files with more changed lines than this start folded. */
const openUpTo = 150;

/** Files that are generated, which start folded however small. */
const generated =
  /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*\.lock|.*\.snap)$/;

/** One file of the diff, as the list shows it before it's drawn. */
interface Part {
  readonly name: string;
  readonly additions: number;
  readonly deletions: number;
  readonly open: boolean;
  readonly patch: string;
}

/** The patch split into its files, each with its counts. */
const partsOf = (patch: string): ReadonlyArray<Part> =>
  patch
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((part) => {
      const name =
        /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ??
        /^diff --git a\/.+ b\/(.+)$/m.exec(part)?.[1] ??
        "a file";

      const lines = part.split("\n");

      const additions = lines.filter(
        (line) => line.startsWith("+") && !line.startsWith("+++"),
      ).length;

      const deletions = lines.filter(
        (line) => line.startsWith("-") && !line.startsWith("---"),
      ).length;

      return {
        name,
        additions,
        deletions,
        open: additions + deletions <= openUpTo && !generated.test(name),
        patch: part,
      };
    });

export class UpkeepDiff extends LitElement {
  static override properties = {
    patch: { attribute: false },
    semantic: { attribute: false },
    view: {},
    opened: { state: true },
  };

  static override styles = [
    shared,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      details {
        overflow: hidden;
        border: 1px solid var(--gw-color-border);
        border-radius: var(--gw-radius-panel);
      }

      summary {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        padding: var(--gw-space-2) var(--gw-space-3);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-s);
        cursor: pointer;
      }

      .name {
        overflow: hidden;
        flex: 1 1 auto;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .added {
        color: light-dark(#1a7f37, #3fb950);
      }

      .removed {
        color: light-dark(#d1242f, #f85149);
      }

      .code {
        border-top: 1px solid var(--gw-color-border);
      }

      .semantic {
        flex: none;
        color: var(--gw-color-text-secondary);
        font-family: var(--gw-font-sans, inherit);
      }
    `,
  ];

  /** The unified diff, as GitHub gives it. */
  declare patch: string;

  /** sem-jiff's semantic diff of each file it reads, by path. */
  declare semantic: ReadonlyArray<Domain.AttentionDetail["semantic"][number]>;

  /**
   * Which view draws a file sem-jiff read: `semantic`, with what moved,
   * was renamed or reformatted labelled and folded, or `plain`, GitHub's
   * line diff. A file it didn't read is plain either way.
   */
  declare view: "semantic" | "plain";

  /** The files opened so far, by name, which stay drawn once they are. */
  declare opened: ReadonlySet<string>;

  constructor() {
    super();
    this.patch = "";
    this.semantic = [];
    this.view = "semantic";
    this.opened = new Set();
  }

  #parts: ReadonlyArray<Part> = [];

  /** What drew each file, so it's cleaned up with the page. */
  readonly #drawn = new Map<string, { cleanUp: () => void }>();

  override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("patch")) {
      this.#clear();
      this.#parts = partsOf(this.patch);
      this.opened = new Set(
        this.#parts.flatMap((part) => (part.open ? [part.name] : [])),
      );
    }

    // Each open file is drawn again the other way
    if (changed.has("view") || changed.has("semantic")) this.#clear();
  }

  /** A file's semantic diff, when sem-jiff read it and the view wants it. */
  #semanticOf(part: Part) {
    return this.view === "semantic"
      ? this.semantic.find((each) => each.path === part.name)
      : undefined;
  }

  override updated() {
    for (const part of this.#parts) {
      if (!this.opened.has(part.name) || this.#drawn.has(part.name)) continue;

      const target = this.renderRoot.querySelector(
        `.code[data-name="${CSS.escape(part.name)}"]`,
      );

      if (target instanceof HTMLElement) void this.#draw(part, target);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#clear();
  }

  #clear() {
    for (const drawn of this.#drawn.values()) drawn.cleanUp();

    this.#drawn.clear();
  }

  /**
   * Draw one file's diff into its fold, loading the library the first time:
   * the semantic diff over both whole texts when there is one, as Plannotator
   * draws it, else GitHub's line diff.
   */
  async #draw(part: Part, target: HTMLElement) {
    // Taken at once, so a second update doesn't draw it twice
    this.#drawn.set(part.name, { cleanUp: () => {} });
    target.replaceChildren();

    const { FileDiff, parsePatchFiles, processFile } =
      await import("@pierre/diffs");

    const semantic = this.#semanticOf(part);

    const drawnSemantically =
      semantic === undefined
        ? undefined
        : processFile(semantic.patch, {
            oldFile: { name: semantic.oldPath, contents: semantic.oldText },
            newFile: { name: semantic.path, contents: semantic.newText },
          });

    // The engine's patch must fit the texts; when it doesn't, the plain diff
    const file =
      drawnSemantically !== undefined && !drawnSemantically.isPartial
        ? Object.assign(drawnSemantically, {
            semanticOperations: semantic?.operations,
            semanticFolds: semantic?.folds,
          })
        : parsePatchFiles(part.patch).flatMap((each) => each.files)[0];

    if (file === undefined) return;

    const diff = new FileDiff({
      diffStyle: "unified",
      overflow: "wrap",
      disableFileHeader: true,
    });

    diff.render({ fileDiff: file, containerWrapper: target });
    this.#drawn.set(part.name, { cleanUp: () => diff.cleanUp() });
  }

  /**
   * What sem-jiff found in a file, as its header says it: how many changes
   * to read, which alter what the code does, and how many to skim, which
   * keep its meaning, such as a move or a rename.
   */
  #summary(part: Part) {
    const semantic = this.#semanticOf(part);

    if (semantic === undefined) return nothing;

    return html`<span
      class="semantic"
      title="What sem-jiff found: changes to read alter what the code does; changes to skim keep its meaning, such as a move, a rename or a reformat"
      >${semantic.read} to
      read${semantic.skim === 0 ? "" : `, ${semantic.skim} to skim`}</span
    >`;
  }

  override render() {
    if (this.#parts.length === 0) return nothing;

    return this.#parts.map(
      (part) =>
        html`<details
          ?open=${this.opened.has(part.name)}
          @toggle=${(event: Event) => {
            if (
              event.currentTarget instanceof HTMLDetailsElement &&
              event.currentTarget.open &&
              !this.opened.has(part.name)
            ) {
              this.opened = new Set([...this.opened, part.name]);
            }
          }}
        >
          <summary>
            <span class="name" title=${part.name}>${part.name}</span>
            ${this.#summary(part)}
            <span class="added">+${part.additions}</span>
            <span class="removed">−${part.deletions}</span>
          </summary>
          <div class="code" data-name=${part.name}></div>
        </details>`,
    );
  }
}

customElements.define("upkeep-diff", UpkeepDiff);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-diff": UpkeepDiff;
  }
}
