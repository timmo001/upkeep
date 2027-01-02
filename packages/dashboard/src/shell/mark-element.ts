/**
 * `gw-mark` beside a name, for where no Groundwork list takes a `mark`. Apart
 * from `marks.ts`, so what only reads marks needs no page.
 */
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import "@timmo001/groundwork-ui/define/gw-mark.ts";
import { html } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";

// Inline styles, so they hold in any shadow root the name is drawn in, a table's
// too. Text, not a box, so it keeps the line's baseline and its own ellipsis.
const beside =
  "vertical-align: middle; margin-inline-end: var(--gw-space-1, 0.25rem)";

/** A name with its small mark kept beside it, for a dense row. */
export const withMark = (mark: MarkData, name: string) =>
  // The word joiner keeps a line from breaking between the two
  html`<span
    >${markElement(mark, { size: "small", style: beside })}&#8288;${name}</span
  >`;

/** Screen readers skip it unless the data has a `label`. */
export const markElement = (
  mark: MarkData,
  options: {
    readonly size?: "small" | "large";
    readonly slot?: string;
    readonly style?: string;
  } = {},
) =>
  html`<gw-mark
    name=${ifDefined(mark.name)}
    logo=${ifDefined(mark.logo)}
    logo-dark=${ifDefined(mark.logoDark)}
    icon=${ifDefined(mark.icon)}
    color=${ifDefined(mark.color)}
    color-dark=${ifDefined(mark.colorDark)}
    label=${ifDefined(mark.label)}
    size=${ifDefined(options.size)}
    slot=${ifDefined(options.slot)}
    style=${ifDefined(options.style)}
  ></gw-mark>`;
