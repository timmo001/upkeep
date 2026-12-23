/** A pull request or issue of GitHub's, as the app opens it on the Pull requests sheet. */
import { html } from "lit";
import { isPlainClick } from "./plain-click.ts";

/** The address of a pull request's or issue's own page, from any address under it, such as its files or one comment; undefined for any other. */
export const itemUrlOf = (address: string) => {
  const [, path] =
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+\/[^/\s?#]+\/(?:pull|issues)\/\d+)(?:[/?#]\S*)?$/i.exec(
      address,
    ) ?? [];

  return path === undefined ? undefined : `https://github.com/${path}`;
};

/** A link to one: a plain press follows it in the app, any other opens it on GitHub. */
export const itemLink = (
  url: string,
  label: string,
  follow: (url: string) => void,
) =>
  html`<a
    href=${url}
    target="_blank"
    rel="noopener noreferrer"
    data-item-link
    @click=${(event: MouseEvent) => {
      const item = itemUrlOf(url);

      if (item === undefined || !isPlainClick(event)) return;

      event.preventDefault();
      follow(item);
    }}
    >${label}</a
  >`;
