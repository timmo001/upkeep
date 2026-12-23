/**
 * The lost-server mark in a row of controls, the header's and the Just ask
 * sheet's heading row: a ring, with words where the row has room for them.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import { css, html, nothing, unsafeCSS } from "lit";

const phone = unsafeCSS(sheetQuery());

export const reconnecting = (slot?: "actions") =>
  html`<span
    slot=${slot ?? nothing}
    class="reconnecting"
    role="status"
    title="Lost the server, trying again"
    ><gw-spinner label="Reconnecting to the server"></gw-spinner
    ><span class="note">Reconnecting</span></span
  >`;

export const reconnectingStyles = css`
  .reconnecting {
    display: inline-flex;
    align-items: center;
    gap: var(--gw-space-2);
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-s);
    white-space: nowrap;
  }

  /* A phone's row has no room for the words: the ring stays, named for assistive tech */
  @media ${phone} {
    .reconnecting .note {
      display: none;
    }
  }
`;
