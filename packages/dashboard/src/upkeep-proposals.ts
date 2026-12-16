/**
 * `upkeep-proposals`: what source reviews proposed each repository should
 * change, as decision write-ups waiting for your answer (Start in Upkeep,
 * Start locally, Request changes, Drop or Not now), also asked in the Inbox,
 * then those put off and those decided lately.
 */
import type { Api, Domain } from "@upkeep/api";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  phCheck,
  phClock,
  phLightbulb,
  phPencilSimple,
  phUser,
  phXCircle,
} from "./icons.ts";
import { empty, shared, skeletonRows, time, view, written } from "./ui.ts";
import { runsHref } from "./hrefs.ts";
import { answerProposal, proposalsPage } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-code.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

const stateTone: Record<Domain.ProposalState, Tone> = {
  waiting: "warning",
  building: "accent",
  applying: "accent",
  landed: "success",
  approved: "success",
  later: "neutral",
  dropped: "neutral",
  stale: "danger",
};

const stateLabel: Record<Domain.ProposalState, string> = {
  waiting: "waiting",
  building: "building",
  applying: "landing",
  landed: "landed",
  approved: "started locally, yours to build",
  later: "not now",
  dropped: "dropped",
  stale: "stale",
};

const fact = (label: string, value: string | TemplateResult) =>
  html`<dt>${label}</dt>
    <dd>${value}</dd>`;

type Answer = Api.ProposalAnswer["answer"];

export class UpkeepProposals extends LitElement {
  static override styles = [
    shared,
    css`
      dl {
        display: grid;
        grid-template-columns: max-content 1fr;
        align-items: baseline;
        gap: var(--gw-space-2) var(--gw-space-4);
        margin: 0 0 var(--gw-space-4);
      }

      dt {
        color: var(--gw-color-text-secondary);
      }

      dd {
        min-width: 0;
        margin: 0;
      }

      .row {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        margin-top: var(--gw-space-3);
      }
    `,
  ];

  readonly #proposals = new AtomController(this, () => proposalsPage, always);

  /** What you've typed as the note for each proposal, by its ID. */
  readonly #notes = new Map<string, string>();

  #answer(proposal: Domain.Proposal, answer: Answer) {
    const note = this.#notes.get(proposal.id)?.trim() ?? "";

    registry.set(answerProposal, {
      id: proposal.id,
      answer,
      note: note === "" ? null : note,
    });
    this.#notes.delete(proposal.id);
  }

  #actions(proposal: Domain.Proposal) {
    if (proposal.state !== "waiting") return nothing;

    return html`<gw-input
        label="Note"
        multiline
        rows="2"
        optional
        hint="Why, for the wiki's decision log; what to change for Request changes"
        @input=${(event: Event) => {
          if (event.currentTarget instanceof GwInput)
            this.#notes.set(proposal.id, event.currentTarget.value);
        }}
      ></gw-input>
      <div class="row">
        <gw-button
          size="small"
          icon=${phCheck}
          @click=${() => this.#answer(proposal, "approve")}
          >Start in Upkeep</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phUser}
          @click=${() => this.#answer(proposal, "local")}
          >Start locally</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phPencilSimple}
          @click=${() => this.#answer(proposal, "revise")}
          >Request changes</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phClock}
          @click=${() => this.#answer(proposal, "later")}
          >Not now</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="danger"
          icon=${phXCircle}
          @click=${() => this.#answer(proposal, "drop")}
          >Drop</gw-button
        >
      </div>`;
  }

  #body(proposal: Domain.Proposal) {
    return html`<dl>
        ${proposal.source === null ? nothing : fact("Source", proposal.source)}
        ${fact("Why", written(proposal.why))}
        ${fact("How", written(proposal.how))}
        ${
          proposal.tradeOffs === null
            ? nothing
            : fact("Trade-offs", written(proposal.tradeOffs))
        }
        ${proposal.note === null ? nothing : fact("Note", written(proposal.note))}
        ${
          proposal.until === null
            ? nothing
            : fact("Comes back", time(proposal.until))
        }
        ${proposal.commit === null ? nothing : fact("Commit", proposal.commit)}
        ${fact("Updated", time(proposal.at))}
      </dl>
      ${
        proposal.patch === null
          ? nothing
          : html`<gw-code
              diff
              wrap
              storage-key="upkeep.proposals.wrap"
              label=${`The change for ${proposal.title}`}
              .content=${proposal.patch}
            ></gw-code>`
      }
      ${this.#actions(proposal)}`;
  }

  #proposal(proposal: Domain.Proposal) {
    return html`<gw-expansion
      heading=${proposal.title}
      description=${proposal.repo}
      ?open=${proposal.state === "waiting"}
    >
      <gw-chip slot="actions" size="xs" tone=${stateTone[proposal.state]}
        >${stateLabel[proposal.state]}</gw-chip
      >
      ${this.#body(proposal)}
    </gw-expansion>`;
  }

  #section(
    heading: string,
    key: string,
    proposals: ReadonlyArray<Domain.Proposal>,
    collapsed = false,
  ) {
    return html`<gw-section
      heading=${heading}
      count=${proposals.length}
      ?collapsed=${collapsed}
      storage-key=${`upkeep.proposals.section.${key}`}
    >
      <gw-stack gap="s">
        ${proposals.map((proposal) => this.#proposal(proposal))}
      </gw-stack>
    </gw-section>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Proposals"
        description="What reviews against the sources each repository follows propose it should change, waiting for your answer"
      ></gw-page-header>
      ${view(
        this.#proposals.value,
        (all) => {
          const waiting = all.filter((each) => each.state === "waiting");

          const going = all.filter(
            (each) => each.state === "building" || each.state === "applying",
          );

          const later = all.filter((each) => each.state === "later");

          const decided = all.filter(
            (each) =>
              !["waiting", "building", "applying", "later"].includes(
                each.state,
              ),
          );

          return html`${
            waiting.length === 0
              ? empty(phLightbulb, "No proposals are waiting for you.")
              : this.#section("Waiting", "waiting", waiting)
          }
          ${going.length === 0 ? nothing : this.#section("Being made", "going", going)}
          ${
            later.length === 0
              ? nothing
              : this.#section("Not now", "later", later, true)
          }
          ${
            decided.length === 0
              ? nothing
              : this.#section("Decided lately", "decided", decided, true)
          }`;
        },
        // The waiting proposals' rows, each a title with its state's chip
        html`<gw-section
          heading="Waiting"
          storage-key="upkeep.proposals.section.waiting"
        >
          ${skeletonRows(3)}
        </gw-section>`,
      )}
      <p class="muted">
        Each answer but Request changes is filed in the wiki's decisions. The
        <a href=${runsHref}>runs</a> show each proposal being made.
      </p>
    </gw-stack>`;
  }
}

customElements.define("upkeep-proposals", UpkeepProposals);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-proposals": UpkeepProposals;
  }
}
