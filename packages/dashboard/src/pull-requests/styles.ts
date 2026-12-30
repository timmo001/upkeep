/**
 * The look of the Pull requests sheet's rows, detail and Shepherd tab, in
 * Groundwork's tokens. Labels and checks keep GitHub's own colours, so a
 * pull request reads here as it does on GitHub; everything else is the theme.
 */
import { css } from "lit";

export const rowStyles = css`
  .group {
    min-width: 0;
  }

  /* Where what follows stops being across repositories, or starts being someone's */
  .band {
    margin: 0;
    padding: var(--gw-space-2) var(--gw-space-3) var(--gw-space-1);
    font-size: var(--gw-font-size-xs);
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--gw-color-accent);
    background: var(--gw-color-fill-accent-quiet);
    border-block-end: var(--gw-border-width) solid var(--gw-color-border-normal);
  }

  .item > .meta .need {
    flex: none;
  }

  .item > .meta strong {
    font-weight: var(--gw-font-weight-strong);
    color: var(--gw-color-text-primary);
  }

  .item > .meta .label,
  .item > .meta .more-labels {
    font-size: 11px;
    line-height: 16px;
  }

  .visually-hidden {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    white-space: nowrap;
    clip-path: inset(50%);
  }

  /*
   * A row of the list, not of Shepherd's: the title and what it has to say,
   * then one line with the rest, and its ⋮ beside both
   */
  .item.listed {
    grid-template-columns: minmax(0, 1fr) auto auto;
    grid-template-areas:
      "title counts actions"
      "meta meta actions"
      "links links links";
    column-gap: var(--gw-space-2);
    align-content: start;
  }

  .item > .links {
    grid-area: links;
    min-width: 0;
    padding-inline-start: calc(16px + var(--gw-space-2));
  }

  .linked {
    display: flex;
    gap: var(--gw-space-1);
    align-items: center;
    min-width: 0;
    padding-block: 2px;
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  /* An open pull request's icon shares its class with the row's button */
  .linked .state {
    inline-size: 13px;
    block-size: 13px;
    min-height: 0;
  }

  .linked-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .linked-ref {
    color: var(--gw-color-text-primary);
  }

  .item.listed > .row-actions {
    position: relative;
    inset: auto;
    grid-area: actions;
    align-self: start;
    padding: 0;
    pointer-events: auto;
    background: none;
    opacity: 1;
  }

  /* The ⋮ has Open on GitHub too: the button beside it is a mouse's shortcut */
  .item.listed > .row-actions > .github {
    position: absolute;
    inset-inline-end: 100%;
    pointer-events: none;
    background: var(--gw-color-surface-overlay);
    border-radius: var(--gw-radius-control);
    opacity: 0;
  }

  .item.listed:hover > .row-actions > .github,
  .item.listed:focus-within > .row-actions > .github,
  .item.listed[data-menu-open] > .row-actions > .github {
    pointer-events: auto;
    opacity: 1;
  }

  @media (any-pointer: coarse) {
    .item.listed > .row-actions > .github {
      display: none;
    }
  }

  .item.listed > .meta {
    row-gap: 2px;
  }

  @container (width >= 30rem) {
    .item.listed {
      padding-block: var(--gw-space-2);
    }
  }

  @container (width < 30rem) {
    .item.listed .open .title {
      display: -webkit-box;
      white-space: normal;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      overflow-wrap: anywhere;
    }
  }

  .group .more-rows {
    display: flex;
    justify-content: start;
    padding-inline-start: var(--gw-space-5);
  }

  /* A narrow list's repository heading has room for what's in it, not for the button too */
  @container (width < 30rem) {
    .group .count-actions > .summary ~ .go-through {
      display: none;
    }

    .group .count-actions > .summary ~ .summary {
      display: none;
    }

    /* Without the button after it, the count would sit on the edge */
    .group .count-actions:has(> .summary) {
      padding-inline-end: var(--gw-space-3);
    }
  }

  .group > gw-section {
    --gw-section-gap: 0;
  }

  .group .count-actions {
    display: flex;
    gap: var(--gw-space-1);
    align-items: center;
  }

  .item {
    position: relative;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "title counts"
      "meta meta"
      "tags tags";
    row-gap: 0;
    padding-block: var(--gw-space-1);
  }

  .item > .open {
    grid-area: title;
  }

  .item > .counts {
    grid-area: counts;
  }

  .item > .meta {
    grid-area: meta;
  }

  .item > .tags {
    grid-area: tags;
  }

  .state {
    flex: none;
    inline-size: 16px;
    block-size: 16px;
  }

  .state.open {
    color: light-dark(#1a7f37, #3fb950);
  }

  .state.draft {
    color: light-dark(#6e7781, #8b949e);
  }

  .state.issue {
    color: light-dark(#1a7f37, #3fb950);
  }

  .state.notification,
  .state.merged,
  .state.closed.issue {
    color: light-dark(#8250df, #a371f7);
  }

  .state.closed {
    color: light-dark(#cf222e, #f85149);
  }

  .counts {
    display: flex;
    gap: var(--gw-space-2);
    align-items: center;
    justify-content: flex-end;
    min-inline-size: 0;
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  .counts > span {
    display: inline-flex;
    gap: 3px;
    align-items: center;
    white-space: nowrap;
  }

  .counts .icon {
    inline-size: 14px;
    block-size: 14px;
  }

  .item > .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--gw-space-2);
    align-items: center;
    padding-inline-start: calc(16px + var(--gw-space-2));
    padding-block-end: 2px;
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  .item > .meta .avatar {
    inline-size: 16px;
    block-size: 16px;
    border-radius: 50%;
    vertical-align: middle;
  }

  .item > .meta .by {
    display: inline-flex;
    gap: 4px;
    align-items: center;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-1);
    align-items: center;
  }

  .item > .tags {
    padding-inline-start: calc(16px + var(--gw-space-2));
    padding-block-end: var(--gw-space-1);
  }

  .label {
    padding: 0 7px;
    font-size: 12px;
    font-weight: 500;
    line-height: 20px;
    color: light-dark(
      var(--label-ink),
      color-mix(in oklab, var(--label) 70%, white)
    );
    white-space: nowrap;
    background: light-dark(
      var(--label),
      color-mix(in srgb, var(--label) 18%, transparent)
    );
    border: 1px solid
      light-dark(transparent, color-mix(in srgb, var(--label) 30%, transparent));
    border-radius: 2em;
  }

  .more-labels {
    padding: 0 7px;
    font: inherit;
    font-size: 12px;
    line-height: 20px;
    color: var(--gw-color-text-secondary);
    cursor: pointer;
    background: none;
    border: 1px solid var(--gw-color-border-normal);
    border-radius: 2em;
  }

  .more-labels:hover {
    color: var(--gw-color-text-primary);
    background: var(--gw-color-fill-neutral-hovered);
  }

  .fix-chip {
    flex: none;
  }

  /* The row's own actions: shown on hover or focus where there is a hover, always on touch */
  .item > .row-actions {
    position: absolute;
    inset-block-start: 2px;
    inset-inline-end: var(--gw-space-2);
    display: flex;
    gap: var(--gw-space-1);
    align-items: center;
    padding: 2px;
    background: var(--gw-color-surface-overlay);
    border-radius: var(--gw-radius-control);
  }

  @media (hover: hover) {
    .item > .row-actions {
      opacity: 0;
      pointer-events: none;
    }

    .item:hover > .row-actions,
    .item:focus-within > .row-actions,
    .item[data-menu-open] > .row-actions {
      opacity: 1;
      pointer-events: auto;
    }
  }

  /* The scrim takes the hover while a row's menu is open */
  .item[data-menu-open]:not([aria-current]) {
    background: var(--gw-color-fill-neutral-hovered);
  }

  /* Anywhere a finger may be used, with a mouse or not */
  @media (any-pointer: coarse) {
    .item {
      grid-template-columns: minmax(0, 1fr) auto auto;
      grid-template-areas:
        "title counts actions"
        "meta meta meta"
        "tags tags tags";
    }

    .item > .row-actions {
      position: static;
      grid-area: actions;
      background: none;
      opacity: 1;
      pointer-events: auto;
    }
  }

  .item .open .title {
    font-weight: 500;
  }

  .item[data-read="false"] .open .title {
    font-weight: 600;
  }

  .group-help {
    padding: 0 var(--gw-space-3) var(--gw-space-1);
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  .scope-bar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
  }

  .stamp {
    margin-inline-start: auto;
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }
`;

