/**
 * A connected machine's meters for memory, swap and processor, as its popover
 * and its card in Settings draw them. They're colored by the state the server
 * gave it, never by a threshold of the page's own.
 */
import "@timmo001/groundwork-ui/define/gw-meter.ts";
import type { Load, LoadCause } from "@upkeep/api/machines/Schema";
import { css, html } from "lit";
import { percent } from "./view.ts";

export const meterStyles = css`
  .meters {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr));
    gap: var(--gw-space-3, 0.75rem);
    font-variant-numeric: tabular-nums;
  }
`;

const toneFor = ({ state, cause }: Load, meter: LoadCause) => {
  if (state === "stressed" && meter !== "processor") return "danger";

  return state === "full" && cause === meter ? "warning" : "accent";
};

export const meters = (load: Load) => {
  const { memory, swap, processor } = load.reading;

  return html`<div class="meters">
    <gw-meter
      label="Memory"
      data-meter="memory"
      tone=${toneFor(load, "memory")}
      .value=${percent(memory)}
    ></gw-meter>
    <gw-meter
      label="Swap"
      data-meter="swap"
      tone=${toneFor(load, "swap")}
      display=${swap.total === 0 ? "None" : `${percent(swap)}%`}
      .value=${percent(swap)}
    ></gw-meter>
    <gw-meter
      label="CPU"
      data-meter="processor"
      tone=${toneFor(load, "processor")}
      .value=${processor === undefined ? Number.NaN : Math.round(processor)}
    ></gw-meter>
  </div>`;
};
