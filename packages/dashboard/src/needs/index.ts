/**
 * The right column, `<upkeep-needs>`: everything waiting on him and nothing
 * else. Every open permission prompt sits at the very top with its answers on
 * the row (`<upkeep-permissions>`); under them the other held items in groups,
 * Now, Reviews and decisions, GitHub asks you and Handovers. Each is a row
 * that says what it is (a title of up to two lines, and who it is for under
 * it); pressing one opens it in place, one at a time, to its whole card with
 * its real actions (`<upkeep-held-card>`, the card Decisions draws too).
 * Answering fades the row and the rest close the gap; the answer is told in a
 * toast. Arrows move between rows, Enter opens one, Esc closes it. The
 * heading's All button opens the full Decisions sheet, and the count is every
 * row listed, handovers included. An Activity card opens the Activity sheet.
 *
 * The held items come from the page's one feed (`heldContext`); the handovers
 * and the names are followed by `Roster`, and the counts on the Activity card
 * here, one row at a time.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import type { InboxPayload } from "@upkeep/api/held/Schema";
import type { HeldId } from "@upkeep/api/ids";
import type { LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { Effect, Fiber, Match, Predicate, Stream } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type AnswerHost, HeldAnswers } from "../decisions/answers.ts";
import { type CardAnswer } from "../decisions/card.ts";
import "../decisions/card.ts";
import { leave } from "../decisions/leave.ts";
import { followLink } from "../decisions/links.ts";
import { Roster } from "../decisions/roster.ts";
import {
  ageText,
  coordinatorOf,
  createdOf,
  detailOf,
  type Entry,
  entriesOf,
  heldOf,
  type Link,
  shortTitle,
  titleOfEntry,
} from "../decisions/view.ts";
import { applyChange } from "../live/apply.ts";
import { Clock, follow, type Following, stop } from "../live/support.ts";
import "../permission/list.ts";
import { type Services, Sheet } from "../search/sheet.ts";
import { type OpenHeld, heldContext, needCount } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import { needsOf } from "./groups.ts";

const notSession = Predicate.not(Predicate.isTagged("Session"));

/** How far an arrow key moves between rows. */
const stepOf = (key: string) =>
  Match.value(key).pipe(
    Match.when("ArrowDown", () => 1),
    Match.when("ArrowUp", () => -1),
    Match.orElse(() => undefined),
  );

/** Rows are in groups: the held ones as `needsOf` groups them, then the handovers. */
interface Section {
  readonly id: string;
  readonly label: string;
  readonly entries: ReadonlyArray<Entry>;
}

