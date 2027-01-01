/**
 * Draws the agents a session started, as cards in its transcript where they
 * started: a card per agent on Groundwork's `gw-card`, with its name as the
 * link in the heading (pressing anywhere on the card opens that agent's
 * chat), its state chip in the words the left column uses, its role and how
 * long it ran, and what it did once it has ended; while it runs, the line
 * above the message box (agent-line.ts) draws the same card with what it's
 * doing. Three or more started in one place fold into one `gw-expansion` row
 * with a count, which opens to the cards. A card's ⋮, a right-click, a hold
 * and the menu key open its agent's menu.
 */
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import type { SessionId } from "@upkeep/api/ids";
import { css, html, nothing, render } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { moreButton, type RowMenu } from "../row-menu.ts";
import { type Card, foldFrom, summaryOf, waiting } from "./agents.ts";

/** What the chat tells the cards it draws. */
export interface AgentsView {
  /** Whether a fold is open: what he chose, or `fallback` until he has. */
  readonly open: (key: string, fallback: boolean) => boolean;
  readonly toggled: (key: string, open: boolean, fallback: boolean) => void;
  /** Where the agent's chat is, for the heading's link. */
  readonly href: (id: SessionId) => string;
  /** A press on an agent's link: opens its chat unless a key asks for a new tab. */
  readonly pick: (event: MouseEvent, id: SessionId) => void;
  /** The menu of a card's agent, which the ⋮, a right-click, a hold and the menu key open. */
  readonly menu: RowMenu;
  /** An agent's card has been drawn, for the chat to fade in the ones that are new. */
  readonly drawn: (id: SessionId, card: Element | undefined) => void;
}

// A card in the transcript leaves what a running agent is doing to the line above the box
const cardView = (card: Card, view: AgentsView, inLine: boolean) =>
  html`<gw-card
    class="agent"
    level="3"
    description=${card.ran === undefined ? card.role : `${card.role} · ran ${card.ran}`}
    data-agent=${card.id}
    data-state=${card.state}
    ?data-asking=${waiting(card)}
    ${ref((element) => view.drawn(card.id, element))}
  >
    <a
      slot="heading"
      href=${view.href(card.id)}
      data-open-agent=${card.id}
      @click=${(event: MouseEvent) => view.pick(event, card.id)}
      >${
        card.badge === undefined
          ? nothing
          : html`<span class="badge">${card.badge}</span> `
      }${card.title}</a
    >
    <span slot="actions" class="state">
      ${
        card.below === 0
          ? nothing
          : html`<gw-chip size="xs" tone="danger" data-below
              >${card.below > 1 ? `permission ×${card.below} below` : "permission below"}</gw-chip
            >`
      }
      ${
        // A card in the line always runs, so beside a permission label the
        // name gets the room, unless it waits on a permission of its own too
        inLine &&
        card.below > 0 &&
        card.asking === 0 &&
        card.state === "running"
          ? nothing
          : html`<gw-chip size="xs" tone=${card.tone} data-chip
              >${card.chip}</gw-chip
            >`
      }
      ${moreButton}
    </span>
    ${
      card.doing === "" || (!inLine && card.state !== "ended")
        ? nothing
        : html`<p class="doing" data-doing>${card.doing}</p>`
    }
  </gw-card>`;

const onToggle =
  (view: AgentsView, key: string, fallback: boolean) => (event: Event) => {
    const row = event.currentTarget;

    // A toggle in a card under it bubbles out to this row, which isn't its
    if (event.target !== row || !(row instanceof GwExpansion)) return;

    event.stopPropagation();
    view.toggled(key, row.open, fallback);
  };

/**
 * A list of agents' cards with the one menu their rows share. The menu wraps
 * only the cards, so the chat's own text stays selectable by touch.
 */
export const cardList = (
  key: string | typeof nothing,
  cards: ReadonlyArray<Card>,
  view: AgentsView,
  inLine = false,
) =>
  html`<gw-context-menu
    targets=".agent"
    @open=${view.menu.open}
    @select=${view.menu.select}
  >
    <div class="agents" data-agents=${key}>
      ${repeat(
        cards,
        (card) => card.id,
        (card) => cardView(card, view, inLine),
      )}
    </div>
  </gw-context-menu>`;

/** The place of agents' cards that aren't read yet: a card each, or one where many fold into one row. */
export const waitingCards = (count: number) =>
  html`<div class="agents" data-agents-waiting>
    ${Array.from(
      { length: count < foldFrom ? count : 1 },
      () => html`<gw-card class="agent" level="3" loading lines="1"></gw-card>`,
    )}
  </div>`;

/** The agents started in one place: their cards, or one folded row when there are many. */
export const agentsRow = (
  key: string,
  cards: ReadonlyArray<Card>,
  view: AgentsView,
) => {
  if (cards.length < foldFrom) return cardList(key, cards, view);

  const list = (target: HTMLElement) =>
    render(cardList(nothing, cards, view), target);

  const summary = summaryOf(cards);
  const fold = `agents:${key}`;

  return html`<gw-expansion
    class="fold"
    heading=${summary.heading}
    description=${summary.detail}
    data-agents=${key}
    data-folded=${cards.length}
    ?open=${view.open(fold, false)}
    .draw=${list}
    @toggle=${onToggle(view, fold, false)}
  >
    ${
      summary.asking > 0
        ? html`<gw-chip slot="actions" size="xs" tone="danger"
            >permission</gw-chip
          >`
        : nothing
    }
  </gw-expansion>`;
};

export const agentStyles = css`
  .agents {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2, 0.5rem);
    margin-block: var(--gw-space-1, 0.25rem);
  }

  .agent {
    --gw-card-padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
    --gw-card-gap: var(--gw-space-1, 0.25rem);
    --gw-card-shadow: none;
  }

  .agent[data-asking] {
    --gw-card-border-color: var(--gw-color-border-danger);
  }

  .agent[data-state="ended"] {
    color: var(--gw-color-text-secondary, GrayText);
  }

  .agent .state {
    display: inline-flex;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
  }

  /* The ⋮ shows on hover and focus, and always where a finger may be used */
  @media (hover: hover) and (not (any-pointer: coarse)) {
    .agent:not(:hover, :focus-within, [data-menu-open]) [data-menu-trigger] {
      opacity: 0;
    }
  }

  .agent .badge {
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-xs, 0.75rem);
  }

  .agent .doing {
    display: -webkit-box;
    overflow: hidden;
    margin: 0;
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }

  .fold {
    --gw-expansion-background: transparent;
    --gw-expansion-summary-height: 2rem;
    --gw-expansion-radius: var(--gw-radius-control, 0.375rem);
    margin-block: var(--gw-space-1, 0.25rem);
  }
`;
