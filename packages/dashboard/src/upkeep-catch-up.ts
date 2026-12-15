/**
 * `upkeep-catch-up`: Catch up, the part of the Home page under its tiles
 * (`embedded`), what people changed since you last caught up that you
 * didn't do, laid out like a `dot report`: Needs doing now, then each area,
 * the current context's first, then Everything else and Dependencies,
 * folded. On Home it hides once you're caught up. Caught up marks work,
 * personal or both as of when the page was put together, so anything that
 * came in since stays; This week and a picked day look further back without
 * marking anything. Refresh reads the page again at once while the server
 * reads new activity and sorts it in the background, and every item and
 * section has the button that starts an agent on it.
 */
import { Domain } from "@upkeep/api";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { GwDatePicker } from "@timmo001/groundwork-ui/gw-date-picker.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import {
  phArrowClockwise,
  phBriefcase,
  phCaretDown,
  phCheck,
  phCheckCircle,
  phRocketLaunch,
  phUser,
} from "./icons.ts";
import {
  firstMachine,
  hereOf,
  machineButton,
  machinesFor,
} from "./machines.ts";
import {
  chosen,
  drawn,
  empty,
  externalLink,
  shared,
  time,
  view,
} from "./ui.ts";
import {
  agents,
  attentionHref,
  catchUp,
  caughtUp,
  here,
  refreshCatchUp,
  runHref,
  startCatchUpAgent,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-date-picker.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

/** Where the page starts from: each context's mark, this week, or a day picked. */
type Range = "marks" | "week" | "day";

const ranges: ReadonlyArray<{ readonly value: Range; readonly label: string }> =
  [
    { value: "marks", label: "Since caught up" },
    { value: "week", label: "This week" },
    { value: "day", label: "Pick a day" },
  ];

const isRange = (value: string): value is Range =>
  ranges.some((range) => range.value === value);

/** Midnight on this week's Monday, here. */
const startOfWeek = () => {
  const day = new Date();
  const back = (day.getDay() + 6) % 7;

  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - back);

  return day.getTime();
};

/** Today as the date picker takes it, `YYYY-MM-DD`. */
const today = () => {
  const day = new Date();

  return `${day.getFullYear()}-${`${day.getMonth() + 1}`.padStart(2, "0")}-${`${day.getDate()}`.padStart(2, "0")}`;
};

const dayDate = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
});

/** Each Needs doing now kind as a badge. */
const nowKinds: Record<
  Domain.CatchUpNowKind,
  { readonly label: string; readonly tone: string }
> = {
  "ci-red": { label: "Main CI red", tone: "danger" },
  revert: { label: "Revert", tone: "warning" },
  "job-failed": { label: "Job failed", tone: "danger" },
  "review-requested": { label: "Review requested", tone: "accent" },
  "review-received": { label: "Reviewed", tone: "info" },
};

const states: Record<
  Domain.TimelineSubject["state"],
  { readonly label: string; readonly tone: string }
> = {
  open: { label: "Open", tone: "info" },
  closed: { label: "Closed", tone: "neutral" },
  merged: { label: "Merged", tone: "success" },
};

const sectionKey = (id: string) => `upkeep.catch-up.section.${id}`;

export class UpkeepCatchUp extends LitElement {
  static override properties = {
    embedded: { type: Boolean },
  };

  /** Shown as a part of the Home page, its header a level below Home's. */
  declare embedded: boolean;

  constructor() {
    super();
    this.embedded = false;
  }

  static override styles = [
    shared,
    css`
      .paragraph {
        margin: 0;
        line-height: 1.5;
      }

      .meta {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .detail {
        margin: var(--gw-space-2) 0 0;
        overflow-wrap: anywhere;
      }

      .groups {
        display: grid;
        gap: var(--gw-space-2);
      }

      gw-button a {
        color: inherit;
        text-decoration: none;
      }
    `,
  ];

  #range: Range = "marks";

  #day = "";

