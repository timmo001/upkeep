/**
 * What a sheet with a `gw-split-layout` needs beside it: when its list and
 * detail are pages, and the list's width as it was kept before.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { keep } from "@timmo001/groundwork-ui/kept.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { Option, Schema } from "effect";
import {
  css,
  type nothing,
  type ReactiveControllerHost,
  type TemplateResult,
} from "lit";

/** When the layout shows one pane at a time: its default width, and the height rule it shares with popups. */
export const pagedQuery = `(width < 60rem), ${sheetQuery({ below: 0 })}`;

/** A `gw-split-layout` that fills its sheet, with its detail inset. The inset is the pane's own, so what sticks in the detail keeps its place. */
export const splitLayoutStyles = css`
  gw-split-layout {
    flex: 1;
    min-height: 0;
  }

  gw-split-layout::part(detail) {
    overflow: hidden auto;
    padding-inline: var(--gw-space-4);
    padding-block-end: var(--gw-space-6);
  }

  gw-split-layout[paged]::part(detail) {
    padding-inline: var(--gw-space-3);
  }
`;

const decodeWidth = Schema.decodeUnknownOption(
  Schema.Finite.check(Schema.isGreaterThan(0)),
);

/** A width kept as a bare number of pixels is kept as the layout reads it. */
export const carryWidth = (key: string) => {
  const width = Option.getOrUndefined(decodeWidth(getStorage().get(key)));

  if (width !== undefined) keep(key, { list: { width } });
};

export type Drawn = TemplateResult | typeof nothing;

/**
 * What the detail shows while its page travels back to the list: the layout
 * takes its picture after the sheet has drawn, so the sheet draws what was
 * there until the layout's `toggle` says the list is up.
 */
export class Leaving {
  private shown: Drawn | undefined;
  private of: string | undefined;

  constructor(private readonly host: ReactiveControllerHost) {}

  /**
   * The detail to draw, where `gone` is a sheet with nothing picked and the
   * detail out of sight. A sheet with more than one layout says which one this
   * is `of`: what another showed is forgotten, as a new layout opening on its
   * list never says `toggle`.
   */
  draw(gone: boolean, detail: Drawn, of?: string) {
    if (of !== this.of) {
      this.of = of;
      this.shown = undefined;
    }

    if (gone) return this.shown ?? detail;

    this.shown = detail;

    return detail;
  }

  readonly onToggle = (
    event: CustomEvent<{ readonly page: "list" | "detail" }>,
  ) => {
    if (
      event.target !== event.currentTarget ||
      event.detail.page !== "list" ||
      this.shown === undefined
    )
      return;

    this.shown = undefined;
    this.host.requestUpdate();
  };
}
