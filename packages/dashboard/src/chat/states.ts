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
    padding: var(--gw-space-4, 1rem) var(--gw-space-3, 0.75rem);
    box-sizing: border-box;
  }

  .skeleton gw-skeleton {
    width: 8rem;
    height: 1rem;
  }

  .skeleton .you {
    align-self: flex-end;
    width: min(100%, 22rem);
  }
`;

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
