/**
 * Where an open message has got to, as both chats draw it: a line along the
 * foot of the person's own bubble, and what a screen reader hears of it. The
 * server picks the words. The page draws the row around it and says its kind
 * in `data-live`.
 */
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import type { Message, MessageStatus } from "@upkeep/api/requests/Schema";
import { css, html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { phCheckCircle, phWarningCircle } from "../icons.ts";

export const messageStatusStyles = css`
  /* Read out, never seen */
  .status-said {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .msg-status {
    display: flex;
    gap: var(--gw-space-2, 0.5rem);
    align-items: center;
    /* Room for the longest of them, and no more whatever it says, so a change
       never widens the bubble */
    contain: inline-size;
    min-inline-size: min(19.5rem, 100cqw - 4.5rem);
    margin: var(--gw-space-1, 0.25rem) 0 0;
    padding-block-start: var(--gw-space-1, 0.25rem);
    border-block-start: 1px solid
      color-mix(
        in srgb,
        var(--gw-color-border-quiet, GrayText) 55%,
        transparent
      );
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
    /* One line whatever it says, so the row keeps its height */
    line-height: 1.5rem;
    white-space: nowrap;
  }

  .msg-status > span:not(.mark) {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .msg-status .mark {
    display: grid;
    flex: none;
    place-items: center;
    inline-size: 0.875rem;
    block-size: 0.875rem;
  }

  .msg-status svg {
    inline-size: 1rem;
    block-size: 1rem;
    fill: currentColor;
  }

  .msg-status gw-spinner {
    --gw-spinner-size: 0.875rem;
    --gw-motion-delay: 0ms;
  }

  .msg-status .still {
    display: none;
  }

  .msg-status:is(
      [data-status="waiting"],
      [data-status="done"],
      [data-status="problem"]
    )
    .words {
    flex: none;
    max-inline-size: 100%;
    color: var(--gw-color-text-primary, CanvasText);
    font-weight: var(--gw-font-weight-strong, 600);
  }

  .msg-status[data-status="done"] .mark {
    color: var(--gw-color-success, currentColor);
  }

  .msg-status[data-status="problem"] :is(.mark, .words) {
    color: var(--gw-color-danger, CanvasText);
  }

  .msg-status > .hint {
    font-size: var(--gw-font-size-xs, 0.75rem);
  }

  /* Too narrow for both on one line: the hint goes under, rather than be cut */
  @container (max-width: 22rem) {
    .msg-status {
      flex-wrap: wrap;
      row-gap: 0;
    }

    .msg-status > .hint {
      margin-inline-start: calc(0.875rem + var(--gw-space-2, 0.5rem));
    }
  }

  /* An outline, as a border would change the row's height */
  [data-row="mine"][data-live="problem"] {
    outline: 1px solid var(--gw-color-border-danger, GrayText);
    outline-offset: -1px;
  }

  /* Groundwork's spinner keeps turning under reduced motion */
  @media (prefers-reduced-motion: reduce) {
    .msg-status gw-spinner {
      display: none;
    }

    .msg-status .still {
      display: inline-block;
    }
  }
`;

const icon = (path: string) =>
  html`<svg viewBox="0 0 24 24"><path d=${path}></path></svg>`;

const mark = (kind: MessageStatus["kind"]) => {
  switch (kind) {
    case "working":
      return html`<gw-spinner label=""></gw-spinner
        ><gw-dot class="still" tone="accent"></gw-dot>`;
    case "queued":
      return html`<gw-dot tone="neutral"></gw-dot>`;
    case "waiting":
      return html`<gw-dot tone="warning" pulse></gw-dot>`;
    case "done":
      return icon(phCheckCircle);
    case "problem":
      return icon(phWarningCircle);
  }
};

/** Silent in the thread's log: `StatusAnnouncer` says what changes. */
export const messageStatus = (status: MessageStatus | undefined) =>
  status === undefined
    ? nothing
    : html`<p class="msg-status" data-status=${status.kind} aria-live="off">
        <span class="mark" aria-hidden="true">${mark(status.kind)}</span>
        <span class="words">${status.text}</span>
        ${
          // Waiting for the server sends it by itself, so sending again would double it
          status.text === "Something went wrong"
            ? html`<span class="hint">Try sending again</span>`
            : nothing
        }
      </p>`;

/** How long after one step of work another can be said. */
const apart = 8000;

type Statused = Pick<Message, "id" | "status">;

/** Picks what a screen reader hears of the statuses, so they never stream. */
export class StatusAnnouncer {
  private heard = new Map<string, MessageStatus>();

  private stepped = Number.NEGATIVE_INFINITY;

  private said = "";

  private turn = 0;

  /** Takes in what was there as the page opened, which isn't news. */
  seed(messages: ReadonlyArray<Statused>) {
    for (const { id, status } of messages)
      if (status !== undefined) this.heard.set(id, status);
  }

  /** The words to say now, if any. A status that goes says nothing. */
  hear(messages: ReadonlyArray<Statused>, now: number) {
    const heard = new Map<string, MessageStatus>();
    const words = new Set<string>();

    for (const { id, status } of messages) {
      if (status === undefined) continue;

      heard.set(id, status);

      const last = this.heard.get(id);

      if (last?.kind === status.kind && last.text === status.text) continue;

      // One step of work giving way to the next is what comes in streams
      if (last?.kind === "working" && status.kind === "working") {
        if (now - this.stepped < apart) continue;

        this.stepped = now;
      }

      words.add(status.text);
    }

    this.heard = heard;

    if (heard.size === 0) this.said = "";

    if (words.size === 0) return undefined;

    this.said = [...words].join(". ");
    this.turn += 1;

    return this.said;
  }

  /** Where the words are said. Drawn once, outside any log. */
  status() {
    return html`<span class="status-said" role="status" aria-atomic="true"
      >${keyed(this.turn, html`<span>${this.said}</span>`)}</span
    >`;
  }
}
