/** A pull request or issue of GitHub's, as the app opens it on the Pull requests sheet. */
import { html } from "lit";
import { itemUrlOf } from "./github-link.ts";
import { isPlainClick } from "./plain-click.ts";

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
