/**
 * What the sheets C3 builds (Decisions, Work, Settings and Search) share: a
 * base element that reads the page's contexts and runs its calls and streams
 * on the shell's one runtime, cancelling them when the sheet leaves, and the
 * look every sheet is drawn in (Groundwork's tokens, spacious and touch
 * friendly). Shared state comes only from the shell's contexts.
 */
import { ContextConsumer } from "@lit/context";
import { type Effect, type Fiber, type ManagedRuntime } from "effect";
import { css, LitElement } from "lit";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";

/** What a call on the page's runtime can ask for: every service. */
export type Services = ManagedRuntime.ManagedRuntime.Services<Remote>;

/** The effects a sheet has running on the page's runtime, all stopped together. */
export class Calls {
  private readonly running = new Set<Fiber.Fiber<unknown, unknown>>();

  run<A, E>(remote: Remote, effect: Effect.Effect<A, E, Services>) {
    const fiber = remote.runFork(effect);

    this.running.add(fiber);
    fiber.addObserver(() => this.running.delete(fiber));

    return fiber;
  }

  stop() {
    for (const fiber of this.running) fiber.interruptUnsafe();

    this.running.clear();
  }
}

/** The text of a Groundwork field's `input` or `change` event. */
export const valueOf = (event: Event) => {
  const field = event.currentTarget;

  return field instanceof GwInput ||
    field instanceof GwSelect ||
    field instanceof GwSegmented
    ? field.value
    : "";
};

/** Whether a checkbox's `change` event left it checked. */
export const checkedOf = (event: Event) =>
  event.currentTarget instanceof GwCheckbox && event.currentTarget.checked;

/** A sheet's base: the contexts it reads, and its calls. `opened` runs with the remote when the sheet is given one. */
export abstract class Sheet extends LitElement {
  protected readonly calls = new Calls();

  protected readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: (remote) => {
      this.calls.stop();

      if (remote !== undefined) this.opened(remote);
    },
  });

  protected readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  protected readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
  });

  protected abstract opened(remote: Remote): void;

  /** The shell moves a column between its dock and its drawer; what it follows goes on. */
  connectedMoveCallback() {}

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.calls.stop();
  }
}

/** The look of every C3 sheet: a column of sections with room between, wrapping to the width it's given. */
export const sheetStyles = css`
  :host {
    display: block;
    box-sizing: border-box;
    padding: 0 var(--gw-space-4) var(--gw-space-6);
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-primary);
  }

  h3 {
    margin: 0;
    font-size: var(--gw-font-size-m);
    color: var(--gw-color-text-strong);
  }

  p {
    margin: 0;
    overflow-wrap: anywhere;
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  /* A grid track is at least as wide as its widest unbroken word, so a long
     path would push a card out of the sheet; the track gives way instead and
     the text wraps */
  .stack {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--gw-space-4);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2);
  }

  .grow {
    flex: 1 1 12rem;
    min-width: 0;
  }

  .card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--gw-space-3);
    padding: var(--gw-space-4);
    background: var(--gw-color-surface-raised);
    border: 1px solid var(--gw-color-border-normal);
    border-radius: var(--gw-radius-panel);
  }

  .muted {
    color: var(--gw-color-text-secondary);
  }

  .mono {
    font-family: var(--gw-font-mono);
    overflow-wrap: anywhere;
  }

  /* Decisions' alerts, until its own builder moves them onto gw-alert */
  .error {
    padding: var(--gw-space-3);
    color: var(--gw-color-text-strong);
    background: var(--gw-color-fill-danger-quiet);
    border: 1px solid var(--gw-color-border-danger);
    border-radius: var(--gw-radius-control);
  }

  .note {
    padding: var(--gw-space-3);
    color: var(--gw-color-text-strong);
    background: var(--gw-color-fill-info-quiet);
    border: 1px solid var(--gw-color-border-info);
    border-radius: var(--gw-radius-control);
  }

  .warn {
    padding: var(--gw-space-3);
    color: var(--gw-color-text-strong);
    background: var(--gw-color-fill-warning-quiet);
    border: 1px solid var(--gw-color-border-warning);
    border-radius: var(--gw-radius-control);
  }
`;

/** How long a setting a search jumped to stays marked. */
export const markedMs = 1600;

/** What a search jumped to, marked with `data-found` until it fades. */
export const foundStyles = css`
  [data-found] {
    border-radius: var(--gw-radius-control);
    animation: found 1600ms var(--gw-motion-easing);
  }

  @keyframes found {
    from {
      background: var(--gw-color-fill-accent-quiet);
      outline: var(--gw-focus-width) solid var(--gw-color-accent);
    }

    to {
      background: transparent;
      outline: var(--gw-focus-width) solid transparent;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    [data-found] {
      background: var(--gw-color-fill-accent-quiet);
      outline: var(--gw-focus-width) solid var(--gw-color-accent);
      animation: none;
    }
  }
`;
