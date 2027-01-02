/**
 * What both chats show before there are messages: the placeholder while they're
 * read for the first time, and the words when there are none. The page passes
 * the words.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { css, html } from "lit";

export const stateStyles = css`
  .skeleton {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-5, 1.25rem);
    max-width: var(--reading);
    margin-inline: auto;
    padding-block: var(--gw-space-4, 1rem);
  }

  .older-failed {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: var(--gw-space-3, 0.75rem);
    margin: 0;
    padding-block: var(--gw-space-4, 1rem);
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  .skeleton gw-skeleton {
    width: 8rem;
    height: 1rem;
  }

  .skeleton .you {
    align-self: flex-end;
    width: min(100%, 22rem);
    height: 2.5rem;
  }
  /* Over the thread's top edge, so nothing moves for it, and only once it has
     taken a moment, as a skeleton waits */
  .catching {
    position: absolute;
    inset-inline: 0;
    inset-block-start: var(--gw-space-2, 0.5rem);
    width: max-content;
    margin: 0 auto;
    padding: var(--gw-space-1, 0.25rem) var(--gw-space-3, 0.75rem);
    background: var(--gw-color-surface-raised, Canvas);
    border: 1px solid var(--gw-color-border-quiet, GrayText);
    border-radius: var(--gw-radius-pill, 999px);
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
    pointer-events: none;
    animation: catching var(--gw-motion-fade, 150ms)
      var(--gw-motion-delay, 500ms) both;
  }

  @keyframes catching {
    from {
      visibility: hidden;
      opacity: 0;
    }
  }
`;

/** Says a chat on screen from before isn't yet known to be up to date. */
export const catchingView = () =>
  html`<div class="catching" role="status" data-catching>Catching up…</div>`;

/** What stands above a chat's newest messages while the older ones are read, shaped as messages are. */
export const olderView = () =>
  html`<div class="skeleton" aria-busy="true" data-filling>
    <gw-skeleton class="you"></gw-skeleton>
    <gw-skeleton-lines lines="3"></gw-skeleton-lines>
    <gw-skeleton class="you"></gw-skeleton>
    <gw-skeleton-lines lines="4"></gw-skeleton-lines>
  </div>`;

/** Stands where the older messages would be when they couldn't be read. */
export const olderFailedView = (retry: () => void) =>
  html`<p class="older-failed" data-older-failed>
    <span role="status">Couldn't load the older messages.</span>
    <gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      @click=${retry}
      >Try again</gw-button
    >
  </p>`;

export const loadingView = (label: string) =>
  html`<div
    class="skeleton"
    role="status"
    aria-busy="true"
    aria-label=${label}
    data-skeleton
  >
    <gw-skeleton class="you"></gw-skeleton>
    <gw-skeleton-lines lines="3"></gw-skeleton-lines>
    <gw-skeleton></gw-skeleton>
    <gw-skeleton-lines lines="4"></gw-skeleton-lines>
  </div>`;

export const emptyView = ({
  heading,
  line,
}: {
  readonly heading?: string;
  readonly line: string;
}) =>
  html`<gw-empty-state heading=${heading ?? ""} data-empty>
    <p>${line}</p>
  </gw-empty-state>`;
