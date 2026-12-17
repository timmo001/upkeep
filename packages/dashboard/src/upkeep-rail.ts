/**
 * `upkeep-rail`: the at-a-glance side panel for the one-page dashboard,
 * rendered as a collapsible right column on wide screens and whole inside a
 * right-edge drawer (`gw-sheet`) on narrower desktop and phone screens. Holds
 * three focused sections: Upkeep status (what needs you, live workers,
 * running/queued runs and quick links), Tasks &
 * workers (open coordinator tasks with live running worker counts), and
 * Plannotator Inbox (connected Inboxes with Connect/Unlink controls and the
 * threads that need you, by the Inbox's own Stopped, Holding, Waiting and New
 * sections). The sections stack in one column while they fit the panel's
 * height, and only when they don't, and the panel is wide enough for two, go
 * into two columns, never more, packed as masonry so each one sits straight
 * under the one above it in its column.
 */
import { ContextConsumer } from "@lit/context";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { Api, Domain } from "@upkeep/api";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { ActionTracker, saying } from "./ActionTracker.ts";
import { always, AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import { inboxSectionMark } from "./inbox-thread.ts";
import {
  phBell,
  phBinoculars,
  phBooks,
  phBriefcase,
  phCheck,
  phClockCounterClockwise,
  phCopy,
  phFileText,
  phFolder,
  phGitMerge,
  phLightbulb,
  phLink,
  phLinkBreak,
  phPlayCircle,
  phPuzzlePiece,
  phRocketLaunch,
  phTray,
} from "./icons.ts";
import { downWorkers, waitsOffline } from "./machines.ts";
import {
  attentionCounts,
  failuresWaiting,
  jobsHeld,
  releasesDue,
  shepherdWaiting,
  skillsWaiting,
} from "./summary.ts";
import { icon, shared, time } from "./ui.ts";
import {
  emptyTaskSessions,
  inboxPairingsContext,
  isCoordinatorTaskSession,
  tasksContext,
  taskSessionsContext,
  workersContext,
} from "./contexts.ts";
import {
  activityHref,
  answerPrompt,
  attention,
  attentionHref,
  inboxThreads,
  jobs,
  jobsHref,
  pairInbox,
  proposalsHref,
  proposalsPage,
  releasesHref,
  releasesPage,
  reportsHref,
  reposHref,
  runsHref,
  runsIn,
  shepherdHref,
  shepherdPage,
  skillsHref,
  skillsPage,
  sourcesHref,
  status,
  taskHref,
  threadHref,
  unpairInbox,
  wikiHref,
} from "./upkeep.ts";
import { byTaskState, taskBadge } from "./upkeep-tasks.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";

/** The narrowest a section gets in a column of two. */
const railSectionMinRem = 16;

/**
 * The panel width, in rem, from which its sections can go in two columns
 * when they don't fit its height in one: two section minimums and the column
 * gap between them (`--gw-space-6`). Below it they always stack; at any width
 * from it they stack while they fit the height. It's the rail's default
 * width for a panel that can be resized: one column, with room for two.
 */
export const railGridMinRem = 2 * railSectionMinRem + 1.5;

/**
 * How much shorter, in rem, the tallest column must get before the panel
 * moves sections between columns: smaller changes keep each section where it
 * is, so the panel doesn't jump while tasks and threads update.
 */
const railRebalanceRem = 8;

/**
 * How much room, in rem, one column must leave under it before two columns
 * fold back into one. It goes to two as soon as one overflows, so content
 * changing by a line near the panel's height doesn't flip it every update.
 */
const railFoldRem = 4;

/** The column with the least in it so far, the leftmost on a tie. */
const shortestColumn = (heights: ReadonlyArray<number>) =>
  heights.indexOf(Math.min(...heights));

interface StatusRow {
  readonly label: string;
  readonly href: string;
  readonly icon: string;
  readonly count: number;
  /** Its count hasn't first answered yet, so a chip skeleton holds its place. */
  readonly loading: boolean;
  readonly tone:
    "neutral" | "accent" | "info" | "success" | "warning" | "danger";
  readonly detail?: string;
}

/** A task card's shape while the tasks first load: a title and a state badge. */
const taskSkeleton = html`<li class="task-item" aria-hidden="true">
  <span class="skeleton-card">
    <gw-skeleton-text class="task-title"></gw-skeleton-text>
    <span class="task-meta"><gw-badge size="small" loading></gw-badge></span>
  </span>
</li>`;

/** A thread row's shape while an Inbox's threads first load. */
const threadSkeleton = html`<li aria-hidden="true">
  <span class="thread-row">
    <span class="thread-top"
      ><gw-skeleton-text class="thread-subject"></gw-skeleton-text
    ></span>
    <span class="thread-meta"
      ><gw-skeleton-text class="thread-preview"></gw-skeleton-text
    ></span>
  </span>
</li>`;

/** Thread rows, shared by the threads list and the rail's Inbox skeleton. */
const threadStyles = css`
  .threads {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .thread-row {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-0-5);
    padding: var(--gw-space-2);
    color: inherit;
    text-decoration: none;
    border-radius: var(--gw-radius-control);
    border: var(--gw-border-width) solid transparent;
    transition: background var(--gw-motion-instant) var(--gw-motion-easing);
  }

  a.thread-row:hover {
    background: var(--gw-color-fill-neutral-resting);
    border-color: var(--gw-color-border-quiet);
  }

  .thread-top {
    display: flex;
    align-items: center;
    gap: var(--gw-space-1);
    min-inline-size: 0;
  }

  .thread-subject {
    flex: 1;
    min-inline-size: 0;
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .thread-row.attention .thread-subject {
    font-weight: var(--gw-font-weight-strong);
    color: var(--gw-color-text-strong);
  }

  .thread-meta {
    display: flex;
    align-items: center;
    gap: var(--gw-space-1);
    font-size: var(--gw-font-size-xs);
    color: var(--gw-color-text-secondary);
    min-inline-size: 0;
  }

  .thread-preview {
    flex: 1;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  gw-skeleton-text.thread-subject {
    --gw-skeleton-width: 80%;
  }

  gw-skeleton-text.thread-preview {
    --gw-skeleton-width: 55%;
  }
`;

const linkCommand = "plannotator inbox link --offer --tailscale";

/**
 * What an Inbox that isn't online shows instead of its threads, which aren't
 * read until it is: the server would only answer that it's away.
 */
const awayNote: Record<Exclude<Api.InboxPairing["state"], "online">, string> = {
  connecting: "Connecting to this Inbox…",
  offline: "Inbox is offline.",
  revoked: "Unlinked on that machine.",
};

/**
 * Compact sub-element that reads one online Inbox's threads via its own atom,
 * read again when the server says that Inbox changed.
 */
class UpkeepInboxThreads extends LitElement {
  static override properties = {
    pairing: { attribute: false },
  };

  static override styles = [
    shared,
    threadStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .empty-note {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .thread-section {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-0-5);
      }

      .section-label {
        display: flex;
        align-items: center;
        gap: var(--gw-space-1);
        margin: 0;
        padding-inline: var(--gw-space-2);
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-secondary);
      }

      .section-count {
        font-weight: normal;
      }
    `,
  ];

  declare pairing: Api.InboxPairing;

  readonly #threads = new AtomController(this, () =>
    inboxThreads(this.pairing.id),
  );

  override render() {
    const result = this.#threads.value;

    if (AsyncResult.isFailure(result)) {
      return html`<p class="empty-note">Couldn't read threads.</p>`;
    }

    if (!AsyncResult.isSuccess(result)) {
      return html`<ul
        class="threads"
        aria-busy="true"
        aria-label="Loading threads"
      >
        ${threadSkeleton} ${threadSkeleton} ${threadSkeleton}
      </ul>`;
    }

    // Only the sections that need you, in the Inbox's own order
    const sections = Api.inboxSectionsNeedingYou.flatMap((id) =>
      result.value.sections.filter(
        (section) => section.id === id && section.threads.length > 0,
      ),
    );

    if (sections.length === 0) {
      return html`<p class="empty-note">Nothing needs you.</p>`;
    }

    return sections.map(
      (section) =>
        html`<section class="thread-section" data-section=${section.id}>
          <h3 class="section-label">
            <gw-dot
              tone=${inboxSectionMark(section.id)?.tone ?? "neutral"}
            ></gw-dot>
            <span>${section.label}</span>
            <span class="section-count">${section.threads.length}</span>
          </h3>
          <ul class="threads" aria-label=${section.label}>
            ${section.threads.map((item) => this.#row(item))}
          </ul>
        </section>`,
    );
  }

  #row(item: Api.InboxThread) {
    return html`<li>
      <a
        class="thread-row ${item.unread ? "attention" : ""}"
        href=${threadHref(item.id)}
        @click=${(event: MouseEvent) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;

          event.preventDefault();
          this.dispatchEvent(
            new CustomEvent("open-thread", {
              detail: {
                threadId: item.id,
                pairingId: this.pairing.id,
                machine: this.pairing.name,
                title: item.subject,
              },
              bubbles: true,
              composed: true,
            }),
          );
        }}
      >
        <div class="thread-top">
          <span class="thread-subject" title=${item.subject}
            >${item.subject}</span
          >
        </div>
        <div class="thread-meta">
          ${
            item.project === null
              ? nothing
              : html`<span>${item.project}</span><span>·</span>`
          }
          ${
            item.preview === null
              ? nothing
              : html`<span class="thread-preview">${item.preview}</span>`
          }
          ${item.lastAt > 0 ? time(item.lastAt) : nothing}
        </div>
      </a>
    </li>`;
  }
}

