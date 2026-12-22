/**
 * One commit as the Commits sheet's detail draws it: its message, who wrote it
 * and when, its parents, whether Upkeep's build and machines have it, what it
 * changes, and its diff in the shared `<upkeep-diff>`. The row across the top
 * stays while the rest scrolls, so Open in GitHub is always there.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import type { CommitDetail } from "@upkeep/api/sidebar";
import { css, html, nothing, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { openOutside } from "../android-app.ts";
import "../diff/index.ts";
import { phGithubLogo } from "../icons.ts";
import {
  type CommitRef,
  keyOf,
  standingLabel,
  standingTone,
  timeText,
} from "./view.ts";

export type DetailState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly detail: CommitDetail }
  | { readonly kind: "failed"; readonly message: string };

const counted = (count: number, noun: string) =>
  `${count} ${count === 1 ? noun : `${noun}s`}`;

const body = (
  detail: CommitDetail,
  now: number,
  onParent: (parent: CommitRef) => void,
) => {
  const [subject = "", ...rest] = detail.message.split("\n");
  const message = rest.join("\n").trim();
  const short = detail.sha.slice(0, 7);

  return html`<div class="head">
      <h2>${subject}</h2>
      ${message === "" ? nothing : html`<pre class="message">${message}</pre>`}
      <p class="facts">
        <span class="by"
          >${
            detail.avatar === null
              ? nothing
              : html`<img
                  class="avatar"
                  src=${detail.avatar}
                  alt=""
                  width="20"
                  height="20"
                  loading="lazy"
                />`
          }${detail.author}</span
        >
        <span title=${new Date(detail.at).toLocaleString()}
          >${timeText(detail.at, now)}</span
        >
        <gw-chip
          size="xs"
          tone=${standingTone[detail.standing]}
          data-standing=${detail.standing}
          >${standingLabel[detail.standing]}</gw-chip
        >
        ${
          detail.behind === undefined
            ? nothing
            : html`<span data-behind>${detail.behind.join(", ")} behind</span>`
        }
      </p>
      ${
        detail.parents.length === 0
          ? nothing
          : html`<p class="facts" data-parents>
              <span>${detail.parents.length === 1 ? "Parent" : "Parents"}</span>
              ${detail.parents.map(
                (sha) =>
                  html`<gw-button
                    size="xs"
                    appearance="outlined"
                    variant="neutral"
                    data-parent=${sha}
                    @click=${() => onParent({ repo: detail.repo, sha })}
                    ><code>${sha.slice(0, 7)}</code></gw-button
                  >`,
              )}
              ${
                detail.parents.length === 1
                  ? nothing
                  : html`<span>Compared with the first.</span>`
              }
            </p>`
      }
      <p class="facts" data-stats>
        <span class="added">+${detail.additions}</span>
        <span class="removed">−${detail.deletions}</span>
        ${
          detail.more
            ? html`<span data-more
                >Only the first ${detail.files} files are shown.</span
              >`
            : html`<span>${counted(detail.files, "file")}</span>`
        }
      </p>
    </div>
    ${
      detail.files === 0
        ? html`<p class="none">No files changed.</p>`
        : keyed(
            keyOf(detail),
            html`<upkeep-diff
              controls
              copy
              from-github
              name=${short}
              .patch=${detail.patch}
              .semantic=${detail.semantic}
            ></upkeep-diff>`,
          )
    }`;
};

export const commitDetail = (options: {
  readonly commit: CommitRef;
  readonly state: DetailState;
  readonly now: number;
  /** The way back to the list, on a narrow screen. */
  readonly back: TemplateResult | typeof nothing;
  readonly onParent: (parent: CommitRef) => void;
  readonly onRetry: () => void;
}) => {
  const { commit, state } = options;

  const url =
    state.kind === "ready"
      ? state.detail.url
      : `https://github.com/${commit.repo}/commit/${commit.sha}`;

  return html`<div class="commit-top">
      ${options.back}
      <span class="where quiet"
        ><code>${commit.sha.slice(0, 7)}</code> ${commit.repo}</span
      >
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${phGithubLogo}
        data-action="github"
        @click=${() => openOutside(url)}
        >Open in GitHub</gw-button
      >
    </div>
    ${content(state, options)}`;
};

const content = (
  state: DetailState,
  options: {
    readonly now: number;
    readonly onParent: (parent: CommitRef) => void;
    readonly onRetry: () => void;
  },
) => {
  if (state.kind === "loading")
    return html`<gw-skeleton-lines
      lines="6"
      aria-busy="true"
    ></gw-skeleton-lines>`;

  if (state.kind === "failed")
    return html`<div class="failed">
      <gw-alert tone="warning" data-detail-error>${state.message}</gw-alert>
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-action="retry"
        @click=${options.onRetry}
        >Try again</gw-button
      >
    </div>`;

  return html`<div class="details">
    ${body(state.detail, options.now, options.onParent)}
  </div>`;
};

export const commitDetailStyles = css`
  .commit-top {
    position: sticky;
    inset-block-start: 0;
    z-index: 1;
    display: flex;
    gap: var(--gw-space-2);
    align-items: center;
    padding-block: var(--gw-space-2);
    background: var(--gw-color-surface-overlay);
  }

  .commit-top > .where {
    flex: 1;
    min-width: 0;
  }

  code {
    font-family: var(--gw-font-mono);
  }

  .head {
    display: grid;
    gap: var(--gw-space-2);
    padding-block-end: var(--gw-space-3);
    border-block-end: var(--gw-border-width) solid var(--gw-color-border-quiet);
  }

  .head > h2 {
    font-size: var(--gw-font-size-xl);
    line-height: 1.3;
    color: var(--gw-color-text-strong);
    overflow-wrap: anywhere;
  }

  .message {
    font: inherit;
  }

  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-1) var(--gw-space-3);
    align-items: center;
    color: var(--gw-color-text-secondary);
  }

  .facts .by {
    display: inline-flex;
    gap: var(--gw-space-1);
    align-items: center;
  }

  .avatar {
    border-radius: 50%;
  }

  .added {
    color: var(--gw-color-success);
  }

  .removed {
    color: var(--gw-color-danger);
  }

  .none,
  .failed {
    color: var(--gw-color-text-secondary);
  }

  .failed {
    display: grid;
    gap: var(--gw-space-2);
    justify-items: start;
    padding-block-start: var(--gw-space-2);
  }
`;
