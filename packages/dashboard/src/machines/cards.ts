/**
 * `<upkeep-machine-cards>`: Settings, Machines, a card for each machine side
 * by side where there's room: its load, what Upkeep has on it, what it takes
 * and its System Bridge. It reads the page's feed of machines, so the cards
 * move as they report; renaming is the Settings sheet's to do.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import { awayDoing } from "@upkeep/api/machines/away";
import type { Machine } from "@upkeep/api/machines/Schema";
import { wentElsewhereText } from "@upkeep/api/sessions/placed";
import { DateTime } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Clock, since } from "../live/support.ts";
import { webLink } from "../needs/view.ts";
import { restartText } from "../settings/restart.ts";
import { movingContext } from "../shell/moves.ts";
import { namesOf } from "../sessions/moves.ts";
import { meters, meterStyles } from "./meters.ts";
import {
  answerTime,
  drawnLoad,
  gigabytes,
  inUseNow,
  nameOf,
  ordered,
  reason,
  stateWord,
  toneOf,
  usageWords,
  waitingShare,
  workWords,
} from "./view.ts";

const takes = ({ takesRuns, takesSessions }: Machine["placement"]) => {
  if (takesRuns && takesSessions) return "Runs and sessions";

  if (takesRuns) return "Runs";

  return takesSessions ? "Sessions" : "Nothing";
};

const lastSeen = (machine: Machine, now: number) => {
  const doing = awayDoing(machine);

  const ago = since(
    DateTime.toEpochMillis(machine.awaySince ?? machine.lastSeen),
    now,
  );

  const seen = ago === "now" ? "last seen just now" : `last seen ${ago} ago`;

  return doing === undefined
    ? `${seen[0]?.toUpperCase()}${seen.slice(1)}`
    : `${doing[0]?.toUpperCase()}${doing.slice(1)} · ${seen}`;
};

const facts = (machine: Machine) => {
  const reading = drawnLoad(machine)?.reading;
  const { lanes, agents } = machine.placement;

  return [
    ...(reading === undefined
      ? []
      : [
          { label: "Memory", value: usageWords(reading.memory) },
          {
            label: "Load",
            value: `${reading.loadAverage.toFixed(1)} / ${reading.threads} threads`,
          },
        ]),
    ...(reading?.processorWaiting === undefined
      ? []
      : [
          {
            label: "Processor",
            value: `Programs wait for it ${waitingShare(reading.processorWaiting)}`,
          },
        ]),
    ...(reading?.opencodeAnswerMs === undefined
      ? []
      : [
          {
            label: "OpenCode",
            value: `Answers in ${answerTime(reading.opencodeAnswerMs)}`,
          },
        ]),
    ...(machine.connected && workWords(machine) !== ""
      ? [{ label: "Upkeep", value: workWords(machine) }]
      : []),
    ...(reading?.disk === undefined
      ? []
      : [{ label: "Disk", value: `${gigabytes(reading.disk.free)} GB free` }]),
    ...(reading?.pluggedIn === undefined
      ? []
      : [
          {
            label: "Power",
            value: reading.pluggedIn ? "Plugged in" : "On battery",
          },
        ]),
    {
      label: "Takes",
      value: `${takes(machine.placement)} · ${lanes} ${lanes === 1 ? "lane" : "lanes"}${agents === undefined ? "" : ` · up to ${agents} ${agents === 1 ? "agent" : "agents"}`}`,
    },
    {
      label: "Version",
      value: [machine.version, machine.capabilities.runners.join(" and ")]
        .filter(Boolean)
        .join(" · "),
    },
  ];
};

export class MachineCards extends LitElement {
  static override readonly properties = {
    rename: { attribute: false },
    limits: { attribute: false },
  };

  static override readonly styles = [
    meterStyles,
    css`
      :host {
        display: block;
      }

      ul {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(18rem, 100%), 1fr));
        gap: var(--gw-space-3, 0.75rem);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      li {
        display: grid;
        min-width: 0;
        overflow-wrap: anywhere;
      }

      li[data-standing="stressed"] gw-card {
        --gw-card-border-color: var(--gw-color-border-danger);
      }

      .body {
        display: grid;
        gap: var(--gw-space-3, 0.75rem);
        font-variant-numeric: tabular-nums;
      }

      .state {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2, 0.5rem);
      }

      p {
        margin: 0;
      }

      [data-standing="stressed"] [data-reason] {
        color: var(--gw-color-danger);
      }

      [data-last-seen] {
        color: var(--gw-color-text-secondary);
      }
    `,
  ];

  declare rename: (machine: Machine) => void;
  declare limits: (machine: Machine) => void;

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  constructor() {
    super();
    this.rename = () => undefined;
    this.limits = () => undefined;
    new Clock(this);
  }

  /** How many starts that asked for it went to another machine lately. */
  private wentElsewhere(machine: Machine, now: number) {
    const { machines = [], wished = [] } = this.moving.value ?? {};

    const to = wished.flatMap((session) =>
      session.wished?.machine === machine.id &&
      session.machine !== machine.id &&
      now - DateTime.toEpochMillis(session.startedAt) < 60 * 60 * 1000
        ? [session.machine]
        : [],
    );

    const names = namesOf(machines);

    return wentElsewhereText(to, (id) => names.get(id) ?? id);
  }

  private card(machine: Machine) {
    const now = Date.now();
    const load = drawnLoad(machine);
    const why = reason(machine, now);
    const elsewhere = this.wentElsewhere(machine, now);

    const bridge = machine.connected
      ? webLink(machine.systemBridge)
      : undefined;

    return html`<li data-machine=${machine.id} data-standing=${load?.state}>
      <gw-card
        level="3"
        heading=${nameOf(machine)}
        data-machine-name=${nameOf(machine)}
      >
        ${
          bridge === undefined
            ? nothing
            : html`<gw-button
                slot="actions"
                size="small"
                appearance="outlined"
                variant="neutral"
              >
                <a href=${bridge} target="_blank" rel="noopener"
                  >System Bridge ↗</a
                >
              </gw-button>`
        }
        <div class="body">
          <div class="state">
            <gw-dot tone=${toneOf(machine)}></gw-dot>
            <gw-chip size="small" tone=${toneOf(machine)} data-state
              >${stateWord(machine)}</gw-chip
            >
            ${
              inUseNow(machine)
                ? html`<gw-chip size="small" tone="neutral" data-in-use
                    >In use</gw-chip
                  >`
                : nothing
            }
            ${
              machine.name === undefined
                ? nothing
                : html`<span data-machine-id>${machine.id}</span>`
            }
            ${
              machine.restart === undefined
                ? nothing
                : html`<gw-chip size="small" tone="warning" data-restart
                    >${restartText(machine.restart, machine.version, machine.connected)}</gw-chip
                  >`
            }
          </div>
          ${why === undefined ? nothing : html`<p data-reason>${why}</p>`}
          ${
            elsewhere === undefined
              ? nothing
              : html`<p data-elsewhere>${elsewhere}</p>`
          }
          ${load === undefined ? nothing : meters(load)}
          ${
            machine.connected
              ? nothing
              : html`<p data-last-seen>${lastSeen(machine, now)}</p>`
          }
          <gw-facts .items=${facts(machine)}></gw-facts>
        </div>
        <gw-button
          slot="footer"
          size="xs"
          appearance="outlined"
          variant="neutral"
          data-rename-machine
          @click=${() => this.rename(machine)}
          >Rename</gw-button
        >
        <gw-button
          slot="footer"
          size="xs"
          appearance="outlined"
          variant="neutral"
          data-machine-limits
          @click=${() => this.limits(machine)}
          >Limits</gw-button
        >
      </gw-card>
    </li>`;
  }

  override render() {
    return html`<ul data-machines>
      ${repeat(
        ordered(this.moving.value?.machines ?? []),
        (machine) => machine.id,
        (machine) => this.card(machine),
      )}
    </ul>`;
  }
}

customElements.define("upkeep-machine-cards", MachineCards);
