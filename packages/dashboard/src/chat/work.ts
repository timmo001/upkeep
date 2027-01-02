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
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import { Match } from "effect";
import { css, html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  phBrain,
  phCheck,
  phChecks,
  phFileText,
  phInfo,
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
import { foldToggled, messageHtml, pressedPicture } from "./message-html.ts";
import {
  capped,
  duration,
  hasDetail,
  type Note,
  type Section,
  sectionsOf,
  splitPath,
  type Thought,
  type Tool,
  type ToolKind,
  took,
} from "./parts.ts";
import type { Shown } from "./picture-viewer.ts";
import { aloneIn, busyOf, type Group, notesOnly, spanOf } from "./turns.ts";

/** What the chat tells the work it draws. */
export interface WorkView {
  readonly display: Display;
  /** The session is at work, so a call with no result yet is still running. */
  readonly live: boolean;
  /** Whether the row is open: what he chose, or `fallback` until he has. */
  readonly open: (key: string, fallback: boolean) => boolean;
  /** He opened or shut a row, which is open by default when `fallback`. */
  readonly toggled: (key: string, open: boolean, fallback: boolean) => void;
  /** Opens one of the pictures shown together at its full size, to step through them. */
  readonly openPicture: (pictures: ReadonlyArray<Shown>, at: number) => void;
  /** A call whose result was cut, as it reads whole: asked for the first time it's drawn open. */
  readonly whole: (tool: Tool) => Opened;
}

/** A cut call once it's read, or why it couldn't be. Neither while it's on its way. */
export interface Opened {
  readonly tool?: Tool | undefined;
  readonly failed?: string | undefined;
  readonly retry?: () => void;
}

/**
 * Whether a row starts open, before he has chosen: all of them when
 * Expanded, and a group of work while its turn is at work, so what the agent
 * is doing is in view and folds once the turn settles.
 */
const startsOpen = (view: WorkView, group: boolean) =>
  view.display === "expanded" ||
  (view.display === "collapsed" && group && view.live);

/** The rows of a group, each by the key the chat keeps it open or shut under, with the one item it shows. */
const rowsOf = (group: Group) => {
  const key = `work:${group.key}`;
  const alone = aloneIn(group);
  const outer = !notesOnly(group);

  if (alone !== undefined) return [{ key, outer, work: alone }];

  return [
    { key, outer, work: undefined },
    ...group.items.map((work) => ({
      key: `${work.kind}:${work.key}`,
      outer: false,
      work,
    })),
  ];
};

export const foldKeys = (group: Group) => rowsOf(group).map((row) => row.key);

/** Whether everything in a group that can open is open. Hidden never counts as all open, and a row with nothing to show counts as open. */
export const allOpen = (group: Group, view: WorkView) =>
  view.display !== "hidden" &&
  rowsOf(group).every(
    ({ key, outer, work }) =>
      view.open(key, startsOpen(view, outer)) ||
      (work !== undefined && !hasDetail(work)),
  );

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

const sentHeading = "What the agent was sent";

const iconOf = (group: Group) => {
  if (notesOnly(group)) return phInfo;

  return group.tools === 0 ? phBrain : phWrench;
};

/** What a group's row says: how long the work took and how many tools it used, or that it's under way. */
export const labelOf = (group: Group, running: boolean) => {
  const tools = group.tools === 0 ? "" : ` · ${count(group.tools, "tool")}`;

  if (running) return group.tools === 0 ? "Thinking…" : `Working${tools}`;

  const [first] = group.items;

  if (first?.kind === "note" && notesOnly(group))
    return group.items.length === 1
      ? first.summary
      : count(group.items.length, "note");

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

const onToggle =
  (view: WorkView, key: string, fallback: boolean) => (event: Event) => {
    const row = event.currentTarget;

    // A row's toggle bubbles out to the rows around it, which aren't theirs
    if (event.target !== row || !(row instanceof GwExpansion)) return;

    event.stopPropagation();
    view.toggled(key, row.open, fallback);
  };

const sectionBlock = (section: Section) =>
  html`<upkeep-code-block
    label=${section.label}
    tone=${section.label === "Error" ? "danger" : ""}
    .content=${section.text}
    ?diff=${section.diff}
  ></upkeep-code-block>`;

/** One tool call's pictures. */
const shots = (images: Tool["output"]["images"], view: WorkView) => {
  const pictures = images.map((image) => ({
    src: image.uri,
    name: image.name === "" ? "Image the tool returned" : image.name,
  }));

  return pictures.map(
    ({ src, name }, at) =>
      html`<button
        type="button"
        class="picture shot"
        aria-label=${`Open ${name} full size`}
        @click=${() => view.openPicture(pictures, at)}
      >
        <img src=${src} alt=${name} loading="lazy" />
      </button>`,
  );
};

/** One call's values and pictures, or what stands there while a cut one is read. */
const toolBody = (tool: Tool, view: WorkView) => {
  const opened = tool.cut ? view.whole(tool) : { tool };

  if (opened.tool !== undefined)
    return [
      sectionsOf(opened.tool).map(sectionBlock),
      shots(opened.tool.output.images, view),
    ];

  return opened.failed === undefined
    ? html`<div aria-busy="true" data-reading>
        <gw-skeleton-lines lines="3"></gw-skeleton-lines>
      </div>`
    : html`<p class="unread" data-unread>
        <span role="status">${opened.failed}</span>
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          @click=${opened.retry}
          >Try again</gw-button
        >
      </p>`;
};

const toolDetail = (tool: Tool, view: WorkView) => (target: HTMLElement) =>
  render(html`<div class="sections">${toolBody(tool, view)}</div>`, target);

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

/** A tool row's line: what it did, then the folder of the file it names, muted and cut from its start when short of room. */
const toolLabel = (tool: Tool, slot: boolean) =>
  html`<span
    slot=${slot ? "icon" : nothing}
    class="label"
    title=${tool.place === "" ? tool.summary : `${tool.summary}  ${tool.place}`}
    ><span class="lead">${tool.summary}</span>${
      tool.place === ""
        ? nothing
        : html`<span class="place">‎${tool.place}‎</span>`
    }</span
  >`;

const toolRow = (tool: Tool, view: WorkView) => {
  const key = `tool:${tool.key}`;
  const fallback = startsOpen(view, false);

  if (!hasDetail(tool))
    return html`<div
      class="step static"
      data-tool=${tool.key}
      data-state=${tool.state}
    >
      ${glyph(icons[tool.tool], false)} ${toolLabel(tool, false)}
      ${toolMeta(tool, view, false)}
    </div>`;

  // The line sits in the icon slot beside the glyph: gw-expansion's heading is
  // plain text, and this one has a muted folder after it
  return html`<gw-expansion
    class="step"
    data-tool=${tool.key}
    data-state=${tool.state}
    ?open=${view.open(key, fallback)}
    .draw=${toolDetail(tool, view)}
    @toggle=${onToggle(view, key, fallback)}
  >
    ${glyph(icons[tool.tool])} ${toolLabel(tool, true)}
    ${toolMeta(tool, view, true)}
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
  const fallback = startsOpen(view, alone !== undefined);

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
    ?open=${view.open(key, fallback)}
    .draw=${(target: HTMLElement) =>
      render(
        html`<div
          class="reasoning"
          @toggle=${(event: Event) =>
            foldToggled(event, thought.key, view.toggled)}
          @click=${(event: Event) => {
            const picture = pressedPicture(event);

            if (picture !== undefined)
              view.openPicture(picture.pictures, picture.at);
          }}
        >
          ${messageHtml(renderMarkdown(thought.text), thought.key, view.open)}
        </div>`,
        target,
      )}
    @toggle=${onToggle(view, key, fallback)}
  >
    ${glyph(phBrain)}
  </gw-expansion>`;
};

/** A note's row: its one line, opening to the whole of it. */
const noteRow = (note: Note, view: WorkView, alone?: Group) => {
  const key = alone === undefined ? `note:${note.key}` : `work:${alone.key}`;
  const fallback = startsOpen(view, false);

  return html`<gw-expansion
    class=${alone === undefined ? "step" : "work"}
    data-system=${note.key}
    data-work=${alone === undefined ? nothing : alone.key}
    data-state=${note.failed ? "failed" : nothing}
    heading=${note.summary}
    ?open=${view.open(key, fallback)}
    .draw=${(target: HTMLElement) =>
      render(
        html`<upkeep-code-block
          label="Text"
          .content=${capped(note.text)}
        ></upkeep-code-block>`,
        target,
      )}
    @toggle=${onToggle(view, key, fallback)}
  >
    ${glyph(phInfo)}
    ${
      note.failed
        ? html`<gw-chip slot="actions" size="xs" tone="danger">Failed</gw-chip>`
        : nothing
    }
  </gw-expansion>`;
};

/** The files a group edited, each as its name with the folder after it, when there are several. */
const editedList = (group: Group) =>
  group.edited.length < 2
    ? nothing
    : html`<ul class="edited" aria-label="Files edited">
        ${group.edited.map((path) => {
          const { name, place } = splitPath(path);

          return html`<li title=${path}>
            <span class="lead">${name}</span>${
              place === ""
                ? nothing
                : html`<span class="place">‎${place}‎</span>`
            }
          </li>`;
        })}
      </ul>`;

const steps = (group: Group, view: WorkView) => (target: HTMLElement) =>
  render(
    html`<div class="steps">
      ${editedList(group)}
      ${repeat(
        group.items,
        (item) => item.key,
        (item) =>
          Match.value(item).pipe(
            Match.discriminatorsExhaustive("kind")({
              tool: (tool) => toolRow(tool, view),
              thought: (thought) => thoughtRow(thought, view),
              note: (note) => noteRow(note, view),
            }),
          ),
      )}
    </div>`,
    target,
  );

/** What a group's row says under its heading about the files it edited, which stay in view without opening anything. */
const editedLine = (group: Group) => {
  const names = group.edited.map((path) => splitPath(path).name);

  if (names.length === 0) return "";

  return names.length === 1
    ? `Edited ${names[0]}`
    : `Edited ${count(names.length, "file")}: ${names.join(", ")}`;
};

/** A group of work as one row, between what the assistant says. */
export const workGroup = (group: Group, view: WorkView): TemplateResult => {
  const running = view.live && group.unfinished;
  const label = labelOf(group, running);
  const key = `work:${group.key}`;

  const lead = running
    ? html`<gw-spinner slot="icon" label="Working"></gw-spinner>`
    : glyph(iconOf(group));

  const failed =
    group.failed === 0
      ? nothing
      : html`<gw-chip slot="actions" size="xs" tone="danger"
          >${group.failed} failed</gw-chip
        >`;

  // Hidden still says work happened, in a row that only opens if something failed
  if (view.display === "hidden" && group.failed === 0)
    return html`<div
      class="work static"
      data-work=${group.key}
      data-display="hidden"
    >
      ${running ? html`<gw-spinner label="Working"></gw-spinner>` : glyph(iconOf(group), false)}
      <span class="heading">${label}</span>
    </div>`;

  const alone = aloneIn(group);

  // A group that is one thought or note is its own row, not a row around it
  if (alone?.kind === "thought") return thoughtRow(alone, view, group);

  if (alone?.kind === "note") return noteRow(alone, view, group);

  const fallback = startsOpen(view, !notesOnly(group));

  return html`<gw-expansion
    class="work"
    data-work=${group.key}
    heading=${label}
    description=${editedLine(group)}
    ?open=${view.open(key, fallback)}
    .draw=${steps(group, view)}
    @toggle=${onToggle(view, key, fallback)}
  >
    ${lead} ${failed}
  </gw-expansion>`;
};

/** The same row before the message is there to open, so it lands without moving. */
export const sendingRow = () =>
  html`<gw-expansion class="step" heading=${sentHeading} inert>
    ${glyph(phInfo)}
  </gw-expansion>`;

/** What a command expanded to, shut behind one row under what was typed. */
export const sentRow = (id: string, text: string, view: WorkView) => {
  const key = `sent:${id}`;

  return html`<gw-expansion
    class="step"
    data-sent
    heading=${sentHeading}
    ?open=${view.open(key, false)}
    .draw=${(target: HTMLElement) =>
      render(
        html`<upkeep-code-block
          label="Text"
          .content=${text}
        ></upkeep-code-block>`,
        target,
      )}
    @toggle=${onToggle(view, key, false)}
  >
    ${glyph(phInfo)}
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

  .work::part(heading) {
    overflow: hidden;
    contain: inline-size;
    color: var(--gw-color-text-secondary, GrayText);
    font-weight: var(--gw-font-weight-regular, 400);
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .work::part(description) {
    overflow: hidden;
    contain: inline-size;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .step::part(heading) {
    overflow: hidden;
    contain: inline-size;
    color: var(--gw-color-text-secondary, GrayText);
    font-weight: var(--gw-font-weight-regular, 400);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* The folder wraps out of sight, and is clipped there, when less than its
     least width is left after the name, so a sliver of it never shows */
  .label {
    display: flex;
    flex: 100 1 auto;
    flex-wrap: wrap;
    gap: 0 var(--gw-space-2, 0.5rem);
    align-content: flex-start;
    align-items: baseline;
    min-width: 0;
    height: 1.5rem;
    overflow: hidden;
    font-size: var(--gw-font-size-s, 0.875rem);
    line-height: 1.5rem;
  }

  .lead {
    flex: 0 1 auto;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    color: var(--gw-color-text-primary, CanvasText);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .step[data-state="failed"] .lead {
    color: var(--gw-color-danger, GrayText);
  }

  /* The folder takes what the name leaves and is cut from its start, so the
     end of the path, which says most, is what stays */
  .place {
    flex: 1 1 5rem;
    min-width: 0;
    overflow: hidden;
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-xs, 0.75rem);
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
  }

  .edited {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-1, 0.25rem);
    margin: 0 0 var(--gw-space-2, 0.5rem);
    padding: var(--gw-space-1, 0.25rem) var(--gw-space-3, 0.75rem);
    list-style: none;
  }

  .edited li {
    display: flex;
    gap: var(--gw-space-2, 0.5rem);
    align-items: baseline;
    min-width: 0;
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  .edited .place {
    flex: 1 1 0;
  }

  .step[data-state="failed"]::part(heading),
  .work[data-state="failed"]::part(heading) {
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

  .step[data-state="failed"] .glyph,
  .work[data-state="failed"] .glyph {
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
    gap: var(--gw-space-3, 0.75rem);
    min-height: 2rem;
    padding-inline: calc(var(--gw-space-4, 1rem) + var(--gw-border-width, 1px));
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  .static .label {
    flex: 1 1 0;
  }

  .static .heading {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .unread {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2, 0.5rem);
    margin: 0;
    color: var(--gw-color-text-secondary, GrayText);
  }

  .sections {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-2, 0.5rem);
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
    container-type: inline-size;
  }

  /* Short of room the time a call took goes, so the name of what it did stays */
  @container (max-width: 26rem) {
    .done ~ .when,
    gw-chip ~ .when {
      display: none;
    }
  }
`;
