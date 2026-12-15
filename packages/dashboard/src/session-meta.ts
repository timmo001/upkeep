/**
 * Shared formatting helpers and the full session metadata view (`<upkeep-session-details>`
 * sheet + inline body renderer for worker rows) for OpenCode sessions across
 * the chat header, session tree and task sheet.
 */
import { ContextConsumer } from "@lit/context";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import type { Api } from "@upkeep/api";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { chatMetaContext, emptyMeta, sessionMetaContext } from "./contexts.ts";
import { phCheck, phCopy } from "./icons.ts";
import {
  formatContextPercent,
  formatCostUsd,
  formatDurationSince,
  formatModelLabel,
  formatTokens,
  sessionStateLabel,
  sessionStateTone,
} from "./session-meta-format.ts";
import { shared, time } from "./ui.ts";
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
}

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

      <dt>Model</dt>
      <dd>
        ${
          modelLabel === null
            ? html`<span class="muted">Default</span>`
            : html`<span>${modelLabel}</span>`
        }
      </dd>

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
 * Slide-in sheet showing the full metadata for the active chat session.
 * Consumes `sessionMetaContext` so streamed tokens never wake it.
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

  #sheetEl: GwSheet | undefined;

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

    const findTitle = (id: string | null) =>
      id === null
        ? null
        : (sessions.find((item) => item.id === id)?.title ?? null);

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
          : renderSessionDetailsContent(
              {
                id: session.id,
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
              },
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
            )
      }
    </gw-sheet>`;
  }
}

if (!customElements.get("upkeep-session-details"))
  customElements.define("upkeep-session-details", UpkeepSessionDetails);
