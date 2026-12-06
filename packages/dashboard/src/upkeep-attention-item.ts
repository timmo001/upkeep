/**
 * `upkeep-attention-item`: one Attention item on a page of its own, so it
 * can be read without going to GitHub: Upkeep's read of it, its description,
 * checks with the end of a failed run's log, the conversation, the review
 * threads still open, the files it changes and, for a small pull request,
 * the diff. Previous and next, or `k` and `j`, move through the section it
 * sits in, in the order the Attention page shows it. A worker reads the
 * detail when the page opens and whenever the item has changed since.
 */
import { Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  checksIcons,
  checksTone,
  labelStyle,
  order,
  plainLabel,
  reviewWords,
  sectionHeading,
  signalColor,
  workspaceName,
} from "./attention-shared.ts";
import { plural } from "./entries.ts";
import {
  phArrowLeft,
  phArrowRight,
  phEnvelopeOpen,
  phEye,
  phEyeSlash,
  phGithubLogo,
  phRobot,
} from "./icons.ts";
import { octComment, octIssueOpened, octPullRequest } from "./octicons.ts";
import { defaultScope, inScope } from "./summary.ts";
import { externalLink, icon, octicon, shared, time, written } from "./ui.ts";
import {
  attention,
  attentionDetail,
  attentionHref,
  attentionItemHref,
  hideAttention,
  markNotificationRead,
  repos,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-diff.ts";

/** A check's state in GitHub's colours, as the page's list shows it. */
const checkTones = {
  passed: "pass",
  failed: "fail",
  pending: "pending",
  skipped: "pending",
} as const;

/** A review's state in words, as the conversation shows it. */
const reviewStates = new Map([
  ["APPROVED", "approved"],
  ["CHANGES_REQUESTED", "asked for changes"],
  ["COMMENTED", "reviewed"],
  ["DISMISSED", "had a review dismissed"],
]);

/** One entry in the conversation: a comment, or a review with what it said. */
interface Said extends Domain.AttentionDetailComment {
  readonly review?: string;
}

/**
 * Markdown as GitHub writes it, with its `<img>` tags, which descriptions
 * use for screenshots, as Markdown images the page draws.
 */
const githubMarkdown = (text: string) =>
  text.replaceAll(/<img\b[^>]*>/gi, (tag) => {
    const src = /\bsrc="([^"]+)"/i.exec(tag)?.[1];
    const alt = /\balt="([^"]*)"/i.exec(tag)?.[1] ?? "";

    return src === undefined ? tag : `![${alt}](${src})`;
  });

/** Text from GitHub, read as Markdown. */
const fromGitHub = (text: string) => written(githubMarkdown(text));

/** The keys that move between items, and the link each follows. */
const steps = new Map([
  ["j", "next"],
  ["k", "previous"],
]);

/** Whether a key press is typing, which shouldn't move between items. */
const typing = (event: KeyboardEvent) =>
  event
    .composedPath()
    .some(
      (target) =>
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT"),
    );

export class UpkeepAttentionItem extends LitElement {
  static override properties = { url: { attribute: false } };

