/**
 * `upkeep-sources`: the sources each repository follows in its `tooling.yml`,
 * such as specs, design systems and docs, as the `sources` job last saw each
 * link: when it was checked, when it last changed, whether a review of the
 * change is pending, and why a link couldn't be read.
 */
import type { Domain } from "@upkeep/api";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { jobHref } from "./hrefs.ts";
import { phBinoculars } from "./icons.ts";
import { empty, externalLink, shared, time, view } from "./ui.ts";
import { sourcesPage } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

/** Each repository's sources, each with its links' states. */
const grouped = (states: ReadonlyArray<Domain.SourceState>) => {
  const repos = new Map<string, Map<string, Array<Domain.SourceState>>>();

  for (const state of states) {
    const sources = repos.get(state.repo) ?? new Map();
    const links = sources.get(state.source) ?? [];

    links.push(state);
    sources.set(state.source, links);
    repos.set(state.repo, sources);
  }

  return repos;
};

export class UpkeepSources extends LitElement {
  static override styles = [
    shared,
    css`
      ul {
        display: grid;
        gap: var(--gw-space-3);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .name {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
        margin: 0;
        font-weight: 600;
      }

      .link {
        margin: var(--gw-space-1) 0 0;
        overflow-wrap: anywhere;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }
    `,
  ];

  readonly #states = new AtomController(this, () => sourcesPage, always);

  #link(state: Domain.SourceState) {
    return html`<p class="link">
      ${externalLink(state.link, state.link)} ·
      ${
        state.checkedAt === null
          ? "not checked yet"
          : html`checked ${time(state.checkedAt)}`
      }
      ${
        state.changedAt === null
          ? nothing
          : html` · changed ${time(state.changedAt)}`
      }
      ${state.error === null ? nothing : html` · couldn't read it: ${state.error}`}
    </p>`;
  }

  #source(name: string, links: ReadonlyArray<Domain.SourceState>) {
    const pending = links.some((state) => state.pending);
    const full = links.some((state) => state.full);
    const reviewed = links.find((state) => state.reviewedAt !== null);

    return html`<li>
      <p class="name">
        ${name}
        ${
          pending
            ? html`<gw-chip size="xs" tone="warning"
                >${full ? "full review due" : "review pending"}</gw-chip
              >`
            : reviewed?.reviewedAt == null
              ? nothing
              : html`<gw-chip size="xs" tone="success"
                  >reviewed ${time(reviewed.reviewedAt)}</gw-chip
                >`
        }
        ${
          links.some((state) => state.error !== null)
            ? html`<gw-chip size="xs" tone="danger">unreadable link</gw-chip>`
            : nothing
        }
      </p>
      ${links.map((state) => this.#link(state))}
    </li>`;
  }

  /** Sources while they load: each a name with its chip and a link's line. */
  #loading() {
    return html`<ul aria-busy="true" aria-label="Loading">
      ${Array.from(
        { length: 4 },
        () =>
          html`<li>
            <p class="name">
              <gw-skeleton-text></gw-skeleton-text>
              <gw-chip size="xs" loading></gw-chip>
            </p>
            <p class="link"><gw-skeleton-text></gw-skeleton-text></p>
          </li>`,
      )}
    </ul>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Sources"
        description="The specs, design systems and docs each repository follows in its tooling.yml, as last checked"
      ></gw-page-header>
      ${view(
        this.#states.value,
        (states) => {
          const repos = grouped(states);

          return repos.size === 0
            ? empty(
                phBinoculars,
                "No repository follows any sources yet. Add a sources: list to its tooling.yml.",
              )
            : html`${[...repos.entries()]
                .toSorted(([a], [b]) => a.localeCompare(b))
                .map(
                  ([repo, sources]) =>
                    html`<gw-section
                      heading=${repo}
                      count=${sources.size}
                      storage-key=${`upkeep.sources.${repo}`}
                    >
                      <ul>
                        ${[...sources.entries()].map(([name, links]) =>
                          this.#source(name, links),
                        )}
                      </ul>
                    </gw-section>`,
                )}`;
        },
        this.#loading(),
      )}
      <p class="muted">
        Checked every six hours by the
        <a href=${jobHref("sources")}>sources job</a>; each change is read
        against the repository by a
        <a href=${jobHref("source-review")}>source review</a>.
      </p>
    </gw-stack>`;
  }
}

customElements.define("upkeep-sources", UpkeepSources);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-sources": UpkeepSources;
  }
}