  /** The `from` the page reads from, as its atom's key. */
  #from() {
    if (this.#range === "week") return `${startOfWeek()}`;

    if (this.#range === "day" && this.#day !== "")
      return `${new Date(`${this.#day}T00:00`).getTime()}`;

    return "";
  }

  readonly #page = new AtomController(this, () => catchUp(this.#from()));

  readonly #agents = new AtomController(this, () => agents);

  readonly #here = new AtomController(this, () => here);

  /** What was pressed and is on its way, so it shows at once. */
  readonly #pending = new Set<string>();

  /** The machines an agent can start on, and the first to offer. */
  #machines() {
    const result = this.#agents.value;

    const machines = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "launch")
      : [];

    return {
      machines,
      first: firstMachine(machines, hereOf(this.#here.value)),
    };
  }

  /** The button that starts an agent on a section, or one group or item in it. */
  #agent(section: string, key: string | null) {
    const { machines, first } = this.#machines();

    if (first === undefined) return nothing;

    const pending = `agent:${section}:${key ?? ""}`;

    return machineButton({
      machines,
      first,
      size: "xs",
      icon: phRocketLaunch,
      busy: this.#pending.has(pending),
      label: (worker) =>
        machines.length > 1 ? `Agent on ${worker}` : "Start agent",
      launch: (worker) => {
        this.#pending.add(pending);
        registry.set(startCatchUpAgent, { worker, section, key });
        this.requestUpdate();
        setTimeout(() => {
          this.#pending.delete(pending);
          this.requestUpdate();
        }, 4000);
      },
    });
  }

  /** The page header's line: when each context was last caught up. */
  #description(page: Domain.CatchUp) {
    if (this.#range !== "marks")
      return `Everything since ${dayDate.format(Math.min(page.from.work, page.from.personal))}, nothing marked`;

    const mark = (at: number | null) =>
      at === null ? "a week back, never marked" : dayDate.format(at);

    return `Since you caught up on work ${mark(page.marks.work)}, personal ${mark(page.marks.personal)}`;
  }

  /**
   * The header, its range and Refresh live before the page loads; its
   * description and Caught up wait for it.
   */
  #header(page: Domain.CatchUp | undefined) {
    const contexts: ReadonlyArray<MenuItem> = [
      { value: "work", label: "Work only", icon: phBriefcase },
      { value: "personal", label: "Personal only", icon: phUser },
    ];

    return html`<gw-page-header
      heading="Catch up"
      level=${this.embedded ? "2" : nothing}
      description=${page === undefined ? "Since you last caught up" : this.#description(page)}
    >
      <gw-segmented
        slot="actions"
        size="small"
        label="From"
        value=${this.#range}
        .options=${ranges}
        @change=${(event: Event) => {
          const value =
            event.currentTarget instanceof GwSegmented
              ? event.currentTarget.value
              : "";

          if (isRange(value)) {
            this.#range = value;
            this.requestUpdate();
          }
        }}
      ></gw-segmented>
      ${
        this.#range === "day"
          ? html`<gw-date-picker
              slot="actions"
              label="From"
              max=${today()}
              .value=${this.#day}
              @change=${(event: Event) => {
                this.#day =
                  event.currentTarget instanceof GwDatePicker
                    ? event.currentTarget.value
                    : "";
                this.requestUpdate();
              }}
            ></gw-date-picker>`
          : nothing
      }
      ${
        page?.sorting === true
          ? html`<gw-chip slot="actions" size="small"
              >Sorting new changes</gw-chip
            >`
          : nothing
      }
      <gw-button
        slot="actions"
        appearance="outlined"
        variant="neutral"
        icon=${phArrowClockwise}
        @click=${() => registry.set(refreshCatchUp, undefined)}
        >Refresh</gw-button
      >
      <gw-control-group slot="actions">
        <gw-button
          appearance="filled"
          variant="accent"
          icon=${phCheck}
          ?disabled=${page === undefined}
          @click=${() => {
            if (page !== undefined)
              registry.set(caughtUp, { contexts: "both", at: page.at });
          }}
          >Caught up</gw-button
        >
        <gw-menu-button
          appearance="filled"
          variant="accent"
          icon=${phCaretDown}
          labels="hide"
          label="Caught up on one"
          heading="Mark caught up"
          ?disabled=${page === undefined}
          .items=${contexts}
          @select=${(event: Event) => {
            const value = chosen(event);

            if (
              page !== undefined &&
              (value === "work" || value === "personal")
            )
              registry.set(caughtUp, { contexts: value, at: page.at });
          }}
        ></gw-menu-button>
      </gw-control-group>
    </gw-page-header>`;
  }

  #now(page: Domain.CatchUp) {
    if (page.now.length === 0) return nothing;

    return html`<gw-section
      heading="Needs doing now"
      count=${page.now.length}
      storage-key=${sectionKey("now")}
    >
      <span slot="actions">${this.#agent("now", null)}</span>
      <div class="groups">
        ${page.now.map(
          (item) =>
            html`<gw-card level="3">
              <span slot="heading"
                >${
                  // A failure opens its run, which names every repository
                  item.run === null
                    ? externalLink(item.url, item.title)
                    : html`<a href=${runHref(item.run)}>${item.title}</a>`
                }</span
              >
              <span slot="actions"
                >${this.#agent("now", Domain.catchUpNowKey(item))}</span
              >
              <gw-row gap="s" wrap>
                <gw-badge size="small" tone=${nowKinds[item.kind].tone}
                  >${nowKinds[item.kind].label}</gw-badge
                >
                ${
                  item.stack
                    ? html`<gw-chip size="small" tone="warning"
                        >Blocks a stack</gw-chip
                      >`
                    : nothing
                }
                ${
                  item.run === null
                    ? html`<gw-chip size="small">${item.repo}</gw-chip>`
                    : nothing
                }
                <span class="meta">${time(item.at)}</span>
              </gw-row>
              ${
                item.detail === null
                  ? nothing
                  : html`<p class="meta detail">${item.detail}</p>`
              }
            </gw-card>`,
        )}
      </div>
    </gw-section>`;
  }

  /** One issue, pull request or lone item, as a card like `dot report`'s. */
  #group(section: Domain.CatchUpSection, group: Domain.CatchUpGroup) {
    const subject = group.subject;
    const title = subject?.title ?? group.items[0]?.title ?? group.key;
    const url = subject?.url ?? group.items[0]?.url ?? "";
    const heading = subject === null ? title : `#${subject.number} ${title}`;

    const actors = [
      ...new Set(
        group.items.flatMap((item) =>
          item.actor === null ? [] : [item.actor],
        ),
      ),
    ];

    const actions = [...new Set(group.items.map((item) => item.action))];

    return html`<gw-card level="3">
      <span slot="heading">${externalLink(url, heading)}</span>
      <span slot="actions">${this.#agent(section.id, group.key)}</span>
      <gw-row gap="s" wrap>
        ${
          subject === null
            ? nothing
            : html`<gw-badge size="small" tone=${states[subject.state].tone}
                >${states[subject.state].label}</gw-badge
              >`
        }
        ${
          group.unchecked
            ? html`<gw-chip size="small" tone="warning"
                >Not checked yet</gw-chip
              >`
            : nothing
        }
        <gw-chip size="small">${group.repo}</gw-chip>
        ${actions.length === 0 ? nothing : html`<gw-chip size="small">${actions.join(", ")}</gw-chip>`}
        ${actors.slice(0, 3).map((actor) => html`<gw-chip size="small">${actor}</gw-chip>`)}
        <span class="meta">${time(group.lastAt)}</span>
      </gw-row>
    </gw-card>`;
  }

