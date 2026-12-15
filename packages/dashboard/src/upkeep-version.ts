/**
 * `upkeep-version`: the app bar's version button and the drawer it opens,
 * with the version the server runs, the commit it was built from and since
 * when, and Upkeep's latest commits on main, the running one marked and any
 * newer ones not live yet, so a push on its way shows. The commits are the
 * ones the watch job already keeps for Activity, which a push to main
 * refreshes; they're only asked for once the drawer first opens.
 */
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { Api } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController } from "./AtomController.ts";
import { phGitCommit } from "./icons.ts";
import { externalLink, shared, time, view } from "./ui.ts";
import { serverVersion, timeline, timelineFilterKey } from "./upkeep.ts";
import {
  type CommitPlace,
  commitOf,
  placeCommits,
  upkeepRepo,
} from "./version.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";

/** The most commits the drawer lists. */
const shown = 30;

/** The Activity filter for Upkeep's own commits. */
const commitsKey = timelineFilterKey(["commit"], [upkeepRepo], "");

const listStyles = css`
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--gw-space-1);
  }

  li {
    display: grid;
    gap: var(--gw-space-1);
    padding: var(--gw-space-2) var(--gw-space-3);
    border-radius: var(--gw-radius-control);
  }

  li.running {
    background: var(--gw-color-surface-lower);
  }

  li.pending {
    opacity: 0.8;
  }

  .title {
    overflow-wrap: anywhere;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2);
    color: var(--gw-color-text-muted);
    font-size: var(--gw-font-size-s);
  }

  code {
    font-family: var(--gw-font-mono);
  }
`;

/** What marks a commit, by how it stands against the running build. */
const badges = {
  running: html`<gw-badge tone="success">Running</gw-badge>`,
  pending: html`<gw-badge tone="warning">Not live yet</gw-badge>`,
  live: nothing,
} satisfies Record<CommitPlace, TemplateResult | typeof nothing>;

/** The list of commits, which only subscribes once it's drawn. */
export class UpkeepVersionCommits extends LitElement {
  static override styles = [shared, listStyles];

  readonly #version = new AtomController(this, () => serverVersion);

  readonly #commits = new AtomController(this, () => timeline(commitsKey));

  override render() {
    const version = this.#version.value;

    const running = AsyncResult.isSuccess(version)
      ? commitOf(version.value.version)
      : null;

    return view(
      this.#commits.value,
      ({ groups }) => {
        const { commits, found } = placeCommits(
          groups.flatMap((group) => group.items),
          running,
        );

        if (commits.length === 0)
          return html`<p class="muted">
            No commits on main in the last ${Api.timelineDays} days.
          </p>`;

        return html`${
            running !== null && !found
              ? html`<p class="muted">
                  The running commit isn't among these, so they can't be placed
                  against it.
                </p>`
              : nothing
          }
          <ol>
            ${commits.slice(0, shown).map(
              (commit) =>
                html`<li class=${commit.place} data-sha=${commit.sha}>
                  <span class="title">${commit.title}</span>
                  <span class="meta">
                    ${externalLink(
                      commit.url,
                      html`<code>${commit.sha.slice(0, 7)}</code>`,
                    )}
                    ${time(commit.at)} ${badges[commit.place]}
                  </span>
                </li>`,
            )}
          </ol>`;
      },
      html`<div aria-busy="true"><gw-card loading lines="6"></gw-card></div>`,
    );
  }
}

customElements.define("upkeep-version-commits", UpkeepVersionCommits);

export class UpkeepVersion extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        display: contents;
      }

      gw-sheet {
        --gw-sheet-width: min(32rem, 100vw);
      }

      .running {
        display: grid;
        gap: var(--gw-space-1);
        margin-block-end: var(--gw-space-4);
      }

      .version {
        font-family: var(--gw-font-mono);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .muted {
        color: var(--gw-color-text-muted);
        font-size: var(--gw-font-size-s);
      }

      h3 {
        margin: 0 0 var(--gw-space-2);
        font-size: var(--gw-font-size-m);
      }
    `,
  ];

  // Small, and wanted at once when the drawer opens, so it's read up front
  readonly #version = new AtomController(this, () => serverVersion);

  #sheet: GwSheet | undefined;

  /** Whether the drawer has opened, after which its commits stay subscribed. */
  #opened = false;

  #toggle() {
    if (!this.#opened) {
      this.#opened = true;
      this.requestUpdate();
    }

    this.#sheet?.toggle();
  }

  override render() {
    const version = this.#version.value;

    return html`<gw-button
        appearance="plain"
        variant="neutral"
        labels="hide"
        label="Version and recent commits"
        icon=${phGitCommit}
        @click=${() => this.#toggle()}
        >Version and recent commits</gw-button
      >
      <gw-sheet
        heading="Version"
        live
        ${ref((element) => {
          this.#sheet = element instanceof GwSheet ? element : undefined;
        })}
      >
        <section class="running" aria-label="Running">
          ${
            AsyncResult.isSuccess(version)
              ? this.#running(version.value)
              : html`<span class="muted">Reading the server's version…</span>`
          }
        </section>
        <h3>Latest commits on main</h3>
        ${
          this.#opened
            ? html`<upkeep-version-commits></upkeep-version-commits>`
            : nothing
        }
      </gw-sheet>`;
  }

  #running({ version, since }: { version: string; since: number }) {
    const commit = commitOf(version);

    return html`<span class="version" data-version=${version}>${version}</span>
      <span class="muted"
        >${
          commit === null
            ? "Built without a commit"
            : html`Built from
              ${externalLink(
                `https://github.com/${upkeepRepo}/commit/${commit}`,
                html`<code>${commit}</code>`,
              )}`
        },
        running since ${time(since)}</span
      >`;
  }
}

customElements.define("upkeep-version", UpkeepVersion);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-version": UpkeepVersion;
    "upkeep-version-commits": UpkeepVersionCommits;
  }
}
