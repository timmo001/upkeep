/**
 * `upkeep-worker-preview`: a live peek at one worker's chat under its row in
 * the task drawer, so it can be followed without leaving the chat that's
 * open. Folded it shows the latest few messages and the step the worker is
 * on; expanded it scrolls through more of the conversation inside the drawer.
 *
 * It draws with the main chat's `TurnRenderer` and live leaves, and reads the
 * same chat atoms (`chatTranscript`, `chatLive`, `chatStatus`) under a
 * preview key, so it reads only the session's latest few messages and follows
 * its events on the page's one chat events connection, beside the main chat's.
 * It follows while its drawer is open and lets go when it closes. A finished
 * worker (`live` off) has nothing new to stream, so its preview reads the chat
 * once and follows nothing.
 */
import { ContextConsumer, ContextProvider } from "@lit/context";
import { type Api, Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, type PropertyValues } from "lit";
import { guard } from "lit/directives/guard.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { registry } from "./AtomController.ts";
import {
  displayKey,
  messageStyles,
  TurnRenderer,
  workBlockStyles,
  workCollapseStyles,
  WorkHoldController,
  workHoldContext,
} from "./chat-turn.ts";
import {
  chatLiveContext,
  chatSettingsContext,
  chatStatusContext,
  emptyLinker,
  emptyStatus,
  linkerContext,
} from "./contexts.ts";
import { phCaretDown, phCaretUp } from "./icons.ts";
import { shared } from "./ui.ts";
import {
  chatLive,
  chatPreviewKey,
  chatSnapshot,
  chatStatus,
  chatTranscript,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";

/** How many of the latest messages each state shows. */
const folded = 3;
const unfolded = 40;

/**
 * How many of the session's latest messages of each kind each state reads,
 * each of the agent's steps counting as one, so a preview never reads the
 * whole chat.
 */
const foldedRead = 12;
const unfoldedRead = 80;

/** How near the bottom counts as following the newest, in pixels. */
const nearBottom = 32;

/** What the preview has to show: still loading, unreadable, or the messages. */
type Feed =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ready";
      readonly messages: ReadonlyArray<Api.ChatMessage>;
      readonly unavailable: string | null;
    };

const loading: Feed = { kind: "loading" };
const failed: Feed = { kind: "failed" };

/** A read of the chat, live or once, as the preview's feed. */
const feedOf = <A>(
  result: AsyncResult.AsyncResult<A, unknown>,
  messagesOf: (value: A) => Feed,
): Feed =>
  AsyncResult.isSuccess(result)
    ? messagesOf(result.value)
    : AsyncResult.isFailure(result)
      ? failed
      : loading;

const fromTranscript = (value: {
  readonly messages: ReadonlyArray<Api.ChatMessage>;
  readonly unavailable: string | null;
}): Feed => ({ kind: "ready", ...value });

const fromChat = (value: Api.Chat): Feed => ({
  kind: "ready",
  messages: value.messages,
  unavailable: null,
});

export class UpkeepWorkerPreview extends LitElement {
  static override properties = {
    sessionId: { attribute: false },
    live: { attribute: false },
    expanded: { type: Boolean, reflect: true },
  };

  static override styles = [
    shared,
    workBlockStyles,
    workCollapseStyles,
    messageStyles,
    css`
      :host {
        display: block;
        grid-column: 1 / -1;
        font-size: var(--gw-font-size-s);
      }

      .feed {
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
        max-block-size: 13rem;
        overflow: hidden;
        padding: var(--gw-space-2) var(--gw-space-3);
        border-radius: var(--gw-radius-control);
        background: var(
          --gw-color-surface-lower,
          var(--gw-color-fill-neutral-resting)
        );
        mask-image: linear-gradient(to bottom, transparent, black 2.5rem);
      }

      :host([expanded]) .feed {
        display: block;
        max-block-size: min(32rem, 60dvh);
        overflow-y: auto;
        overscroll-behavior: contain;
        mask-image: none;
      }

      .messages {
        display: flex;
        flex-direction: column;
      }

      .message + .message.user {
        margin-block-start: var(--gw-space-4);
      }

      .message.user {
        max-inline-size: 92%;
      }

      .quiet {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .fold {
        display: flex;
        justify-content: flex-end;
      }
    `,
  ];

