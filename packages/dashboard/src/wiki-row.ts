/**
 * A wiki page as one row of a list, as the Wiki's views, its search and a
 * page's "Linked from" show them: its kind's icon, its title and kind, a line
 * on what it holds, then when it was checked and the repositories it
 * touches. The whole row is a link to the page, so what's in it is plain
 * text, with its `code` and the search's **matches** drawn.
 */
import type { Domain } from "@upkeep/api";
import { css, html } from "lit";
import { wikiPageHref } from "./hrefs.ts";
import { wikiLinkPath } from "./markdown.ts";
import { icon } from "./ui.ts";
import { kindIcon, kindLabel } from "./wiki.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";

const day = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
});

/** A `YYYY-MM-DD` day as it reads, such as 7 Dec. */
export const shortDay = (value: string) => {
  const parsed = new Date(`${value}T00:00:00`);

  return Number.isNaN(parsed.getTime()) ? value : day.format(parsed);
};

/**
 * A line of Markdown inside a link: its `code` and **matches** drawn, its
 * links as their text, so no link sits inside another. A `[[path]]` naming
 * no label reads as its page's title from `titles`, or else its last part.
 */
export const inline = (
  text: string,
  titles: ReadonlyMap<string, string> = new Map(),
) =>
  text
    .replaceAll(
      /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g,
      (_, path: string, label: string | undefined) => {
        if (label !== undefined) return label;

        const page = wikiLinkPath(path);

        return titles.get(page) ?? page.split("/").at(-1) ?? page;
      },
    )
    .replaceAll(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1")
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`"))
        return html`<code>${part.slice(1, -1)}</code>`;

      if (part.length > 3 && part.startsWith("**") && part.endsWith("**"))
        return html`<mark>${part.slice(2, -2)}</mark>`;

      return part;
    });

/** When it was checked, then the repositories it touches, if any. */
const meta = (page: Domain.WikiPage) => {
  const touches =
    page.kind === "repo" || page.repos.length === 0
      ? ""
      : `touches ${page.repos.slice(0, 2).join(", ")}${
          page.repos.length > 2 ? ` and ${page.repos.length - 2} more` : ""
        }`;

  return [
    page.checked === null ? "" : `Checked ${shortDay(page.checked)}`,
    touches,
  ]
    .filter((part) => part !== "")
    .join(" · ");
};

/**
 * A page as a row, with `line` under its title: its summary or a search's
 * snippet, its links read by `titles`.
 */
export const wikiRow = (
  page: Domain.WikiPage,
  line: string,
  titles?: ReadonlyMap<string, string>,
) =>
  html`<a class="row" href=${wikiPageHref(page.path)}>
    <span class="row-icon">${icon(kindIcon(page.kind))}</span>
    <span class="row-main">
      <span class="row-title"
        >${page.title}
        <gw-chip size="xs">${kindLabel(page.kind)}</gw-chip></span
      >
      ${line === "" ? "" : html`<span class="row-line">${inline(line, titles)}</span>`}
      ${
        meta(page) === ""
          ? ""
          : html`<span class="row-meta">${meta(page)}</span>`
      }
    </span>
  </a>`;

/** Rows in one framed list. */
export const wikiRows = (rows: ReadonlyArray<ReturnType<typeof wikiRow>>) =>
  html`<div class="rows">${rows}</div>`;

export const wikiRowStyles = css`
  .rows {
    overflow: hidden;
    border: var(--gw-border-width, 1px) solid var(--gw-color-border-quiet);
    border-radius: var(--gw-radius-panel);
    background: var(--gw-color-surface-raised);
  }

  .row {
    display: flex;
    gap: var(--gw-space-3);
    align-items: flex-start;
    padding: var(--gw-space-3) var(--gw-space-4);
    color: inherit;
    text-decoration: none;
  }

  .row + .row {
    border-top: var(--gw-border-width, 1px) solid var(--gw-color-border-quiet);
  }

  .row:hover {
    background: var(--gw-color-fill-neutral-hovered);
  }

  .row:focus-visible {
    outline: var(--gw-focus-width) solid var(--gw-color-focus);
    outline-offset: calc(-1 * var(--gw-focus-width));
  }

  .row-icon {
    flex: none;
    margin-top: 0.1rem;
    color: var(--gw-color-text-secondary);
  }

  .row-main {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
  }

  .row-title {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
    color: var(--gw-color-text-strong);
    font-weight: var(--gw-font-weight-strong);
  }

  .row-line {
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .row-line code {
    padding: 0.1em 0.3em;
    border-radius: 4px;
    background: color-mix(in srgb, currentColor 10%, transparent);
    font-size: 0.875em;
  }

  .row-line mark {
    border-radius: 2px;
    background: color-mix(in srgb, var(--gw-color-accent) 25%, transparent);
    color: inherit;
  }

  .row-meta {
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-s);
  }
`;
