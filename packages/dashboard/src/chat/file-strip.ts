/**
 * The strip of pictures and files under a message, sent or on its way, as both
 * chats draw it. A picture is a thumbnail of one fixed size, so its row is the
 * right height before it has loaded; a file is its name and size. The page
 * passes every word and says what a press does.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html, nothing } from "lit";
import { phFile } from "../icons.ts";
import type { Shown } from "./picture-viewer.ts";

export interface StripFile {
  readonly name: string;
  /** Its size as it reads, or what went wrong getting it. */
  readonly size?: string;
  /** A picture's address, or "" while it's on its way; none for a file. */
  readonly picture?: string | undefined;
  /** Its place among the pictures the words mention. */
  readonly image?: number;
  /** Its name, when it's waiting to be sent. */
  readonly waiting?: string;
  /** Saves it; without this, its button can't be pressed. */
  readonly save?: () => void;
}

export const fileStripStyles = css`
  .files {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
    margin: var(--gw-space-2, 0.5rem) 0 0;
    padding: 0;
    list-style: none;
  }

  .files li {
    min-width: 0;
    max-width: 100%;
  }

  .thumb {
    box-sizing: border-box;
    display: block;
    inline-size: 8rem;
    block-size: 8rem;
    padding: 0;
    border: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
    border-radius: var(--gw-radius-control, 0.375rem);
    background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
    cursor: zoom-in;
    overflow: hidden;
  }

  /* One still on its way */
  span.thumb {
    cursor: auto;
  }

  /* A tiny one stays its own size, in the middle of the square */
  .thumb img {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: scale-down;
  }

  .files gw-button {
    max-width: 100%;
  }

  .unsaved {
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  /* A long name gives way, so the size after it still shows */
  .files .name {
    display: inline-block;
    max-width: min(14rem, 40vw);
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: bottom;
    white-space: nowrap;
  }
`;

/** The addresses of pictures the browser couldn't draw. */
export const undrawable = new Set<string>();

export const fileStrip = ({
  files,
  label,
  openLabel,
  saveLabel,
  open,
  redraw,
  chips,
}: {
  readonly files: ReadonlyArray<StripFile>;
  /** What the list is called. */
  readonly label: string;
  readonly openLabel: (name: string) => string;
  readonly saveLabel: (name: string) => string;
  /** Opens a picture, among all those of this strip that can be drawn. */
  readonly open: (
    src: string,
    name: string,
    pictures: ReadonlyArray<Shown>,
    at: number,
  ) => void;
  /** Draws the page again, once a picture turns out not to draw. */
  readonly redraw: () => void;
  /** Items of the list's own, ahead of the files. */
  readonly chips?: unknown;
}) => {
  const press = (pressed: StripFile, src: string) => {
    const drawn = files.flatMap((file) =>
      file.picture && !undrawable.has(file.picture)
        ? [{ file, src: file.picture, name: file.name }]
        : [],
    );

    open(
      src,
      pressed.name,
      drawn,
      drawn.findIndex(({ file }) => file === pressed),
    );
  };

  const item = (file: StripFile) => {
    if (file.picture === "")
      return html`<span
        class="thumb"
        role="img"
        aria-label=${file.name}
      ></span>`;

    if (file.picture !== undefined && !undrawable.has(file.picture)) {
      const picture = file.picture;

      return html`<button
        type="button"
        class="thumb"
        data-picture
        data-image=${file.image ?? nothing}
        aria-label=${openLabel(file.name)}
        @click=${() => press(file, picture)}
      >
        <img
          src=${picture}
          alt=${file.name}
          @error=${() => {
            undrawable.add(picture);
            redraw();
          }}
        />
      </button>`;
    }

    // One that can't be saved is text: a disabled button is too faint to read
    if (file.save === undefined)
      return html`<span class="unsaved"
        ><span class="name">${file.name}</span> (${file.size})</span
      >`;

    return html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      icon=${phFile}
      data-download
      title=${saveLabel(file.name)}
      @click=${file.save}
      ><span class="name">${file.name}</span> (${file.size})</gw-button
    >`;
  };

  return html`<ul
    class="files"
    aria-label=${label}
    ?data-images=${files.some((file) => file.image !== undefined)}
  >
    ${chips}
    ${files.map(
      (file) =>
        html`<li data-file=${file.waiting ?? nothing}>${item(file)}</li>`,
    )}
  </ul>`;
};