export class Needs extends Sheet implements AnswerHost {
  static override readonly properties = {
    activity: { state: true },
    needing: { state: true },
    openId: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
      box-sizing: border-box;
      min-height: 100%;
      padding: var(--gw-space-3, 0.75rem);
      color: var(--gw-color-text-primary);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    header {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
    }

    h2 {
      margin: 0;
      color: var(--gw-color-text-strong);
      font-size: var(--gw-font-size-l, 1.125rem);
    }

    header gw-button {
      margin-inline-start: auto;
    }

    .quiet {
      margin: 0;
      color: var(--gw-color-text-secondary);
    }

    ul {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .heading {
      margin-block: var(--gw-space-2, 0.5rem) 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-strong, 600);
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }

    .heading:first-child {
      margin-block-start: 0;
    }

    gw-expansion {
      --gw-expansion-summary-height: 2.5rem;
    }

    gw-expansion[data-urgent] {
      --gw-expansion-border-color: var(--gw-color-border-danger);
    }

    /* A title says what it is in up to two lines, and the line under it who it's for */
    gw-expansion::part(heading) {
      display: -webkit-box;
      overflow: hidden;
      overflow-wrap: anywhere;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }

    gw-expansion::part(description) {
      display: -webkit-box;
      overflow: hidden;
      overflow-wrap: anywhere;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }

    gw-card {
      margin-block-start: auto;
    }
  `;

  declare private activity: ReadonlyArray<LiveItem>;
  declare private needing: OpenHeld;
  declare private openId: string | undefined;

  private readonly roster = new Roster(this);
  private readonly answers = new HeldAnswers(this);
  private following: Following | undefined;

  constructor() {
    super();
    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
    new Clock(this);
    this.activity = [];
    this.needing = { items: [], connection: "unpaired" };
    this.openId = undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    this.following = undefined;
  }

  protected override opened(remote: Remote) {
    stop(this.following);

    this.roster.start(remote);
    this.following = follow(remote, this.watch(), () => undefined);
  }

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  async depart(id: HeldId, remove: () => void | Promise<void>) {
    const order = this.order();
    const at = order.indexOf(id);
    const next = order[at + 1] ?? order[at - 1];
    const was = this.openId === id;

    await leave(
      this.renderRoot.querySelector(`li[data-held="${id}"]`),
      this.renderRoot.querySelector("[data-rows]"),
      async () => {
        await remove();
        await this.updateComplete;
      },
      this.renderRoot,
    );

    if (was) {
      this.openId = undefined;

      if (next !== undefined) this.focusSummary(next);
    }
  }

  /** The live runs and checks the Activity card counts, then each change to them. */
  private watch() {
    return Effect.gen({ self: this }, function* () {
      const live = yield* Live.Service;

      const following = yield* Effect.forkScoped(
        live.changes({}).pipe(
          Stream.runForEach((change) =>
            Effect.sync(() => {
              this.activity = applyChange(this.activity, change).filter(
                notSession,
              );
            }),
          ),
        ),
        { startImmediately: true },
      );

      this.activity = (yield* live.snapshot({})).filter(notSession);

      yield* Fiber.join(following);
    });
  }

  private sections(): ReadonlyArray<Section> {
    const needs = needsOf(this.answers.shown(this.needing.items));

    const held = needs.groups.map((group): Section => ({
      id: group.id,
      label: group.label,
      entries: entriesOf(group.items, []),
    }));

    return this.roster.handovers.length === 0
      ? held
      : [
          ...held,
          {
            id: "handovers",
            label: "Handovers",
            entries: entriesOf([], this.roster.handovers),
          },
        ];
  }

  private permissions() {
    return needsOf(this.answers.shown(this.needing.items)).permissions;
  }

  private order() {
    return this.sections().flatMap((section) =>
      section.entries.map((entry) => entry.id),
    );
  }

  private summaryOf(id: string) {
    const row = this.renderRoot.querySelector(
      `li[data-held="${id}"] gw-expansion`,
    );

    return row?.shadowRoot?.querySelector("summary") ?? undefined;
  }

  private focusSummary(id: string) {
    void this.updateComplete.then(() => this.summaryOf(id)?.focus());
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    const row = path.find(
      (target) =>
        target instanceof HTMLElement && target.dataset["held"] !== undefined,
    );

    if (event.key === "Escape" && this.openId !== undefined) {
      const closing = this.openId;

      this.openId = undefined;
      this.focusSummary(closing);
      event.stopPropagation();
      event.preventDefault();

      return;
    }

    // Arrows move between rows from a row's own heading, never from inside a field or menu
    const onSummary = path.some((target) => target.localName === "summary");

    if (!onSummary || !(row instanceof HTMLElement)) return;

    const step = stepOf(event.key);

    if (step === undefined) return;

    const order = this.order();
    const next = order[order.indexOf(row.dataset["held"] ?? "") + step];

    if (next !== undefined) this.summaryOf(next)?.focus();

    event.preventDefault();
  };

  private summary() {
    const runs = this.activity.filter(Predicate.isTagged("Run")).length;
    const checks = this.activity.filter(Predicate.isTagged("Check")).length;

    const parts = [
      runs === 0 ? undefined : `${runs} ${runs === 1 ? "run" : "runs"}`,
      checks === 0
        ? undefined
        : `${checks} ${checks === 1 ? "check" : "checks"} running`,
    ].filter((part) => part !== undefined);

    return parts.length === 0 ? "Nothing running." : parts.join(" · ");
  }

  private row(entry: Entry, all: ReadonlyArray<Entry>) {
    const age = ageText(Date.now(), createdOf(entry));
    const name = this.roster.nameOf(coordinatorOf(entry));
    const item = heldOf(entry);

    return html`<li data-key=${entry.id} data-held=${entry.id}>
      <gw-expansion
        heading=${shortTitle(titleOfEntry(entry))}
        description=${detailOf(entry, all, this.roster.nameOf, age)}
        ?open=${this.openId === entry.id}
        ?data-urgent=${item?.urgent === true}
        @toggle=${(event: Event) => {
          // gw-expansion's toggle bubbles out of the row, and a drawer's gw-sheet takes any toggle for its own closing
          event.stopPropagation();

          const open =
            event.currentTarget instanceof GwExpansion &&
            event.currentTarget.open;

          if (open) this.openId = entry.id;
          else if (this.openId === entry.id) this.openId = undefined;
        }}
      >
        <upkeep-held-card
          bare
          .entry=${entry}
          .name=${name}
          .age=${age}
          .expanded=${true}
          .busy=${item !== undefined && this.answers.busy.has(item.id)}
          .draft=${(item && this.answers.drafts.get(item.id)) ?? ""}
          .sending=${item && this.answers.sending.get(item.id)}
          .sent=${item && this.answers.sent.get(item.id)}
          @answer=${(event: CustomEvent<CardAnswer>) => {
            if (item !== undefined) this.answers.answer(item, event.detail);
          }}
          @draft=${(event: CustomEvent<string>) => {
            if (item !== undefined) this.answers.draft(item.id, event.detail);
          }}
          @preview=${() => {
            if (item !== undefined) this.answers.preview(item);
          }}
          @send=${(event: CustomEvent<InboxPayload>) => {
            if (item !== undefined) this.answers.send(item, event.detail);
          }}
          @cancel-send=${() => {
            if (item !== undefined) this.answers.cancelSending(item.id);
          }}
          @open-link=${(event: CustomEvent<Link>) =>
            followLink(
              event.detail,
              item?.coordinator,
              this.open.value,
              this.selected.value,
            )}
          @open-chat=${() => this.selected.value?.select(coordinatorOf(entry))}
        ></upkeep-held-card>
      </gw-expansion>
    </li>`;
  }

  override render() {
    const sections = this.sections();
    const permissions = this.permissions();
    const all = sections.flatMap((section) => section.entries);
    const count = permissions.length + all.length;
    const total = needCount(this.needing.items, this.roster.handovers.length);
    const inDrawer = this.open.value?.drawers.includes("right") === true;

    return html`<header>
        ${inDrawer ? nothing : html`<h2>Needs you</h2>`}
        <gw-badge
          data-count=${total}
          size="xs"
          tone=${total === 0 ? "neutral" : "warning"}
          >${total}</gw-badge
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-open-decisions
          @click=${() => this.open.value?.open("decisions")}
          >All</gw-button
        >
      </header>
      ${permissions.length === 0 ? nothing : html`<upkeep-permissions></upkeep-permissions>`}
      ${
        count === 0
          ? html`<p class="quiet" data-empty>Nothing needs you.</p>`
          : html`<ul data-rows aria-label="Needs you" @keydown=${this.onKey}>
              ${repeat(
                sections,
                (section) => section.id,
                (section) =>
                  html`<li
                      class="heading"
                      data-key=${`heading:${section.id}`}
                      role="presentation"
                    >
                      ${section.label} · ${section.entries.length}
                    </li>
                    ${repeat(
                      section.entries,
                      (entry) => entry.id,
                      (entry) => this.row(entry, all),
                    )}`,
              )}
            </ul>`
      }
      <gw-card heading="Activity" description=${this.summary()} data-activity>
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-open-activity
          @click=${() => this.open.value?.open("activity")}
          >Open activity</gw-button
        >
      </gw-card>`;
  }

  override updated() {
    this.dataset["count"] = String(
      this.permissions().length +
        this.sections().reduce(
          (sum, section) => sum + section.entries.length,
          0,
        ),
    );
  }
}

customElements.define("upkeep-needs", Needs);