export const detailStyles = css`
  .link-card {
    display: flex;
    gap: var(--gw-space-2);
    align-items: flex-start;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .link-card + .link-card {
    margin-block-start: var(--gw-space-3);
  }

  .link-card > .state {
    min-height: 0;
    margin-block-start: 2px;
  }

  .link-ref {
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  .details {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--gw-space-4);
    min-width: 0;
    padding-block: var(--gw-space-2);
  }

  .step-bar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
    justify-content: space-between;
  }

  .step-bar .where {
    display: flex;
    gap: var(--gw-space-2);
    align-items: center;
    min-width: 0;
    color: var(--gw-color-text-secondary);
  }

  .step-bar .nav {
    display: flex;
    gap: var(--gw-space-1);
  }

  .head {
    display: grid;
    gap: var(--gw-space-3);
    padding-block-end: var(--gw-space-4);
    border-block-end: var(--gw-border-width) solid var(--gw-color-border-quiet);
  }

  .head > h2 {
    display: flex;
    gap: var(--gw-space-2);
    align-items: flex-start;
    margin: 0;
    font-size: var(--gw-font-size-xl);
    line-height: 1.3;
    color: var(--gw-color-text-strong);
    overflow-wrap: anywhere;
  }

  .head > h2 .state {
    margin-block-start: 0.3em;
  }

  .head > h2 .number {
    font-weight: 400;
    color: var(--gw-color-text-secondary);
  }

  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-1) var(--gw-space-3);
    align-items: center;
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-s);
  }

  .facts .avatar {
    inline-size: 20px;
    block-size: 20px;
    border-radius: 50%;
    vertical-align: middle;
  }

  .facts .added,
  .added {
    color: var(--gw-color-success);
  }

  .facts .removed,
  .removed {
    color: var(--gw-color-danger);
  }

  .facts code {
    font-family: var(--gw-font-mono);
  }

  .bar-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: baseline;
    container-type: inline-size;
    inline-size: 100%;
  }

  /* A long error wraps under its button instead of widening it */
  .bar-actions gw-action-button::part(error) {
    max-width: 14rem;
  }

  .bar-actions > .more {
    display: none;
  }

  @container (width < 40rem) {
    .bar-actions > .secondary {
      display: none;
    }

    .bar-actions > .more {
      display: inline-flex;
    }
  }

  .action-picker {
    inline-size: auto;
  }

  .status {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
    margin: 0;
    font-size: var(--gw-font-size-s);
  }

  .status > span {
    flex: 1 1 12rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .status.failed {
    color: var(--gw-color-danger);
  }

  .status.done {
    color: var(--gw-color-success);
  }

  .trail {
    display: grid;
    gap: var(--gw-space-1);
  }

  .banner {
    display: grid;
    gap: var(--gw-space-2);
  }

  .banner .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
  }

  .templates {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    margin-block-end: var(--gw-space-2);
  }

  .check {
    display: flex;
    gap: var(--gw-space-2);
    align-items: center;
  }

  .check .icon {
    inline-size: 16px;
    block-size: 16px;
  }

  .pass {
    color: light-dark(#1a7f37, #3fb950);
  }

  .fail {
    color: light-dark(#d1242f, #f85149);
  }

  .pending {
    color: light-dark(#9a6700, #d29922);
  }

  .details pre {
    max-block-size: 20rem;
    margin: var(--gw-space-1) 0 0;
    padding: var(--gw-space-2);
    overflow: auto;
    font-family: var(--gw-font-mono);
    font-size: var(--gw-font-size-xs);
    white-space: pre-wrap;
    background: var(--gw-color-surface-lower, transparent);
    border-radius: var(--gw-radius-control);
  }

  .said {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-1);
  }

  .said + .said {
    padding-block-start: var(--gw-space-3);
    border-block-start: var(--gw-border-width) solid
      var(--gw-color-border-quiet);
  }

  .who {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    align-items: center;
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-secondary);
  }

  .who strong {
    color: var(--gw-color-text-strong);
  }

  .who .avatar {
    inline-size: 20px;
    block-size: 20px;
    border-radius: 50%;
  }

  .details details > summary {
    color: var(--gw-color-text-secondary);
    cursor: pointer;
  }

  .file {
    display: flex;
    gap: var(--gw-space-2);
    font-family: var(--gw-font-mono);
    font-size: var(--gw-font-size-s);
  }

  .file > a {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .description {
    margin: 0;
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-secondary);
  }

  .shepherd-panel {
    display: grid;
    gap: var(--gw-space-2);
  }

  a {
    color: var(--gw-color-text-link, var(--gw-color-accent));
  }
`;

export const shepherdStyles = css`
  .watched {
    grid-template-columns: minmax(0, 1fr) auto auto;
    grid-template-areas:
      "title state actions"
      "meta meta meta";
    padding-block: var(--gw-space-1);
  }

  .watched > .open {
    grid-area: title;
  }

  .watched > .state-chip {
    grid-area: state;
  }

  /* A column of its own, so the ⋮ never covers the state */
  .watched > .row-actions {
    position: static;
    grid-area: actions;
    background: none;
  }

  .watched > .watched-meta {
    grid-area: meta;
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--gw-space-3);
    padding-inline-start: calc(16px + var(--gw-space-2));
    padding-block-end: var(--gw-space-1);
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
  }

  .pause {
    padding: var(--gw-space-2) var(--gw-space-3);
  }
`;
