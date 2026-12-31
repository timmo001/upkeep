/** What the user wrote to agents, folded under the message that told their coordinator. */
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { css, html, nothing } from "lit";
import { capitalised } from "../sessions/title.ts";
import type { AgentsView } from "./agent-card.ts";

export const toldFold = (message: TranscriptMessage, view: AgentsView) => {
  const told = message.told;

  if (told === undefined || told.length === 0) return nothing;

  const key = `told:${message.id}`;
  const agents = new Set(told.map((said) => said.session)).size;

  return html`<gw-expansion
    class="step told"
    heading=${`What you wrote to ${agents === 1 ? "an agent" : `${agents} agents`}`}
    ?open=${view.open(key, false)}
    @toggle=${(event: Event) => {
      const row = event.currentTarget;

      if (event.target !== row || !(row instanceof GwExpansion)) return;

      event.stopPropagation();
      view.toggled(key, row.open, false);
    }}
  >
    ${told.map(
      (said) =>
        html`<p>
          <a
            href=${view.href(said.session)}
            @click=${(event: MouseEvent) => view.pick(event, said.session)}
            >${capitalised(said.title)}</a
          >
          <span>${said.text}</span>
        </p>`,
    )}
  </gw-expansion>`;
};

export const toldStyles = css`
  .told p {
    margin: 0 0 var(--gw-space-2, 0.5rem);
  }

  .told a {
    display: inline-block;
    padding-block: var(--gw-space-2, 0.5rem);
  }

  .told span {
    display: block;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
`;