  #section(section: Domain.CatchUpSection) {
    const folded = section.kind !== "area";

    const automation = section.automation.reduce(
      (total, each) => total + each.count,
      0,
    );

    return html`<gw-section
      heading=${section.title}
      count=${section.groups.length}
      ?collapsed=${folded}
      storage-key=${sectionKey(section.id)}
    >
      <span slot="actions">
        ${
          section.context === null
            ? nothing
            : html`<gw-chip
                size="small"
                icon=${section.context === "work" ? phBriefcase : phUser}
                >${section.context === "work" ? "Work" : "Personal"}</gw-chip
              >`
        }
        ${this.#agent(section.id, null)}
      </span>
      <div class="groups">
        ${section.groups.map((group) => this.#group(section, group))}
        ${
          section.dropped === 0
            ? nothing
            : html`<p class="meta">
                ${plural(section.dropped, "change")} left out as not about this
                area
              </p>`
        }
        ${
          section.automation.length === 0
            ? nothing
            : html`<gw-expansion
                heading="Upkeep"
                description=${`${plural(automation, "change")} Upkeep pushed`}
                storage-key=${`${sectionKey(section.id)}.upkeep`}
                .draw=${drawn(
                  () =>
                    html`<ul>
                      ${section.automation.map(
                        (each) =>
                          html`<li>
                            ${plural(each.count, "change")} in ${each.repo},
                            ${each.runs.map(
                              (run, index) =>
                                html`${index === 0 ? "" : ", "}<a
                                    href=${runHref(run)}
                                    >run ${index + 1}</a
                                  >`,
                            )}
                          </li>`,
                      )}
                    </ul>`,
                )}
              ></gw-expansion>`
        }
      </div>
    </gw-section>`;
  }

  #render(page: Domain.CatchUp) {
    const nothingNew = page.now.length === 0 && page.sections.length === 0;

    return html`${
      page.unsorted
        ? html`<gw-alert tone="neutral"
            >Nothing is sorted into areas until the catch-up job first runs.
            Refresh runs it now.</gw-alert
          >`
        : nothing
    }
    ${
      nothingNew
        ? html`${empty(phCheckCircle, "All caught up.")}
            <p class="meta">
              What still needs you is on
              <a href=${attentionHref}>Attention</a>.
            </p>`
        : html`${this.#now(page)}
          ${page.sections.map((section) => this.#section(section))}`
    }`;
  }

  override render() {
    const result = this.#page.value;

    // On Home, caught up leaves nothing to show; looking further back still does
    if (
      this.embedded &&
      this.#range === "marks" &&
      AsyncResult.isSuccess(result) &&
      result.value.now.length === 0 &&
      result.value.sections.length === 0 &&
      !result.value.unsorted
    )
      return nothing;

    return html`<gw-stack gap="l">
      ${this.#header(Option.getOrUndefined(AsyncResult.value(result)))}
      ${view(
        result,
        (page) => this.#render(page),
        // Its cards, as the changes and what needs doing show
        html`<div class="groups" aria-busy="true">
          ${Array.from(
            { length: 3 },
            () => html`<gw-card level="3" loading lines="1"></gw-card>`,
          )}
        </div>`,
      )}
    </gw-stack>`;
  }
}

customElements.define("upkeep-catch-up", UpkeepCatchUp);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-catch-up": UpkeepCatchUp;
  }
}
