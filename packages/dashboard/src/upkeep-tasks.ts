/**
 * `upkeep-task`: one coordinator task, rendered inside a `gw-sheet` over the
 * one-page dashboard. Shows its title, summary, state switcher and delete
 * action, its resolved OpenCode workers as two-line rows (status icon,
 * resolved title, state and elapsed time; agent and model below; Open and
 * Copy on hover, finished workers folded under a count), and its linked
 * Inbox threads, Herdr panes, GitHub issues/pull requests and Upkeep runs.
 */
import { ContextConsumer } from "@lit/context";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { type Api, Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { ActionTracker } from "./ActionTracker.ts";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  phCaretDown,
  phCaretRight,
  phChatCircle,
  phCheckCircle,
  phCircleDashed,
  phClock,
  phCopy,
  phCpu,
  phGauge,
  phGitPullRequest,
  phPlayCircle,
  phTerminalWindow,
  phTrash,
  phWarningCircle,
  phXCircle,
} from "./icons.ts";
import { firstMachine, hereOf, liveMachines } from "./machines.ts";
import {
  contextTone,
  copyTextWithFlash,
  formatContextPercent,
  formatCostUsd,
  renderSessionDetailsContent,
  sessionDetailsStyles,
} from "./session-meta.ts";
import { type FocusTarget, focusWords } from "./sessions.ts";
import {
  capitalise,
  externalLink,
  icon,
  repoLink,
  shared,
  skeletonRows,
  time,
  view,
} from "./ui.ts";
import {
  emptyTaskSessions,
  inboxPairingsContext,
  isCoordinatorTaskSession,
  reposContext,
  taskSessionsContext,
  workersContext,
} from "./contexts.ts";
import {
  editTask,
  here,
  openSession,
  removeTask,
  runHref,
  task,
  threadHref,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "info" | "warning" | "success" | "danger";

/** How each task state shows, and where it sorts: what needs you first. */
const states: Record<
  Domain.TaskState,
  {
    readonly label: string;
    readonly tone: Tone;
    readonly icon: string;
    readonly order: number;
  }
> = {
  "needs-you": {
    label: "Needs you",
    tone: "warning",
    icon: phWarningCircle,
    order: 0,
  },
  working: { label: "Working", tone: "info", icon: phCircleDashed, order: 1 },
  done: { label: "Done", tone: "success", icon: phCheckCircle, order: 2 },
  failed: { label: "Failed", tone: "danger", icon: phXCircle, order: 3 },
};

const stateOrder: ReadonlyArray<Domain.TaskState> = [
  "working",
  "needs-you",
  "done",
  "failed",
];

const isState = (value: string): value is Domain.TaskState =>
  stateOrder.some((state) => state === value);

/** A task's state as a badge, shared with the rail and sheet. */
export const taskBadge = (state: Domain.TaskState) =>
  html`<gw-badge
    size="small"
    tone=${states[state].tone}
    icon=${states[state].icon}
    >${states[state].label}</gw-badge
  >`;

/** Sort order for task lists: needs-you first, then working, then newest updated. */
export const byTaskState = (a: Domain.Task, b: Domain.Task) =>
  states[a.state].order - states[b.state].order || b.updatedAt - a.updatedAt;

/**
 * An issue or pull request link's page on GitHub and its repository, from
 * `owner/repo#123` or the URL, or null for anything else.
 */
export const githubOf = (kind: "issue" | "pull", value: string) => {
  const trimmed = value.trim();
  const short = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/.exec(trimmed);

  if (short?.[1] !== undefined && short[2] !== undefined) {
    return {
      repo: short[1],
      url: `https://github.com/${short[1]}/${kind === "pull" ? "pull" : "issues"}/${short[2]}`,
      label: `${short[1]}#${short[2]}`,
    };
  }

  const full =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(
      trimmed,
    );

  return full?.[1] === undefined || full[2] === undefined
    ? null
    : { repo: full[1], url: trimmed, label: `${full[1]}#${full[2]}` };
};

/**
 * The command that brings a Herdr pane to the front, run on its machine.
 * A pane on another machine has none: `herdr --machine` takes Herdr's own
 * name for it, which only that machine's worker can look up.
 */
const focusCommand = (pane: string, machine: string | null) =>
  machine === null || machine === "" ? `herdr agent focus ${pane}` : null;

/**
 * A published Inbox to open a thread in: the one on the link's machine, or
 * any, since linked Inboxes show every machine's threads.
 */
export const inboxFor = (
  workers: ReadonlyArray<Domain.WorkerAgents>,
  machine: string | null,
  pairings: ReadonlyArray<Api.InboxPairing> = [],
) => {
  const fromPairing =
    pairings.find(
      (each) =>
        each.window !== null &&
        machine !== null &&
        each.name.toLowerCase() === machine.toLowerCase(),
    )?.window ??
    pairings.find((each) => each.window !== null)?.window ??
    null;

  if (fromPairing !== null) return fromPairing;

  return (
    workers.find(
      (each) =>
        each.inbox !== null &&
        machine !== null &&
        each.worker.toLowerCase() === machine.toLowerCase(),
    )?.inbox ??
    workers.find((each) => each.inbox !== null)?.inbox ??
    null
  );
};

/** Compact elapsed time, such as `42s`, `3m 12s`, `1h 05m`. */
export const elapsedLabel = (startMs: number, endMs: number | null) => {
  if (startMs <= 0) return "";

  const seconds = Math.max(
    0,
    Math.round(((endMs ?? Date.now()) - startMs) / 1000),
  );

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;

  const hours = Math.floor(minutes / 60);

  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
};

const workerStateMeta: Record<
  Api.TaskSessionState,
  { readonly label: string; readonly icon: string; readonly cls: string }
> = {
  running: { label: "Running", icon: phCircleDashed, cls: "running" },
  blocked: { label: "Blocked", icon: phWarningCircle, cls: "failed" },
  succeeded: { label: "Done", icon: phCheckCircle, cls: "succeeded" },
  failed: { label: "Failed", icon: phXCircle, cls: "failed" },
  interrupted: { label: "Stopped", icon: phWarningCircle, cls: "interrupted" },
  idle: { label: "Idle", icon: phClock, cls: "idle" },
  archived: { label: "Archived", icon: phClock, cls: "idle" },
};

const isFinishedWorker = (state: Api.TaskSessionState) =>
  state === "succeeded" ||
  state === "failed" ||
  state === "interrupted" ||
  state === "archived";

export class UpkeepTask extends LitElement {
  static override properties = { taskId: { attribute: false } };

  static override styles = [
    shared,
    sessionDetailsStyles,
    css`
      .worker-details {
        grid-column: 1 / -1;
        margin-block-start: var(--gw-space-2);
        padding: var(--gw-space-3);
        border-radius: var(--gw-radius-md);
        background: var(--gw-color-surface-subtle);
        border: 1px solid var(--gw-color-border-subtle);
      }

      .worker-context-chip {
        flex: none;
      }
      .header {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .title-row {
        display: flex;
        align-items: start;
        justify-content: space-between;
        gap: var(--gw-space-2);
      }

      .title-row h2 {
        margin: 0;
        font-size: var(--gw-font-size-l);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        line-height: 1.3;
      }

      .summary {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        line-height: 1.5;
      }

      .controls {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        flex-wrap: wrap;
      }

      /* The state control's place while the task loads, as tall as it is */
      .controls gw-skeleton {
        width: min(100%, 24rem);
        height: 2.5rem;
      }

      .times {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .section {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .section-heading {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--gw-color-text-secondary);
      }

      /* Two-line worker rows */
      .workers {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .worker-row {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        gap: var(--gw-space-2);
        align-items: center;
        padding: var(--gw-space-2);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        transition: background var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .worker-row:hover,
      .worker-row:focus-within {
        background: var(--gw-color-fill-neutral-resting);
      }

      .worker-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        inline-size: 1.25rem;
        block-size: 1.25rem;
      }

      .worker-icon.running {
        color: var(--gw-color-info, var(--gw-color-accent));
      }

      .worker-icon.succeeded {
        color: var(--gw-color-success);
      }

      .worker-icon.failed {
        color: var(--gw-color-danger);
      }

      .worker-icon.interrupted {
        color: var(--gw-color-warning);
      }

      .worker-icon.idle {
        color: var(--gw-color-text-secondary);
      }

      .worker-body {
        min-inline-size: 0;
        display: flex;
        flex-direction: column;
        gap: 0.125rem;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: start;
        cursor: pointer;
      }

      .worker-body:hover .worker-title {
        color: var(--gw-color-link);
      }

      .worker-top {
        display: flex;
        align-items: baseline;
        gap: var(--gw-space-2);
        min-inline-size: 0;
      }

      .worker-title {
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .worker-state {
        flex: none;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        font-variant-numeric: tabular-nums;
      }

      .worker-sub {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .worker-actions {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-0-5);
        opacity: 0;
        transition: opacity var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .worker-row:hover .worker-actions,
      .worker-row:focus-within .worker-actions {
        opacity: 1;
      }

      @media (hover: none) {
        .worker-actions {
          opacity: 1;
        }
      }

      .fold-toggle {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        padding: var(--gw-space-1) 0;
        border: 0;
        background: none;
        color: var(--gw-color-text-secondary);
        font: inherit;
        font-size: var(--gw-font-size-xs);
        cursor: pointer;
        text-align: start;
      }

      .fold-toggle:hover {
        color: var(--gw-color-text-primary);
      }

      .links {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .link-row {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        gap: var(--gw-space-2);
        align-items: center;
        font-size: var(--gw-font-size-s);
      }

      .link-row > .icon {
        color: var(--gw-color-text-secondary);
      }

      .link-target {
        min-inline-size: 0;
        overflow-wrap: anywhere;
      }

      .command {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        max-inline-size: 100%;
      }

      .command code {
        font-size: var(--gw-font-size-xs);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    `,
  ];

  declare taskId: string;

  constructor() {
    super();
    this.taskId = "";
  }

  readonly #task = new AtomController(this, () => task(this.taskId), always);

  readonly #sessionsCtx = new ContextConsumer(this, {
    context: taskSessionsContext,
    subscribe: true,
  });

  readonly #workersCtx = new ContextConsumer(this, {
    context: workersContext,
    subscribe: true,
  });

  readonly #here = new AtomController(this, () => here, always);

  readonly #tracker = new ActionTracker(this);

  readonly #pairingsCtx = new ContextConsumer(this, {
    context: inboxPairingsContext,
    subscribe: true,
  });

  readonly #reposCtx = new ContextConsumer(this, {
    context: reposContext,
    subscribe: true,
  });

  #trackedCache:
    | {
        readonly repos: ReadonlyArray<Domain.TrackedRepo>;
        readonly set: ReadonlySet<string>;
      }
    | undefined;

  #deleting: GwPopover | undefined;

  #showFinished = false;

  readonly #expandedWorkers = new Set<string>();

  #ticker: number | undefined;

  override connectedCallback() {
    super.connectedCallback();
    // Tick elapsed durations once per second only while this task sheet has a running worker
    this.#ticker = window.setInterval(() => {
      if (this.taskId === "") return;

      const current = AsyncResult.isSuccess(this.#task.value)
        ? this.#task.value.value
        : null;

      if (current === null) return;

      const sessions = this.#sessionsCtx.value ?? emptyTaskSessions;

      if (
        current.links.some(
          (link) =>
            link.kind === "session" &&
            sessions.get(link.ref)?.state === "running",
        )
      )
        this.requestUpdate();
    }, 1000);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();

    if (this.#ticker !== undefined) {
      window.clearInterval(this.#ticker);
      this.#ticker = undefined;
    }
  }

  #trackedSet(): ReadonlySet<string> {
    const list = this.#reposCtx.value ?? [];

    if (this.#trackedCache?.repos !== list) {
      this.#trackedCache = {
        repos: list,
        set: new Set(list.map((each) => each.repo.toLowerCase())),
      };
    }

    return this.#trackedCache.set;
  }

  #focus(key: string, target: FocusTarget) {
    const machines = liveMachines(this.#workersCtx.value ?? []);

    const worker = firstMachine(
      machines,
      hereOf(this.#here.value),
      target.machine ?? null,
    );

    if (worker === undefined) return;

    this.#tracker.track(key, "focus", focusWords(worker), openSession, {
      ...target,
      worker,
    });
  }

  #workerRow(
    item: Domain.Task,
    link: Domain.TaskLink,
    resolved: Api.TaskSession | undefined,
  ) {
    const state: Api.TaskSessionState = resolved?.state ?? "idle";
    const meta = workerStateMeta[state];
    const title = resolved?.title ?? "Worker session";
    const key = `session:${link.ref}`;

    const duration =
      resolved === undefined
        ? ""
        : elapsedLabel(resolved.startedAt, resolved.endedAt);

    const pct =
      resolved === undefined ? null : formatContextPercent(resolved.context);

    const costLabel =
      resolved === undefined ? null : formatCostUsd(resolved.costUsd);

    const expanded = this.#expandedWorkers.has(link.ref);

    const machine = link.machine ?? resolved?.machine ?? null;

    const subParts = [
      resolved?.agent ?? null,
      resolved?.model ?? null,
      resolved?.branch ?? null,
      resolved?.messageCount !== undefined && resolved.messageCount !== null
        ? `${resolved.messageCount} msgs`
        : null,
      costLabel,
      machine === null ? null : `on ${capitalise(machine)}`,
    ].filter((part): part is string => part !== null && part !== "");

    const resumeCmd = `opencode2 --session ${link.ref}`;

    return html`<li class="worker-row">
        <span class="worker-icon ${meta.cls}" title=${meta.label}>
          ${
            state === "running"
              ? html`<gw-spinner size="xs" label="Running"></gw-spinner>`
              : icon(meta.icon)
          }
        </span>
        <button
          type="button"
          class="worker-body"
          title="Open and continue this session in the chat"
          @click=${() =>
            this.dispatchEvent(
              new CustomEvent<{ readonly id: string }>("select-session", {
                detail: { id: link.ref },
                bubbles: true,
                composed: true,
              }),
            )}
        >
          <div class="worker-top">
            <span class="worker-title">${title}</span>
            ${
              pct === null || resolved === undefined
                ? nothing
                : html`<gw-chip
                    class="worker-context-chip"
                    size="xs"
                    tone=${contextTone(resolved.context)}
                    icon=${phGauge}
                    title="Context used"
                    aria-label=${`Context used ${pct}`}
                    >${pct}</gw-chip
                  >`
            }
            <span class="worker-state"
              >${meta.label}${duration === "" ? "" : ` · ${duration}`}</span
            >
          </div>
          <span class="worker-sub">
            ${
              subParts.length > 0
                ? subParts.join(" · ")
                : html`Linked ${time(link.at)}`
            }
          </span>
        </button>
        <div class="worker-actions">
          ${
            resolved === undefined
              ? nothing
              : html`<gw-button
                  size="xs"
                  appearance="plain"
                  variant="neutral"
                  labels="hide"
                  label="Session details"
                  icon=${phCpu}
                  title="Show context usage and session details"
                  aria-expanded=${String(expanded)}
                  @click=${() => {
                    if (expanded) this.#expandedWorkers.delete(link.ref);
                    else this.#expandedWorkers.add(link.ref);

                    this.requestUpdate();
                  }}
                  >Details</gw-button
                >`
          }
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Open in chat"
            icon=${phChatCircle}
            title="Open and continue this session in the chat"
            @click=${() =>
              this.dispatchEvent(
                new CustomEvent<{ readonly id: string }>("select-session", {
                  detail: { id: link.ref },
                  bubbles: true,
                  composed: true,
                }),
              )}
            >Chat</gw-button
          >
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Bring to front"
            icon=${phTerminalWindow}
            title="Bring worker to the front in Herdr"
            ?loading=${this.#tracker.busy(key, "focus")}
            @click=${() =>
              this.#focus(key, {
                session: link.ref,
                directory: resolved?.directory ?? "",
                title: resolved?.title ?? item.title,
                machine: link.machine,
              })}
            >Bring to front</gw-button
          >
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Copy resume command"
            icon=${phCopy}
            title=${resumeCmd}
            @click=${(event: Event) => copyTextWithFlash(event, resumeCmd)}
            >Copy</gw-button
          >
        </div>
        ${
          expanded && resolved !== undefined
            ? html`<div class="worker-details">
                ${renderSessionDetailsContent(
                  {
                    id: resolved.id,
                    machine: resolved.machine,
                    title: resolved.title,
                    state: resolved.state,
                    stateSince: resolved.stateSince,
                    archived: resolved.state === "archived",
                    agent: resolved.agent,
                    model: resolved.modelRef,
                    modelName: resolved.modelName,
                    project: resolved.project,
                    directory: resolved.directory,
                    branch: resolved.branch,
                    messageCount: resolved.messageCount,
                    costUsd: resolved.costUsd,
                    createdAt: resolved.createdAt,
                    updatedAt: resolved.updatedAt,
                    parentID: resolved.parentID,
                    parentTitle: null,
                    workerOf: null,
                    workerOfTitle: null,
                    taskId: item.id,
                    taskTitle: item.title,
                    context: resolved.context,
                  },
                  {
                    onSelectSession: (id) =>
                      this.dispatchEvent(
                        new CustomEvent<{ readonly id: string }>(
                          "select-session",
                          {
                            detail: { id },
                            bubbles: true,
                            composed: true,
                          },
                        ),
                      ),
                  },
                )}
              </div>`
            : nothing
        }
      </li>
      ${this.#tracker.status(key)}`;
  }

  #workersSection(item: Domain.Task, sessions: ReadonlyArray<Domain.TaskLink>) {
    if (sessions.length === 0) return nothing;

    const map = this.#sessionsCtx.value ?? emptyTaskSessions;

    const linked = sessions.map((link) => ({
      link,
      resolved: map.get(link.ref),
    }));

    // The coordinator that started the task links itself too: it's the task's coordinator, not a worker
    const coordinators = linked.filter(({ resolved }) =>
      isCoordinatorTaskSession(resolved),
    );

    const entries = linked.filter(
      ({ resolved }) => !isCoordinatorTaskSession(resolved),
    );

    const coordinatorSection =
      coordinators.length === 0
        ? nothing
        : html`<div class="section">
            <h3 class="section-heading">
              ${coordinators.length === 1 ? "Coordinator" : "Coordinators"}
            </h3>
            <ul class="workers">
              ${coordinators.map(({ link, resolved }) =>
                this.#workerRow(item, link, resolved),
              )}
            </ul>
          </div>`;

    if (entries.length === 0) return coordinatorSection;

    const active = entries.filter(
      ({ resolved }) =>
        resolved === undefined || !isFinishedWorker(resolved.state),
    );

    const finished = entries.filter(
      ({ resolved }) =>
        resolved !== undefined && isFinishedWorker(resolved.state),
    );

    return html`${coordinatorSection}
      <div class="section">
        <h3 class="section-heading">Workers</h3>
        ${
          active.length === 0
            ? nothing
            : html`<ul class="workers">
                ${active.map(({ link, resolved }) =>
                  this.#workerRow(item, link, resolved),
                )}
              </ul>`
        }
        ${
          finished.length === 0
            ? nothing
            : html`<button
                  type="button"
                  class="fold-toggle"
                  aria-expanded=${String(this.#showFinished)}
                  @click=${() => {
                    this.#showFinished = !this.#showFinished;
                    this.requestUpdate();
                  }}
                >
                  ${icon(this.#showFinished ? phCaretDown : phCaretRight)}
                  <span
                    >${finished.length} finished
                    ${finished.length === 1 ? "worker" : "workers"}</span
                  >
                </button>
                ${
                  this.#showFinished
                    ? html`<ul class="workers">
                        ${finished.map(({ link, resolved }) =>
                          this.#workerRow(item, link, resolved),
                        )}
                      </ul>`
                    : nothing
                }`
        }
      </div>`;
  }

  #linkGroup(
    heading: string,
    items: ReadonlyArray<Domain.TaskLink>,
    renderTarget: (link: Domain.TaskLink) => TemplateResult | typeof nothing,
    linkIcon: string,
  ) {
    if (items.length === 0) return nothing;

    return html`<div class="section">
      <h3 class="section-heading">${heading}</h3>
      <ul class="links">
        ${items.map(
          (link) =>
            html`<li class="link-row">
              ${icon(linkIcon)}
              <div class="link-target">${renderTarget(link)}</div>
              <span class="muted">${time(link.at)}</span>
            </li>`,
        )}
      </ul>
    </div>`;
  }

  #render(item: Domain.Task) {
    const workers = this.#workersCtx.value ?? [];
    const pairings = this.#pairingsCtx.value ?? [];
    const tracked = this.#trackedSet();

    const byKind = (kind: Domain.TaskLinkKind) =>
      item.links.filter((link) => link.kind === kind);

    const sessions = byKind("session");
    const threads = byKind("thread");
    const panes = byKind("pane");
    const githubLinks = [...byKind("pull"), ...byKind("issue")];
    const runs = byKind("run");

    return html`<gw-stack gap="l">
      <div class="header">
        <div class="title-row">
          <h2>${item.title}</h2>
          <gw-button
            size="small"
            appearance="plain"
            variant="danger"
            labels="hide"
            label="Delete task"
            icon=${phTrash}
            @click=${(event: Event) =>
              this.#deleting?.show(
                event.currentTarget instanceof Element
                  ? event.currentTarget
                  : undefined,
              )}
            >Delete</gw-button
          >
        </div>
        ${
          item.summary === null
            ? nothing
            : html`<p class="summary">${item.summary}</p>`
        }
        <div class="controls">
          <gw-segmented
            label="State"
            overflow
            .options=${stateOrder.map((state) => ({
              value: state,
              label: states[state].label,
              icon: states[state].icon,
            }))}
            .value=${item.state}
            @change=${(event: Event) => {
              const target = event.currentTarget;

              if (target instanceof GwSegmented && isState(target.value))
                registry.set(editTask, { id: item.id, state: target.value });
            }}
          ></gw-segmented>
        </div>
        <p class="times">
          Started ${time(item.createdAt)} · Updated
          ${time(item.updatedAt)}${
            item.endedAt === null
              ? nothing
              : html` · Ended ${time(item.endedAt)}`
          }
        </p>
      </div>

      ${this.#workersSection(item, sessions)}
      ${this.#linkGroup(
        "Discussion",
        threads,
        (link) => {
          const hasPairing = pairings.some((each) => each.state !== "revoked");
          const inbox = inboxFor(workers, link.machine, pairings);

          if (!hasPairing && inbox !== null) {
            return externalLink(
              Domain.inboxThreadUrl(inbox, link.ref),
              "Open in Plannotator Inbox",
            );
          }

          return html`<a
            href=${threadHref(link.ref)}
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
                    threadId: link.ref,
                    pairingId: "",
                    machine: link.machine,
                    title: "",
                  },
                  bubbles: true,
                  composed: true,
                }),
              );
            }}
            >Open thread <span class="muted">(${link.ref})</span></a
          >`;
        },
        phChatCircle,
      )}
      ${this.#linkGroup(
        "Issues & pull requests",
        githubLinks,
        (link) => {
          const kind = link.kind === "pull" ? "pull" : "issue";
          const found = githubOf(kind, link.ref);

          if (found === null) return html`<code>${link.ref}</code>`;

          return html`${externalLink(found.url, found.label)}${
            tracked.has(found.repo.toLowerCase())
              ? html` <span class="muted"
                  >in ${repoLink(found.repo, tracked)}</span
                >`
              : nothing
          }`;
        },
        phGitPullRequest,
      )}
      ${this.#linkGroup(
        "Herdr panes",
        panes,
        (link) => {
          const cmd = focusCommand(link.ref, link.machine);
          const key = `pane:${link.ref}`;

          return html`<span class="command"
              ><code title=${cmd ?? nothing}
                >${link.ref}${
                  link.machine === null ? "" : ` · ${link.machine}`
                }</code
              >
              <gw-button
                size="xs"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Bring to front"
                icon=${phTerminalWindow}
                title="Bring pane to the front in Herdr"
                ?loading=${this.#tracker.busy(key, "focus")}
                @click=${() =>
                  this.#focus(key, {
                    pane: link.ref,
                    machine: link.machine,
                  })}
                >Bring to front</gw-button
              >${
                cmd === null
                  ? nothing
                  : html`<gw-button
                      size="xs"
                      appearance="plain"
                      variant="neutral"
                      labels="hide"
                      label="Copy focus command"
                      icon=${phCopy}
                      title=${cmd}
                      @click=${(event: Event) => copyTextWithFlash(event, cmd)}
                      >Copy</gw-button
                    >`
              }</span
            >${this.#tracker.status(key)}`;
        },
        phTerminalWindow,
      )}
      ${this.#linkGroup(
        "Runs",
        runs,
        (link) => html`<a href=${runHref(link.ref)}>${link.ref}</a>`,
        phPlayCircle,
      )}
      ${
        item.links.length === 0
          ? html`<p class="muted">Nothing linked to this task yet.</p>`
          : nothing
      }

      <gw-popover
        heading="Delete this task?"
        confirm
        ${ref((element) => {
          this.#deleting = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => {
          if (this.#deleting?.returnValue !== "delete") return;

          registry.set(removeTask, item.id);
          this.dispatchEvent(
            new CustomEvent("deleted", { bubbles: true, composed: true }),
          );
        }}
      >
        <p>
          It goes from the list for good. What's linked to it, such as its
          thread and sessions, stays as it is.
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
          value="delete"
          icon=${phTrash}
          >Delete</gw-button
        >
      </gw-popover>
    </gw-stack>`;
  }

  /** The task while it loads: its header's shape, then rows for what's linked. */
  #loading() {
    return html`<gw-stack gap="l" aria-busy="true">
      <div class="header">
        <div class="title-row">
          <h2><gw-skeleton-text></gw-skeleton-text></h2>
        </div>
        <p class="summary"><gw-skeleton-lines lines="2"></gw-skeleton-lines></p>
        <div class="controls"><gw-skeleton></gw-skeleton></div>
        <p class="times"><gw-skeleton-text></gw-skeleton-text></p>
      </div>
      ${skeletonRows(3)}
    </gw-stack>`;
  }

  override render() {
    return view(
      this.#task.value,
      (item) => this.#render(item),
      this.#loading(),
    );
  }
}

customElements.define("upkeep-task", UpkeepTask);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-task": UpkeepTask;
  }
}
