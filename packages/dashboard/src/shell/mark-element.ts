/**
 * `gw-mark` beside a name, for where no Groundwork list takes a `mark`. Apart
 * from `marks.ts`, so what only reads marks needs no page.
 */
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import "@timmo001/groundwork-ui/define/gw-mark.ts";
import { html } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";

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
