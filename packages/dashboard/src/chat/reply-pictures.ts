/**
 * The pictures of a reply, large under its words. A message says nothing of
 * their size, so each has a 3:2 frame that's there before it has loaded, and
 * shows whole inside it: a small one stays its own size. Several share two
 * columns, in order. One that didn't come says so and can be asked for again.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { GwButton } from "@timmo001/groundwork-ui/gw-button.ts";
import { css, html } from "lit";
import { undrawable } from "./file-strip.ts";

export interface ReplyPicture {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  /** Its address, "" while it's on its way, or none when it didn't come. */
  readonly address: string | undefined;
}

export const replyPictureStyles = css`
  .pictures {
    display: grid;
    gap: var(--gw-space-2, 0.5rem);
    inline-size: min(100%, 34rem);
    margin: var(--gw-space-2, 0.5rem) 0 0;
    padding: 0;
    list-style: none;
  }

  .pictures[data-several] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .frame {
    box-sizing: border-box;
    position: relative;
    display: block;
    inline-size: 100%;
    block-size: auto;
    aspect-ratio: 3 / 2;
    max-block-size: 22rem;
    padding: 0;
    overflow: hidden;
    border: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
    border-radius: var(--gw-radius-panel, 0.5rem);
    background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
  }

  button.frame {
    cursor: zoom-in;
  }

  button.frame[aria-disabled="true"] {
    cursor: progress;
  }

  /* Out of the flow, so a tall picture can't stretch its frame */
  .frame img {
    position: absolute;
    inset: 0;
    inline-size: 100%;
    block-size: 100%;
    object-fit: scale-down;
  }

  div.frame {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--gw-space-2, 0.5rem);
    padding: var(--gw-space-2, 0.5rem);
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
    text-align: center;
  }

  /* Two lines of a long name, so Try again stays inside the frame */
  div.frame p {
    display: -webkit-box;
    max-inline-size: 100%;
    margin: 0;
    overflow: hidden;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }
`;

export const replyPictures = ({
  pictures,
  open,
  retry,
  redraw,
}: {
  readonly pictures: ReadonlyArray<ReplyPicture>;
  readonly open: (picture: ReplyPicture) => void;
  /** Asks for one again, and settles when it's answered. */
  readonly retry: (picture: ReplyPicture) => Promise<void>;
  /** Draws the page again, once a picture turns out not to draw. */
  readonly redraw: () => void;
}) => {
  const tryAgain = async (event: Event, picture: ReplyPicture) => {
    const button = event.currentTarget;

    if (!(button instanceof GwButton)) return;

    const item = button.closest("li");

    await button.waitFor(retry(picture));
    await new Promise(requestAnimationFrame);

    // It came, and took the button that had the focus with it
    if (!button.isConnected) item?.querySelector("button")?.focus();
  };

  const frame = (picture: ReplyPicture) => {
    const { address, name } = picture;

    if (address === undefined)
      return html`<div class="frame" data-failed>
        <p>Couldn't load ${name}</p>
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          title=${`Try to load ${name} again`}
          @click=${(event: Event) => void tryAgain(event, picture)}
          >Try again</gw-button
        >
      </div>`;

    return html`<button
      type="button"
      class="frame"
      data-picture
      aria-label=${address === "" ? `Loading ${name}` : `Open ${name} full size`}
      aria-disabled=${address === ""}
      @click=${() => address !== "" && open(picture)}
    >
      ${
        address === ""
          ? ""
          : html`<img
              src=${address}
              alt=${name}
              @error=${() => {
                undrawable.add(address);
                redraw();
              }}
            />`
      }
    </button>`;
  };

  return html`<ul
    class="pictures"
    aria-label="Pictures"
    ?data-several=${pictures.length > 1}
  >
    ${pictures.map((picture) => html`<li>${frame(picture)}</li>`)}
  </ul>`;
};