  static override styles = [
    shared,
    css`
      .back {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        justify-content: space-between;
      }

      .back > a {
        display: inline-flex;
        gap: var(--gw-space-1);
        align-items: center;
        color: var(--gw-color-text-secondary);
        text-decoration: none;
      }

      .back > a:hover {
        color: var(--gw-color-text-strong);
      }

      .nav {
        display: flex;
        gap: var(--gw-space-1);
      }

      .title {
        display: flex;
        gap: var(--gw-space-2);
        align-items: flex-start;
        margin: 0;
        font-size: var(--gw-font-size-xl);
        line-height: 1.3;
      }

      .title .icon {
        flex: none;
        width: 20px;
        height: 20px;
        margin-top: 0.2em;
        color: light-dark(#1a7f37, #3fb950);
      }

      .number {
        color: var(--gw-color-text-secondary);
        font-weight: 400;
      }

      .meta {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
        align-items: center;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .avatar {
        width: 20px;
        height: 20px;
        border-radius: 50%;
        vertical-align: middle;
      }

      .tags {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .label {
        padding: 0 7px;
        border: 1px solid
          light-dark(
            transparent,
            color-mix(in srgb, var(--label) 30%, transparent)
          );
        border-radius: 2em;
        background: light-dark(
          var(--label),
          color-mix(in srgb, var(--label) 18%, transparent)
        );
        color: light-dark(
          var(--label-ink),
          color-mix(in oklab, var(--label) 70%, white)
        );
        font-size: 12px;
        font-weight: 500;
        line-height: 20px;
        white-space: nowrap;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
      }

      .read {
        display: flex;
        gap: var(--gw-space-2);
        margin: 0;
      }

      .read > .icon {
        flex: none;
        color: var(--gw-color-text-secondary);
      }

      .refreshing {
        display: inline-flex;
        gap: var(--gw-space-1);
        align-items: center;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      ul {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .check {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
      }

      .check .icon {
        width: 16px;
        height: 16px;
      }

      .pass {
        color: light-dark(#1a7f37, #3fb950);
      }

      .fail {
        color: light-dark(#d1242f, #f85149);
      }

      .pending {
        color: light-dark(#9a6700, #d29922);
      }

      pre {
        overflow: auto;
        max-height: 20rem;
        margin: var(--gw-space-1) 0 0;
        padding: var(--gw-space-2);
        border-radius: var(--gw-radius-control, 6px);
        background: var(--gw-color-surface-lower, transparent);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs, 12px);
        white-space: pre-wrap;
      }

      .said {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
      }

      .said + .said {
        padding-top: var(--gw-space-3);
        border-top: 1px solid var(--gw-color-border-quiet);
      }

      .who {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .who strong {
        color: var(--gw-color-text-strong);
      }

      details > summary {
        color: var(--gw-color-text-secondary);
        cursor: pointer;
      }

      .file {
        display: flex;
        gap: var(--gw-space-2);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-s);
      }

      .file > a {
        overflow: hidden;
        flex: 1 1 auto;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .added {
        color: light-dark(#1a7f37, #3fb950);
      }

      .removed {
        color: light-dark(#d1242f, #f85149);
      }

      .description {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }
    `,
  ];

  declare url: string;

  readonly #attention = new AtomController(this, () => attention, always);