customElements.define("upkeep-inbox-threads", UpkeepInboxThreads);

/** A permission prompt waiting in Needs you, with the worker it's on. */
type WaitingPrompt = NonNullable<Domain.NeedsYou["prompt"]>;

/** How far a prompt reaches, as its exposure's chip. */
const reachChip: Readonly<
  Record<
    Domain.PromptReach,
    { readonly label: string; readonly tone: "success" | "warning" | "danger" }
  >
> = {
  local: { label: "Local", tone: "success" },
  external: { label: "External", tone: "warning" },
  public: { label: "Public", tone: "danger" },
};

/** What a prompt's card shows besides its own fields. */
const promptView = (prompt: WaitingPrompt) => ({
  wants: Domain.promptWants(prompt),
  where:
    prompt.where === null
      ? `In ${prompt.directory} on ${prompt.worker}`
      : `Where: ${prompt.where}, on ${prompt.worker}`,
  reach: prompt.reach === null ? null : reachChip[prompt.reach],
  choices: Domain.promptChoices(
    Domain.promptProject(prompt.directory),
    prompt.savesAlways,
  ),
});

export class UpkeepRail extends LitElement {
  static override styles = [
    shared,
    threadStyles,
    css`
      /* The status summary's live dot and its line, while it first loads */
      .dot-skeleton {
        --gw-icon-size: 0.5rem;
      }

      .summary-skeleton {
        --gw-skeleton-width: 12rem;
      }

      gw-skeleton-text.task-title {
        --gw-skeleton-width: 75%;
      }

      /* The panel's own size sets the layout, not the window's, so a narrow
         panel on a wide screen and the drawer both stack */
      :host {
        display: block;
        min-inline-size: 0;
      }

      /* One column, the sections in a stack parted by dividers. Sections
         keep their own height (align-items: start), so the packing below
         never changes the sizes it measures */
      .sections {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-4) var(--gw-space-6);
        align-items: start;
      }

      /* The session, slotted last, parted like the others */
      .sections:not(.masonry) > slot::slotted(*) {
        padding-block-start: var(--gw-space-4);
        border-block-start: 1px solid var(--gw-color-border-quiet);
      }

      /* Two columns, set by #pack when one overflows the panel's height:
         one-pixel rows, each section spanning its own height plus the gap
         (as its bottom margin) in the column #pack gives it, so it sits
         straight under the one above, with no dividers */
      .sections.masonry {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        grid-auto-rows: 1px;
        grid-auto-flow: row dense;
        row-gap: 0;
      }

      .sections.masonry > section,
      .sections.masonry > slot::slotted(*) {
        margin-block-end: var(--gw-space-4);
      }

      .sections.masonry > gw-divider {
        display: none;
      }

      .block {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .prompt {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        min-inline-size: 0;
        padding: var(--gw-space-2);
        border: 1px solid var(--gw-color-border-default);
        border-radius: var(--gw-radius-m);
      }

      .prompt-title {
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        overflow-wrap: anywhere;
      }

      .prompt-reason,
      .prompt-where,
      .prompt-exposure {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        overflow-wrap: anywhere;
      }

      .prompt-command {
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
        overflow-wrap: anywhere;
      }

      .prompt-exposure {
        display: flex;
        align-items: baseline;
        gap: var(--gw-space-1);
      }

      .prompt-exposure gw-chip {
        flex: none;
      }

      .prompt-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .block-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
      }

      .block-head h2 {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: var(--gw-color-text-secondary);
      }

      .status-summary {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-primary);
      }

      .status-summary span {
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .status-list {
        display: flex;
        flex-direction: column;
        gap: 0.125rem;
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .status-row {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        padding: var(--gw-space-1) var(--gw-space-2);
        border-radius: var(--gw-radius-control);
        color: var(--gw-color-text-primary);
        text-decoration: none;
        font-size: var(--gw-font-size-s);
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .status-row:hover {
        background: var(--gw-color-fill-neutral-resting);
      }

      .status-row > .icon {
        flex: none;
        color: var(--gw-color-text-secondary);
      }

      .status-row .label {
        flex: 1;
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .quick-links {
        display: flex;
        flex-wrap: wrap;
        gap: 0.25rem var(--gw-space-3);
        padding-inline: var(--gw-space-2);
        font-size: var(--gw-font-size-xs);
      }

      .quick-links a {
        display: inline-flex;
        align-items: center;
        gap: 0.25rem;
        color: var(--gw-color-text-secondary);
        text-decoration: none;
      }

      .quick-links a:hover {
        color: var(--gw-color-text-primary);
      }

      .task-list {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .task-item a,
      .task-item .skeleton-card {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        padding: var(--gw-space-2);
        color: inherit;
        text-decoration: none;
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .task-item a:hover {
        background: var(--gw-color-fill-neutral-resting);
      }

      .task-title {
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        line-height: 1.3;
      }

      .task-meta {
        display: flex;
        align-items: center;
        gap: var(--gw-space-1);
        flex-wrap: wrap;
      }

      /* Two lines, opening to the whole summary while the card is hovered or
         has the focus: after a pause, so passing over the list doesn't
         flicker it, then growing, and shrinking back a step quicker before
         the clamp returns. One that fits keeps its height. The motion tokens
         drop to 1ms under reduced motion, leaving only the pause */
      .task-summary {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        interpolate-size: allow-keywords;
        block-size: calc-size(auto, min(size, 2lh));
        transition:
          block-size var(--gw-motion-fast) var(--gw-motion-easing),
          -webkit-line-clamp 0s var(--gw-motion-fast) allow-discrete;
      }

      .task-item a:is(:hover, :focus-within) .task-summary {
        -webkit-line-clamp: unset;
        block-size: auto;
        transition:
          block-size var(--gw-motion-normal) var(--gw-motion-easing) 250ms,
          -webkit-line-clamp 0s 250ms allow-discrete;
      }

      .worker-pill {
        display: inline-flex;
        align-items: center;
        gap: 0.25rem;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-info, var(--gw-color-accent));
        font-variant-numeric: tabular-nums;
      }

      .pairing-card {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        padding: var(--gw-space-2);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
      }

      .pairing-head {
        display: flex;
        align-items: center;
        gap: var(--gw-space-1);
        min-inline-size: 0;
      }

      .pairing-name {
        flex: 1;
        min-inline-size: 0;
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .pairing-state {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .offer-cmd {
        display: flex;
        align-items: center;
        gap: var(--gw-space-1);
        padding: var(--gw-space-1) var(--gw-space-2);
        background: var(--gw-color-fill-neutral-resting);
        border-radius: var(--gw-radius-control);
        font-size: var(--gw-font-size-xs);
      }

      .offer-cmd code {
        flex: 1;
        min-inline-size: 0;
        overflow-x: auto;
        white-space: nowrap;
      }

      .connect-form {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .connect-hint {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        line-height: 1.45;
      }

      .empty-muted {
        margin: 0;
        padding-inline: var(--gw-space-1);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }
    `,
  ];

