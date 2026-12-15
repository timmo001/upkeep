/**
 * `upkeep-repos`: every tracked repository by its title, searchable, with
 * the jobs it's opted into. Each card opens the repository's own page.
 */
import type { Domain } from "@upkeep/api";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { plural, titlesOf } from "./entries.ts";
import { phMagnifyingGlass } from "./icons.ts";
import { empty, shared, view } from "./ui.ts";
import { repoHref, repos } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

export class UpkeepRepos extends LitElement {
  static override styles = [
    shared,
    css`
      gw-input {
        max-width: 24rem;
      }
    `,
  ];

  readonly #repos = new AtomController(this, () => repos, always);

  #search = "";

  #render(tracked: ReadonlyArray<Domain.TrackedRepo>) {
    const titles = titlesOf(tracked);
    const search = this.#search.trim().toLowerCase();

    const shown = tracked
      .flatMap((repo) => {
        const title =
          titles.get(repo.repo.toLowerCase()) ??
          repo.repo.split("/")[1] ??
          repo.repo;

        const matches =
          search === "" ||
          title.toLowerCase().includes(search) ||
          repo.repo.toLowerCase().includes(search);

        return matches ? [{ repo, title }] : [];
      })
      .toSorted((a, b) => a.title.localeCompare(b.title));

    return shown.length === 0
      ? empty(phMagnifyingGlass, "No repository matches.")
      : html`<gw-grid>
          ${shown.map(
            ({ repo, title }) =>
              html`<gw-card
                heading=${title}
                description=${repo.repo}
                href=${repoHref(repo.repo)}
              >
                <gw-row gap="s">
                  <gw-chip size="xs"
                    >${plural(repo.jobs.length, "job")}</gw-chip
                  >
                </gw-row>
              </gw-card>`,
          )}
        </gw-grid>`;
  }

  override render() {
    const result = this.#repos.value;

    // The count waits for the list; the rest of the header doesn't
    const description = Option.match(AsyncResult.value(result), {
      onNone: () => "Repositories Upkeep looks after",
      onSome: (tracked) =>
        `${plural(tracked.length, "repository", "repositories")} Upkeep looks after`,
    });

    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Repositories"
        description=${description}
      ></gw-page-header>
      <gw-input
        label="Search repositories"
        label-hidden
        placeholder="Search repositories"
        icon=${phMagnifyingGlass}
        .value=${this.#search}
        @input=${(event: Event) => {
          const target = event.currentTarget;

          this.#search = target instanceof GwInput ? target.value : "";
          this.requestUpdate();
        }}
      ></gw-input>
      ${view(
        result,
        (tracked) => this.#render(tracked),
        html`<gw-grid aria-busy="true">
          ${Array.from(
            { length: 6 },
            () => html`<gw-card loading lines="1"></gw-card>`,
          )}
        </gw-grid>`,
      )}
    </gw-stack>`;
  }
}

customElements.define("upkeep-repos", UpkeepRepos);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-repos": UpkeepRepos;
  }
}
