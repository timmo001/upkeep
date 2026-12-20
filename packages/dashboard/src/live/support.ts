/**
 * The plumbing the right column's areas share, so each one subscribes the
 * same way: following a stream over the shell's remote, one-slot memoising of
 * derived values, a coarse clock for "4m ago" text, and the panel styles of
 * the Groundwork tokens. Nothing here holds state of its own; an area makes
 * its memos and fibres per element.
 */
import { unauthorized } from "@upkeep/api/remote";
import {
  type Cause,
  Effect,
  Fiber,
  type ManagedRuntime,
  Option,
  Schedule,
  type Scope,
} from "effect";
import { css, type ReactiveController, type ReactiveControllerHost } from "lit";
import { itemStyles } from "../decisions/cards.ts";
import type { Remote } from "../shell/remote.ts";

export type Services = ManagedRuntime.ManagedRuntime.Services<Remote>;

export type Following = Fiber.Fiber<void>;

/**
 * Runs `body` on the remote and runs it again when it ends (a stream the
 * server closed) or fails (a dropped link), so the view reconnects and loads
 * again. A refused token stays refused until the page pairs again. `failed`
 * hears each failure's cause. Each run has a scope of its own, so what `body`
 * forks with `Effect.forkScoped` is interrupted before the next run starts.
 */
export const follow = (
  remote: Remote,
  body: Effect.Effect<void, unknown, Services | Scope.Scope>,
  failed: (cause: Cause.Cause<unknown>) => void,
): Following =>
  remote.runFork(
    Effect.scoped(body).pipe(
      Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
      Effect.sandbox,
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    ),
  );

/** Stops a followed stream, if there is one. */
export const stop = (following: Following | undefined) => {
  if (following !== undefined) void Effect.runFork(Fiber.interrupt(following));
};

/**
 * Remembers the last answer of `compute`, and gives it again while every
 * argument is the same value, so a render that changed something else
 * recomputes nothing. Make one per element, never at module level.
 */
export const memoised = <Args extends ReadonlyArray<unknown>, Result>(
  compute: (...args: Args) => Result,
) => {
  let last: { readonly args: Args; readonly result: Result } | undefined;

  return (...args: Args): Result => {
    if (
      last !== undefined &&
      last.args.length === args.length &&
      last.args.every((arg, index) => Object.is(arg, args[index]))
    )
      return last.result;

    const result = compute(...args);

    last = { args, result };

    return result;
  };
};

/** How long ago `at` was, in the largest unit that fits: `now`, `4m`, `2h`, `3d`. */
export const since = (at: number, now: number) => {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));

  if (seconds < 45) return "now";

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60) return `${Math.max(1, minutes)}m`;

  const hours = Math.floor(minutes / 60);

  if (hours < 48) return `${hours}h`;

  return `${Math.floor(hours / 24)}d`;
};

/**
 * A minute's clock for the times an element shows as "4m", so they move on
 * without the element asking the server for anything: it redraws the host
 * once a minute while it's on the page.
 */
export class Clock implements ReactiveController {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly host: ReactiveControllerHost & HTMLElement) {
    host.addController(this);
  }

  hostConnected() {
    this.timer = setInterval(() => this.host.requestUpdate(), 60_000);
  }

  hostDisconnected() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * The look of a panel on the Groundwork tokens: a block whose list scrolls
 * inside it, never the page. Its height is its host's to give. A row is an
 * `.item`, the same raised, outlined card Decisions and Needs you draw, with
 * a gap between rows.
 */
export const panel = [
  itemStyles,
  css`
    :host {
      display: flex;
      flex-direction: column;
      box-sizing: border-box;
      gap: var(--gw-space-2, 0.5rem);
      min-height: 0;
      padding: var(--gw-space-3, 0.75rem);
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--gw-space-2, 0.5rem);
    }

    h2,
    h3 {
      margin: 0;
      color: var(--gw-color-text-strong, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
    }

    ul {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    li,
    .item {
      display: grid;
      gap: var(--gw-space-1, 0.25rem);
      overflow-wrap: anywhere;
    }

    .item {
      padding: var(--gw-space-3, 0.75rem);
    }

    .line {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
    }

    .quiet {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .grow {
      flex: 1 1 auto;
      min-width: 0;
    }

    /* The age at the end of a row's first line */
    .line > .age {
      margin-inline-start: auto;
    }

    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
  `,
];
