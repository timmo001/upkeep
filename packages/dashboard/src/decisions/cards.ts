/**
 * Which card of a list is open and which has the focus, and the keys that move
 * them, for everything that draws a list of `<upkeep-held-card>`: the Needs-you
 * column and the Decisions sheet. One card is open at a time. j, k and the
 * arrows move between cards; Enter opens one and puts the focus on its answer
 * (so a second Enter gives the selected choice, which starts on the
 * recommended one); Space opens or closes one; Esc closes a menu that's open
 * in the list, else the open card, one thing at a time.
 * Inside an open card the arrows and Space are the radio list's own.
 */
import { css } from "lit";
import type { ReactiveController, ReactiveControllerHost } from "lit";
import type { GwMenuButton } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { neighbour } from "./view.ts";

/** The frame of one card's row in a list: the raised surface, its focus ring, and the red and blue edges of an urgent and an open one. */
export const itemStyles = css`
  .item {
    background: var(--gw-color-surface-raised);
    border: 1px solid var(--gw-color-border-normal);
    border-radius: var(--gw-radius-panel);
  }

  .item:focus-visible {
    outline: var(--gw-focus-width, 2px) solid var(--gw-color-focus);
    outline-offset: var(--gw-focus-offset, 2px);
  }

  .item[data-urgent] {
    border-color: var(--gw-color-border-danger);
  }

  .item[data-open] {
    border-color: var(--gw-color-border-accent);
  }
`;

/** Fields and controls that own their keys: the list's own keys leave them alone. */
export const owns =
  "input, textarea, select, gw-input, gw-menu-button, gw-segmented, [role=menu], [contenteditable]";

/** Controls Space and Enter press. */
export const presses = "button, a[href], gw-button, summary, [role=button]";

/** The menu inside a list that is open, when Esc comes from beside it: it is the topmost thing, so Esc closes it and nothing under it. */
export const openMenu = (
  root: HTMLElement | DocumentFragment,
  path: ReadonlyArray<Element>,
) => {
  const end = root instanceof ShadowRoot ? path.indexOf(root.host) : -1;
  const inside = end < 0 ? path : path.slice(0, end);

  return inside.find(
    (target): target is GwMenuButton =>
      target.localName === "gw-menu-button" &&
      target.shadowRoot?.querySelector(":popover-open") != null,
  );
};

export interface CardsHost extends ReactiveControllerHost {
  readonly renderRoot: HTMLElement | DocumentFragment;
  readonly updateComplete: Promise<boolean>;
  /** The ids in the order they're drawn. */
  order(): ReadonlyArray<string>;
  /** Whether the card opens and closes; a permission prompt is always open. */
  openable(id: string): boolean;
}

export class Cards implements ReactiveController {
  private opened: string | undefined;
  private focusing: string | undefined;
  /** The ids as the last update drew them, for finding the card next to one that has gone. */
  private last: ReadonlyArray<string> = [];

  constructor(private readonly host: CardsHost) {
    host.addController(this);
  }

  hostConnected() {}

  /**
   * Before each draw: a card that is gone (answered somewhere else, or filtered
   * out) can't stay open, and its place as the focused card goes to the next one,
   * the focus too when it was in the card that left.
   */
  hostUpdate() {
    const order = this.host.order();

    const present = (id: string | undefined) =>
      id !== undefined && order.includes(id);

    if (!present(this.opened)) this.opened = undefined;

    if (this.focusing !== undefined && !present(this.focusing)) {
      const at = this.last.indexOf(this.focusing);
      const held = this.row(this.focusing)?.matches(":focus-within") === true;

      const next =
        at < 0
          ? undefined
          : [
              ...this.last.slice(at + 1),
              ...this.last.slice(0, at).toReversed(),
            ].find(present);

      this.focusing = next;

      if (held && next !== undefined)
        void this.host.updateComplete.then(() => this.focus(next));
    }

    this.last = order;
  }

  get open() {
    return this.opened;
  }

  set open(id: string | undefined) {
    this.opened = id;
    this.host.requestUpdate();
  }

  /** The card that has, or last had, the focus. */
  get focused() {
    return this.focusing;
  }

  set focused(id: string | undefined) {
    this.focusing = id;
    this.host.requestUpdate();
  }

  /** The card the Tab key lands on: the focused one, else the first. */
  tabbable() {
    const order = this.host.order();

    return this.focusing !== undefined && order.includes(this.focusing)
      ? this.focusing
      : order[0];
  }

  row(id: string) {
    return this.host.renderRoot.querySelector(`li[data-held="${id}"]`);
  }

  /** The card's own element, once it has drawn. */
  private cardOf(id: string) {
    return this.row(id)?.querySelector("upkeep-held-card") ?? undefined;
  }

  focus(id: string) {
    this.focused = id;
    void this.host.updateComplete.then(() => {
      const row = this.row(id);

      if (row instanceof HTMLElement) {
        row.focus();
        row.scrollIntoView({ block: "nearest" });
      }
    });
  }

  private reveal(id: string, answer: boolean) {
    void this.host.updateComplete.then(async () => {
      const card = this.cardOf(id);

      this.row(id)?.scrollIntoView({ block: "nearest" });

      if (!answer || card === undefined) return;

      await card.updateComplete;
      card.focusAnswer();
    });
  }

  /** Opens one card, closing the other, with the focus on its answer. */
  enter(id: string) {
    if (this.host.openable(id)) this.open = id;

    this.reveal(id, true);
  }

  toggle(id: string) {
    if (!this.host.openable(id)) return;

    const opening = this.opened !== id;

    this.open = opening ? id : undefined;

    if (opening) this.reveal(id, false);
  }

  /** Closes the open card, the focus going back to it. */
  close() {
    const id = this.opened;

    this.open = undefined;

    if (id !== undefined) this.focus(id);
  }

  /**
   * One key, as the list takes it: true when it was used. The search field and
   * anything else that owns keys is left alone, except for Esc.
   */
  key(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing)
      return false;

    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    const inside = (selector: string) =>
      path.some((target) => target.matches(selector));

    const item = path.find(
      (target) =>
        target instanceof HTMLElement && target.dataset["held"] !== undefined,
    );

    const id = item instanceof HTMLElement ? item.dataset["held"] : undefined;

    if (event.key === "Escape") {
      const menu = openMenu(this.host.renderRoot, path);

      if (menu !== undefined) {
        menu.close();
        event.stopPropagation();
        event.preventDefault();

        return true;
      }

      if (this.opened === undefined) return false;

      this.close();
      event.stopPropagation();
      event.preventDefault();

      return true;
    }

    if (inside(owns)) return false;

    const step = ["ArrowDown", "j"].includes(event.key)
      ? 1
      : ["ArrowUp", "k"].includes(event.key)
        ? -1
        : undefined;

    if (step !== undefined) {
      const next = neighbour(this.host.order(), id ?? this.focusing, step);

      if (next !== undefined) this.focus(next);

      event.preventDefault();

      return true;
    }

    if (id === undefined || inside(presses)) return false;

    if (event.key === " ") {
      this.toggle(id);
      event.preventDefault();

      return true;
    }

    if (event.key === "Enter") {
      this.enter(id);
      event.preventDefault();

      return true;
    }

    return false;
  }
}
