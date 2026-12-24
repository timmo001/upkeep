/**
 * The strip of pictures and files under a message, sent or on its way, as both
 * chats draw it. A picture is a thumbnail of one fixed size, so its row is the
 * right height before it has loaded; a file is its name and size. The page
 * passes every word and says what a press does.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html, nothing } from "lit";
import { phFile } from "../icons.ts";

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
    background: none;
    cursor: zoom-in;
    overflow: hidden;
  }

  span.thumb {
    background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
    cursor: auto;
  }

  .thumb img {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: cover;
  }

  .files gw-button {
    max-width: 100%;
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

export const fileStrip = ({
  files,
  label,
  openLabel,
  saveLabel,
  open,
  chips,
}: {
  readonly files: ReadonlyArray<StripFile>;
  /** What the list is called. */
  readonly label: string;
  readonly openLabel: (name: string) => string;
  readonly saveLabel: (name: string) => string;
  readonly open: (src: string, name: string) => void;
  /** Items of the list's own, ahead of the files. */
  readonly chips?: unknown;
}) => {
  const item = (file: StripFile) => {
    if (file.picture === "")
      return html`<span
        class="thumb"
        role="img"
        aria-label=${file.name}
      ></span>`;

    if (file.picture !== undefined) {
      const picture = file.picture;

      return html`<button
        type="button"
        class="thumb"
        data-picture
        data-image=${file.image ?? nothing}
        aria-label=${openLabel(file.name)}
        @click=${() => open(picture, file.name)}
      >
        <img src=${picture} alt=${file.name} />
      </button>`;
    }

    return html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      icon=${phFile}
      ?data-download=${file.save !== undefined}
      ?disabled=${file.save === undefined}
      title=${file.save === undefined ? nothing : saveLabel(file.name)}
      @click=${file.save ?? nothing}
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
