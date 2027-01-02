/**
 * `gw-mark` beside a name, for where no Groundwork list takes a `mark`. Apart
 * from `marks.ts`, so what only reads marks needs no page.
 */
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import "@timmo001/groundwork-ui/define/gw-mark.ts";
import { html } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";

// Inline, so it holds in any shadow root the name is drawn in, a table's too
const together =
  "display: inline-flex; align-items: center; gap: var(--gw-space-1, 0.25rem); max-width: 100%; vertical-align: middle";

/** A name with its small mark kept beside it, for a dense row. */
export const withMark = (mark: MarkData, name: string) =>
  html`<span style=${together}
    >${markElement(mark, { size: "small" })}<span>${name}</span></span
  >`;

/** Screen readers skip it unless the data has a `label`. */
export const markElement = (
  mark: MarkData,
  options: {
    readonly size?: "small" | "large";
    readonly slot?: string;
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
  ></gw-mark>`;
