/**
 * `upkeep-catch-up`: Catch up, the part of the Home page under its tiles
 * (`embedded`), what changed since you last caught up that you didn't do,
 * laid out like a `dot report`. The newest write-up
 * sits at the top with the one before folded under it, then Needs doing now,
 * then each area, the current context's first, then Everything else and
 * Dependencies, folded. Caught up marks work, personal or both as of when
 * the page was put together, so anything that came in since stays; This
 * week and a picked day look further back without marking anything. Refresh
 * runs the catch-up job on this machine, and every item and section has the
 * button that starts an agent on it.
 */
import { Domain } from "@upkeep/api";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { GwDatePicker } from "@timmo001/groundwork-ui/gw-date-picker.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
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
  formatTime,
  shared,
  time,
  view,
  written,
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

  /**
   * The button that starts an agent on a section, one group or item in it,
   * or one of the write-up's actions.
   */
  #agent(
    section: string,
    key: string | null,
    size: "xs" | "small" = "xs",
    action?: string,
  ) {
    const { machines, first } = this.#machines();

    if (first === undefined) return nothing;

    const pending = `agent:${section}:${key ?? ""}:${action ?? ""}`;

    return machineButton({
      machines,
      first,
      size,
      icon: phRocketLaunch,
      busy: this.#pending.has(pending),
      label: (worker) =>
        machines.length > 1 ? `Agent on ${worker}` : "Start agent",
      launch: (worker) => {
        this.#pending.add(pending);
        registry.set(
          startCatchUpAgent,
          action === undefined
            ? { worker, section, key }
            : { worker, section, key, action },
        );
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

  #header(page: Domain.CatchUp) {
    const here = hereOf(this.#here.value);

    const contexts: ReadonlyArray<MenuItem> = [
      { value: "work", label: "Work only", icon: phBriefcase },
      { value: "personal", label: "Personal only", icon: phUser },
    ];

    return html`<gw-page-header
      heading="Catch up"
      level=${this.embedded ? "2" : nothing}
      description=${this.#description(page)}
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
      <gw-button
        slot="actions"
        appearance="outlined"
        variant="neutral"
        icon=${phArrowClockwise}
        ?loading=${page.writing}
        ?disabled=${page.writing}
        @click=${() => registry.set(refreshCatchUp, here)}
        >${page.writing ? "Writing it up" : "Refresh"}</gw-button
      >
      <gw-control-group slot="actions">
        <gw-button
          appearance="filled"
          variant="accent"
          icon=${phCheck}
          @click=${() =>
            registry.set(caughtUp, { contexts: "both", at: page.at })}
          >Caught up</gw-button
        >
        <gw-menu-button
          appearance="filled"
          variant="accent"
          icon=${phCaretDown}
          labels="hide"
          label="Caught up on one"
          heading="Mark caught up"
          .items=${contexts}
          @select=${(event: Event) => {
            const value = chosen(event);

            if (value === "work" || value === "personal")
              registry.set(caughtUp, { contexts: value, at: page.at });
          }}
        ></gw-menu-button>
      </gw-control-group>
    </gw-page-header>`;
  }

  /** The newest write-up, with the one before folded under it. */
  #writes(page: Domain.CatchUp) {
    const [newest, before] = page.writes;

    if (newest === undefined)
      return page.writing
        ? html`<gw-alert tone="info" heading="Writing it up"
            >The catch-up is being written; it shows here when it's
            done.</gw-alert
          >`
        : nothing;

    // What came in after it was written, which it couldn't cover
    const since = page.sections
      .flatMap((section) => section.groups)
      .filter((group) => group.lastAt > newest.to).length;

    return html`
      <gw-alert tone="info" heading=${newest.headline}>
        ${this.#paragraph(newest, "now")}
        <div class="meta">
          Written ${time(newest.at)} by
          ${newest.model}${
            since === 0 ? "" : `, ${plural(since, "change")} since then`
          }
        </div>
      </gw-alert>
      ${this.#actions(newest)}
      ${
        before === undefined
          ? nothing
          : html`<gw-expansion
              heading="The write-up before"
              description=${`${before.headline} (${formatTime(before.at)})`}
              storage-key="upkeep.catch-up.before"
              .draw=${drawn(() =>
                written(
                  [
                    before.headline,
                    ...before.paragraphs.map((each) => each.text),
                  ].join("\n\n"),
                ),
              )}
            ></gw-expansion>`
      }
    `;
  }

  /** What the newest write-up recommends doing, each with an agent button. */
  #actions(write: Domain.CatchUpWrite) {
    if (write.actions.length === 0) return nothing;

    return html`<gw-section
      heading="What to do"
      count=${write.actions.length}
      storage-key=${sectionKey("actions")}
    >
      <div class="groups">
        ${write.actions.map(
          (action) =>
            html`<gw-card level="3">
              <span slot="heading">${action.title}</span>
              <span slot="actions"
                >${this.#agent("actions", null, "xs", action.id)}</span
              >
              <p class="paragraph">${action.why}</p>
              <gw-row gap="s" wrap>
                ${(action.repos.length === 0
                  ? [action.repo]
                  : action.repos
                ).map((repo) => html`<gw-chip size="small">${repo}</gw-chip>`)}
              </gw-row>
            </gw-card>`,
        )}
      </div>
    </gw-section>`;
  }

  /** A write-up's paragraph for a section, if it has one. */
  #paragraph(write: Domain.CatchUpWrite | undefined, section: string) {
    const text = write?.paragraphs.find(
      (each) => each.section === section,
    )?.text;

    return text === undefined
      ? nothing
      : html`<p class="paragraph">${text}</p>`;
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

  #section(page: Domain.CatchUp, section: Domain.CatchUpSection) {
    const [newest] = page.writes;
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
        ${this.#paragraph(newest, section.id)}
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

    return html`<gw-stack gap="l">
      ${this.#header(page)}
      ${
        page.unsorted
          ? html`<gw-alert tone="neutral"
              >Nothing is sorted into areas until the catch-up job first runs.
              Refresh runs it now.</gw-alert
            >`
          : nothing
      }
      ${this.#writes(page)}
      ${
        nothingNew
          ? html`${empty(phCheckCircle, "All caught up.")}
              <p class="meta">
                What still needs you is on
                <a href=${attentionHref}>Attention</a>.
              </p>`
          : html`${this.#now(page)}
            ${page.sections.map((section) => this.#section(page, section))}`
      }
    </gw-stack>`;
  }

  override render() {
    return view(this.#page.value, (page) => this.#render(page));
  }
}

customElements.define("upkeep-catch-up", UpkeepCatchUp);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-catch-up": UpkeepCatchUp;
  }
}
