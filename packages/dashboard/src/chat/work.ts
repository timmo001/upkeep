/**
 * Draws a turn's work: a row that reads "Worked for 1m 12s · 6 tools" and
 * opens to the thinking and tool calls behind it, each its own one-line row
 * with the tool's icon, a plain summary, how long it took and its state.
 * Opening a call shows what it was given, what came back and what went
 * wrong, in Groundwork's code view, and an edit's diff. The group, the
 * thought and the tool rows are `gw-expansion`s, so they glide open and
 * shut; what's in them draws the first time they open, and what's open
 * is kept by the chat, so a row that scrolls away and back is as he left it.
 */
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import { css, html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  phBrain,
  phCheck,
  phChecks,
  phFileText,
  phLightbulb,
  phMagnifyingGlass,
  phNotePencil,
  phPuzzlePiece,
  phRobot,
  phTerminalWindow,
  phWrench,
} from "../icons.ts";
import "./block.ts";
import type { Display } from "./display.ts";
import { renderMarkdown } from "./markdown.ts";
import {
  duration,
  hasDetail,
  type Section,
  sectionsOf,
  type Thought,
  type Tool,
  type ToolKind,
  took,
} from "./parts.ts";
import { busyOf, type Group, spanOf } from "./turns.ts";

/** What the chat tells the work it draws. */
export interface WorkView {
  readonly display: Display;
  /** The session is at work, so a call with no result yet is still running. */
  readonly live: boolean;
  /** Whether the row is open: what he chose, or `fallback` until he has. */
  readonly open: (key: string, fallback: boolean) => boolean;
  /** He opened or shut a row. */
  readonly toggled: (key: string, open: boolean) => void;
}

const icons: Record<ToolKind, string> = {
  shell: phTerminalWindow,
  read: phFileText,
  edit: phNotePencil,
  search: phMagnifyingGlass,
  skill: phPuzzlePiece,
  agent: phRobot,
  todo: phChecks,
  code: phWrench,
  web: phMagnifyingGlass,
  ask: phLightbulb,
  other: phWrench,
};

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What a group's row says: how long the work took and how many tools it used, or that it's under way. */
export const labelOf = (group: Group, running: boolean) => {
  const tools = group.tools === 0 ? "" : ` · ${count(group.tools, "tool")}`;

  if (running) return group.tools === 0 ? "Thinking…" : `Working${tools}`;

  const span = spanOf(group) ?? (busyOf(group) > 0 ? busyOf(group) : undefined);

  if (group.tools === 0)
    return span === undefined ? "Thought" : `Thought for ${duration(span)}`;

  return span === undefined
    ? `Worked${tools}`
    : `Worked for ${duration(span)}${tools}`;
};

const glyph = (path: string, slot = true) =>
  html`<svg
    slot=${slot ? "icon" : nothing}
    class="glyph"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path d=${path} fill="currentColor"></path>
  </svg>`;

const onToggle = (view: WorkView, key: string) => (event: Event) => {
  const row = event.currentTarget;

  // A row's toggle bubbles out to the rows around it, which aren't theirs
  if (event.target !== row || !(row instanceof GwExpansion)) return;

  event.stopPropagation();
  view.toggled(key, row.open);
};

const sectionBlock = (section: Section) =>
  html`<upkeep-code-block
    label=${section.label}
    tone=${section.label === "Error" ? "danger" : ""}
    .content=${section.text}
    ?diff=${section.diff}
  ></upkeep-code-block>`;

const toolDetail = (tool: Tool) => (target: HTMLElement) =>
  render(
    html`<div class="sections">
      ${sectionsOf(tool).map(sectionBlock)}
      ${tool.output.images.map(
        (image) =>
          html`<img
            class="shot"
            src=${image.uri}
            alt=${image.name === "" ? "Image the tool returned" : image.name}
            loading="lazy"
          />`,
      )}
    </div>`,
    target,
  );

