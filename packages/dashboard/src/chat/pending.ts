/**
 * A message on its way as both chats draw it: who, where it has got to, its
 * words and files, and what can be done while it waits or once it has failed.
 * The page draws the element around it, marked `class="pending"`,
 * `data-row="mine"` and `data-status`, and passes the name and the error.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { Match } from "effect";
import { css, html, nothing } from "lit";
import { phArrowClockwise, phPencilSimple, phX } from "../icons.ts";
import { sendingLabel } from "./attachments.ts";
import type { Status } from "./outbox.ts";

export const pendingStyles = css`
  .pending {
    border: 1px dashed var(--gw-color-border-quiet, GrayText);
  }

  .pending[data-status="failed"] {
    border-color: var(--gw-color-border-danger, GrayText);
  }

  .pending .status {
    margin-inline-start: auto;
    color: var(--gw-color-text-secondary, GrayText);
  }

  .pending .text {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .pending .failure {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
    margin-block-start: var(--gw-space-2, 0.5rem);
    color: var(--gw-color-danger, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  .pending .failure p {
    flex: 1 1 auto;
    margin: 0;
  }

  /* Retry and Edit, or Edit and Cancel, wrap as one group */
  .pending .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
  }
`;

export const pendingMessage = ({
  author,
  status,
  text,
  files,
  sent,
  total,
  error,
  retry,
  edit,
  cancel,
}: {
  readonly author: string;
  readonly status: Status;
  readonly text: string;
  /** What goes with the words, drawn by the page. */
  readonly files: unknown;
  /** How many of its files' bytes have gone, of `total`. */
  readonly sent: number | undefined;
  readonly total: number;
  readonly error: string | undefined;
  readonly retry: () => void;
  readonly edit: () => void;
  readonly cancel: () => void;
}) => {
  const editButton = html`<gw-button
    size="small"
    appearance="outlined"
    variant="neutral"
    icon=${phPencilSimple}
    data-edit
    @click=${edit}
    >Edit</gw-button
  >`;

  return html`<header>
      <strong>${author}</strong>
      <span class="status" data-status-text
        >${Match.value(status).pipe(
          Match.when("queued", () => "Waiting to send"),
          Match.when("sending", () => sendingLabel(sent, total)),
          Match.when("sent", () => "Sent"),
          Match.when("failed", () => "Not sent"),
          Match.exhaustive,
        )}</span
      >
    </header>
    <p class="text">${text}</p>
    ${files}
    ${Match.value(status).pipe(
      Match.when(
        "failed",
        () =>
          html`<div class="failure">
            <p data-note role="alert">${error ?? "It didn't send."}</p>
            <div class="actions">
              <gw-button
                size="small"
                appearance="filled"
                variant="neutral"
                icon=${phArrowClockwise}
                data-retry
                @click=${retry}
                >Retry</gw-button
              >
              ${editButton}
            </div>
          </div>`,
      ),
      Match.when(
        "queued",
        () =>
          html`<div class="failure">
            <div class="actions">
              ${editButton}
              <gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phX}
                data-cancel
                @click=${cancel}
                >Cancel</gw-button
              >
            </div>
          </div>`,
      ),
      Match.orElse(() => nothing),
    )}`;
};
