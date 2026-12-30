/**
 * The Reload prompt (release-17: 3l), `<upkeep-reload>`, for a page that's on
 * another build than the server it talks to (`version.ts` says so with a
 * `versionChangedEvent` on the window). Nothing reloads by itself: a page
 * that's reloaded under someone mid-edit loses what they were doing.
 *
 * Groundwork's `gw-banner` sits above the app's content, which a sheet's
 * scrim and surface in the top layer cover, and Groundwork has nothing that
 * stays pressable over a `gw-sheet`: a toast is non-interactive. So the bar is
 * a manual popover, in the top layer itself and raised above whatever opened
 * before it (`raise`, which the page calls as a sheet opens), pinned to the
 * bottom of the window: a sheet's own heading and its close button sit at its
 * top, which a bar there would hide. The element holds the room it takes in
 * the page's layout, so the page sits above it rather than under it.
 */
// Up front, not on demand: after an update their chunks are gone from the server
import "@timmo001/groundwork-ui/define/gw-banner.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { versionChangedEvent } from "./version.ts";

const decodeRunning = Schema.decodeUnknownOption(Schema.String);

/** Fetches the new build before reloading, so the reload lands on it and not on a cached shell. */
const reload = async () => {
  const registration = await navigator.serviceWorker
    ?.getRegistration()
    .catch(() => undefined);

  await registration?.update().catch(() => undefined);

  location.reload();
};

export class Reload extends LitElement {
  static override readonly properties = {
    message: { type: String },
    running: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: block;
    }

    /* The Popover API's own styles centre it in the window; this pins it to
       the bottom, the full width, over everything else in the top layer */
    .bar {
      position: fixed;
      inset: auto 0 0;
      width: auto;
      max-width: none;
      height: auto;
      padding: 0 0 env(safe-area-inset-bottom);
      margin: 0;
      overflow: visible;
      color: inherit;
      background: var(--gw-color-surface-default);
      border: 0;
    }
  `;

  declare message: string;
  declare running: string | undefined;

  /** The page's say before it reloads: it calls `proceed` once nothing typed would be lost. */
  leave: (proceed: () => void) => void = (proceed) => proceed();

  private readonly bar = createRef<HTMLDivElement>();

  private readonly size = new ResizeObserver(([entry]) => {
    const height = `${entry?.target.getBoundingClientRect().height ?? 0}px`;

    this.style.blockSize = height;
    // A bottom sheet's discard question stays above the bar (App's styles)
    document.documentElement.style.setProperty("--upkeep-reload-size", height);
  });

  constructor() {
    super();
    this.message = "Upkeep on Station has changed. Reload to match it.";
    this.running = undefined;
  }

  private readonly onChanged = (event: Event) => {
    const running = Option.getOrUndefined(
      decodeRunning(event instanceof CustomEvent ? event.detail : undefined),
    );

    if (running === undefined) return;

    this.running = running;
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(versionChangedEvent, this.onChanged);
    // A dialog or command menu opening takes the top layer too
    document.addEventListener("gw-dialog-open", this.onDialog);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener(versionChangedEvent, this.onChanged);
    document.removeEventListener("gw-dialog-open", this.onDialog);
    this.size.disconnect();
  }

  private readonly onDialog = () => this.raise();

  /** Puts the bar over whatever has opened in the top layer since it showed. */
  raise() {
    const bar = this.bar.value;

    if (bar === undefined || !bar.matches(":popover-open")) return;

    bar.hidePopover();
    bar.showPopover();
  }

  override updated() {
    const bar = this.bar.value;

    if (bar === undefined) return;

    if (!bar.matches(":popover-open")) bar.showPopover();

    this.size.observe(bar);
  }

  override render() {
    if (this.running === undefined) return nothing;

    return html`<div
      class="bar"
      popover="manual"
      data-reload-prompt=${this.running}
      ${ref(this.bar)}
    >
      <gw-banner tone="warning" urgent open>
        <span>${this.message}</span>
        <gw-button
          slot="actions"
          size="small"
          data-reload
          @click=${() => this.leave(() => void reload())}
          >Reload</gw-button
        >
      </gw-banner>
    </div>`;
  }
}

customElements.define("upkeep-reload", Reload);
