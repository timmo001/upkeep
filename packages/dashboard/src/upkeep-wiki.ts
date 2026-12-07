/**
 * `upkeep-wiki`: what agents and you sent for the wiki of what's been learned
 * from outside sources, and how the `wiki` job filed each: queued, being
 * filed, filed in a commit, or failed and why. The pages themselves live in
 * the notes vault, read in Obsidian.
 */
import type { Domain } from "@upkeep/api";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { jobHref, runHref } from "./hrefs.ts";
import { phBooks } from "./icons.ts";
import { empty, externalLink, shared, time, view, written } from "./ui.ts";
import { wikiEntries } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

const stateTone: Record<Domain.WikiEntryState, Tone> = {
  queued: "neutral",
  filing: "accent",
  filed: "success",
  failed: "danger",
};

const sender = (entry: Domain.WikiEntry) =>
  entry.run !== null
    ? html`an agent in <a href=${runHref(entry.run)}>its run</a>`
    : entry.session !== null
      ? html`OpenCode session <code>${entry.session}</code>`
      : html`you`;

export class UpkeepWiki extends LitElement {
  static override styles = [
    shared,
    css`
      .meta {
        margin: var(--gw-space-2) 0 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      ul {
        margin: var(--gw-space-2) 0 0;
        padding-left: 1.25em;
        overflow-wrap: anywhere;
      }
    `,
  ];

  readonly #entries = new AtomController(this, () => wikiEntries, always);

  #entry(entry: Domain.WikiEntry) {
    return html`<gw-expansion
      heading=${entry.about}
      description=${entry.repos.join(", ")}
    >
      <gw-chip slot="actions" size="xs" tone=${stateTone[entry.state]}
        >${entry.state}</gw-chip
      >
      ${written(entry.text)}
      ${
        entry.links.length === 0
          ? nothing
          : html`<ul>
              ${entry.links.map((link) => html`<li>${externalLink(link, link)}</li>`)}
            </ul>`
      }
      <p class="meta">
        Sent by ${sender(entry)} ${time(entry.at)}
        ${entry.commit === null ? nothing : html` · filed in ${entry.commit.slice(0, 7)}`}
      </p>
      ${
        entry.note === null
          ? nothing
          : html`<p class="meta">
                ${entry.state === "failed" ? "Why it failed" : "The agent said"}
              </p>
              ${written(entry.note)}`
      }
    </gw-expansion>`;
  }

  override render() {
    return html`${view(
      this.#entries.value,
      (entries) =>
        html`<gw-stack gap="l">
          <gw-page-header
            heading="Wiki"
            description="What agents and you learned from outside sources, and the decisions on them, as sent for the wiki"
          ></gw-page-header>
          ${
            entries.length === 0
              ? empty(
                  phBooks,
                  "Nothing has been sent for the wiki yet. Agents send entries with wiki_add.",
                )
              : html`<gw-section
                  heading="Entries"
                  count=${entries.length}
                  storage-key="upkeep.wiki.entries"
                >
                  <gw-stack gap="s">
                    ${entries.map((entry) => this.#entry(entry))}
                  </gw-stack>
                </gw-section>`
          }
          <p class="muted">
            The <a href=${jobHref("wiki")}>wiki job</a> files each entry into
            the wiki's pages in the notes vault.
          </p>
        </gw-stack>`,
    )}`;
  }
}

customElements.define("upkeep-wiki", UpkeepWiki);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-wiki": UpkeepWiki;
  }
}
