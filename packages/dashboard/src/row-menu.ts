/**
 * What the lists' row menus share: an entry with what choosing it does, the ⋮
 * that opens a row's menu and when it shows, and the open menu's entries held
 * from when it opened, so a redraw under it can't change what they act on.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import { GwContextMenu } from "@timmo001/groundwork-ui/gw-context-menu.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { Option, Schema } from "effect";
import { css, html } from "lit";
import { phDotsThreeVertical } from "./icons.ts";

export type RowAction = MenuItem & { readonly run: () => void };

const Chosen = Schema.Struct({ value: Schema.String });

/** The value an item or action of a Groundwork menu was chosen with. */
export const chosen = (event: Event) =>
  event instanceof CustomEvent
    ? Option.getOrUndefined(
        Option.map(
          Schema.decodeUnknownOption(Chosen)(event.detail),
          (found) => found.value,
        ),
      )
    : undefined;

/** The ⋮ of a row, which opens the menu a right-click on the row does. */
export const moreButton = html`<gw-button
  size="xs"
  appearance="plain"
  variant="neutral"
  labels="hide"
  icon=${phDotsThreeVertical}
  label="More actions"
  title="More actions"
  aria-haspopup="menu"
  data-action="more"
  data-menu-trigger
  >More actions</gw-button
>`;

/** The ⋮ of an `.item` or `.card` shows on hover, focus, the picked row and while its menu is open, and always where a finger may be used. */
export const moreStyles = css`
  @media (hover: hover) and (not (any-pointer: coarse)) {
    :is(.item, .card):not(
        :hover,
        :focus-within,
        [aria-current="true"],
        [data-menu-open]
      )
      > [data-menu-trigger] {
      opacity: 0;
    }
  }

  /* The scrim takes the hover while a row's menu is open */
  :is(.item, .card, .cell)[data-menu-open]:not([aria-current="true"]) {
    background: var(--gw-color-fill-neutral-hovered);
  }
`;

/** One list's row menu: `open` fills it from the row, `select` runs the entry chosen. */
export class RowMenu {
  private actions: ReadonlyArray<RowAction> = [];
  private shown: GwContextMenu | undefined;
  private readonly of;

  constructor(
    of: (row: Element) =>
      | {
          readonly name: string;
          readonly actions: ReadonlyArray<RowAction>;
        }
      | undefined,
  ) {
    this.of = of;
  }

  readonly open = (event: CustomEvent<{ target: Element }>) => {
    const menu = event.currentTarget;

    if (
      !(menu instanceof GwContextMenu) ||
      !this.fill(menu, event.detail.target)
    )
      event.preventDefault();
  };

  /** Fills the open menu again, when what its entries were made from has changed under it. */
  readonly refill = () => {
    const menu = this.shown;

    if (menu?.open === true && menu.target !== undefined)
      this.fill(menu, menu.target);
  };

  private fill(menu: GwContextMenu, row: Element) {
    const found = this.of(row);

    if (found === undefined) return false;

    this.shown = menu;
    this.actions = found.actions;
    menu.label = `Actions for ${found.name}`;
    menu.items = found.actions;

    return true;
  }

  readonly select = (event: Event) => {
    const value = chosen(event);

    this.actions.find((action) => action.value === value)?.run();
  };
}
