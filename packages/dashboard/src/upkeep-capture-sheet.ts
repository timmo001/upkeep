/**
 * `upkeep-capture-sheet`: the one Capture sheet, owned by the app frame so it
 * opens over any page. The menu's Capture item, the `c` shortcut, the
 * `captureSheetRequest` atom (shared links, PWA shares) and the `/capture`
 * route all open it, with optional prefill. A capture that started a session
 * leaves the chat to pick it up.
 */
import { ContextProvider } from "@lit/context";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { shortcutKey } from "@timmo001/groundwork-ui/keys.ts";
import { Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController } from "./AtomController.ts";
import {
  captureLaunchedEvent,
  type CapturePrefill,
  chatSessionKey,
} from "./capture.ts";
import { reposContext } from "./contexts.ts";
import { chatHref } from "./hrefs.ts";
import { captureSheetRequest, navigate, repos, route } from "./upkeep.ts";
import { UpkeepCapture } from "./upkeep-capture.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";

const decodeLaunched = Schema.decodeUnknownOption(
  Schema.Struct({
    taskId: Schema.String,
    sessionId: Schema.NullOr(Schema.String),
  }),
);

export class UpkeepCaptureSheet extends LitElement {
  static override styles = css`
    gw-sheet.capture {
      --gw-sheet-width: min(34rem, 100vw);
    }
  `;

  readonly #route = new AtomController(this, () => route);

  readonly #request = new AtomController(this, () => captureSheetRequest);

  readonly #repos = new AtomController(this, () => repos);

  readonly #reposProvider = new ContextProvider(this, {
    context: reposContext,
    initialValue: [],
  });

  #sheet: GwSheet | undefined;

  #panel: UpkeepCapture | undefined;

  #seenRequest = 0;

  #seenRoute: unknown;

  /** A prefill waiting for the sheet to mount, then opened in `updated`. */
  #pending: CapturePrefill | null = null;

  readonly #onKeydown = (event: KeyboardEvent) => {
    if (shortcutKey(event) === "c") {
      event.preventDefault();
      this.#open();
    }
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("keydown", this.#onKeydown);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("keydown", this.#onKeydown);
  }

  override willUpdate() {
    if (AsyncResult.isSuccess(this.#repos.value))
      this.#reposProvider.setValue(this.#repos.value.value);

    const current = this.#route.value;

    if (current !== this.#seenRoute) {
      this.#seenRoute = current;

      if (Predicate.isTagged(current, "Capture")) this.#pending = current;
    }

    if (this.#request.value.seq !== this.#seenRequest) {
      this.#seenRequest = this.#request.value.seq;
      this.#pending = this.#request.value.prefill;
    }
  }

  override updated() {
    if (this.#pending === null || this.#sheet === undefined) return;

    const pending = this.#pending;

    this.#pending = null;
    this.#open(pending);
  }

  #open(prefill?: CapturePrefill) {
    this.#sheet?.show();
    void this.updateComplete.then(() => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          this.#panel?.prepare(prefill);
        });
      });
    });
  }

  #leaveCaptureRoute() {
    if (Predicate.isTagged(this.#route.value, "Capture")) navigate(chatHref);
  }

  override render() {
    return html`<gw-sheet
      class="capture"
      heading="Capture"
      wide-side="end"
      live
      ${ref((element) => {
        this.#sheet = element instanceof GwSheet ? element : undefined;
      })}
      @close=${() => this.#leaveCaptureRoute()}
      @task-captured=${(event: Event) => {
        const detail =
          event instanceof CustomEvent
            ? decodeLaunched(event.detail)
            : Option.none();

        this.#sheet?.close();

        const session = Option.isSome(detail)
          ? (detail.value.sessionId ?? "")
          : "";

        if (session === "") localStorage.removeItem(chatSessionKey);
        else localStorage.setItem(chatSessionKey, session);

        window.dispatchEvent(new CustomEvent(captureLaunchedEvent));

        if (!Predicate.isTagged(this.#route.value, "Chat")) navigate(chatHref);
      }}
    >
      <upkeep-capture
        ${ref((element) => {
          this.#panel = element instanceof UpkeepCapture ? element : undefined;
        })}
      ></upkeep-capture>
    </gw-sheet>`;
  }
}

customElements.define("upkeep-capture-sheet", UpkeepCaptureSheet);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-capture-sheet": UpkeepCaptureSheet;
  }
}
