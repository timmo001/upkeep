/**
 * `upkeep-issues`: open GitHub issues across tracked repositories, rendered
 * inside a `gw-sheet` over the one-page dashboard. Filter by repository,
 * search with Groundwork's ranked `gw-option-list`, inspect labels or an
 * already-linked coordinator task, add optional one-line guidance, and hand
 * the picked issue to the general agent.
 */
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import {
  GwOptionList,
  type OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import type { Api, Domain } from "@upkeep/api";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  phArrowClockwise,
  phArrowSquareOut,
  phFolder,
  phRocketLaunch,
  phWarningCircle,
} from "./icons.ts";
import { ago, chosen, icon, shared, time } from "./ui.ts";
import {
  issuesViewer,
  launchIssue,
  refreshTrackedIssues,
  repos,
  trackedIssues,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";

const taskStateMeta: Record<
  Domain.TaskState,
  {
    readonly label: string;
    readonly tone: "info" | "warning" | "success" | "danger";
  }
> = {
  working: { label: "Working", tone: "info" },
  "needs-you": { label: "Needs you", tone: "warning" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
};

const ownerKey = "upkeep-issues-owner";

const ownerOf = (repo: string) => repo.split("/")[0] ?? "";

const safeHex = (color: string) =>
  /^[0-9a-f]{3,8}$/i.test(color) ? `#${color}` : undefined;

export class UpkeepIssues extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        min-block-size: 0;
      }

      .controls {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
      }

      .controls gw-select {
        flex: 1;
        min-inline-size: 0;
      }

      .list-shell {
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-default);
        overflow: hidden;
      }

      .list-shell gw-option-list {
        --gw-option-list-height: min(24rem, 44dvh);
      }

      .loading-row {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        padding: var(--gw-space-5) var(--gw-space-3);
        justify-content: center;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .launch-bar {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3);
        border: var(--gw-border-width) solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-raised);
      }

      .launch-hint {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .selected-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        flex-wrap: wrap;
      }

      .selected-ref {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        font-size: var(--gw-font-size-xs);
        font-family: var(--gw-font-mono);
        color: var(--gw-color-link);
        text-decoration: none;
      }

      .selected-ref:hover {
        text-decoration: underline;
      }

      .selected-meta {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .selected-title {
        margin: 0;
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        line-height: 1.4;
      }

      .label-row {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .label-dot {
        display: inline-block;
        inline-size: 0.5rem;
        block-size: 0.5rem;
        border-radius: 50%;
        margin-inline-end: 0.3rem;
        vertical-align: middle;
      }

      .launch-form {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        flex-wrap: wrap;
      }

      .launch-form gw-input {
        flex: 1 1 14rem;
        min-inline-size: 0;
      }
    `,
  ];

  /** Selected owner filter (`""` = your own repositories, `*` = every owner), remembered across reloads. */
  #owner = localStorage.getItem(ownerKey) ?? "";

  /** Selected repository filter (`""` = every repository in the owner filter). */
  #repo = "";

  /** Currently selected issue URL in the picker list. */
  #selectedUrl = "";

  /** Optional one-line guidance for the general agent. */
  #ask = "";

  /** Tracks when a launch request is in flight so we emit `issue-launched` once. */
  #awaitingLaunch = false;

  #list: GwOptionList | undefined;

  readonly #repos = new AtomController(this, () => repos, always);

  readonly #viewer = new AtomController(this, () => issuesViewer, always);

  readonly #issues = new AtomController(
    this,
    () => trackedIssues(this.#owner)(this.#repo),
    always,
  );

  readonly #refreshing = new AtomController(this, () => refreshTrackedIssues);

  readonly #launching = new AtomController(this, () => launchIssue);

  /** Focus and reset the searchable option list when the sheet opens. */
  reset() {
    this.#list?.reset();
  }

  override willUpdate() {
    if (
      this.#awaitingLaunch &&
      AsyncResult.isSuccess(this.#launching.value) &&
      !AsyncResult.isWaiting(this.#launching.value)
    ) {
      this.#awaitingLaunch = false;
      const launched = this.#launching.value.value;

      this.#ask = "";
      this.#selectedUrl = "";
      this.dispatchEvent(
        new CustomEvent<{
          readonly taskId: string;
          readonly sessionId: string | null;
        }>("issue-launched", {
          detail: {
            taskId: launched.task.id,
            sessionId: launched.sessionId,
          },
          bubbles: true,
          composed: true,
        }),
      );
    } else if (
      this.#awaitingLaunch &&
      AsyncResult.isFailure(this.#launching.value)
    ) {
      this.#awaitingLaunch = false;
    }
  }

  #launch(issue: Api.TrackedIssue) {
    if (AsyncResult.isWaiting(this.#launching.value)) return;

    this.#awaitingLaunch = true;
    const ask = this.#ask.trim();

    registry.set(launchIssue, {
      repo: issue.repo,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      ...(ask !== "" && { ask }),
    });
    this.requestUpdate();
  }

  #trackedRepos() {
    return AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];
  }

  #login() {
    return AsyncResult.isSuccess(this.#viewer.value)
      ? this.#viewer.value.value.login
      : "";
  }

  #ownerOptions(): ReadonlyArray<OptionItem> {
    const login = this.#login();

    const others = [
      ...new Set(this.#trackedRepos().map((entry) => ownerOf(entry.repo))),
    ]
      .filter((owner) => owner.toLowerCase() !== login.toLowerCase())
      .toSorted((a, b) => a.localeCompare(b));

    return [
      {
        value: "",
        label: login === "" ? "My repositories" : `My repositories (${login})`,
        icon: phFolder,
      },
      ...others.map((owner): OptionItem => ({
        value: owner,
        label: owner,
        icon: phFolder,
      })),
      { value: "*", label: "All owners", icon: phFolder },
    ];
  }

  #repoOptions(): ReadonlyArray<OptionItem> {
    const wanted = (this.#owner || this.#login()).toLowerCase();

    const tracked = this.#trackedRepos().filter(
      (entry) =>
        wanted === "" ||
        wanted === "*" ||
        ownerOf(entry.repo).toLowerCase() === wanted,
    );

    return [
      { value: "", label: "All repositories", icon: phFolder },
      ...tracked.map((entry): OptionItem => {
        const label = entry.name ?? entry.title ?? entry.repo;

        return {
          value: entry.repo,
          label,
          ...(label !== entry.repo && { description: entry.repo }),
          keywords: [entry.repo],
          icon: phFolder,
        };
      }),
    ];
  }

  #issueOptions(
    items: ReadonlyArray<Api.TrackedIssue>,
  ): ReadonlyArray<OptionItem> {
    return items.map((issue): OptionItem => {
      const labelPreview = issue.labels
        .slice(0, 3)
        .map((label) => label.name)
        .join(", ");

      const parts = [
        `#${issue.number} · ${issue.repo}`,
        ...(labelPreview === "" ? [] : [labelPreview]),
        ...(issue.updatedAt > 0 ? [ago(issue.updatedAt)] : []),
      ];

      const firstColor =
        issue.labels[0] === undefined
          ? undefined
          : safeHex(issue.labels[0].color);

      const taskMeta =
        issue.task === null ? undefined : taskStateMeta[issue.task.state];

      return {
        value: issue.url,
        label: issue.title,
        description: parts.join(" · "),
        keywords: [
          issue.repo,
          `#${issue.number}`,
          String(issue.number),
          ...(issue.author === null ? [] : [issue.author]),
          ...issue.labels.map((label) => label.name),
        ],
        ...(firstColor !== undefined && { swatch: firstColor }),
        ...(taskMeta !== undefined && {
          chip: taskMeta.label,
          chipTone: taskMeta.tone,
        }),
      };
    });
  }

  #renderLaunchBar(selected: Api.TrackedIssue | undefined) {
    const launching = AsyncResult.isWaiting(this.#launching.value);

    const launchError = AsyncResult.isFailure(this.#launching.value)
      ? Option.match(AsyncResult.error(this.#launching.value), {
          onNone: () => "Couldn't hand this issue to the general agent.",
          onSome: (err) => err.message,
        })
      : null;

    if (selected === undefined) {
      return html`<div class="launch-bar">
        <p class="launch-hint">
          Pick an issue above to inspect its labels and hand it to the general
          agent.
        </p>
      </div>`;
    }

    const taskMeta =
      selected.task === null ? null : taskStateMeta[selected.task.state];

    return html`<div class="launch-bar">
      <div class="selected-head">
        <a
          class="selected-ref"
          href=${selected.url}
          target="_blank"
          rel="noopener noreferrer"
          >${selected.repo}#${selected.number}${icon(phArrowSquareOut)}</a
        >
        <div class="selected-meta">
          ${selected.updatedAt > 0 ? time(selected.updatedAt) : nothing}
          ${
            selected.task !== null && taskMeta !== null
              ? html`<gw-button
                  size="xs"
                  appearance="outlined"
                  variant="neutral"
                  @click=${() => {
                    if (selected.task === null) return;

                    this.dispatchEvent(
                      new CustomEvent<{ readonly id: string }>("open-task", {
                        detail: { id: selected.task.id },
                        bubbles: true,
                        composed: true,
                      }),
                    );
                  }}
                  >Task: ${taskMeta.label}</gw-button
                >`
              : nothing
          }
        </div>
      </div>
      <p class="selected-title">${selected.title}</p>
      ${
        selected.labels.length === 0
          ? nothing
          : html`<div class="label-row">
              ${selected.labels.map((label) => {
                const hex = safeHex(label.color);

                return html`<gw-chip size="xs" tone="neutral"
                  >${
                    hex === undefined
                      ? nothing
                      : html`<span
                          class="label-dot"
                          style=${`background:${hex}`}
                        ></span>`
                  }${label.name}</gw-chip
                >`;
              })}
            </div>`
      }
      <div class="launch-form">
        <gw-input
          label="Guidance (optional)"
          label-hidden
          placeholder="Optional guidance for the general agent…"
          .value=${this.#ask}
          @input=${(event: Event) => {
            const target = event.currentTarget;

            this.#ask = target instanceof GwInput ? target.value : "";
            this.requestUpdate();
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === "Enter") {
              event.preventDefault();
              this.#launch(selected);
            }
          }}
        ></gw-input>
        <gw-button
          size="small"
          variant="accent"
          icon=${phRocketLaunch}
          ?loading=${launching}
          @click=${() => this.#launch(selected)}
          >Launch in coordinator</gw-button
        >
      </div>
      ${
        launchError === null
          ? nothing
          : html`<gw-alert tone="danger">${launchError}</gw-alert>`
      }
    </div>`;
  }

  override render() {
    const result = this.#issues.value;
    const refreshing = AsyncResult.isWaiting(this.#refreshing.value);
    const items = AsyncResult.isSuccess(result) ? result.value : [];
    const selected = items.find((item) => item.url === this.#selectedUrl);

    const errorMessage = AsyncResult.isFailure(result)
      ? Option.match(AsyncResult.error(result), {
          onNone: () => "Couldn't read open issues from GitHub.",
          onSome: (err) => err.message,
        })
      : null;

    return html`
      <div class="controls">
        <gw-select
          size="small"
          label="Owner"
          inline-label
          .value=${this.#owner}
          .options=${this.#ownerOptions()}
          @change=${(event: Event) => {
            const target = event.currentTarget;

            if (target instanceof GwSelect) {
              this.#owner = target.value;
              this.#repo = "";
              this.#selectedUrl = "";
              localStorage.setItem(ownerKey, this.#owner);
              this.requestUpdate();
            }
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="Repository"
          inline-label
          search="auto"
          search-label="Filter repositories"
          .value=${this.#repo}
          .options=${this.#repoOptions()}
          @change=${(event: Event) => {
            const target = event.currentTarget;

            if (target instanceof GwSelect) {
              this.#repo = target.value;
              this.#selectedUrl = "";
              this.requestUpdate();
            }
          }}
        ></gw-select>
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phArrowClockwise}
          ?loading=${refreshing}
          title="Refresh open issues from GitHub"
          @click=${() =>
            registry.set(refreshTrackedIssues, {
              owner: this.#owner,
              repo: this.#repo,
            })}
          >Refresh</gw-button
        >
      </div>

      ${
        errorMessage !== null
          ? html`<gw-alert tone="warning">${errorMessage}</gw-alert>`
          : !AsyncResult.isSuccess(result)
            ? html`<div class="loading-row">
                <gw-spinner size="small" label="Loading issues"></gw-spinner>
                <span>Reading open issues from GitHub…</span>
              </div>`
            : items.length === 0
              ? html`<gw-empty-state
                  heading="No open issues"
                  icon=${phWarningCircle}
                >
                  ${
                    this.#repo === ""
                      ? "None of the repositories in this filter have open issues right now."
                      : `No open issues in ${this.#repo}.`
                  }
                </gw-empty-state>`
              : html`<div class="list-shell">
                    <gw-option-list
                      search
                      label="Open issues"
                      placeholder="Search issues by title, #number, repo, label…"
                      no-match-label="No matching issues"
                      .value=${this.#selectedUrl}
                      .options=${this.#issueOptions(items)}
                      ${ref((element) => {
                        this.#list =
                          element instanceof GwOptionList ? element : undefined;
                      })}
                      @pick=${(event: Event) => {
                        const value = chosen(event);

                        if (value !== "") {
                          this.#selectedUrl = value;
                          this.requestUpdate();
                        }
                      }}
                    ></gw-option-list>
                  </div>
                  ${this.#renderLaunchBar(selected)}`
      }
    `;
  }
}

customElements.define("upkeep-issues", UpkeepIssues);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-issues": UpkeepIssues;
  }
}
