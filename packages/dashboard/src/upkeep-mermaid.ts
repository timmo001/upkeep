/**
 * `upkeep-mermaid`: a Mermaid diagram from a `mermaid` code block, drawn as
 * GitHub draws one. Like the Home Assistant frontend's, Mermaid loads only
 * when a diagram shows, draws with strict security, so a label can't run
 * anything, lays out with dagre (ELK is copyleft and left out of the build),
 * and draws one diagram at a time, as its options are global. A diagram that
 * can't be drawn shows its source, with why.
 */
import { css, html, LitElement, nothing } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";

/** The diagrams drawn so far, by theme and source, so a redraw is free. */
const drawn = new Map<string, string>();

let queue: Promise<unknown> = Promise.resolve();
let count = 0;

/** Whether the page is dark, as the theme around it says. */
const isDark = (element: Element) => {
  const scheme = getComputedStyle(element).colorScheme;

  if (scheme.includes("dark") && !scheme.includes("light")) return true;

  if (scheme.includes("light") && !scheme.includes("dark")) return false;

  return matchMedia("(prefers-color-scheme: dark)").matches;
};

/** Draw one diagram, after any before it, as SVG. */
const draw = (source: string, dark: boolean) => {
  const result = queue.then(async () => {
    const key = `${dark ? "dark" : "light"}\n${source}`;
    const cached = drawn.get(key);

    if (cached !== undefined) return cached;

    const { default: mermaid } = await import("mermaid");

    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      layout: "dagre",
      theme: dark ? "dark" : "default",
    });

    count += 1;

    // Mermaid measures text in the page, so it draws out of sight
    const container = document.createElement("div");

    container.style.cssText =
      "position: fixed; top: 0; left: 0; width: 100%; visibility: hidden; pointer-events: none;";
    document.body.append(container);

    try {
      const { svg } = await mermaid.render(
        `upkeep-mermaid-${count}`,
        source,
        container,
      );

      drawn.set(key, svg);

      return svg;
    } finally {
      container.remove();
    }
  });

  // One that fails mustn't stop the ones after it
  queue = result.catch(() => undefined);

  return result;
};

export class UpkeepMermaid extends LitElement {
  static override properties = {
    svg: { state: true },
    error: { state: true },
  };

  static override styles = css`
    :host {
      display: block;
      overflow: auto;
    }

    svg {
      max-width: 100%;
      height: auto;
    }

    pre {
      overflow: auto;
      font-family: var(--gw-font-mono);
      font-size: 0.875em;
    }

    .error {
      color: light-dark(#d1242f, #f85149);
    }
  `;

  declare svg: string | undefined;

  declare error: string | undefined;

  /** The diagram's source, its text when it was put on the page. */
  #source = "";

  override connectedCallback() {
    super.connectedCallback();
    this.#source ||= this.textContent ?? "";

    draw(this.#source, isDark(this)).then(
      (svg) => {
        this.svg = svg;
      },
      (cause: unknown) => {
        this.error = cause instanceof Error ? cause.message : String(cause);
      },
    );
  }

  override render() {
    if (this.svg !== undefined) return html`${unsafeHTML(this.svg)}`;

    if (this.error !== undefined) {
      return html`<p class="error">Couldn't draw this diagram: ${this.error}</p>
        <pre>${this.#source}</pre>`;
    }

    return nothing;
  }
}

customElements.define("upkeep-mermaid", UpkeepMermaid);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-mermaid": UpkeepMermaid;
  }
}
