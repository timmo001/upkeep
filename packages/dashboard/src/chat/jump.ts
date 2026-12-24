/**
 * The pill back to the newest message, over the foot of either chat's thread.
 * The page puts it in a positioned box around the thread, while the thread is
 * scrolled away from its end, and does the scrolling.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html } from "lit";
import { phArrowDown } from "../icons.ts";

export const jumpStyles = css`
  .jump {
    position: absolute;
    inset-inline: 0;
    inset-block-end: var(--gw-space-3, 0.75rem);
    width: max-content;
    margin-inline: auto;
    background: color-mix(
      in oklch,
      var(--gw-color-surface-raised, Canvas) 84%,
      var(--gw-color-text-strong, CanvasText)
    );
    border: 1px solid var(--gw-color-border-normal, GrayText);
    border-radius: var(--gw-radius-pill, 999px);
    box-shadow: var(--gw-shadow-l, none);
  }
`;

export const jumpPill = (jump: () => void) =>
  html`<gw-button
    class="jump"
    size="small"
    appearance="filled"
    variant="neutral"
    icon=${phArrowDown}
    data-jump
    @click=${jump}
    >Jump to latest</gw-button
  >`;
