/**
 * `upkeep-diff`: a pull request's unified diff, file by file, drawn by
 * `@pierre/diffs`, the library Plannotator's diff viewer is built on. Each
 * file folds, a small one starting open, and is only drawn once it's opened,
 * so a page pays for the highlighter only when there's a diff to read. The
 * library loads on first use.
 */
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
    `,
  ];

  /** The unified diff, as GitHub gives it. */
  declare patch: string;

  /** The files opened so far, by name, which stay drawn once they are. */
  declare opened: ReadonlySet<string>;

  constructor() {
    super();
    this.patch = "";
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

  /** Draw one file's diff into its fold, loading the library the first time. */
  async #draw(part: Part, target: HTMLElement) {
    // Taken at once, so a second update doesn't draw it twice
    this.#drawn.set(part.name, { cleanUp: () => {} });

    const { FileDiff, parsePatchFiles } = await import("@pierre/diffs");
    const [file] = parsePatchFiles(part.patch).flatMap((each) => each.files);

    if (file === undefined) return;

    const diff = new FileDiff({
      diffStyle: "unified",
      overflow: "wrap",
      disableFileHeader: true,
    });

    diff.render({ fileDiff: file, containerWrapper: target });
    this.#drawn.set(part.name, { cleanUp: () => diff.cleanUp() });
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
