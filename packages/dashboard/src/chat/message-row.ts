/**
 * One message as both chats draw it: the bubble for what the person said, the
 * header with who, when and Copy, and the reading width. The page draws the
 * element around it, marked `data-row="mine"` or `data-row="reply"`, and
 * passes every word.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { CopyFeedback } from "@timmo001/groundwork-ui/copy.ts";
import { css, html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { phCheck, phCopy } from "../icons.ts";

export const messageRowStyles = css`
  /* The chat box's own width, so their edges line up */
  :host {
    --reading: 60rem;
  }

  .column {
    max-width: var(--reading);
    margin-inline: auto;
  }

  [data-row] {
    min-width: 0;
    overflow-wrap: anywhere;
    border-radius: var(--gw-radius-panel, 0.5rem);
  }

  [data-row="reply"] {
    padding: var(--gw-space-1, 0.25rem) 0;
  }

  [data-row="mine"] {
    max-inline-size: min(100%, 44rem);
    margin-inline-start: auto;
    padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
    background: var(--gw-color-fill-accent-quiet, rgb(128 128 255 / 0.15));
  }

  [data-row] > header {
    display: flex;
    gap: var(--gw-space-2, 0.5rem);
    align-items: center;
    min-height: 1.75rem;
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  [data-row] > header strong {
    font-weight: var(--gw-font-weight-strong, 600);
  }

  [data-row] > header time {
    color: var(--gw-color-text-secondary, GrayText);
  }

  [data-row] > header .copy {
    margin-inline-start: auto;
    opacity: 0;
    transition: opacity var(--gw-motion-fast, 120ms);
  }

  /* Read out, never seen */
  .copy-status {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  /* Forced colours drop the fill that marks what the person said */
  @media (forced-colors: active) {
    [data-row="mine"] {
      border: 1px solid;
    }
  }

  [data-row]:hover > header .copy,
  [data-row]:focus-within > header .copy,
  .copy:focus-visible,
  .copy[data-copied] {
    opacity: 1;
  }

  @media (hover: none) {
    [data-row] > header .copy {
      opacity: 1;
    }
  }
`;

export const messageHeader = ({
  author,
  at,
  time,
  copy,
}: {
  readonly author: string;
  /** When it was said, as a machine reads it. */
  readonly at: string;
  /** The same as the person reads it. */
  readonly time: string;
  readonly copy: unknown;
}) =>
  html`<header>
    <strong>${author}</strong>
    <time datetime=${at}>${time}</time>
    ${copy}
  </header>`;

/** The Copy buttons of a page's messages, one of which may be showing its check. */
export class Copies {
  private copied: string | undefined;

  private readonly feedback = new CopyFeedback((state) => {
    if (state === "idle") this.show(undefined);
  });

  private readonly page: { requestUpdate(): void };

  private readonly words: {
    readonly copy: string;
    readonly copied: string;
  };

  private readonly failed: () => void;

  constructor(
    page: { requestUpdate(): void },
    words: { readonly copy: string; readonly copied: string },
    failed: () => void,
  ) {
    this.page = page;
    this.words = words;
    this.failed = failed;
  }

  /** Shows the check on the message under `key`, or on none. */
  show(key: string | undefined) {
    if (this.copied === key) return;

    this.copied = key;
    this.page.requestUpdate();
  }

  /** The button that copies a message's text, or none when it has none. */
  button(key: string, text: string) {
    if (text === "") return nothing;

    const done = this.copied === key;

    // Its name stays put, or a log around it reads the change out as well
    return html`<gw-button
      class="copy"
      size="xs"
      appearance="plain"
      variant="neutral"
      labels="hide"
      icon=${done ? phCheck : phCopy}
      ?data-copied=${done}
      data-copy
      @click=${() => this.copy(key, text)}
      >${this.words.copy}</gw-button
    >`;
  }

  /** Says a copy worked, to a screen reader. Drawn once, outside any log. */
  status() {
    return html`<span class="copy-status" role="status"
      >${
        this.copied === undefined
          ? nothing
          : // A new node for each message, so a second copy is said too
            keyed(this.copied, html`<span>${this.words.copied}</span>`)
      }</span
    >`;
  }

  private copy(key: string, text: string) {
    void this.feedback.copy(text).then((worked) => {
      if (worked) this.show(key);
      else this.failed();
    });
  }
}