  readonly #status = new AtomController(this, () => status, always);

  readonly #tracker = new ActionTracker(this);

  /** What each waiting prompt's card shows, by `prompt:<worker>:<id>`. */
  #promptViews = new Map<
    string,
    { readonly prompt: WaitingPrompt } & ReturnType<typeof promptView>
  >();
  readonly #attention = new AtomController(this, () => attention, always);

  readonly #shepherd = new AtomController(this, () => shepherdPage, always);

  readonly #skills = new AtomController(this, () => skillsPage, always);

  readonly #proposals = new AtomController(this, () => proposalsPage, always);

  readonly #releases = new AtomController(this, () => releasesPage, always);

  readonly #running = new AtomController(this, () => runsIn("running"), always);

  readonly #queued = new AtomController(this, () => runsIn("queued"), always);

  readonly #jobs = new AtomController(this, () => jobs, always);

  readonly #workersCtx = new ContextConsumer(this, {
    context: workersContext,
    subscribe: true,
  });

  readonly #tasksCtx = new ContextConsumer(this, {
    context: tasksContext,
    subscribe: true,
  });

  readonly #sessionsCtx = new ContextConsumer(this, {
    context: taskSessionsContext,
    subscribe: true,
  });

  readonly #pairingsCtx = new ContextConsumer(this, {
    context: inboxPairingsContext,
    subscribe: true,
  });

  readonly #pairing = new AtomController(this, () => pairInbox);

  /** Memoised sorted tasks list, rebuilt only when the task slice or toggle changes. */
  #sortedTasksCache:
    | {
        readonly source: ReadonlyArray<Domain.Task>;
        readonly sorted: ReadonlyArray<Domain.Task>;
      }
    | undefined;

  #showDoneTasks = false;

  #connectPopover: GwPopover | undefined;

  #linkInput: GwInput | undefined;

  #linkDraft = "";

  #unlinkTarget: Api.InboxPairing | null = null;

  #unlinkPopover: GwPopover | undefined;

  #statusRows(): ReadonlyArray<StatusRow> {
    const att = AsyncResult.isSuccess(this.#attention.value)
      ? attentionCounts(this.#attention.value.value)
      : null;

    const attentionTotal =
      att === null
        ? 0
        : att.needsYou + att.approve + att.decide + att.review + att.blocked;

    const shepherdCount = AsyncResult.isSuccess(this.#shepherd.value)
      ? shepherdWaiting(this.#shepherd.value.value)
      : 0;

    const shepherdFixing = AsyncResult.isSuccess(this.#shepherd.value)
      ? this.#shepherd.value.value.prs.filter((pr) => pr.state === "fixing")
          .length
      : 0;

    const skillsCount = AsyncResult.isSuccess(this.#skills.value)
      ? skillsWaiting(this.#skills.value.value)
      : 0;

    const proposalsCount = AsyncResult.isSuccess(this.#proposals.value)
      ? this.#proposals.value.value.filter((p) => p.state === "waiting").length
      : 0;

    const releasesList = AsyncResult.isSuccess(this.#releases.value)
      ? releasesDue(this.#releases.value.value)
      : [];

    const releasesCount = releasesList.reduce((sum, b) => sum + b.count, 0);

    const failedRuns = AsyncResult.isSuccess(this.#status.value)
      ? failuresWaiting(this.#status.value.value)
      : 0;

    const runningCount = AsyncResult.isSuccess(this.#running.value)
      ? this.#running.value.value.length
      : 0;

    const queuedList = AsyncResult.isSuccess(this.#queued.value)
      ? this.#queued.value.value
      : [];

    const down = downWorkers(this.#workersCtx.value ?? []);

    const waitingQueue = queuedList.filter(
      (run) => !waitsOffline(run, down),
    ).length;

    const held = AsyncResult.isSuccess(this.#jobs.value)
      ? jobsHeld(this.#jobs.value.value)
      : { parked: 0, paused: 0 };

    const first = AsyncResult.isInitial;

    return [
      {
        label: "Attention",
        href: attentionHref,
        icon: phBell,
        count: attentionTotal,
        loading: first(this.#attention.value),
        tone: (att?.needsYou ?? 0) > 0 ? "danger" : "accent",
        ...(att !== null &&
          att.needsYou > 0 && { detail: `${att.needsYou} need you` }),
      },
      {
        label: "Shepherd",
        href: shepherdHref,
        icon: phGitMerge,
        count: shepherdCount > 0 ? shepherdCount : shepherdFixing,
        loading: first(this.#shepherd.value),
        tone: shepherdCount > 0 ? "accent" : "info",
        ...(shepherdCount > 0
          ? { detail: "waiting" }
          : shepherdFixing > 0
            ? { detail: "fixing" }
            : {}),
      },
      {
        label: "Skills",
        href: skillsHref,
        icon: phPuzzlePiece,
        count: skillsCount,
        loading: first(this.#skills.value),
        tone: "accent",
      },
      {
        label: "Proposals",
        href: proposalsHref,
        icon: phLightbulb,
        count: proposalsCount,
        loading: first(this.#proposals.value),
        tone: "accent",
      },
      {
        label: "Releases",
        href: releasesHref,
        icon: phRocketLaunch,
        count: releasesCount,
        loading: first(this.#releases.value),
        tone: releasesList.some((b) => b.tone === "danger")
          ? "danger"
          : "warning",
      },
      {
        label: "Runs",
        href: failedRuns > 0 ? runsHref : `${runsHref}?state=running`,
        icon: phPlayCircle,
        count: failedRuns > 0 ? failedRuns : runningCount + waitingQueue,
        loading:
          first(this.#status.value) ||
          first(this.#running.value) ||
          first(this.#queued.value),
        tone: failedRuns > 0 ? "danger" : runningCount > 0 ? "info" : "neutral",
        ...(failedRuns > 0
          ? { detail: "failed" }
          : runningCount > 0
            ? { detail: "running" }
            : waitingQueue > 0
              ? { detail: "queued" }
              : {}),
      },
      {
        label: "Jobs",
        href: jobsHref,
        icon: phBriefcase,
        count: held.parked,
        loading: first(this.#jobs.value),
        tone: "warning",
        ...(held.parked > 0 && { detail: "parked" }),
      },
    ];
  }

  #renderStatus() {
    const statusResult = this.#status.value;
    const rows = this.#statusRows();

    const summaryText = AsyncResult.isSuccess(statusResult)
      ? `${statusResult.value.summary} · ${plural(statusResult.value.workers.length, "worker")}`
      : "Couldn't check the status";

    const liveWorkers = AsyncResult.isSuccess(statusResult)
      ? statusResult.value.workers.length
      : 0;

    return html`<section class="block" aria-label="Upkeep status">
      <div class="block-head"><h2>Upkeep</h2></div>
      ${
        AsyncResult.isInitial(statusResult)
          ? html`<div class="status-summary" aria-busy="true">
              <gw-skeleton-icon class="dot-skeleton"></gw-skeleton-icon>
              <gw-skeleton-text class="summary-skeleton"></gw-skeleton-text>
            </div>`
          : html`<div class="status-summary" title=${summaryText}>
              <gw-dot
                tone=${liveWorkers > 0 ? "success" : "warning"}
                label=${liveWorkers > 0 ? "Workers live" : "No workers live"}
              ></gw-dot>
              <span>${summaryText}</span>
            </div>`
      }
      <ul class="status-list">
        ${rows.map(
          (row) =>
            html`<li>
              <a class="status-row" href=${row.href}>
                ${icon(row.icon)}
                <span class="label">${row.label}</span>
                ${
                  row.loading
                    ? html`<gw-chip size="xs" loading></gw-chip>`
                    : row.count > 0
                      ? html`<gw-chip size="xs" tone=${row.tone}
                          >${row.count}${
                            row.detail === undefined ? "" : ` ${row.detail}`
                          }</gw-chip
                        >`
                      : html`<span class="muted">0</span>`
                }
              </a>
            </li>`,
        )}
      </ul>
      <div class="quick-links">
        <a href=${reposHref}>${icon(phFolder)}Repos</a>
        <a href=${reportsHref}>${icon(phFileText)}Reports</a>
        <a href=${wikiHref}>${icon(phBooks)}Wiki</a>
        <a href=${activityHref}>${icon(phClockCounterClockwise)}Activity</a>
        <a href=${sourcesHref}>${icon(phBinoculars)}Sources</a>
      </div>
    </section>`;
  }

  #renderTasks() {
    const tasks = this.#tasksCtx.value;

    if (tasks === null || tasks === undefined) {
      return html`<section class="block" aria-label="Tasks and workers">
        <div class="block-head"><h2>Tasks & workers</h2></div>
        <ul class="task-list" aria-busy="true" aria-label="Loading tasks">
          ${taskSkeleton} ${taskSkeleton}
        </ul>
      </section>`;
    }

    const { open, all } = tasks;
    const doneCount = Math.max(0, all.length - open.length);
    const sessions = this.#sessionsCtx.value ?? emptyTaskSessions;
    const source = this.#showDoneTasks ? all : open;

    if (this.#sortedTasksCache?.source !== source) {
      this.#sortedTasksCache = {
        source,
        sorted: source.toSorted(byTaskState),
      };
    }

    const shown = this.#sortedTasksCache.sorted;

    return html`<section class="block" aria-label="Tasks and workers">
      <div class="block-head">
        <h2>Tasks & workers</h2>
        ${
          doneCount > 0
            ? html`<gw-button
                size="xs"
                appearance="plain"
                variant="neutral"
                @click=${() => {
                  this.#showDoneTasks = !this.#showDoneTasks;
                  this.requestUpdate();
                }}
                >${
                  this.#showDoneTasks ? "Open only" : `All (${all.length})`
                }</gw-button
              >`
            : nothing
        }
      </div>
      ${
        shown.length === 0
          ? html`<p class="empty-muted">No open tasks.</p>`
          : html`<ul class="task-list">
              ${shown.map((item) => {
                const runningWorkers = item.links.filter((link) => {
                  const session =
                    link.kind === "session"
                      ? sessions.get(link.ref)
                      : undefined;

                  return (
                    session?.state === "running" &&
                    !isCoordinatorTaskSession(session)
                  );
                }).length;

                return html`<li class="task-item">
                  <a
                    href=${taskHref(item.id)}
                    @click=${(event: MouseEvent) => {
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;

                      event.preventDefault();
                      this.dispatchEvent(
                        new CustomEvent<{ readonly id: string }>("open-task", {
                          detail: { id: item.id },
                          bubbles: true,
                          composed: true,
                        }),
                      );
                    }}
                  >
                    <span class="task-title">${item.title}</span>
                    <div class="task-meta">
                      ${taskBadge(item.state)}
                      ${
                        runningWorkers > 0
                          ? html`<span class="worker-pill"
                              ><gw-spinner
                                size="xs"
                                label="Workers running"
                              ></gw-spinner
                              >${plural(runningWorkers, "worker")}</span
                            >`
                          : nothing
                      }
                    </div>
                    ${
                      item.summary === null
                        ? nothing
                        : html`<span class="task-summary"
                            >${item.summary}</span
                          >`
                    }
                  </a>
                </li>`;
              })}
            </ul>`
      }
    </section>`;
  }

  #pairingTone(state: Api.InboxPairing["state"]) {
    switch (state) {
      case "online":
        return "success";
      case "connecting":
        return "info";
      case "offline":
        return "warning";
      case "revoked":
        return "danger";
    }
  }

  #submitPair() {
    const link = this.#linkDraft.trim();

    if (link === "") return;

    registry.set(pairInbox, link);
  }

  override willUpdate() {
    if (
      this.#linkDraft !== "" &&
      AsyncResult.isSuccess(this.#pairing.value) &&
      !AsyncResult.isWaiting(this.#pairing.value)
    ) {
      this.#linkDraft = "";

      if (this.#linkInput !== undefined) this.#linkInput.value = "";

      this.#connectPopover?.close();
    }
  }

  #renderInbox() {
    const pairings = this.#pairingsCtx.value;

    const pairError = AsyncResult.isFailure(this.#pairing.value)
      ? Option.match(AsyncResult.error(this.#pairing.value), {
          onNone: () => "Couldn't connect to that Inbox.",
          onSome: (err) => err.message,
        })
      : null;

    return html`<section class="block" aria-label="Plannotator Inbox">
      <div class="block-head">
        <h2>Inbox</h2>
        <gw-button
          size="xs"
          appearance="plain"
          variant="neutral"
          icon=${phLink}
          @click=${(event: Event) =>
            this.#connectPopover?.show(
              event.currentTarget instanceof Element
                ? event.currentTarget
                : undefined,
            )}
          >Connect</gw-button
        >
      </div>
      ${
        pairings === null || pairings === undefined
          ? html`<div class="pairing-card" aria-busy="true">
              <div class="pairing-head">
                <gw-skeleton-icon class="dot-skeleton"></gw-skeleton-icon>
                <gw-skeleton-text class="pairing-name"></gw-skeleton-text>
              </div>
              <ul class="threads">
                ${threadSkeleton} ${threadSkeleton}
              </ul>
            </div>`
          : pairings.length === 0
            ? html`<p class="empty-muted">
                No Inbox connected. Connect one to see threads here.
              </p>`
            : pairings.map(
                (pairing) =>
                  html`<div class="pairing-card">
                    <div class="pairing-head">
                      <gw-dot
                        tone=${this.#pairingTone(pairing.state)}
                        label=${pairing.state}
                      ></gw-dot>
                      <span class="pairing-name" title=${pairing.name}
                        >${pairing.name}</span
                      >
                      <span class="pairing-state">${pairing.state}</span>
                      <gw-button
                        size="xs"
                        appearance="plain"
                        variant="neutral"
                        labels="hide"
                        label="Unlink Inbox"
                        icon=${phLinkBreak}
                        title="Unlink this Inbox"
                        @click=${(event: Event) => {
                          this.#unlinkTarget = pairing;
                          this.requestUpdate();
                          this.#unlinkPopover?.show(
                            event.currentTarget instanceof Element
                              ? event.currentTarget
                              : undefined,
                          );
                        }}
                        >Unlink</gw-button
                      >
                    </div>
                    ${
                      pairing.state === "online"
                        ? html`<upkeep-inbox-threads
                            .pairing=${pairing}
                          ></upkeep-inbox-threads>`
                        : html`<p class="empty-muted">
                            ${awayNote[pairing.state]}
                          </p>`
                    }
                  </div>`,
              )
      }

      <gw-popover
        heading="Connect an Inbox"
        ${ref((element) => {
          this.#connectPopover =
            element instanceof GwPopover ? element : undefined;
        })}
      >
        <div class="connect-form">
          <p class="connect-hint">
            Run this on the machine whose Plannotator Inbox you want to connect,
            then paste the link it prints:
          </p>
          <div class="offer-cmd">
            <code>${linkCommand}</code>
            <gw-button
              size="xs"
              appearance="plain"
              variant="neutral"
              labels="hide"
              label="Copy command"
              icon=${phCopy}
              @click=${(event: Event) => {
                const button = event.currentTarget;

                void navigator.clipboard.writeText(linkCommand).then(() => {
                  if (button instanceof HTMLElement) {
                    button.setAttribute("icon", phCheck);
                    window.setTimeout(
                      () => button.setAttribute("icon", phCopy),
                      1400,
                    );
                  }
                });
              }}
              >Copy</gw-button
            >
          </div>
          <gw-input
            label="Inbox link"
            placeholder="plannotator://link?v=1&…"
            .value=${this.#linkDraft}
            ${ref((element) => {
              this.#linkInput =
                element instanceof GwInput ? element : undefined;
            })}
            @input=${(event: Event) => {
              const target = event.currentTarget;

              this.#linkDraft = target instanceof GwInput ? target.value : "";
              this.requestUpdate();
            }}
            @keydown=${(event: KeyboardEvent) => {
              if (event.key === "Enter") {
                event.preventDefault();
                this.#submitPair();
              }
            }}
          ></gw-input>
          ${
            pairError === null
              ? nothing
              : html`<gw-alert tone="danger">${pairError}</gw-alert>`
          }
        </div>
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
          variant="accent"
          icon=${phTray}
          ?loading=${AsyncResult.isWaiting(this.#pairing.value)}
          ?disabled=${this.#linkDraft.trim() === ""}
          @click=${() => this.#submitPair()}
          >Connect</gw-button
        >
      </gw-popover>

      <gw-popover
        heading=${
          this.#unlinkTarget === null
            ? "Unlink Inbox?"
            : `Unlink ${this.#unlinkTarget.name}?`
        }
        confirm
        ${ref((element) => {
          this.#unlinkPopover =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => {
          if (
            this.#unlinkPopover?.returnValue === "unlink" &&
            this.#unlinkTarget !== null
          ) {
            registry.set(unpairInbox, this.#unlinkTarget.id);
          }

          this.#unlinkTarget = null;
        }}
      >
        <p>
          Upkeep will ask that Inbox to forget it and remove the connection
          here.
        </p>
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
          variant="danger"
          value="unlink"
          icon=${phLinkBreak}
          >Unlink</gw-button
        >
      </gw-popover>
    </section>`;
  }

  #grid: HTMLElement | undefined;

  /** The column each section was given in two columns; empty in one. */
  #columnOf = new Map<Element, number>();

  /**
   * Watches the grid's width and height, each section's height and the
   * height of the box the panel scrolls in, which together set its column
   * count. #pack only sets where sections go, never their size, so what it
   * writes can't make this fire again with anything new.
   */
  readonly #packer = new ResizeObserver(() => this.#pack());

  readonly #watched = new Set<Element>();

  readonly #bindGrid = (element: Element | undefined) => {
    this.#grid = element instanceof HTMLElement ? element : undefined;
  };

  override connectedCallback() {
    super.connectedCallback();

    if (this.hasUpdated) this.#watch();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#packer.disconnect();
    this.#watched.clear();
  }

  override updated() {
    // A render can swap a section's element (its loading and loaded shapes
    // are different templates), so follow whichever ones are there now
    this.#watch();
  }

  /** The grid's items in reading order: the sections, then the session. */
  #items(): Array<HTMLElement> {
    const grid = this.#grid;

    if (grid === undefined) return [];

    return [...grid.children].flatMap((child) =>
      child instanceof HTMLSlotElement
        ? child.assignedElements().filter((item) => item instanceof HTMLElement)
        : child instanceof HTMLElement && child.localName === "section"
          ? [child]
          : [],
    );
  }

  #watch() {
    const grid = this.#grid;

    if (grid === undefined) return;

    const targets = new Set<Element>([grid, ...this.#items()]);

    if (this.parentElement !== null) targets.add(this.parentElement);

    for (const target of this.#watched) {
      if (!targets.has(target)) {
        this.#packer.unobserve(target);
        this.#watched.delete(target);
        this.#columnOf.delete(target);
      }
    }

    // Observing a new target reports its size once, which packs it in
    for (const target of targets) {
      if (!this.#watched.has(target)) {
        this.#packer.observe(target);
        this.#watched.add(target);
      }
    }
  }

  /**
   * One column while the sections fit the panel's height, else two when it's
   * wide enough for them (railGridMinRem), never more. One goes to two as
   * soon as it overflows; two fold back only once one would leave
   * railFoldRem free under it, so a line coming and going near the panel's
   * height doesn't flip it. Two columns are masonry: each section goes in a
   * column and spans one-pixel rows for its height and the gap under it, so
   * it sits straight under the one above. New sections and a new column
   * count take the shortest column in reading order, which keeps the first
   * sections across the top; otherwise each keeps its column unless moving
   * them would make the tallest column clearly shorter.
   */
  #pack() {
    const grid = this.#grid;

    if (grid === undefined) return;

    const width = grid.clientWidth;

    // Hidden (a closed drawer): nothing to lay out until it shows
    if (width === 0) return;

    const items = this.#items();

    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );

    // The height the panel shows without scrolling: the box it scrolls in,
    // less that box's padding
    const box = this.parentElement;
    const boxStyle = box === null ? null : getComputedStyle(box);

    const room =
      box === null || boxStyle === null
        ? Number.POSITIVE_INFINITY
        : box.clientHeight -
          (Number.parseFloat(boxStyle.paddingBlockStart) || 0) -
          (Number.parseFloat(boxStyle.paddingBlockEnd) || 0);

    // Each section's height and the gap under it, as two columns lay them out
    const measure = () =>
      items.map((item) => ({
        item,
        height: item.getBoundingClientRect().height,
        gap: Number.parseFloat(getComputedStyle(item).marginBlockEnd) || 0,
      }));

    const twoSizes = grid.classList.contains("masonry") ? measure() : null;

    // How tall one column is, or would be from two: each section's height
    // there (no shorter than in one, being narrower), with a gap, a divider
    // and a gap between each two
    const oneColumn =
      twoSizes === null
        ? grid.getBoundingClientRect().height
        : twoSizes.reduce(
            (sum, size, index) =>
              sum + size.height + (index === 0 ? 0 : 2 * size.gap + 1),
            0,
          );

    const two =
      width >= railGridMinRem * rem &&
      (twoSizes === null
        ? oneColumn > room + 0.5
        : oneColumn > room - railFoldRem * rem);

    if (!two) {
      grid.classList.remove("masonry");

      for (const item of items) {
        item.style.removeProperty("grid-column");
        item.style.removeProperty("grid-row-end");
      }

      this.#columnOf.clear();

      return;
    }

    grid.classList.add("masonry");

    const sizes = (twoSizes ?? measure()).map(
      ({ item, height, gap }) => [item, Math.ceil(height + gap)] as const,
    );

    const place = (keep: boolean) => {
      const heights = [0, 0];
      const columnOf = new Map<Element, number>();

      for (const [item, height] of sizes) {
        const column =
          (keep ? this.#columnOf.get(item) : undefined) ??
          shortestColumn(heights);

        columnOf.set(item, column);
        heights[column] = (heights[column] ?? 0) + height;
      }

      return { columnOf, tallest: Math.max(...heights) };
    };

    const fresh = place(false);
    const kept = place(true);

    // Kept places are only there while it was already in two columns
    const chosen =
      kept.tallest - fresh.tallest < railRebalanceRem * rem ? kept : fresh;

    this.#columnOf = chosen.columnOf;

    for (const [item, height] of sizes) {
      const column = `${(chosen.columnOf.get(item) ?? 0) + 1}`;
      const span = `span ${Math.max(1, height)}`;

      if (item.style.gridColumn !== column) item.style.gridColumn = column;

      if (item.style.gridRowEnd !== span) item.style.gridRowEnd = span;
    }
  }

  #renderPrompts() {
    const status = this.#status.value;

    const prompts = AsyncResult.isSuccess(status)
      ? status.value.needs.flatMap((need) =>
          need.prompt === undefined ? [] : [need.prompt],
        )
      : [];

    if (prompts.length === 0) {
      this.#promptViews.clear();

      return nothing;
    }

    // What each card shows, kept by prompt so a status read that changes
    // nothing about a prompt doesn't work it out again
    const views = new Map(
      prompts.map((prompt) => {
        const key = `prompt:${prompt.worker}:${prompt.id}`;
        const kept = this.#promptViews.get(key);

        return [key, kept ?? { prompt, ...promptView(prompt) }] as const;
      }),
    );

    this.#promptViews = views;

    const cards = [...views].map(([key, { prompt, ...view }]) => {
      const answer = (button: "once" | "always" | "reject", done: string) =>
        this.#tracker.track(key, button, saying(done), answerPrompt, {
          worker: prompt.worker,
          session: prompt.session,
          id: prompt.id,
          decision: button,
        });

      return html`<div
        class="prompt"
        data-prompt=${prompt.id}
        data-reach=${prompt.reach ?? nothing}
      >
        <div class="prompt-title">
          ${prompt.title ?? "An agent"} wants ${view.wants}
        </div>
        ${
          prompt.command === null
            ? nothing
            : html`<code class="prompt-command">${prompt.command}</code>`
        }
        <div class="prompt-where">${view.where}</div>
        ${
          prompt.exposure === null
            ? nothing
            : html`<div class="prompt-exposure">
                ${
                  view.reach === null
                    ? nothing
                    : html`<gw-chip size="xs" tone=${view.reach.tone}
                        >${view.reach.label}</gw-chip
                      >`
                }
                <span class="prompt-exposure-text">${prompt.exposure}</span>
              </div>`
        }
        ${
          prompt.reason === null
            ? nothing
            : html`<div class="prompt-reason">Why: ${prompt.reason}</div>`
        }
        <div class="prompt-actions">
          <gw-button
            size="xs"
            variant="success"
            ?loading=${this.#tracker.busy(key, "once")}
            @click=${() => answer("once", "Allowed once")}
            >${view.choices.once}</gw-button
          >
          ${
            view.choices.always === null
              ? nothing
              : html`<gw-button
                  size="xs"
                  appearance="outlined"
                  variant="neutral"
                  ?loading=${this.#tracker.busy(key, "always")}
                  @click=${() => answer("always", "Always allowed")}
                  >${view.choices.always}</gw-button
                >`
          }
          <gw-button
            size="xs"
            appearance="outlined"
            variant="danger"
            ?loading=${this.#tracker.busy(key, "reject")}
            @click=${() => answer("reject", "Denied")}
            >${view.choices.deny}</gw-button
          >
        </div>
        ${this.#tracker.status(key)}
      </div>`;
    });

    return html`<section
        class="block"
        aria-label="Needs you"
        data-section="prompts"
      >
        <div class="block-head"><h2>Needs you</h2></div>
        ${cards}
      </section>
      <gw-divider></gw-divider>`;
  }

  override render() {
    // The current session joins the grid as a section of its own when the
    // chat slots it in, while the panel lays its sections out side by side
    return html`<div class="sections" ${ref(this.#bindGrid)}>
      ${this.#renderPrompts()} ${this.#renderStatus()}
      <gw-divider></gw-divider>
      ${this.#renderTasks()}
      <gw-divider></gw-divider>
      ${this.#renderInbox()}
      <slot name="session" @slotchange=${() => this.#watch()}></slot>
    </div>`;
  }
}

customElements.define("upkeep-rail", UpkeepRail);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-rail": UpkeepRail;
    "upkeep-inbox-threads": UpkeepInboxThreads;
  }
}