  declare sessionId: string;

  /** Follow the chat as it streams; off for a finished worker, read once. */
  declare live: boolean;

  declare expanded: boolean;

  constructor() {
    super();
    this.sessionId = "";
    this.live = true;
    this.expanded = false;
  }

  /** This worker's streamed parts and working lane, for the shared live leaves. */
  readonly #liveProvider = new ContextProvider(this, {
    context: chatLiveContext,
    initialValue: [],
  });

  readonly #statusProvider = new ContextProvider(this, {
    context: chatStatusContext,
    initialValue: emptyStatus,
  });

  readonly #settings = new ContextConsumer(this, {
    context: chatSettingsContext,
    subscribe: true,
  });

  readonly #linker = new ContextConsumer(this, {
    context: linkerContext,
    subscribe: true,
  });

  get #display() {
    return this.#settings.value ?? Domain.defaultChatSettings;
  }

  /** Per-message toggle versions, so a disclosure redraws only its message. */
  readonly #versions = new Map<string, number>();

  #bump(messageIds: Iterable<string>) {
    for (const id of messageIds)
      this.#versions.set(id, (this.#versions.get(id) ?? 0) + 1);

    this.requestUpdate();
  }

  /**
   * This preview's own hold-and-close timer, shared with its live leaf, so a
   * block it holds open and then closes redraws only the preview.
   */
  readonly #hold = new WorkHoldController((messageIds) =>
    this.#bump(messageIds),
  );

  readonly #holdProvider = new ContextProvider(this, {
    context: workHoldContext,
    initialValue: this.#hold,
  });

  readonly #turns = new TurnRenderer(
    () => this.#display,
    () => this.#holdProvider.value,
    (messageId) => this.#bump(messageId === null ? [] : [messageId]),
  );

  #feedState: Feed = loading;

  /** What the subscriptions are for (session and mode), or null while none are held. */
  #subscribed: string | null = null;

  #release: Array<() => void> = [];

  /** The session the feed shows, so a read for more of it keeps it on screen meanwhile. */
  #feedSession = "";

  /** Show a read of the feed, keeping what's shown of the same session while more loads. */
  #showFeed(next: Feed) {
    if (
      next.kind === "loading" &&
      this.#feedState.kind === "ready" &&
      this.#feedSession === this.sessionId
    )
      return;

    this.#feedState = next;
    this.#feedSession = this.sessionId;
    this.requestUpdate();
  }

  /**
   * Hold the session's atoms while the preview is on the page, which is while
   * its drawer is open: every preview in the drawer follows at once, so
   * scrolling it never changes what the page's events stream carries.
   */
  #follow() {
    const session = this.sessionId;
    const shown = this.isConnected && session !== "";

    const key = chatPreviewKey(
      session,
      this.expanded ? unfoldedRead : foldedRead,
    );

    const want = shown ? `${this.live ? "live" : "once"}:${key}` : null;

    if (want === this.#subscribed) return;

    this.#letGo();

    if (want === null) return;

    this.#subscribed = want;

    if (!this.live) {
      // Finished: one read of the chat, no events stream
      const snapshot = chatSnapshot(key);

      this.#release = [
        registry.subscribe(snapshot, (value) =>
          this.#showFeed(feedOf(value, fromChat)),
        ),
      ];
      this.#showFeed(feedOf(registry.get(snapshot), fromChat));
      this.#liveProvider.setValue([]);
      this.#statusProvider.setValue(emptyStatus);

      return;
    }

    const transcript = chatTranscript(key);
    const live = chatLive(key);
    const status = chatStatus(key);

    this.#release = [
      registry.subscribe(transcript, (value) =>
        this.#showFeed(feedOf(value, fromTranscript)),
      ),
      registry.subscribe(live, (parts) => this.#liveProvider.setValue(parts)),
      registry.subscribe(status, (slice) =>
        this.#statusProvider.setValue(slice),
      ),
    ];
    this.#showFeed(feedOf(registry.get(transcript), fromTranscript));
    this.#liveProvider.setValue(registry.get(live));
    this.#statusProvider.setValue(registry.get(status));
  }

  #letGo() {
    for (const release of this.#release) release();

    this.#release = [];
    this.#subscribed = null;
  }

  /** Whether the expanded feed follows the newest, until scrolled up. */
  #pinned = true;

  #feed: HTMLElement | undefined;

  readonly #grown = new ResizeObserver(() => this.#keepPinned());

  readonly #bindFeed = (element: Element | undefined) => {
    if (element === this.#feed) return;

    this.#grown.disconnect();
    this.#feed = element instanceof HTMLElement ? element : undefined;

    const content = this.#feed?.firstElementChild;

    if (content !== null && content !== undefined) this.#grown.observe(content);
  };

  #keepPinned() {
    if (this.expanded && this.#pinned && this.#feed !== undefined)
      this.#feed.scrollTop = this.#feed.scrollHeight;
  }

  readonly #onScroll = () => {
    const feed = this.#feed;

    if (feed === undefined || !this.expanded) return;

    this.#pinned =
      feed.scrollHeight - feed.scrollTop - feed.clientHeight <= nearBottom;
  };

  override connectedCallback() {
    super.connectedCallback();
    this.#follow();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#grown.disconnect();
    this.#feed = undefined;
    this.#letGo();
    this.#hold.clear();
  }

  override willUpdate(changed: PropertyValues<this>) {
    if (
      changed.has("sessionId") ||
      changed.has("live") ||
      changed.has("expanded")
    )
      this.#follow();

    if (changed.has("expanded")) this.#pinned = true;

    // Hold and close work blocks for as long as the chat's settings say
    const { holdSeconds, closeMs } = this.#display;

    this.#hold.configure(holdSeconds, closeMs);
    this.style.setProperty("--work-close-ms", `${closeMs}ms`);
  }

  override updated() {
    this.#keepPinned();
  }

  #renderFeed() {
    const feed = this.#feedState;

    if (feed.kind === "loading")
      return html`<p class="quiet">Loading the chat…</p>`;

    if (feed.kind === "failed")
      return html`<p class="quiet">This chat can't be read right now.</p>`;

    const { messages, unavailable } = feed;

    if (unavailable !== null) return html`<p class="quiet">${unavailable}</p>`;

    const linker = this.#linker.value ?? emptyLinker;
    const shown = messages.slice(-(this.expanded ? unfolded : folded));

    return html`<div class="messages">
      ${
        messages.length === 0
          ? html`<p class="quiet">Nothing said yet.</p>`
          : repeat(
              shown,
              (message) => message.id,
              (message) =>
                guard(
                  [
                    message,
                    linker.key,
                    this.#versions.get(message.id) ?? 0,
                    displayKey(message, this.#display),
                  ],
                  () => this.#turns.message(message, linker),
                ),
            )
      }
      <upkeep-chat-live></upkeep-chat-live>
      <upkeep-chat-status></upkeep-chat-status>
    </div>`;
  }

  override render() {
    return html`<div
        class="feed"
        role="log"
        aria-label="Latest from this worker's chat"
        ${ref(this.#bindFeed)}
        @scroll=${this.#onScroll}
      >
        ${this.#renderFeed()}
      </div>
      <div class="fold">
        <gw-button
          size="xs"
          appearance="plain"
          variant="neutral"
          icon=${this.expanded ? phCaretUp : phCaretDown}
          aria-expanded=${String(this.expanded)}
          @click=${() => {
            this.expanded = !this.expanded;
          }}
          >${this.expanded ? "Show less" : "Show more"}</gw-button
        >
      </div>`;
  }
}

customElements.define("upkeep-worker-preview", UpkeepWorkerPreview);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-worker-preview": UpkeepWorkerPreview;
  }
}
