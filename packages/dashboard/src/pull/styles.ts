/**
 * The styles of `<upkeep-pull>`, as the card was drawn: the parts listed at the
 * side on a wide screen and as chips on a narrow one, and the answers held at
 * the bottom.
 */
import { css } from "lit";

export const pullStyles = css`
  :host {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-3);
    min-width: 0;
    overflow-wrap: anywhere;
    padding: var(--gw-space-3) var(--gw-space-4) 0;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  h2,
  h3 {
    color: var(--gw-color-text-strong);
  }
  h2 {
    font-size: var(--gw-font-size-l);
    line-height: 1.3;
  }
  h3 {
    font-size: var(--gw-font-size-m);
  }
  h3 small {
    font-weight: 400;
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-xs);
  }
  code {
    font-family: var(--gw-font-mono);
    font-size: 0.9em;
  }
  header,
  section,
  .page {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2);
    min-width: 0;
  }
  header {
    gap: var(--gw-space-1);
  }
  .page {
    gap: var(--gw-space-4);
  }
  section {
    scroll-margin-block-start: var(--gw-space-2);
  }
  .meta,
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-1) var(--gw-space-3);
    align-items: center;
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-xs);
  }
  .facts {
    font-size: var(--gw-font-size-s);
  }
  .split {
    display: grid;
    grid-template-columns: 14rem minmax(0, 1fr);
    gap: var(--gw-space-4);
    align-items: start;
  }
  .rows {
    position: sticky;
    top: 0;
    max-height: calc(100dvh - 16rem);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-1);
  }
  .rows button,
  .jumps button {
    min-height: var(--gw-target-min);
    border: 1px solid var(--gw-color-border-quiet);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--gw-font-size-s);
    cursor: pointer;
  }
  .rows button {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: start;
    text-align: start;
    gap: 2px;
    padding: var(--gw-space-2);
    border-radius: var(--gw-radius-m);
  }
  .rows small,
  .muted {
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-xs);
  }
  .jumps {
    display: none;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
  }
  .jumps button {
    padding: 0 var(--gw-space-3);
    border-radius: 999px;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    justify-content: space-between;
    align-items: center;
  }
  .paper {
    border: 1px solid var(--gw-color-border-quiet);
    border-radius: var(--gw-radius-m);
    padding: var(--gw-space-3);
    min-width: 0;
  }
  .title {
    font-weight: 600;
    font-size: var(--gw-font-size-l);
    padding-block-end: var(--gw-space-2);
    margin-block-end: var(--gw-space-2);
    border-block-end: 1px solid var(--gw-color-border-quiet);
  }
  .piece {
    padding-block: var(--gw-space-1);
    border-radius: var(--gw-radius-s);
  }
  .piece[tabindex] {
    cursor: text;
  }
  .piece[tabindex]:hover {
    outline: 1px dashed var(--gw-color-border-quiet);
  }
  .piece:focus-visible,
  .line:focus-visible {
    outline: 2px solid var(--gw-color-accent);
    outline-offset: -2px;
  }
  .yours {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    cursor: pointer;
    background: color-mix(in srgb, var(--gw-color-accent) 9%, transparent);
    border-inline-start: 3px solid var(--gw-color-accent);
    border-radius: var(--gw-radius-s);
    padding: var(--gw-space-2);
    margin-block: var(--gw-space-1);
    min-height: var(--gw-target-min);
    scroll-margin-block: 6rem;
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--gw-space-2);
    min-width: 0;
  }
  .check gw-markdown {
    min-width: 0;
  }
  .tag {
    margin-inline-start: var(--gw-space-2);
    font-size: var(--gw-font-size-xs);
    font-weight: 600;
    color: var(--gw-color-accent);
    white-space: nowrap;
  }
  .source {
    font-size: var(--gw-font-size-xs);
  }
  button.line {
    display: flex;
    width: 100%;
    gap: var(--gw-space-2);
    padding: 2px var(--gw-space-2);
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    font-family: var(--gw-font-mono);
    text-align: start;
    cursor: pointer;
  }
  .no {
    flex: none;
    width: 2.2em;
    text-align: end;
    color: var(--gw-color-text-secondary);
  }
  .code {
    white-space: pre-wrap;
    min-width: 0;
  }
  .mark {
    border: 1px solid var(--gw-color-border-quiet);
    border-radius: var(--gw-radius-s);
    padding-inline: var(--gw-space-1);
  }
  textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    font: inherit;
    color: inherit;
    background: var(--gw-color-surface-default);
    border: 1px solid var(--gw-color-accent);
    border-radius: var(--gw-radius-s);
    padding: var(--gw-space-2);
    margin-block: var(--gw-space-1);
    resize: vertical;
  }
  ul {
    margin: 0;
    padding-inline-start: 1.2rem;
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-1);
  }
  .ticks {
    list-style: none;
    padding: 0;
  }
  .ticks li {
    display: flex;
    align-items: center;
    gap: var(--gw-space-2);
    padding: var(--gw-space-2);
    border: 1px solid var(--gw-color-border-quiet);
    border-inline-start: 3px solid var(--gw-color-accent);
    border-radius: var(--gw-radius-s);
  }
  .ticks li.on {
    background: color-mix(in srgb, var(--gw-color-success) 14%, transparent);
  }
  .ticks .check {
    flex: 1;
  }
  .was {
    font-size: 1.3rem;
    color: var(--gw-color-text-secondary);
  }
  summary {
    cursor: pointer;
    min-height: var(--gw-target-min);
    display: list-item;
    align-content: center;
  }
  gw-alert a {
    color: var(--gw-color-link);
  }
  pre {
    white-space: pre-wrap;
  }
  footer {
    position: sticky;
    bottom: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2);
    background: var(--gw-color-surface-overlay);
    border-block-start: 1px solid var(--gw-color-border-quiet);
    margin-inline: calc(-1 * var(--gw-space-4));
    padding: var(--gw-space-3) var(--gw-space-4)
      calc(var(--gw-space-3) + env(safe-area-inset-bottom, 0px));
    font-size: var(--gw-font-size-s);
  }
  .boxes,
  .bar {
    display: flex;
    gap: var(--gw-space-3);
    justify-content: space-between;
    align-items: center;
  }
  .count,
  .failed {
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-danger);
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    justify-content: space-between;
    flex: none;
  }
  footer > .buttons {
    justify-content: flex-end;
  }
  /* The answers stay at the sheet's foot, however little there is above */
  :host {
    box-sizing: border-box;
    min-block-size: calc(100dvh - 3.5rem);
  }
  footer {
    margin-block-start: auto;
  }
  @media (max-width: 599px) {
    :host {
      min-block-size: calc(90dvh - 4rem);
    }
    footer p,
    .boxes span {
      font-size: var(--gw-font-size-xs);
    }
    /* "Approve, 5 empty" fits beside Send feedback */
    .word {
      display: none;
    }
    .split {
      display: block;
    }
    .rows {
      display: none;
    }
    .jumps {
      display: flex;
    }
    .bar {
      flex-direction: column;
      align-items: stretch;
      gap: var(--gw-space-2);
    }
  }
  /* Narrow for its text, so large text on a phone: held at the foot, the answers would cover the card */
  @container (max-width: 20em) {
    footer {
      position: static;
    }
  }
`;
