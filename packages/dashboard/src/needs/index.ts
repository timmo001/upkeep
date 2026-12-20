/**
 * The right column, `<upkeep-needs>`: everything waiting on him and nothing
 * else. Every open permission prompt sits at the very top with its answers on
 * the row (`<upkeep-permissions>`); under them the other held items in groups,
 * Now, Reviews and decisions, GitHub asks you and Handovers. Each is the same
 * collapsed card the Decisions sheet draws (`<upkeep-held-card>`): what it is,
 * a title, a line of summary and its recommendation with Do it. Pressing one
 * opens it in place, one at a time, to its question and its Answer button.
 * Answering fades the row and the rest close the gap; the answer is told in a
 * toast. The keys are the sheet's (`Cards`): arrows or j and k move between
 * rows, Enter opens one, Esc closes it. The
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
import type { InboxPayload } from "@upkeep/api/held/Schema";
import type { HeldId } from "@upkeep/api/ids";
import type { LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { Effect, Fiber, Predicate, Stream } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type AnswerHost, HeldAnswers } from "../decisions/answers.ts";
import { type CardAnswer } from "../decisions/card.ts";
import "../decisions/card.ts";
import { Cards, type CardsHost, itemStyles } from "../decisions/cards.ts";
import { leave } from "../decisions/leave.ts";
import { followLink } from "../decisions/links.ts";
import { Roster } from "../decisions/roster.ts";
import {
  ageText,
  coordinatorOf,
  createdOf,
  type Entry,
  entriesOf,
  heldOf,
  type Link,
} from "../decisions/view.ts";
import { applyChange } from "../live/apply.ts";
import { Clock, follow, type Following, stop } from "../live/support.ts";
import "../permission/list.ts";
import { type Services, Sheet } from "../search/sheet.ts";
import { type OpenHeld, heldContext, needCount } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import { needsOf } from "./groups.ts";

const notSession = Predicate.not(Predicate.isTagged("Session"));

/** Rows are in groups: the held ones as `needsOf` groups them, then the handovers. */
interface Section {
  readonly id: string;
  readonly label: string;
  readonly entries: ReadonlyArray<Entry>;
}

export class Needs extends Sheet implements AnswerHost, CardsHost {
  static override readonly properties = {
    activity: { state: true },
    needing: { state: true },
  };

  static override readonly styles = [
    itemStyles,
    css`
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

      gw-card {
        margin-block-start: auto;
      }
    `,
  ];

  declare private activity: ReadonlyArray<LiveItem>;
  declare private needing: OpenHeld;

  private readonly roster = new Roster(this);
  private readonly answers = new HeldAnswers(this);
  private readonly cards = new Cards(this);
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
    const held = this.cards.row(id)?.matches(":focus-within") === true;

    await leave(
      this.cards.row(id),
      this.renderRoot.querySelector("[data-rows]"),
      async () => {
        await remove();
        await this.updateComplete;
      },
      this.renderRoot,
    );

    if (this.cards.open === id) this.cards.open = undefined;

    if (held && next !== undefined) this.cards.focus(next);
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

  order() {
    return this.sections().flatMap((section) =>
      section.entries.map((entry) => entry.id),
    );
  }

  /** Permission prompts are drawn apart, above the rows, so every row opens. */
  openable() {
    return true;
  }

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

  private row(entry: Entry) {
    const age = ageText(Date.now(), createdOf(entry));
    const name = this.roster.nameOf(coordinatorOf(entry));
    const item = heldOf(entry);
    const open = this.cards.open === entry.id;

    return html`<li
      class="item"
      data-key=${entry.id}
      data-held=${entry.id}
      ?data-urgent=${item?.urgent === true}
      ?data-open=${open}
      tabindex=${this.cards.tabbable() === entry.id ? 0 : -1}
      @focus=${() => {
        this.cards.focused = entry.id;
      }}
    >
      <upkeep-held-card
        .entry=${entry}
        .name=${name}
        .age=${age}
        .expanded=${open}
        .busy=${item !== undefined && this.answers.busy.has(item.id)}
        .draft=${(item && this.answers.drafts.get(item.id)) ?? ""}
        .sending=${item && this.answers.sending.get(item.id)}
        .sent=${item && this.answers.sent.get(item.id)}
        @toggle=${(event: Event) => {
          // A drawer's gw-sheet takes any toggle that reaches it for its own closing
          event.stopPropagation();
          this.cards.toggle(entry.id);
        }}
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
          : html`<ul
              data-rows
              aria-label="Needs you"
              @keydown=${(event: KeyboardEvent) => this.cards.key(event)}
            >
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
                      (entry) => this.row(entry),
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
