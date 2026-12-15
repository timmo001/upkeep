/**
 * `upkeep-repo`: one tracked repository's page. Its name, a way to rename
 * it, its page in the wiki once it has one, its GitHub link, the jobs it's
 * opted into, its notes for agents, and a link to the Activity page narrowed
 * to it, for what changed in it.
 */
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { Catalogue, type Domain } from "@upkeep/api";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import { titleOf, titlesOf } from "./entries.ts";
import { AsyncResult } from "effect/reactivity";
import {
  phArrowCounterClockwise,
  phBooks,
  phCheck,
  phClockCounterClockwise,
  phGithubLogo,
  phPencilSimple,
} from "./icons.ts";
import { shared, skeletonRows, view } from "./ui.ts";
import { narrowActivityTo } from "./upkeep-activity.ts";
import { wikiPageHref } from "./hrefs.ts";
import {
  activityHref,
  jobHref,
  renameRepo,
  repos,
  wikiPages,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-notes.ts";

export class UpkeepRepo extends LitElement {
  static override properties = {
    repo: { attribute: false },
  };

  static override styles = [
    shared,
    css`
      gw-button a,
      gw-chip a {
        color: inherit;
        text-decoration: none;
      }
    `,
  ];

  declare repo: string;

  readonly #repos = new AtomController(this, () => repos);

  readonly #wiki = new AtomController(this, () => wikiPages);

  #rename: GwPopover | undefined;

  #name: GwInput | undefined;

  constructor() {
    super();
    this.repo = "";
  }

  /** Save the name typed, clear it, or do nothing, as the popover closed. */
  #renamed(found: Domain.TrackedRepo) {
    const action = this.#rename?.returnValue ?? "";

    if (action === "save") {
      const name = this.#name?.value.trim() ?? "";

      registry.set(renameRepo, {
        repo: found.repo,
        name: name === "" ? null : name,
      });
    }

    if (action === "reset") {
      registry.set(renameRepo, { repo: found.repo, name: null });
    }
  }

  /** The Rename button, in the page header's actions, opening on the current name. */
  #renameButton(found: Domain.TrackedRepo) {
    return html`<gw-button
      slot="actions"
      appearance="outlined"
      variant="neutral"
      icon=${phPencilSimple}
      @click=${(event: Event) => {
        if (this.#name !== undefined) {
          this.#name.value = found.name ?? found.title ?? "";
        }

        this.#rename?.show(
          event.currentTarget instanceof Element
            ? event.currentTarget
            : undefined,
        );
      }}
      >Rename</gw-button
    >`;
  }

  /**
   * The popover Rename opens, outside the page header, whose unslotted
   * children never show.
   */
  #renamePopover(found: Domain.TrackedRepo) {
    const hint =
      found.namedBy === "worker"
        ? "Named by a worker from its names setting. A name you set here stays."
        : "Leave it empty to show the README's title.";

    return html`<gw-popover
      heading="Rename repository"
      ${ref((element) => {
        this.#rename = element instanceof GwPopover ? element : undefined;
      })}
      @close=${() => this.#renamed(found)}
    >
      <gw-input
        label="Name"
        hint=${hint}
        ${ref((element) => {
          this.#name = element instanceof GwInput ? element : undefined;
        })}
      ></gw-input>
      ${
        found.namedBy === "you"
          ? html`<gw-button
              slot="actions"
              size="small"
              appearance="plain"
              variant="neutral"
              value="reset"
              icon=${phArrowCounterClockwise}
              >Reset</gw-button
            >`
          : nothing
      }
      <gw-button
        slot="actions"
        size="small"
        value="save"
        icon=${phCheck}
        data-needs-changes
        >Save</gw-button
      >
    </gw-popover>`;
  }

  /** The Wiki button, to the repository's page in the wiki, once it has one. */
  #wikiButton() {
    const result = this.#wiki.value;

    if (!AsyncResult.isSuccess(result)) return nothing;

    const path = `repos/${this.repo}`.toLowerCase();
    const page = result.value.find((each) => each.path.toLowerCase() === path);

    return page === undefined
      ? nothing
      : html`<gw-button
          slot="actions"
          appearance="outlined"
          variant="neutral"
          icon=${phBooks}
          ><a href=${wikiPageHref(page.path)}>Wiki</a></gw-button
        >`;
  }

  /** The Activity button, to the Activity page narrowed to it. */
  #activityButton(repo: string) {
    return html`<gw-button
      slot="actions"
      appearance="outlined"
      variant="neutral"
      icon=${phClockCounterClockwise}
      ><a href=${activityHref} @click=${() => narrowActivityTo(repo)}
        >Activity</a
      ></gw-button
    >`;
  }

  #githubButton() {
    return html`<gw-button
      slot="actions"
      appearance="outlined"
      variant="neutral"
      icon=${phGithubLogo}
      ><a
        href=${`https://github.com/${this.repo}`}
        target="_blank"
        rel="noopener"
        >GitHub</a
      ></gw-button
    >`;
  }

  #render(tracked: ReadonlyArray<Domain.TrackedRepo>) {
    const name = this.repo.toLowerCase();
    const found = tracked.find((repo) => repo.repo.toLowerCase() === name);
    const titles = titlesOf(tracked);
    const jobs = Catalogue.jobs.filter((job) => found?.jobs.includes(job.id));

    return html`
      <gw-stack gap="l">
        <gw-page-header
          heading=${titleOf(this.repo, titles)}
          description=${
            found === undefined ? `${this.repo}, not tracked` : this.repo
          }
        >
          ${found === undefined ? nothing : this.#renameButton(found)}
          ${this.#activityButton(found?.repo ?? this.repo)}
          ${this.#wikiButton()} ${this.#githubButton()}
        </gw-page-header>

        <gw-card heading="Jobs" description="What Upkeep runs on it">
          <gw-row gap="s">
            ${
              jobs.length === 0
                ? html`<span class="muted">None</span>`
                : jobs.map(
                    (job) =>
                      html`<gw-chip size="small"
                        ><a href=${jobHref(job.id)}>${job.name}</a></gw-chip
                      >`,
                  )
            }
          </gw-row>
        </gw-card>

        <gw-card
          heading="Notes for agents"
          description="What every agent working on it reads first"
        >
          <upkeep-notes
            scope=${found?.repo ?? this.repo}
            empty="None yet. Agents add what they learn here, and so can you."
          ></upkeep-notes>
        </gw-card>
      </gw-stack>
      ${found === undefined ? nothing : this.#renamePopover(found)}
    `;
  }

  /**
   * The page while the tracked list loads: its header from the name in the
   * address, chips for its jobs and rows for its notes.
   */
  #loading() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading=${titleOf(this.repo, new Map())}
        description=${this.repo}
      >
        ${this.#activityButton(this.repo)} ${this.#githubButton()}
      </gw-page-header>
      <gw-card heading="Jobs" description="What Upkeep runs on it">
        <gw-row gap="s" aria-busy="true">
          ${Array.from(
            { length: 3 },
            () => html`<gw-chip size="small" loading></gw-chip>`,
          )}
        </gw-row>
      </gw-card>
      <gw-card
        heading="Notes for agents"
        description="What every agent working on it reads first"
      >
        ${skeletonRows(2)}
      </gw-card>
    </gw-stack>`;
  }

  override render() {
    return view(
      this.#repos.value,
      (tracked) => this.#render(tracked),
      this.#loading(),
    );
  }
}

customElements.define("upkeep-repo", UpkeepRepo);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-repo": UpkeepRepo;
  }
}