const toolMeta = (tool: Tool, view: WorkView, slotted: boolean) => {
  const running =
    view.live && (tool.state === "running" || tool.state === "pending");

  const stopped =
    !view.live && (tool.state === "running" || tool.state === "pending");

  const took_ = took(tool);

  return html`<span slot=${slotted ? "actions" : nothing} class="meta">
    ${
      tool.changes === undefined
        ? nothing
        : html`<gw-chip size="xs" class="changes"
            >+${tool.changes.added} −${tool.changes.removed}</gw-chip
          >`
    }
    ${
      running
        ? html`<gw-spinner label="Running"></gw-spinner
            ><span class="when">Running</span>`
        : tool.state === "failed"
          ? html`<gw-chip size="xs" tone="danger">Failed</gw-chip>`
          : stopped
            ? html`<gw-chip size="xs">No result</gw-chip>`
            : html`<svg class="done" viewBox="0 0 24 24" aria-label="Done">
                <path d=${phCheck} fill="currentColor"></path>
              </svg>`
    }
    ${
      took_ === undefined || running || stopped
        ? nothing
        : html`<span class="when">${duration(took_)}</span>`
    }
  </span>`;
};

const toolRow = (tool: Tool, view: WorkView) => {
  const key = `tool:${tool.key}`;

  if (!hasDetail(tool))
    return html`<div
      class="step static"
      data-tool=${tool.key}
      data-state=${tool.state}
    >
      ${glyph(icons[tool.tool], false)}
      <span class="heading" title=${tool.summary}>${tool.summary}</span>
      ${toolMeta(tool, view, false)}
    </div>`;

  return html`<gw-expansion
    class="step"
    data-tool=${tool.key}
    data-state=${tool.state}
    heading=${tool.summary}
    title=${tool.summary}
    ?open=${view.open(key, view.display === "expanded")}
    .draw=${toolDetail(tool)}
    @toggle=${onToggle(view, key)}
  >
    ${glyph(icons[tool.tool])} ${toolMeta(tool, view, true)}
  </gw-expansion>`;
};

const thoughtLabel = (thought: Thought, view: WorkView) => {
  if (thought.endedAt === undefined) return view.live ? "Thinking…" : "Thought";

  const spent = took(thought);

  return spent === undefined ? "Thought" : `Thought for ${duration(spent)}`;
};

const thoughtRow = (thought: Thought, view: WorkView, alone?: Group) => {
  const key =
    alone === undefined ? `thought:${thought.key}` : `work:${alone.key}`;

  const label = thoughtLabel(thought, view);
  const own = alone === undefined ? "step" : "work";
  const work = alone === undefined ? nothing : alone.key;

  if (!hasDetail(thought))
    return html`<div
      class="${own} static"
      data-thought=${thought.key}
      data-work=${work}
    >
      ${glyph(phBrain, false)}<span class="heading">${label}</span>
    </div>`;

  return html`<gw-expansion
    class="${own} thought"
    data-thought=${thought.key}
    data-work=${work}
    heading=${label}
    ?open=${view.open(key, view.display === "expanded")}
    .draw=${(target: HTMLElement) =>
      render(
        html`<div class="reasoning">
          ${unsafeHTML(renderMarkdown(thought.text))}
        </div>`,
        target,
      )}
    @toggle=${onToggle(view, key)}
  >
    ${glyph(phBrain)}
  </gw-expansion>`;
};

const steps = (group: Group, view: WorkView) => (target: HTMLElement) =>
  render(
    html`<div class="steps">
      ${repeat(
        group.items,
        (item) => item.key,
        (item) =>
          item.kind === "thought"
            ? thoughtRow(item, view)
            : toolRow(item, view),
      )}
    </div>`,
    target,
  );

