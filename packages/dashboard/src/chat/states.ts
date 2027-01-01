/**
 * What both chats show before there are messages: the placeholder while they're
 * read for the first time, and the words when there are none. The page passes
 * the words.
 */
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

  .skeleton gw-skeleton {
    width: 8rem;
    height: 1rem;
  }

  .skeleton .you {
    align-self: flex-end;
    width: min(100%, 22rem);
    height: 2.5rem;
  }
`;

/** What stands above a chat's newest messages while the older ones are read, shaped as messages are. */
export const olderView = () =>
  html`<div class="skeleton" aria-busy="true" data-filling>
    <gw-skeleton class="you"></gw-skeleton>
    <gw-skeleton-lines lines="3"></gw-skeleton-lines>
    <gw-skeleton class="you"></gw-skeleton>
    <gw-skeleton-lines lines="4"></gw-skeleton-lines>
  </div>`;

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
