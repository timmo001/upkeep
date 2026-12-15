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
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  checksIcons,
  checksTone,
  labelStyle,
  order,
  placesFor,
  plainLabel,
  reviewWords,
  sectionHeading,
  signalColor,
  workspaceName,
} from "./attention-shared.ts";
import { plural } from "./entries.ts";
import { firstMachine, hereOf, machinesFor, pickMachine } from "./machines.ts";
import {
  phArrowLeft,
  phArrowRight,
  phArrowSquareOut,
  phArrowsLeftRight,
  phCaretDown,
  phChatCircle,
  phCheck,
  phCheckCircle,
  phDotsThreeVertical,
  phEnvelopeOpen,
  phEye,
  phEyeClosed,
  phEyeSlash,
  phGitMerge,
  phGithubLogo,
  phNotePencil,
  phRobot,
  phRocketLaunch,
  phWarningCircle,
  phX,
} from "./icons.ts";
import { octComment, octIssueOpened, octPullRequest } from "./octicons.ts";
import { defaultScope, inScope } from "./summary.ts";
import {
  chosen,
  externalLink,
  icon,
  octicon,
  shared,
  skeletonRows,
  time,
  written,
} from "./ui.ts";
import {
  actOnItem,
  agents,
  attention,
  attentionDetail,
  attentionHref,
  attentionItemHref,
  chatHref,
  commentAttention,
  here,
  hideAttention,
  launchIssue,
  markNotificationRead,
  navigate,
  plannotatorReview,
  repos,
  runHref,
  runs,
  shepherdPrHref,
  startAgent,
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
import "./upkeep-markdown.ts";

/** A check's state in GitHub's colours, as the page's list shows it. */
const checkTones = {
  passed: "pass",
  failed: "fail",
  pending: "pending",
  skipped: "pending",
} as const;

/**
 * Its body while its detail loads: the description's card, then rows for
 * its checks, threads and conversation.
 */
const bodyLoading = html`<gw-card loading lines="4"></gw-card>
  ${skeletonRows(3)}`;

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

/** Text from GitHub, drawn as GitHub draws it, HTML and all. */
const fromGitHub = (text: string) =>
  html`<upkeep-markdown .content=${text}></upkeep-markdown>`;

/** Where this browser keeps which way diffs draw. */
const diffViewKey = "upkeep.attention.diff-view";

/** The ways a diff draws, the semantic one first, as the default. */
const diffViews = [
  {
    value: "semantic",
    label: "Semantic",
    description:
      "What sem-jiff makes of it: moved, renamed and reformatted code labelled and folded, so the real edits stand out",
  },
  {
    value: "plain",
    label: "Plain",
    description: "GitHub's line diff, every added and removed line",
  },
] as const;

type DiffView = (typeof diffViews)[number]["value"];

/** How long Approve waits for an Undo before it's sent. */
const undoFor = 5000;

/**
 * How GitHub marks an author who maintains the repository, whose pull
 * request gets a plain approval to start with.
 */
const maintainers: ReadonlySet<string> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/**
 * What an approval can say, after how you've approved before: plain for a
 * maintainer, thanks for anyone else, and what you tested. `{author}` is the
 * pull request's author.
 */
const approvalTemplates = [
  { label: "Plain", text: "" },
  { label: "Thanks", text: "Thanks @{author}!" },
  {
    label: "Thanks, tested",
    text: "Thanks @{author}! Tested on a dev instance: ",
  },
  { label: "Tested", text: "Tested on a dev instance: " },
] as const;

/** The ways to merge, squash first, as the default. */
const mergeMethods = [
  {
    value: "squash",
    label: "Squash and merge",
    description:
      "Its commits become one on the base branch, now if it's ready, or once it is",
  },
  {
    value: "merge",
    label: "Merge commit",
    description:
      "Its commits join the base branch with a merge commit, now if it's ready, or once it is",
  },
  {
    value: "rebase",
    label: "Rebase and merge",
    description:
      "Its commits are replayed onto the base branch, now if it's ready, or once it is",
  },
] as const;

/** The commands the page's actions send, whose latest shows under them. */
const actionKinds: ReadonlySet<string> = new Set([
  "review",
  "comment",
  "merge",
  "start-agent",
  "plannotator-review",
]);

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
  static override properties = {
    url: { attribute: false },
    embedded: { attribute: false },
  };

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

      /* The header breathes: room between its lines, the actions set a
         little apart, and a rule under it all before what was written */
      .header {
        padding-bottom: var(--gw-space-4);
        border-bottom: 1px solid var(--gw-color-border-quiet);
      }

      .header > .actions {
        padding-top: var(--gw-space-2);
      }

      .meta {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2) var(--gw-space-3);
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
        gap: var(--gw-space-2);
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
        align-items: center;
        justify-content: flex-start;
        container-type: inline-size;
        width: 100%;
      }

      .templates {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        margin-block-end: var(--gw-space-2);
      }

      /* Wide, every action shows; narrow, the secondary ones fold into More */
      .actions > .more {
        display: none;
      }

      @container (width < 40rem) {
        .actions > .secondary {
          display: none;
        }

        .actions > .more {
          display: inline-flex;
        }
      }

      .action-picker {
        width: auto;
      }

      .view-switch {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
      }

      /* How the latest action is going */
      .status {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        margin: 0;
        font-size: var(--gw-font-size-s);
      }

      /* The words wrap beside the icon, rather than dropping below it */
      .status > span {
        flex: 1 1 12rem;
        min-width: 0;
      }

      .status.done > .icon {
        color: light-dark(#1a7f37, #3fb950);
      }

      .status.failed > .icon {
        color: light-dark(#d1242f, #f85149);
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

  /** Inside a link tab: no way back to the Attention page. */
  declare embedded: boolean;

  readonly #attention = new AtomController(this, () => attention, always);

  readonly #detail = new AtomController(
    this,
    () => attentionDetail(this.url),
    always,
  );

  readonly #repos = new AtomController(this, () => repos);

  /** Workers that can open an agent, and the one used last here. */
  readonly #agents = new AtomController(this, () => agents, always);

  readonly #here = new AtomController(this, () => here);

  /**
   * The latest command runs, for how an action is going, polled while one
   * asked from here is on its way.
   */
  readonly #commands = new AtomController(
    this,
    () => runs("command"),
    (result) =>
      this.#asked.size > 0 &&
      (!AsyncResult.isSuccess(result) ||
        result.value.some(
          (run) =>
            run.command !== null &&
            actionKinds.has(run.command.kind) &&
            (run.state === "queued" || run.state === "running"),
        ) ||
        !result.value.some(
          (run) =>
            run.command !== null &&
            "url" in run.command &&
            run.command.url !== null &&
            this.#asked.has(run.command.url),
        )),
  );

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

    // Read ahead, so moving on shows the next one at once
    this.#nextUrl = next?.url;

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
            title=${`${label}: ${to?.title ?? ""} (${key})${kind === "next" && this.#readAhead() ? ", read ahead" : ""}`}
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

    return html`<gw-stack gap="m" class="header">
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
          item.shepherd === undefined
            ? nothing
            : html`<span
                ><a
                  href=${shepherdPrHref(item.shepherd)}
                  title="Shepherd looks after it: what it's fixing, and what it holds for you"
                  >On Shepherd</a
                ></span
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
      ${this.#actions(item, detail)} ${this.#status(item)}
      ${this.#doneLines(item)}
    </gw-stack>`;
  }

  /**
   * What can be done from here, each saying what it does: for a pull
   * request, Approve, Approve and merge, Request changes and Merge, as you;
   * then Comment, Start agent, Tell the agent, Mark read, Hide and Open on
   * GitHub. Nothing here moves on to the next item by itself.
   */
  #actions(item: Domain.AttentionItem, detail: Domain.AttentionDetail | null) {
    const pull = item.kind === "pull";
    const approving = this.#approving.has(item.url);

    // Only the ways its repository allows, squash first as the default; a
    // page read before they were known offers them all
    const [method, ...others] = mergeMethods.filter(
      (each) => detail?.mergeMethods?.includes(each.value) ?? true,
    );

    // GitHub doesn't let you review your own pull request, so only someone
    // else's offers Approve and Request changes
    const reviewable = pull && !item.yours;

    // What stops GitHub merging it at all, which no approval changes
    const blocked =
      detail?.mergeable === "CONFLICTING"
        ? "It conflicts with its base branch, so GitHub can't merge it"
        : item.signals.some((signal) => signal.kind === "draft")
          ? "It's a draft, so GitHub can't merge it"
          : null;

    return html`<div class="actions">
      ${
        reviewable
          ? html`<gw-button
                size="small"
                variant="success"
                icon=${phCheck}
                ?disabled=${approving}
                title="Approve it as you, on GitHub, with a comment if you like. You get 5 seconds to undo"
                @click=${(event: Event) =>
                  this.#askApproval(event, item, detail, undefined)}
                >Approve</gw-button
              >
              ${
                method === undefined
                  ? nothing
                  : html`<gw-button
                      size="small"
                      appearance="outlined"
                      variant="success"
                      icon=${phGitMerge}
                      ?disabled=${approving || blocked !== null}
                      title=${blocked ?? `Approve it as you, then ${method.label.toLowerCase()} if GitHub lets it now, with any pull requests stacked below it. It never turns on auto-merge. You get 5 seconds to undo`}
                      @click=${(event: Event) =>
                        this.#askApproval(event, item, detail, method)}
                      >Approve and merge</gw-button
                    >`
              }
              <gw-button
                size="small"
                appearance="outlined"
                variant="warning"
                icon=${phNotePencil}
                title="Ask for changes as you, on GitHub, saying what to change"
                @click=${(event: Event) =>
                  this.#ask(
                    event,
                    "Request changes",
                    "What to change",
                    false,
                    (body) => {
                      this.#remember(item, "Asked for changes on");
                      this.#act({
                        kind: "review",
                        url: item.url,
                        event: "request-changes",
                        body,
                      });
                    },
                  )}
                >Request changes</gw-button
              >`
          : nothing
      }
      ${
        pull && method !== undefined
          ? html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phGitMerge}
                ?disabled=${blocked !== null}
                title=${blocked ?? `${method.label} as you: ${method.description}`}
                @click=${(event: Event) =>
                  this.#confirmMerge(event, item, method)}
                >${method.label}</gw-button
              >${
                others.length === 0 || blocked !== null
                  ? nothing
                  : html`<gw-menu-button
                      size="small"
                      appearance="outlined"
                      labels="hide"
                      icon=${phCaretDown}
                      label="Other ways to merge"
                      heading="Merge, as you"
                      title="The other ways its repository lets it merge"
                      .items=${others.map((each) => ({
                        value: each.value,
                        label: each.label,
                        description: each.description,
                      }))}
                      @select=${(event: Event) => {
                        const other = others.find(
                          (each) => each.value === chosen(event),
                        );

                        if (other !== undefined)
                          this.#confirmMerge(event, item, other);
                      }}
                    ></gw-menu-button>`
              }`
          : nothing
      }
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${phChatCircle}
        title="Comment on it as you, on GitHub"
        @click=${(event: Event) =>
          this.#ask(event, "Comment", "Your comment", false, (body) => {
            this.#remember(item, "Commented on");
            this.#act({ kind: "comment", url: item.url, body });
          })}
        >Comment</gw-button
      >
      ${this.#startPicker(item)}
      ${this.#secondary(item).map(
        (action) =>
          html`<gw-button
            class="secondary"
            size="small"
            appearance="outlined"
            variant="neutral"
            icon=${action.icon}
            title=${action.description}
            @click=${(event: Event) => action.run(event)}
            >${action.label}</gw-button
          >`,
      )}
      <gw-menu-button
        class="more"
        size="small"
        appearance="outlined"
        labels="hide"
        icon=${phDotsThreeVertical}
        label="More actions"
        title="Tell the agent, open on GitHub, mark read or hide"
        .items=${this.#secondary(item).map((action) => ({
          value: action.value,
          label: action.label,
          description: action.description,
          icon: action.icon,
        }))}
        @select=${(event: Event) =>
          this.#secondary(item)
            .find((action) => action.value === chosen(event))
            ?.run(event)}
      ></gw-menu-button>
    </div>`;
  }

  /**
   * The actions a narrow page folds into its More menu: Tell the agent, Open
   * on GitHub, Mark read when there's a notification, and Hide or Show.
   */
  #secondary(item: Domain.AttentionItem) {
    return [
      {
        value: "tell",
        label: "Tell the agent",
        description:
          "Give the context agent a note on it, such as what it waits on",
        icon: phRobot,
        run: (event: Event) =>
          this.#ask(
            event,
            "Tell the agent",
            "Such as: waiting on the December release",
            false,
            (text) => registry.set(commentAttention, { url: item.url, text }),
          ),
      },
      {
        value: "github",
        label: "Open on GitHub",
        description: "Open it on GitHub, in a new tab",
        icon: phGithubLogo,
        run: () => window.open(item.url, "_blank", "noopener,noreferrer"),
      },
      ...(item.notification?.unread === true
        ? [
            {
              value: "read",
              label: "Mark read",
              description:
                "Clear its GitHub notification; it stays on the Attention page",
              icon: phEnvelopeOpen,
              run: () => {
                if (item.notification !== null) {
                  registry.set(markNotificationRead, item.notification.id);
                }
              },
            },
          ]
        : []),
      ...this.#plannotatorAction(item),
      ...(item.hidden
        ? [
            {
              value: "hide",
              label: "Show",
              description: "Put it back in its section",
              icon: phEye,
              run: () =>
                registry.set(hideAttention, { url: item.url, hide: "shown" }),
            },
          ]
        : [
            {
              value: "hide",
              label: "Hide",
              description: "Hide it until anything about it changes",
              icon: phEyeSlash,
              run: () => {
                this.#remember(item, "Hid");
                registry.set(hideAttention, {
                  url: item.url,
                  hide: "until-changed",
                });
              },
            },
            {
              value: "hide-forever",
              label: "Hide forever",
              description:
                "Never show it again, whatever changes; Show brings it back from the bottom of Attention",
              icon: phEyeClosed,
              run: () => {
                this.#remember(item, "Hid forever");
                registry.set(hideAttention, { url: item.url, hide: "forever" });
              },
            },
          ]),
    ];
  }

  /**
   * Review in Plannotator, for a pull request, when a worker can open one:
   * its `attention.review` command, such as Plannotator's review in a
   * terminal pane, on the machine the dashboard is open on when it can.
   */
  #plannotatorAction(item: Domain.AttentionItem) {
    if (item.kind !== "pull") return [];

    const result = this.#agents.value;

    const workers = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "review")
      : [];

    const worker = firstMachine(workers, hereOf(this.#here.value));

    if (worker === undefined) return [];

    return [
      {
        value: "plannotator",
        label: "Review in Plannotator",
        description: `Open its review in Plannotator on ${worker}, to annotate the diff there`,
        icon: phArrowSquareOut,
        run: () => {
          this.#asked.add(item.url);
          registry.set(plannotatorReview, { worker, url: item.url });
          this.requestUpdate();
        },
      },
    ];
  }

  /** The next item in the section, read ahead while this one is open. */
  #nextUrl: string | undefined;

  readonly #prefetch = new AtomController(this, () =>
    attentionDetail(this.#nextUrl ?? this.url),
  );

  /** Whether the next item's page has been read already, to show at once. */
  #readAhead() {
    const result = this.#prefetch.value;

    return AsyncResult.isSuccess(result) && result.value.detail !== null;
  }

  /**
   * Each item acted on here this visit and what was last done to it, newest
   * first, so actions stack up as you go through a section, each showing on
   * the other items with how it's going.
   */
  #done: ReadonlyArray<{
    readonly url: string;
    readonly title: string;
    readonly did: string;
  }> = [];

  #remember(item: Domain.AttentionItem, did: string) {
    this.#done = [
      { url: item.url, title: item.title, did },
      ...this.#done.filter((each) => each.url !== item.url),
    ];
  }

  #forget(url: string) {
    this.#done = this.#done.filter((each) => each.url !== url);
  }

  /**
   * On every other item, what was done on the ones before it this visit:
   * how each approval or merge is going, or a hidden one with Show to bring
   * it back.
   */
  #doneLines(item: Domain.AttentionItem) {
    return this.#done
      .filter((each) => each.url !== item.url)
      .map((each) =>
        each.did === "Hid" || each.did === "Hid forever"
          ? html`<p class="status">
              <span
                ><strong>Hid “${each.title}”</strong> ${
                  each.did === "Hid" ? "until it changes" : "for good"
                }.</span
              >
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                icon=${phEye}
                title="Put it back in its section"
                @click=${() => {
                  registry.set(hideAttention, { url: each.url, hide: "shown" });
                  this.#forget(each.url);
                  this.requestUpdate();
                }}
                >Show</gw-button
              >
            </p>`
          : this.#status(each, `${each.did} “${each.title}”`),
      );
  }

  /** Approvals waiting out their Undo, by item, with what sends each. */
  readonly #approving = new Map<
    string,
    {
      readonly merging: boolean;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  /**
   * Approve after a few seconds, which Undo calls off, with what it says,
   * and merge it the way given if GitHub lets it then. Each item waits on
   * its own, so you can go on to the next meanwhile.
   */
  #approve(
    item: Domain.AttentionItem,
    body: string,
    method: (typeof mergeMethods)[number] | undefined,
  ) {
    const timer = setTimeout(() => {
      this.#approving.delete(item.url);
      this.#act({
        kind: "review",
        url: item.url,
        event: "approve",
        body: body === "" ? null : body,
        ...(method !== undefined && { merge: method.value }),
      });
    }, undoFor);

    this.#approving.set(item.url, { merging: method !== undefined, timer });
    this.#remember(
      item,
      method === undefined ? "Approved" : "Approved and merging",
    );
    this.requestUpdate();
  }

  #approvalPrompt: GwPopover | undefined;

  #approvalInput: GwInput | undefined;

  /** What the approval prompt approves, and how it merges, once sent. */
  #approval:
    | {
        readonly item: Domain.AttentionItem;
        readonly method: (typeof mergeMethods)[number] | undefined;
      }
    | undefined;

  /** A template's text for this pull request's author. */
  #fill(text: string, item: Domain.AttentionItem) {
    return text.replaceAll("{author}", item.author ?? "");
  }

  /**
   * Ask what the approval says beside the button pressed, starting plain
   * for a maintainer's pull request and with thanks for anyone else's.
   */
  #askApproval(
    event: Event,
    item: Domain.AttentionItem,
    detail: Domain.AttentionDetail | null,
    method: (typeof mergeMethods)[number] | undefined,
  ) {
    if (this.#approvalPrompt === undefined || this.#approvalInput === undefined)
      return;

    const plain =
      item.author === null ||
      maintainers.has(detail?.authorAssociation ?? "MEMBER");

    this.#approval = { item, method };
    this.#approvalPrompt.heading =
      method === undefined
        ? `Approve #${item.number ?? ""}`
        : `Approve and ${method.label.toLowerCase()} #${item.number ?? ""}`;
    this.#approvalInput.value = plain
      ? ""
      : this.#fill(approvalTemplates[1].text, item);
    this.requestUpdate();
    this.#approvalPrompt.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  #approvalAnswered() {
    const approval = this.#approval;

    if (
      this.#approvalPrompt?.returnValue === "approve" &&
      approval !== undefined
    )
      this.#approve(
        approval.item,
        this.#approvalInput?.value.trim() ?? "",
        approval.method,
      );

    this.#approval = undefined;
  }

  #undoApprove(url: string) {
    const waiting = this.#approving.get(url);

    if (waiting !== undefined) clearTimeout(waiting.timer);

    this.#approving.delete(url);
    this.#forget(url);
    this.requestUpdate();
  }

  /** Send one of the page's actions to a worker, to do as you. */
  #act(
    payload: Extract<
      Domain.Command,
      { readonly kind: "review" | "comment" | "merge" }
    >,
  ) {
    this.#asked.add(payload.url);
    registry.set(actOnItem, payload);
    this.requestUpdate();
  }

  #prompt: GwPopover | undefined;

  #promptInput: GwInput | undefined;

  #onSave: ((text: string) => void) | undefined;

  /** Whether the prompt open now saves with nothing typed. */
  #optional = false;

  /** Ask for some text beside the control pressed, such as a comment. */
  #ask(
    event: Event,
    heading: string,
    label: string,
    optional: boolean,
    save: (text: string) => void,
  ) {
    if (this.#prompt === undefined || this.#promptInput === undefined) return;

    this.#prompt.heading = heading;
    this.#promptInput.label = label;
    this.#promptInput.value = "";
    this.#onSave = save;
    this.#optional = optional;
    this.#prompt.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  #answered() {
    const text = this.#promptInput?.value.trim() ?? "";

    if (
      this.#prompt?.returnValue === "save" &&
      (text !== "" || this.#optional)
    ) {
      this.#onSave?.(text);
    }

    this.#onSave = undefined;
  }

  #confirm: GwPopover | undefined;

  /** What the merge confirmation merges, once confirmed. */
  #merging:
    | {
        readonly item: Domain.AttentionItem;
        readonly method: (typeof mergeMethods)[number];
      }
    | undefined;

  #confirmMerge(
    event: Event,
    item: Domain.AttentionItem,
    method: (typeof mergeMethods)[number],
  ) {
    if (this.#confirm === undefined) return;

    this.#merging = { item, method };
    this.#confirm.heading = `${method.label} #${item.number ?? ""}?`;
    this.requestUpdate();
    this.#confirm.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  #confirmed() {
    const merging = this.#merging;

    if (this.#confirm?.returnValue === "merge" && merging !== undefined) {
      this.#remember(merging.item, "Merged");
      this.#act({
        kind: "merge",
        url: merging.item.url,
        method: merging.method.value,
      });
    }

    this.#merging = undefined;
  }

  /**
   * The popovers the actions share: one for text, one for what an approval
   * says, with its templates, and one to confirm a merge.
   */
  #popovers() {
    const approval = this.#approval;

    return html`<gw-popover
        ${ref((element) => {
          this.#approvalPrompt =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#approvalAnswered()}
      >
        <div class="templates">
          ${approvalTemplates.map(
            (template) =>
              html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                title=${
                  template.text === ""
                    ? "Approve with nothing said"
                    : approval === undefined
                      ? template.text
                      : this.#fill(template.text, approval.item)
                }
                @click=${() => {
                  if (
                    this.#approvalInput === undefined ||
                    approval === undefined
                  )
                    return;

                  this.#approvalInput.value = this.#fill(
                    template.text,
                    approval.item,
                  );
                  this.#approvalInput.focus();
                }}
                >${template.label}</gw-button
              >`,
          )}
        </div>
        <gw-input
          multiline
          rows="3"
          label="What it says, if anything"
          ${ref((element) => {
            this.#approvalInput =
              element instanceof GwInput ? element : undefined;
          })}
        ></gw-input>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="success"
          value="approve"
          icon=${approval?.method === undefined ? phCheck : phGitMerge}
          >${approval?.method === undefined ? "Approve" : "Approve and merge"}</gw-button
        >
      </gw-popover>
      <gw-popover
        ${ref((element) => {
          this.#prompt = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#answered()}
      >
        <gw-input
          multiline
          rows="4"
          ${ref((element) => {
            this.#promptInput =
              element instanceof GwInput ? element : undefined;
          })}
        ></gw-input>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button slot="actions" size="small" value="save" icon=${phCheck}
          >Send</gw-button
        >
      </gw-popover>
      <gw-popover
        confirm
        ${ref((element) => {
          this.#confirm = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#confirmed()}
      >
        <p>${this.#merging?.method.description ?? ""}</p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="success"
          value="merge"
          icon=${phGitMerge}
          >Merge</gw-button
        >
      </gw-popover>`;
  }

  /** The machine switched to on this visit, over the one offered first. */
  #worker: string | undefined;

  /**
   * Start an agent on the item: a searchable picker of where, its own
   * repository first, then what to ask it, which can be left empty for a
   * look at where it stands.
   */
  #startPicker(item: Domain.AttentionItem) {
    if (item.kind === "issue" && item.number !== null) {
      const number = item.number;

      return html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${phRocketLaunch}
        title="Hand this issue to the general agent"
        @click=${(event: Event) => {
          this.#ask(
            event,
            `Launch ${item.repo}#${number} in coordinator`,
            "Optional guidance for the general agent, or leave empty",
            true,
            (text) => {
              const ask = text.trim();

              registry.set(launchIssue, {
                repo: item.repo,
                number,
                title: item.title,
                url: item.url,
                ...(ask !== "" && { ask }),
              });
              navigate(chatHref);
            },
          );
        }}
        >Launch in coordinator</gw-button
      >`;
    }

    const result = this.#agents.value;

    const workers = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "launch")
      : [];

    const worker =
      workers.find((each) => each === this.#worker) ??
      firstMachine(workers, hereOf(this.#here.value));

    if (worker === undefined) return nothing;

    const tracked = AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];

    const places = placesFor(item.repo, tracked);

    return html`<gw-select
      class="action-picker"
      size="small"
      label=${workers.length > 1 ? `Start agent on ${worker}` : "Start agent"}
      title=${`Open a coding agent on ${worker} with where this stands, in the repository you pick`}
      inline-label
      placeholder="in…"
      search="always"
      search-label="Search repositories"
      .value=${""}
      .options=${[
        ...places,
        ...workers
          .filter((each) => each !== worker)
          .map((each) => ({
            value: `worker:${each}`,
            label: `Use ${each} instead`,
            icon: phArrowsLeftRight,
            group: "Worker",
          })),
      ]}
      @change=${(event: Event) => {
        const select =
          event.currentTarget instanceof GwSelect
            ? event.currentTarget
            : undefined;

        const value = select?.value ?? "";

        if (select !== undefined) select.value = "";

        if (value.startsWith("worker:")) {
          this.#worker = value.slice("worker:".length);
          pickMachine(this.#worker);
          this.requestUpdate();

          return;
        }

        const place = places.find((each) => each.value === value);

        if (place === undefined) return;

        this.#ask(
          event,
          `Start an agent in ${place.label}`,
          "What to ask it, or leave empty for where it stands",
          true,
          (text) => {
            this.#asked.add(item.url);
            registry.set(startAgent, {
              worker,
              url: item.url,
              repo: place.value,
              prompt: text === "" ? null : text,
            });
          },
        );
      }}
    ></gw-select>`;
  }

  /** Items acted on from here this visit, whose latest actions show. */
  readonly #asked = new Set<string>();

  /**
   * How the latest thing asked of a worker on this item is going: an
   * approval waiting out its Undo, then queued, running, done or failed,
   * with its run.
   */
  #status(item: { readonly url: string }, about?: string) {
    // On another item, what was done on this one leads its line
    const lead =
      about === undefined ? nothing : html`<strong>${about}:</strong> `;

    const waiting = this.#approving.get(item.url);

    if (waiting !== undefined) {
      return html`<p class="status">
        <span
          >${lead}${waiting.merging ? "Approving and merging" : "Approving"} in
          ${undoFor / 1000} seconds.</span
        >
        <gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          icon=${phX}
          title="Don't approve it"
          @click=${() => this.#undoApprove(item.url)}
          >Undo</gw-button
        >
      </p>`;
    }

    const result = this.#commands.value;

    const latest = AsyncResult.isSuccess(result)
      ? result.value.find(
          (run) =>
            run.command !== null &&
            actionKinds.has(run.command.kind) &&
            "url" in run.command &&
            run.command.url === item.url,
        )
      : undefined;

    if (latest === undefined) {
      return this.#asked.has(item.url)
        ? html`<p class="status">
            <gw-spinner size="small" label="Sending"></gw-spinner>
            <span>${lead}Sending it to a worker…</span>
          </p>`
        : nothing;
    }

    const link = html`<a href=${runHref(latest.id)}>Run</a>`;

    if (latest.state === "queued" || latest.state === "running") {
      return html`<p class="status">
        <gw-spinner size="small" label="Working"></gw-spinner>
        <span
          >${lead}${latest.state === "queued" ? "Waiting for a worker" : `${latest.worker ?? "A worker"} is on it`}.
          ${link}</span
        >
      </p>`;
    }

    // Older than this visit's actions, or long finished, it's not news
    if (
      !this.#asked.has(item.url) ||
      latest.finishedAt === null ||
      Date.now() - latest.finishedAt > 10 * 60_000
    ) {
      return nothing;
    }

    return latest.state === "succeeded"
      ? html`<p class="status done">
          ${icon(phCheckCircle)}
          <span>${lead}${latest.summary ?? "Done"}. ${link}</span>
        </p>`
      : html`<p class="status failed">
          ${icon(phWarningCircle)}
          <span>${lead}Couldn't: ${latest.error ?? latest.state}. ${link}</span>
        </p>`;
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

  /** Which way the diff draws, as last picked in this browser. */
  #view: DiffView =
    localStorage.getItem(diffViewKey) === "plain" ? "plain" : "semantic";

  /**
   * Semantic or plain: what sem-jiff makes of the change, the default, or
   * GitHub's line diff. Said plainly when sem-jiff read none of the files.
   */
  #viewSwitch(detail: Domain.AttentionDetail) {
    return html`<div class="view-switch">
      <gw-segmented
        size="small"
        label="Diff"
        value=${this.#view}
        .options=${diffViews.map((view) => ({
          value: view.value,
          label: view.label,
          description: view.description,
        }))}
        @change=${(event: Event) => {
          const value =
            event.currentTarget instanceof GwSegmented
              ? event.currentTarget.value
              : "";

          const view = diffViews.find((each) => each.value === value);

          if (view === undefined) return;

          this.#view = view.value;
          localStorage.setItem(diffViewKey, view.value);
          this.requestUpdate();
        }}
      ></gw-segmented>
      ${
        detail.semantic.length === 0
          ? html`<span class="description"
              >sem-jiff reads none of these files, so both show the line
              diff</span
            >`
          : nothing
      }
    </div>`;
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
            : html`${this.#viewSwitch(detail)}
                <upkeep-diff
                  .patch=${detail.diff}
                  .semantic=${detail.semantic}
                  view=${this.#view}
                ></upkeep-diff>`
        }
      </gw-stack>
    </gw-section>`;
  }

  #body(item: Domain.AttentionItem, detail: Domain.AttentionDetail | null) {
    if (detail === null) return bodyLoading;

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
        ${this.embedded ? nothing : this.#back(page, item)}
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
      </gw-stack>
      ${this.#popovers()}`;
  }

  override render() {
    const result = this.#attention.value;

    // Its way back, its title and meta lines, then its body
    return AsyncResult.isSuccess(result)
      ? this.#render(result.value)
      : html`<gw-stack gap="l" aria-busy="true">
          ${
            this.embedded
              ? nothing
              : html`<div class="back">
                  <a href=${attentionHref}>${icon(phArrowLeft)} Attention</a>
                </div>`
          }
          <gw-stack gap="m" class="header">
            <h1 class="title"><gw-skeleton-text></gw-skeleton-text></h1>
            <div class="meta">
              <gw-skeleton-text></gw-skeleton-text>
              <gw-skeleton-text></gw-skeleton-text>
            </div>
          </gw-stack>
          ${bodyLoading}
        </gw-stack>`;
  }
}

customElements.define("upkeep-attention-item", UpkeepAttentionItem);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-attention-item": UpkeepAttentionItem;
  }
}
