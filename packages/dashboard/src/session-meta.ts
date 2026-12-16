/**
 * Shared formatting helpers and the session metadata views for OpenCode
 * sessions: the full `<upkeep-session-details>` sheet and its body renderer
 * (also inline in worker rows), and the compact `<upkeep-session-summary>`
 * block docked in the chat's side panel when it has room.
 */
import { ContextConsumer } from "@lit/context";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import type { Api, Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import {
  chatMetaContext,
  chatSessionsContext,
  emptyChatSessions,
  emptyMeta,
  sessionMetaContext,
} from "./contexts.ts";
import { phArrowsInLineVertical, phCheck, phCopy } from "./icons.ts";
import {
  formatContextPercent,
  formatCostUsd,
  formatDurationSince,
  formatModelLabel,
  formatModelVariant,
  formatTokens,
  sessionStateLabel,
  sessionStateTone,
} from "./session-meta-format.ts";
import { capitalise, shared, time } from "./ui.ts";
import { compactChat } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-meter.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";

export {
  contextTone,
  formatContextPercent,
  formatCostUsd,
  formatDurationSince,
  formatModelLabel,
  formatModelVariant,
  formatTokens,
  type MetaTone,
  sessionStateLabel,
  sessionStateTone,
} from "./session-meta-format.ts";

/** Copy text and flash a check icon on the clicked button. */
export const copyTextWithFlash = (event: Event, text: string) => {
  event.stopPropagation();

  const button = event.currentTarget;

  void navigator.clipboard.writeText(text).then(() => {
    if (button instanceof HTMLElement) {
      button.setAttribute("icon", phCheck);
      window.setTimeout(() => button.setAttribute("icon", phCopy), 1400);
    }
  });
};

/** Normalized fields rendered by the session details panel (sheet or inline worker details). */
export interface SessionDetailsData {
  readonly id: string;
  /** The machine whose OpenCode holds the session, as its worker is named. */
  readonly machine: string;
  readonly title: string;
  readonly state: Api.ChatSessionState | Api.TaskSessionState;
  readonly stateSince: number;
  readonly archived: boolean;
  readonly agent: string | null;
  readonly model: Api.ChatModelRef | undefined;
  readonly modelName: string | null;
  readonly project: string | null;
  readonly directory: string | null;
  readonly branch: string | null;
  readonly messageCount: number | null;
  readonly costUsd: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly parentID: string | null;
  readonly parentTitle: string | null;
  readonly workerOf: string | null;
  readonly workerOfTitle: string | null;
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly context: Api.SessionContext;
  /** Coordinator, Worker, Subagent or Session, when the caller knows it. */
  readonly kind?: string;
  /** Subagent sessions started from this one, when the caller knows them. */
  readonly subagents?: number;
  /** Worker sessions this coordinator started through tasks, when the caller knows them. */
  readonly workers?: number;
  /** The latest check-in on its long turn, while that turn runs and no task takes it. */
  readonly checkIn?: Domain.CheckIn | null;
}

type ChatSession = NonNullable<Api.Chat["session"]>;

/** What a chat session is, from where Upkeep's session summary places it. */
const sessionKind = (session: ChatSession) =>
  session.isCoordinator
    ? "Coordinator"
    : session.workerOf !== null
      ? "Worker"
      : session.parentID !== null
        ? "Subagent"
        : "Session";

const detailsCache = new WeakMap<
  ChatSession,
  {
    readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
    readonly allSessions: ReadonlyArray<Api.ChatSessionSummary>;
    readonly data: SessionDetailsData;
  }
>();

/**
 * The details fields for the chat's current session, shared by the rail
 * block and the sheet. Its check-in comes from the merged sessions list
 * (`allSessions`), the only one that carries them. Memoised on the session
 * record and both lists, so either only rebuilds when one of them changes.
 */
export const chatSessionDetails = (
  session: ChatSession,
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  allSessions: ReadonlyArray<Api.ChatSessionSummary>,
): SessionDetailsData => {
  const cached = detailsCache.get(session);

  if (cached?.sessions === sessions && cached.allSessions === allSessions)
    return cached.data;

  const findTitle = (id: string | null) =>
    id === null
      ? null
      : (sessions.find((item) => item.id === id)?.title ?? null);

  const data: SessionDetailsData = {
    id: session.id,
    machine: session.machine,
    title: session.title,
    state: session.state,
    stateSince: session.stateSince,
    archived: session.archived,
    agent: session.agent,
    model: session.model,
    modelName: session.modelName,
    project: session.project,
    directory: session.directory,
    branch: session.branch,
    messageCount: session.messageCount,
    costUsd: session.costUsd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    parentID: session.parentID,
    parentTitle: findTitle(session.parentID),
    workerOf: session.workerOf,
    workerOfTitle: findTitle(session.workerOf),
    taskId: session.taskId,
    taskTitle: session.taskTitle,
    context: session.context,
    kind: sessionKind(session),
    subagents: sessions.filter((item) => item.parentID === session.id).length,
    workers: sessions.filter((item) => item.workerOf === session.id).length,
    checkIn:
      allSessions.find(
        (item) => item.id === session.id && item.machine === session.machine,
      )?.checkIn ?? null,
  };

  detailsCache.set(session, { sessions, allSessions, data });

  return data;
};

export interface SessionDetailsHandlers {
  readonly onSelectSession?: (id: string) => void;
  readonly onOpenTask?: (taskId: string) => void;
}

/** Shared CSS for rendering session metadata details (in a sheet or expanded worker row). */
export const sessionDetailsStyles = css`
  .session-meta-panel {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-4);
  }

  .session-meta-actions {
    display: flex;
    justify-content: flex-end;
    margin-block-end: var(--gw-space-3);
  }

  .session-meta-meter {
    padding: var(--gw-space-3);
    border-radius: var(--gw-radius-md);
    background: var(--gw-color-surface-subtle);
    border: 1px solid var(--gw-color-border-subtle);
  }

  .session-meta-list {
    display: grid;
    grid-template-columns: minmax(6.5rem, auto) minmax(0, 1fr);
    gap: var(--gw-space-2) var(--gw-space-3);
    margin: 0;
    align-items: center;
  }

  .session-meta-list dt {
    margin: 0;
    font-size: var(--gw-font-size-xs);
    font-weight: var(--gw-font-weight-medium);
    color: var(--gw-color-text-secondary);
  }

  .session-meta-list dd {
    margin: 0;
    min-width: 0;
    font-size: var(--gw-font-size-sm);
    color: var(--gw-color-text);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
  }

  .session-meta-mono {
    font-family: var(--gw-font-mono);
    font-size: var(--gw-font-size-xs);
    overflow-wrap: anywhere;
    min-width: 0;
  }

  .session-meta-copy-row {
    display: flex;
    align-items: center;
    gap: var(--gw-space-1);
    min-width: 0;
    width: 100%;
  }

  .session-meta-copy-row .session-meta-mono {
    flex: 1 1 auto;
  }

  .session-meta-link {
    appearance: none;
    border: 0;
    background: none;
    padding: 0;
    font: inherit;
    color: var(--gw-color-link);
    text-align: start;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .session-meta-link:hover {
    opacity: 0.85;
  }
`;

/** Render the context meter and full session metadata definition list. */
export const renderSessionDetailsContent = (
  data: SessionDetailsData,
  handlers: SessionDetailsHandlers = {},
): TemplateResult => {
  const ctx = data.context;
  const pct = formatContextPercent(ctx);
  const meterValue = ctx.pressurePercent ?? Number.NaN;

  const meterDisplay =
    pct === null
      ? "Unknown"
      : ctx.usedTokens !== null && ctx.windowTokens !== null
        ? `${pct} · ${formatTokens(ctx.usedTokens)} / ${formatTokens(ctx.windowTokens)}`
        : pct;

  const captionParts: Array<string> = [];

  if (ctx.reason !== null) {
    captionParts.push(ctx.reason);
  } else {
    if (
      ctx.limitingBudget === "input" &&
      ctx.inputTokens !== null &&
      ctx.inputLimitTokens !== null
    ) {
      captionParts.push(
        `Input limit tighter: ${formatTokens(ctx.inputTokens)} / ${formatTokens(ctx.inputLimitTokens)}`,
      );
    } else if (ctx.inputTokens !== null && ctx.usedTokens !== null) {
      const outputTokens = Math.max(0, ctx.usedTokens - ctx.inputTokens);

      captionParts.push(
        `${formatTokens(ctx.inputTokens)} in · ${formatTokens(outputTokens)} out`,
      );
    }

    if (ctx.pressure === "at-limit") captionParts.push("At context limit");
    else if (ctx.pressure === "review")
      captionParts.push("High context use (70%+)");
  }

  const stateDuration = formatDurationSince(data.stateSince);
  const modelLabel = formatModelLabel(data.modelName, data.model);
  const costLabel = formatCostUsd(data.costUsd);
  const parentId = data.parentID ?? data.workerOf;

  const parentTitle =
    data.parentID !== null ? data.parentTitle : data.workerOfTitle;

  const parentKind = data.parentID !== null ? "Parent" : "Coordinator";

  return html`<div class="session-meta-panel">
    <div class="session-meta-meter">
      <gw-meter
        label="Context"
        .value=${meterValue}
        high="70"
        critical="100"
        display=${meterDisplay}
        caption=${captionParts.join(" · ")}
      ></gw-meter>
    </div>

    <dl class="session-meta-list">
      <dt>State</dt>
      <dd>
        <gw-badge size="small" tone=${sessionStateTone(data.state)}
          >${sessionStateLabel(data.state)}</gw-badge
        >
        ${
          stateDuration === ""
            ? nothing
            : html`<span class="muted">for ${stateDuration}</span>`
        }
        ${
          data.archived && data.state !== "archived"
            ? html`<gw-badge size="small" tone="warning">Archived</gw-badge>`
            : nothing
        }
      </dd>

      ${
        data.checkIn === undefined || data.checkIn === null
          ? nothing
          : html`<dt>Check-in</dt>
              <dd class="session-meta-check-in">
                ${
                  data.checkIn.stuck
                    ? html`<gw-badge size="small" tone="warning"
                        >Looks stuck</gw-badge
                      >`
                    : nothing
                }
                <span>${data.checkIn.status}</span>
                <span class="muted">${time(data.checkIn.at)}</span>
              </dd>`
      }
      ${
        data.kind === undefined
          ? nothing
          : html`<dt>Kind</dt>
              <dd>${data.kind}</dd>`
      }

      <dt>Model</dt>
      <dd>
        ${
          modelLabel === null
            ? html`<span class="muted">Default</span>`
            : html`<span>${modelLabel}</span>`
        }
      </dd>

      ${
        data.model === undefined || data.model.providerID === ""
          ? nothing
          : html`<dt>Provider</dt>
              <dd>
                <span class="session-meta-mono"
                  >${data.model.providerID}/${data.model.id}</span
                >
              </dd>`
      }
      ${
        data.agent === null || data.agent === ""
          ? nothing
          : html`<dt>Agent</dt>
              <dd>${data.agent}</dd>`
      }
      ${
        data.project === null && data.branch === null
          ? nothing
          : html`<dt>Project</dt>
              <dd>
                ${data.project ?? html`<span class="muted">General</span>`}
                ${
                  data.branch === null
                    ? nothing
                    : html`<gw-chip size="xs" tone="neutral"
                        >${data.branch}</gw-chip
                      >`
                }
              </dd>`
      }
      <dt>Machine</dt>
      <dd class="session-meta-machine">${capitalise(data.machine)}</dd>
      ${
        data.directory === null || data.directory === ""
          ? nothing
          : html`<dt>Directory</dt>
              <dd>
                <div class="session-meta-copy-row">
                  <span class="session-meta-mono">${data.directory}</span>
                  <gw-button
                    size="xs"
                    appearance="plain"
                    variant="neutral"
                    labels="hide"
                    label="Copy directory"
                    icon=${phCopy}
                    title="Copy directory path"
                    @click=${(event: Event) =>
                      copyTextWithFlash(event, data.directory ?? "")}
                    >Copy</gw-button
                  >
                </div>
              </dd>`
      }
      ${
        data.messageCount === null
          ? nothing
          : html`<dt>Messages</dt>
              <dd>${data.messageCount}</dd>`
      }
      ${
        costLabel === null
          ? nothing
          : html`<dt>Cost</dt>
              <dd>${costLabel}</dd>`
      }
      ${
        data.createdAt > 0
          ? html`<dt>Created</dt>
              <dd>${time(data.createdAt)}</dd>`
          : nothing
      }
      ${
        data.updatedAt > 0
          ? html`<dt>Last active</dt>
              <dd>${time(data.updatedAt)}</dd>`
          : nothing
      }
      ${
        parentId === null
          ? nothing
          : html`<dt>${parentKind}</dt>
              <dd>
                ${
                  handlers.onSelectSession !== undefined
                    ? html`<button
                        type="button"
                        class="session-meta-link"
                        @click=${() => handlers.onSelectSession?.(parentId)}
                      >
                        ${parentTitle ?? parentId}
                      </button>`
                    : html`<span class="session-meta-mono"
                        >${parentTitle ?? parentId}</span
                      >`
                }
              </dd>`
      }
      ${
        data.taskTitle === null && data.taskId === null
          ? nothing
          : html`<dt>Task</dt>
              <dd>
                ${
                  data.taskId !== null && handlers.onOpenTask !== undefined
                    ? html`<button
                        type="button"
                        class="session-meta-link"
                        @click=${() => {
                          if (data.taskId !== null)
                            handlers.onOpenTask?.(data.taskId);
                        }}
                      >
                        ${data.taskTitle ?? data.taskId}
                      </button>`
                    : html`<span>${data.taskTitle ?? data.taskId}</span>`
                }
              </dd>`
      }
      ${
        data.subagents === undefined || data.subagents === 0
          ? nothing
          : html`<dt>Subagents</dt>
              <dd>${data.subagents}</dd>`
      }
      ${
        data.workers === undefined || data.workers === 0
          ? nothing
          : html`<dt>Workers</dt>
              <dd>${data.workers}</dd>`
      }

      <dt>Session ID</dt>
      <dd>
        <div class="session-meta-copy-row">
          <span class="session-meta-mono">${data.id}</span>
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Copy session ID"
            icon=${phCopy}
            title="Copy session ID"
            @click=${(event: Event) => copyTextWithFlash(event, data.id)}
            >Copy</gw-button
          >
        </div>
      </dd>
    </dl>
  </div>`;
};

/**
 * Slide-in sheet showing the full metadata for the active chat session, with
 * Compact beside the context it frees. Consumes `sessionMetaContext` so
 * streamed tokens never wake it.
 */
export class UpkeepSessionDetails extends LitElement {
  static override styles = [shared, sessionDetailsStyles];

  #sessionCtx = new ContextConsumer(this, {
    context: sessionMetaContext,
    subscribe: true,
  });

  #metaCtx = new ContextConsumer(this, {
    context: chatMetaContext,
    subscribe: true,
  });

  #sessionsCtx = new ContextConsumer(this, {
    context: chatSessionsContext,
    subscribe: true,
  });

  #sheetEl: GwSheet | undefined;

  readonly #compacting = new AtomController(this, () => compactChat);

  show() {
    this.#sheetEl?.show();
  }

  close() {
    this.#sheetEl?.close();
  }

  toggle() {
    this.#sheetEl?.toggle();
  }

  override render() {
    const session = this.#sessionCtx.value ?? null;
    const sessions = (this.#metaCtx.value ?? emptyMeta).sessions;
    const allSessions = (this.#sessionsCtx.value ?? emptyChatSessions).sessions;

    return html`<gw-sheet
      side="auto"
      wide-side="end"
      heading=${session === null ? "Session details" : session.title}
      ${ref((element) => {
        this.#sheetEl = element instanceof GwSheet ? element : undefined;
      })}
    >
      ${
        session === null
          ? html`<p class="muted">No active session yet.</p>`
          : html`${
              session.pane === undefined
                ? html`<div class="session-meta-actions">
                    <gw-button
                      size="small"
                      appearance="outlined"
                      variant="neutral"
                      icon=${phArrowsInLineVertical}
                      title="Summarise earlier history to free context"
                      ?loading=${AsyncResult.isWaiting(this.#compacting.value)}
                      @click=${() =>
                        registry.set(compactChat, {
                          session: session.id,
                          machine: session.machine,
                        })}
                      >Compact session</gw-button
                    >
                  </div>`
                : nothing
            }${renderSessionDetailsContent(
              chatSessionDetails(session, sessions, allSessions),
              {
                onSelectSession: (id) => {
                  this.close();
                  this.dispatchEvent(
                    new CustomEvent<{ readonly id: string }>("select-session", {
                      detail: { id },
                      bubbles: true,
                      composed: true,
                    }),
                  );
                },
                onOpenTask: (taskId) => {
                  this.close();
                  this.dispatchEvent(
                    new CustomEvent<{ readonly id: string }>("open-task", {
                      detail: { id: taskId },
                      bubbles: true,
                      composed: true,
                    }),
                  );
                },
              },
            )}`
      }
    </gw-sheet>`;
  }
}

if (!customElements.get("upkeep-session-details"))
  customElements.define("upkeep-session-details", UpkeepSessionDetails);

/**
 * The current chat session at a glance, docked at the foot of the side panel
 * when it has room: title, state, a long turn's latest check-in, model with
 * its variant on the same line, agent, project and branch, machine and task;
 * the path stays in the full sheet. "All details" asks for the
 * full sheet with `open-session-details`. Reads the same contexts as the
 * sheet, so streamed tokens never wake it, and renders nothing without a
 * session.
 */
export class UpkeepSessionSummary extends LitElement {
  static override styles = [
    shared,
    sessionDetailsStyles,
    css`
      :host {
        display: block;
        min-inline-size: 0;
      }

      .block {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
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

      .summary-title {
        margin: 0;
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
        line-height: 1.3;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }

      .session-meta-list {
        grid-template-columns: minmax(4.5rem, auto) minmax(0, 1fr);
        gap: var(--gw-space-1) var(--gw-space-3);
      }

      .session-meta-list dd {
        flex-wrap: nowrap;
        font-size: var(--gw-font-size-s);
      }

      .clip {
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* The model name clips first, so its variant stays in view */
      .session-meta-list dd.summary-model {
        gap: var(--gw-space-1);
      }

      .summary-variant {
        flex: none;
        white-space: nowrap;
      }
    `,
  ];

  #sessionCtx = new ContextConsumer(this, {
    context: sessionMetaContext,
    subscribe: true,
  });

  #metaCtx = new ContextConsumer(this, {
    context: chatMetaContext,
    subscribe: true,
  });

  #sessionsCtx = new ContextConsumer(this, {
    context: chatSessionsContext,
    subscribe: true,
  });

  #emit(type: string, detail?: { readonly id: string }) {
    this.dispatchEvent(
      new CustomEvent(type, { detail, bubbles: true, composed: true }),
    );
  }

  override render() {
    const session = this.#sessionCtx.value ?? null;

    if (session === null) return nothing;

    const data = chatSessionDetails(
      session,
      (this.#metaCtx.value ?? emptyMeta).sessions,
      (this.#sessionsCtx.value ?? emptyChatSessions).sessions,
    );

    const model = data.modelName ?? data.model?.id ?? null;
    const variant = data.model?.variant?.trim() ?? "";
    const taskId = data.taskId;
    const checkIn = data.checkIn ?? null;

    return html`<section class="block" aria-label="Current session">
      <div class="block-head">
        <h2>Session</h2>
        <gw-button
          class="all-details"
          size="xs"
          appearance="plain"
          variant="neutral"
          title="Context use, cost, times, session ID and the rest"
          @click=${() => this.#emit("open-session-details")}
          >All details</gw-button
        >
      </div>
      <p class="summary-title" title=${data.title}>${data.title}</p>
      <dl class="session-meta-list">
        <dt>State</dt>
        <dd>
          <gw-badge size="small" tone=${sessionStateTone(data.state)}
            >${sessionStateLabel(data.state)}</gw-badge
          >
        </dd>
        ${
          checkIn === null
            ? nothing
            : html`<dt>Check-in</dt>
                <dd class="session-meta-check-in">
                  ${
                    checkIn.stuck
                      ? html`<gw-badge size="small" tone="warning"
                          >Looks stuck</gw-badge
                        >`
                      : nothing
                  }
                  <span class="clip" title=${checkIn.status}
                    >${checkIn.status}</span
                  >
                </dd>`
        }
        <dt>Model</dt>
        ${
          model === null || model === ""
            ? html`<dd><span class="muted">Default</span></dd>`
            : html`<dd
                class="summary-model"
                title=${formatModelVariant(model, variant)}
              >
                <span class="clip">${model}</span>
                ${
                  variant === ""
                    ? nothing
                    : html`<span class="summary-variant muted"
                        >· ${variant}</span
                      >`
                }
              </dd>`
        }
        ${
          data.agent === null || data.agent === ""
            ? nothing
            : html`<dt>Agent</dt>
                <dd>${data.agent}</dd>`
        }
        ${
          data.project === null && data.branch === null
            ? nothing
            : html`<dt>Project</dt>
                <dd>
                  <span class="clip"
                    >${data.project ?? html`<span class="muted">General</span>`}</span
                  >
                  ${
                    data.branch === null
                      ? nothing
                      : html`<gw-chip
                          class="clip"
                          size="xs"
                          tone="neutral"
                          title=${data.branch}
                          >${data.branch}</gw-chip
                        >`
                  }
                </dd>`
        }
        <dt>Machine</dt>
        <dd class="session-meta-machine">${capitalise(data.machine)}</dd>
        ${
          taskId === null
            ? nothing
            : html`<dt>Task</dt>
                <dd>
                  <button
                    type="button"
                    class="session-meta-link clip"
                    title=${data.taskTitle ?? taskId}
                    @click=${() => this.#emit("open-task", { id: taskId })}
                  >
                    ${data.taskTitle ?? taskId}
                  </button>
                </dd>`
        }
      </dl>
    </section>`;
  }
}

if (!customElements.get("upkeep-session-summary"))
  customElements.define("upkeep-session-summary", UpkeepSessionSummary);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-session-details": UpkeepSessionDetails;
    "upkeep-session-summary": UpkeepSessionSummary;
  }
}
