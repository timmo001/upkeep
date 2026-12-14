/**
 * Bringing any worker's session or Herdr pane to the front with one button,
 * on the machine you're at by default with the other live machines in a menu,
 * plus asking a run's agent to write to your Inbox. Each says how it's going
 * through the page's `ActionTracker`, under the buttons.
 */
import { html, nothing } from "lit";
import type { ActionTracker, Words } from "./ActionTracker.ts";
import { phChatCircle, phTerminalWindow } from "./icons.ts";
import { firstMachine, machineButton } from "./machines.ts";
import { capitalise } from "./ui.ts";
import { askInbox, openSession } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";

/** An agent's OpenCode session, and the worker it ran on. */
export interface OpenSession {
  readonly worker: string;
  readonly session: string;
  readonly directory: string;
  readonly title: string;
}

/** What to bring to the front: a headless OpenCode session or a Herdr pane. */
export type FocusTarget =
  | {
      readonly session: string;
      readonly directory?: string;
      readonly title?: string;
      readonly machine?: string | null;
    }
  | {
      readonly pane: string;
      readonly machine?: string | null;
    };

export const focusWords = (worker: string): Words => ({
  sending: `Asking ${worker} to bring it to the front…`,
  waiting: `Waiting for ${worker} to pick it up…`,
  running: `${capitalise(worker)} is bringing it to the front in Herdr…`,
  done: `Brought to the front on ${worker}`,
  failed: `Couldn't bring it to the front on ${worker}`,
});

const askWords = (worker: string): Words => ({
  sending: "Asking the agent to write to your Inbox…",
  waiting: `Waiting for ${worker} to pick it up…`,
  running: `The agent on ${worker} is writing to your Inbox…`,
  done: "The agent has written to your Inbox",
  failed: "The agent couldn't write to your Inbox",
});

/**
 * One button that brings a worker (a Herdr pane or a headless session) to the
 * front on the machine you're at, with any other live machines in its menu.
 */
export const focusButton = (options: {
  readonly target: FocusTarget;
  readonly machines: ReadonlyArray<string>;
  readonly here: string | null;
  readonly origin?: string | null;
  readonly tracker: ActionTracker;
  readonly key: string;
  readonly size?: "xs" | "small";
}) => {
  const { target, tracker, key } = options;
  const size = options.size ?? "small";
  const origin = options.origin ?? target.machine ?? null;

  const machines =
    options.machines.length > 0
      ? options.machines
      : origin !== null && origin !== ""
        ? [origin]
        : [];

  const first = firstMachine(machines, options.here, origin);

  if (first === undefined) return nothing;

  return machineButton({
    machines,
    first,
    label: (worker) =>
      machines.length === 1 ? "Bring to front" : `Bring to front on ${worker}`,
    icon: phTerminalWindow,
    size,
    busy: tracker.busy(key, "focus"),
    launch: (worker) =>
      tracker.track(key, "focus", focusWords(worker), openSession, {
        ...target,
        worker,
      }),
  });
};

/**
 * The buttons for a run or skill change's session: one Bring to front button
 * (defaulting to the machine you're at, with other live machines in its menu),
 * and with `ask`, Ask me in the Inbox, which resumes it in the background
 * where it ran and dismisses that run once nothing waits on you.
 */
export const sessionActions = (options: {
  readonly open: OpenSession;
  readonly machines: ReadonlyArray<string>;
  readonly here: string | null;
  readonly ask?: string | null;
  readonly tracker: ActionTracker;
  readonly key: string;
  readonly size?: "xs" | "small";
}) => {
  const { open, tracker, key } = options;
  const size = options.size ?? "small";
  const ask = options.ask ?? null;

  return html`${focusButton({
    target: {
      session: open.session,
      directory: open.directory,
      title: open.title,
      machine: open.worker,
    },
    machines: options.machines,
    here: options.here,
    origin: open.worker,
    tracker,
    key,
    size,
  })}
  ${
    ask === null
      ? nothing
      : html`<gw-button
          size=${size}
          appearance="outlined"
          variant="neutral"
          icon=${phChatCircle}
          ?loading=${tracker.busy(key, "ask")}
          @click=${() =>
            tracker.track(key, "ask", askWords(open.worker), askInbox, {
              ...open,
              run: ask,
            })}
          >Ask me in the Inbox</gw-button
        >`
  }`;
};