  readonly #detail = new AtomController(
    this,
    () => attentionDetail(this.url),
    always,
  );

  readonly #repos = new AtomController(this, () => repos);

  readonly #keys = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || typing(event)) return;

    const kind = steps.get(event.key);

    if (kind === undefined) return;

    const link = this.renderRoot.querySelector(`a.${kind}`);

    if (link instanceof HTMLAnchorElement) link.click();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("keydown", this.#keys);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("keydown", this.#keys);
  }

  /**
   * The items in this one's section, in the page's order, within the scope
   * the page opens on, or every scope when this one isn't in it.
   */
  #neighbours(page: Domain.Attention, item: Domain.AttentionItem) {
    const opened = defaultScope(page);
    const scope = inScope(item, opened) ? opened : "all";

    return page.items
      .filter(
        (each) =>
          !each.hidden &&
          each.section === item.section &&
          inScope(each, scope) &&
          attentionItemHref(each.url) !== undefined,
      )
      .toSorted(order(item.section));
  }

  #back(page: Domain.Attention, item: Domain.AttentionItem) {
    const list = this.#neighbours(page, item);
    const at = list.findIndex((each) => each.url === item.url);
    const previous = at > 0 ? list[at - 1] : undefined;
    const next = at >= 0 ? list[at + 1] : undefined;

    const step = (
      to: Domain.AttentionItem | undefined,
      label: string,
      kind: "previous" | "next",
      path: string,
      key: string,
    ) => {
      const href = to === undefined ? undefined : attentionItemHref(to.url);

      return href === undefined
        ? html`<gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            icon=${path}
            disabled
            >${label}</gw-button
          >`
        : html`<gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            icon=${path}
            title=${`${label}: ${to?.title ?? ""} (${key})`}
            ><a class=${kind} href=${href}>${label}</a></gw-button
          >`;
    };

    return html`<div class="back">
      <a href=${attentionHref}
        >${icon(phArrowLeft)}
        ${sectionHeading(item.section)}${
          at >= 0 ? ` · ${at + 1} of ${list.length}` : ""
        }</a
      >
      <div class="nav">
        ${step(previous, "Previous", "previous", phArrowLeft, "k")}
        ${step(next, "Next", "next", phArrowRight, "j")}
      </div>
    </div>`;
  }

  #header(
    item: Domain.AttentionItem,
    detail: Domain.AttentionDetail | null,
    refreshing: boolean,
  ) {
    const tracked = AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];

    const github = item.github;

    const review =
      github?.review === null || github?.review === undefined
        ? undefined
        : reviewWords.get(github.review);

    const checks = github?.checks ?? null;

    const size =
      detail?.additions === null ||
      detail?.additions === undefined ||
      detail.deletions === null
        ? undefined
        : html`<span
            ><span class="added">+${detail.additions}</span>
            <span class="removed">−${detail.deletions}</span> in
            ${plural(detail.changedFiles ?? 0, "file")}</span
          >`;

    return html`<gw-stack gap="s">
      <h1 class="title">
        ${octicon(item.kind === "issue" ? octIssueOpened : octPullRequest)}
        <span
          >${item.title}
          ${
            item.number === null
              ? nothing
              : html`<span class="number">#${item.number}</span>`
          }</span
        >
      </h1>
      <div class="meta">
        <span title=${item.repo}>${workspaceName(item, tracked)}</span>
        ${
          item.author === null
            ? nothing
            : html`<span
                >${
                  github?.avatar === null || github?.avatar === undefined
                    ? nothing
                    : html`<img
                        class="avatar"
                        src=${github.avatar}
                        alt=""
                        width="20"
                        height="20"
                      />`
                }
                ${item.author} opened
                ${time(github?.createdAt ?? item.activityAt)}</span
              >`
        }
        ${
          detail?.head === null || detail?.head === undefined
            ? nothing
            : html`<span
                ><code>${detail.head}</code> into
                <code>${detail.base ?? ""}</code></span
              >`
        }
        ${size ?? nothing}
        ${review === undefined ? nothing : html`<span>${review}</span>`}
        ${
          checks === null || checks.total === 0
            ? nothing
            : html`<span class=${checksTone(checks.state)}
                >${octicon(checksIcons[checksTone(checks.state)])}
                ${checks.passed}/${checks.total} checks</span
              >`
        }
        ${
          refreshing
            ? html`<span class="refreshing"
                ><gw-spinner size="small" label="Refreshing"></gw-spinner>
                ${detail === null ? "Reading it from GitHub" : "Refreshing"}</span
              >`
            : nothing
        }
      </div>
      ${
        item.signals.length + item.labels.length === 0
          ? nothing
          : html`<div class="tags">
              ${item.signals.map(
                (signal) =>
                  html`<span
                    class="label"
                    style=${labelStyle(signalColor(signal.kind))}
                    >${Domain.signalLabel(signal.kind)}${
                      signal.detail === null ? "" : ` (${signal.detail})`
                    }</span
                  >`,
              )}
              ${item.labels.map(
                (label) =>
                  html`<span
                    class="label"
                    style=${labelStyle(
                      github?.labelColors[label] ?? plainLabel,
                    )}
                    >${label}</span
                  >`,
              )}
            </div>`
      }
      ${this.#actions(item)}
    </gw-stack>`;
  }

  /** What can be done from here, each saying what it does. */
  #actions(item: Domain.AttentionItem) {
    return html`<div class="actions">
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${phGithubLogo}
        title="Open it on GitHub, in a new tab"
        ><a href=${item.url} target="_blank" rel="noopener noreferrer"
          >Open on GitHub</a
        ></gw-button
      >
      ${
        item.notification?.unread === true
          ? html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${phEnvelopeOpen}
              title="Clear its GitHub notification; it stays on the Attention page"
              @click=${() => {
                if (item.notification !== null) {
                  registry.set(markNotificationRead, item.notification.id);
                }
              }}
              >Mark read</gw-button
            >`
          : nothing
      }
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${item.hidden ? phEye : phEyeSlash}
        title=${
          item.hidden
            ? "Put it back in its section"
            : "Hide it until anything about it changes"
        }
        @click=${() =>
          registry.set(hideAttention, { url: item.url, hidden: !item.hidden })}
        >${item.hidden ? "Show" : "Hide"}</gw-button
      >
    </div>`;
  }

  /** The context agent's note and the review write-up's longer read. */
  #read(item: Domain.AttentionItem) {
    const { note } = item;

    if (note === null) return nothing;

    return html`<gw-card>
      <gw-stack gap="s">
        <p class="read">
          ${icon(phRobot)}
          <span
            >${note.text}${
              note.fingerprint === item.fingerprint
                ? nothing
                : html` <span class="description"
                    >(from before its last change)</span
                  >`
            }</span
          >
        </p>
        ${note.detail === null ? nothing : written(note.detail)}
      </gw-stack>
    </gw-card>`;
  }

  #checks(detail: Domain.AttentionDetail) {
    if (detail.checks.length === 0) return nothing;

    const failed = detail.checks.filter((check) => check.state === "failed");
    const rest = detail.checks.filter((check) => check.state !== "failed");

    const line = (check: Domain.AttentionDetail["checks"][number]) => {
      const tone = checkTones[check.state];

      return html`<span class="check ${tone}"
        >${octicon(checksIcons[tone])}
        ${check.url === null ? check.name : externalLink(check.url, check.name)}
        ${check.state === "skipped" ? html`<span class="description">skipped</span>` : nothing}</span
      >`;
    };

    return html`<gw-section
      heading="Checks"
      count=${detail.checks.length}
      storage-key="upkeep.attention-item.checks"
    >
      <ul>
        ${failed.map(
          (check) =>
            html`<li>
              ${line(check)}
              ${check.log === null ? nothing : html`<pre>${check.log}</pre>`}
            </li>`,
        )}
        ${
          rest.length === 0
            ? nothing
            : html`<li>
                <details ?open=${failed.length === 0 && rest.length <= 8}>
                  <summary>
                    ${rest.filter((check) => check.state === "passed").length}
                    passed${
                      rest.some((check) => check.state === "pending")
                        ? `, ${rest.filter((check) => check.state === "pending").length} still running`
                        : ""
                    }
                  </summary>
                  <ul>
                    ${rest.map((check) => html`<li>${line(check)}</li>`)}
                  </ul>
                </details>
              </li>`
        }
      </ul>
    </gw-section>`;
  }

  /** Who said it and when, with its avatar. */
  #who(said: Said) {
    return html`<div class="who">
      ${
        said.avatar === null
          ? nothing
          : html`<img
              class="avatar"
              src=${said.avatar}
              alt=""
              width="20"
              height="20"
              loading="lazy"
            />`
      }
      <strong>${said.author ?? "Someone"}</strong>
      ${said.review === undefined ? nothing : html`<span>${said.review}</span>`}
      <span>${time(said.at)}</span>
    </div>`;
  }

  /** What a comment or review said; a bot's report, such as CI's, folded. */
  #said(said: Said) {
    if (said.body === "") return nothing;

    if (!said.bot) return fromGitHub(said.body);

    return html`<details>
      <summary>What it said</summary>
      ${fromGitHub(said.body)}
    </details>`;
  }

  /** Comments and reviews, oldest first, with bots' reports folded. */
  #conversation(detail: Domain.AttentionDetail) {
    const said: ReadonlyArray<Said> = [
      ...detail.comments,
      ...detail.reviews.flatMap((review) =>
        // A review with nothing to say and no verdict is only noise
        review.body === "" && review.state === "COMMENTED"
          ? []
          : [{ ...review, review: reviewStates.get(review.state) ?? "" }],
      ),
    ].toSorted((a, b) => a.at - b.at);

    if (said.length === 0) return nothing;

    return html`<gw-section
      heading="Conversation"
      count=${said.length}
      storage-key="upkeep.attention-item.conversation"
    >
      <gw-card>
        ${said.map(
          (each) =>
            html`<div class="said">
              ${this.#who(each)} ${this.#said(each)}
            </div>`,
        )}
      </gw-card>
    </gw-section>`;
  }

  #threads(detail: Domain.AttentionDetail) {
    if (detail.threads.length === 0) return nothing;

    return html`<gw-section
      heading="Open review threads"
      count=${detail.threads.length}
      storage-key="upkeep.attention-item.threads"
    >
      <gw-stack gap="s">
        ${detail.threads.map(
          (thread) =>
            html`<gw-card>
              <gw-stack gap="s">
                <div class="file">
                  <span
                    >${thread.path}${thread.line === null ? "" : `:${thread.line}`}${
                      thread.outdated ? " (outdated)" : ""
                    }</span
                  >
                </div>
                ${thread.hunk === null ? nothing : html`<pre>${thread.hunk}</pre>`}
                ${thread.comments.map(
                  (comment) =>
                    html`<div class="said">
                      ${this.#who(comment)} ${fromGitHub(comment.body)}
                    </div>`,
                )}
              </gw-stack>
            </gw-card>`,
        )}
      </gw-stack>
    </gw-section>`;
  }

  /** The files it changes, then the diff when it's small enough to show. */
  #files(item: Domain.AttentionItem, detail: Domain.AttentionDetail) {
    if (detail.files.length === 0) return nothing;

    const changed = (detail.additions ?? 0) + (detail.deletions ?? 0);

    return html`<gw-section
      heading="Files changed"
      count=${detail.changedFiles ?? detail.files.length}
      storage-key="upkeep.attention-item.files"
    >
      <gw-stack gap="s">
        ${
          detail.diff === null
            ? html`<p class="description">
                  ${
                    changed > Domain.detailDiffLines
                      ? `${changed} changed lines, over the ${Domain.detailDiffLines} shown here, so each file links to its diff on GitHub.`
                      : "Each file links to its diff on GitHub."
                  }
                </p>
                <ul>
                  ${detail.files.map(
                    (file) =>
                      html`<li class="file">
                        ${externalLink(`${item.url}/files`, file.path)}
                        <span class="added">+${file.additions}</span>
                        <span class="removed">−${file.deletions}</span>
                      </li>`,
                  )}
                </ul>`
            : html`<upkeep-diff .patch=${detail.diff}></upkeep-diff>`
        }
      </gw-stack>
    </gw-section>`;
  }

  #body(item: Domain.AttentionItem, detail: Domain.AttentionDetail | null) {
    if (detail === null) {
      return html`<gw-card loading lines="6"></gw-card>`;
    }

    const parts: Array<TemplateResult | typeof nothing> = [
      detail.body === ""
        ? html`<p class="description">No description.</p>`
        : html`<gw-card>${fromGitHub(detail.body)}</gw-card>`,
      detail.closes.length === 0
        ? nothing
        : html`<p class="description">
            Closes
            ${detail.closes.map(
              (issue, index) =>
                html`${index === 0 ? "" : ", "}${externalLink(issue.url, issue.title)}`,
            )}
          </p>`,
      this.#checks(detail),
      this.#threads(detail),
      this.#conversation(detail),
      this.#files(item, detail),
    ];

    return parts;
  }

  #render(page: Domain.Attention) {
    const item = page.items.find((each) => each.url === this.url);

    if (item === undefined) {
      return html`<gw-stack gap="l">
        <div class="back">
          <a href=${attentionHref}>${icon(phArrowLeft)} Attention</a>
        </div>
        <gw-page-header
          heading="Not on the Attention page"
          description="It closed, or no longer involves you"
        ></gw-page-header>
        <a href=${this.url} target="_blank" rel="noopener noreferrer"
          >Open it on GitHub</a
        >
      </gw-stack>`;
    }

    const result = this.#detail.value;
    const state = AsyncResult.isSuccess(result) ? result.value : null;
    const detail = state?.detail ?? null;

    return html`<gw-stack gap="l">
      ${this.#back(page, item)}
      ${this.#header(item, detail, state?.refreshing ?? true)}
      ${this.#read(item)} ${this.#body(item, detail)}
      ${
        (item.github?.comments ?? 0) > 0 && detail === null
          ? html`<p class="description">
              ${octicon(octComment)}
              ${plural(item.github?.comments ?? 0, "comment")}
            </p>`
          : nothing
      }
    </gw-stack>`;
  }

  override render() {
    const result = this.#attention.value;

    return AsyncResult.isSuccess(result)
      ? this.#render(result.value)
      : html`<gw-stack gap="l" aria-busy="true">
          <gw-card loading lines="2"></gw-card>
          <gw-card loading lines="8"></gw-card>
        </gw-stack>`;
  }
}

customElements.define("upkeep-attention-item", UpkeepAttentionItem);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-attention-item": UpkeepAttentionItem;
  }
}