/** A group of work as one row, between what the assistant says. */
export const workGroup = (group: Group, view: WorkView): TemplateResult => {
  const running = view.live && group.unfinished;
  const label = labelOf(group, running);
  const key = `work:${group.key}`;

  const lead = running
    ? html`<gw-spinner slot="icon" label="Working"></gw-spinner>`
    : glyph(group.tools === 0 ? phBrain : phWrench);

  const failed =
    group.failed === 0
      ? nothing
      : html`<gw-chip slot="actions" size="xs" tone="danger"
          >${group.failed} failed</gw-chip
        >`;

  // Hidden still says work happened, in a row that doesn't open
  if (view.display === "hidden")
    return html`<div
      class="work static"
      data-work=${group.key}
      data-display="hidden"
    >
      ${running ? html`<gw-spinner label="Working"></gw-spinner>` : glyph(group.tools === 0 ? phBrain : phWrench, false)}
      <span class="heading">${label}</span>
      ${
        group.failed === 0
          ? nothing
          : html`<gw-chip size="xs" tone="danger"
              >${group.failed} failed</gw-chip
            >`
      }
    </div>`;

  const [only] = group.items;

  // A group that is one thought is that thought's own row, not a row around it
  if (group.items.length === 1 && only?.kind === "thought")
    return thoughtRow(only, view, group);

  return html`<gw-expansion
    class="work"
    data-work=${group.key}
    heading=${label}
    ?open=${view.open(key, view.display === "expanded")}
    .draw=${steps(group, view)}
    @toggle=${onToggle(view, key)}
  >
    ${lead} ${failed}
  </gw-expansion>`;
};

export const workStyles = css`
  .work,
  .step {
    --gw-expansion-background: transparent;
    --gw-expansion-summary-height: 2rem;
    --gw-expansion-toggle-size: 1.375rem;
    --gw-expansion-radius: var(--gw-radius-control, 0.375rem);
    --gw-spinner-size: 1rem;
    --gw-motion-delay: 0ms;
    margin-block: var(--gw-space-1, 0.25rem);
  }

  .work {
    --gw-expansion-border-color: var(--gw-color-border-quiet, GrayText);
  }

  .step {
    --gw-expansion-border-color: transparent;
    margin-block: 0;
  }

  @media (pointer: coarse) {
    .work,
    .step {
      --gw-expansion-summary-height: var(--gw-target-min, 2.75rem);
    }
  }

  .work::part(summary),
  .step::part(summary) {
    gap: var(--gw-space-2, 0.5rem);
    padding-block: 0;
    padding-inline: var(--gw-space-2, 0.5rem);
  }

  .work::part(heading) {
    color: var(--gw-color-text-secondary, GrayText);
    font-weight: var(--gw-font-weight-regular, 400);
    font-variant-numeric: tabular-nums;
  }

  .step::part(heading) {
    overflow: hidden;
    contain: inline-size;
    color: var(--gw-color-text-secondary, GrayText);
    font-weight: var(--gw-font-weight-regular, 400);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .step[data-state="failed"]::part(heading) {
    color: var(--gw-color-danger, GrayText);
  }

  .work::part(content),
  .step::part(content) {
    padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem)
      var(--gw-space-2, 0.5rem);
  }

  .step::part(content) {
    padding-inline-start: var(--gw-space-3, 0.75rem);
  }

  .glyph {
    flex: none;
    width: 1rem;
    height: 1rem;
    color: var(--gw-color-text-secondary, GrayText);
  }

  .step[data-state="failed"] .glyph {
    color: var(--gw-color-danger, GrayText);
  }

  .meta {
    display: inline-flex;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-xs, 0.75rem);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .meta .done {
    width: 0.875rem;
    height: 0.875rem;
    color: var(--gw-color-success, currentColor);
  }

  .meta .changes {
    font-family: var(--gw-font-mono, monospace);
  }

  .static {
    display: flex;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
    min-height: 2rem;
    padding-inline: var(--gw-space-2, 0.5rem);
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  .static .heading {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sections {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2, 0.5rem);
  }

  .shot {
    max-width: 100%;
    max-height: 14rem;
    border-radius: var(--gw-radius-control, 0.375rem);
    object-fit: contain;
    object-position: left;
  }

  .reasoning {
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
    overflow-wrap: anywhere;
  }

  .reasoning > :first-child {
    margin-block-start: 0;
  }

  .reasoning > :last-child {
    margin-block-end: 0;
  }

  .steps {
    display: flex;
    flex-direction: column;
  }
`;
