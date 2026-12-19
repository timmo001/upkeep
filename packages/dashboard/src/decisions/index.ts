/**
 * The Decisions sheet, `<upkeep-decisions>`: everything waiting on him, in
 * one list, in the server's `HeldOrder`. It loads the open items once with
 * `held.list`, then applies `held.changes` one item at a time (a new item is
 * placed, an answered, superseded or withdrawn one leaves), so a change
 * redraws one row and refetches nothing. Each item shows its summary and
 * recommendation, and answers through `held.answer` as the dashboard: the
 * first answer stands, so a second shows the one that already did. A
 * permission offers its three allows, "Allow for" with its three scopes, and
 * Deny set apart. Send to Inbox shows the message made without an agent, and
 * sends only when he presses Send. The personal/work split follows work time
 * when the setting says so; All is always there.
 */
import { heldOrder } from "@upkeep/api/held/order";
import type {
  Answer,
  Held,
  InboxPayload,
  PermissionScope,
} from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { CoordinatorId, HeldId } from "@upkeep/api/ids";
import * as Inbox from "@upkeep/api/inbox/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { unauthorized } from "@upkeep/api/remote";
import * as Runs from "@upkeep/api/runs/Service";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Schedule,
  Stream,
} from "effect";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { patched } from "../search/patched.ts";
import type { Remote } from "../shell/remote.ts";
import { Sheet, sheetStyles, valueOf } from "../search/sheet.ts";
import { css } from "lit";
import {
  ageText,
  applyHeld,
  type Filter,
  kindLabel,
  permissionGroups,
  scopes,
  type Split,
  splitOf,
  visible,
  type WorkTime,
} from "./view.ts";

/** What just happened to an answer he gave, or one that already stood. */
interface Outcome {
  readonly id: HeldId;
  readonly title: string;
  readonly text: string;
  readonly from: Answer["from"];
  readonly choice: string | undefined;
  readonly standing: boolean;
}

/** The Send to Inbox panel of one item. */
type Sending =
  | { readonly step: "loading" }
  | { readonly step: "ready"; readonly payload: InboxPayload }
  | { readonly step: "sending"; readonly payload: InboxPayload }
  | { readonly step: "failed"; readonly message: string };

const sources: Readonly<Record<Answer["from"], string>> = {
  dashboard: "the dashboard",
  inbox: "the Inbox",
  session: "a session",
  cli: "the CLI",
};

const splitLabels: ReadonlyArray<{
  readonly id: Split;
  readonly label: string;
}> = [
  { id: "personal", label: "Personal" },
  { id: "work", label: "Work" },
  { id: "all", label: "All" },
];

/** A wait that can't spin: at least a minute, and never more than a timer can hold. */
const untilChange = (changesAtMs: number, nowMs: number) =>
  Duration.millis(Math.min(Math.max(changesAtMs - nowMs, 60_000), 2 ** 31 - 1));

export class Decisions extends Sheet {
  static override readonly properties = {
    items: { state: true },
    loaded: { state: true },
    problem: { state: true },
    workTime: { state: true },
    pick: { state: true },
    onlySelected: { state: true },
    names: { state: true },
    outcomes: { state: true },
    sending: { state: true },
    scoping: { state: true },
    drafts: { state: true },
    busy: { state: true },
    errors: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      .item {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      .item[data-urgent] {
        border-color: var(--gw-color-border-danger);
      }

      .item[data-target] {
        outline: 2px solid var(--gw-color-border-accent);
      }

      .item h4 {
        margin: 0;
        font-size: var(--gw-font-size-m);
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .list {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }

      .answers {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
      }

      .deny {
        margin-inline-start: auto;
        padding-inline-start: var(--gw-space-4);
        border-inline-start: 1px solid var(--gw-color-border-normal);
      }

      .preview {
        display: grid;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3);
        background: var(--gw-color-surface-low);
        border-radius: var(--gw-radius-control);
      }

      .preview pre {
        margin: 0;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-xs);
        max-height: 14rem;
        overflow: auto;
      }
    `,
  ];

  declare private items: ReadonlyArray<Held>;
  declare private loaded: boolean;
  declare private problem: string | undefined;
  declare private workTime: WorkTime;
  declare private pick: Split | undefined;
  declare private onlySelected: boolean;
  declare private names: ReadonlyMap<CoordinatorId, string>;
  declare private outcomes: ReadonlyArray<Outcome>;
  declare private sending: ReadonlyMap<HeldId, Sending>;
  declare private scoping: ReadonlySet<HeldId>;
  declare private drafts: ReadonlyMap<HeldId, string>;
  declare private busy: ReadonlySet<HeldId>;
  declare private errors: ReadonlyMap<HeldId, string>;

  /** The last list shown, so the same inputs reuse it. */
  private memo:
    | {
        readonly items: ReadonlyArray<Held>;
        readonly filter: Filter;
        readonly workTime: WorkTime;
        readonly shown: ReadonlyArray<Held>;
      }
    | undefined;

  private scrolled: HeldId | undefined;

  constructor() {
    super();
    this.items = [];
    this.loaded = false;
    this.problem = undefined;
    this.workTime = { follows: false, working: false };
    this.pick = undefined;
    this.onlySelected = false;
    this.names = new Map();
    this.outcomes = [];
    this.sending = new Map();
    this.scoping = new Set();
    this.drafts = new Map();
    this.busy = new Set();
    this.errors = new Map();
  }

  protected override opened(remote: Remote) {
    this.calls.run(remote, this.follow());
    this.calls.run(remote, this.watchWorkTime());
    this.calls.run(remote, this.loadNames());
  }

  /** The open items, then every change to them; a dropped stream reconnects and loads again. */
  private follow() {
    const take = (item: Held) => {
      this.items = applyHeld(this.items, item);
    };

    return Effect.gen({ self: this }, function* () {
      const held = yield* HeldService.Service;
      // Changes that land before the list does are applied over it
      const early: Array<Held> = [];
      let listed = false;

      const following = yield* held.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? take(item) : early.push(item))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const open = yield* held.list({ states: ["open"] });

      this.items = heldOrder(open.filter((item) => item.state === "open"));
      this.loaded = true;
      this.problem = undefined;

      for (const item of early) take(item);

      listed = true;

      yield* Fiber.join(following);
    }).pipe(
      Effect.scoped,
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          this.problem = Option.isSome(unauthorized(cause))
            ? "The server refused this page's token. Pair it again."
            : "The server isn't answering. Trying again.";
        }),
      ),
      Effect.sandbox,
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );
  }

  /** Whether it's work time, read now and again when it next changes. */
  private watchWorkTime() {
    return Effect.gen({ self: this }, function* () {
      const settings = yield* (yield* Infra.Service).settings();
      const runs = yield* Runs.Service;

      while (true) {
        const status = yield* runs.workTime();
        const now = yield* Clock.currentTimeMillis;

        this.workTime = {
          follows: settings.quietFollowsWorkTime,
          working: status.workTime && !status.away,
        };

        yield* Effect.sleep(
          untilChange(DateTime.toEpochMillis(status.changesAt), now),
        );
      }
    }).pipe(Effect.ignore);
  }

  private loadNames() {
    return Effect.flatMap(Coordinators.Service, (coordinators) =>
      coordinators.list(),
    ).pipe(
      Effect.tap((list) =>
        Effect.sync(() => {
          this.names = new Map(list.map((found) => [found.id, found.name]));
        }),
      ),
      Effect.ignore,
    );
  }

  private nameOf(id: CoordinatorId) {
    return this.names.get(id) ?? id;
  }

  private labelOf(item: Held, choice: string | undefined) {
    return item.choices.find((found) => found.id === choice)?.label ?? choice;
  }

  private note(outcome: Outcome) {
    this.outcomes = [
      outcome,
      ...this.outcomes.filter((each) => each.id !== outcome.id),
    ];
  }

  private flag(id: HeldId, on: boolean) {
    const next = new Set(this.busy);

    if (on) next.add(id);
    else next.delete(id);

    this.busy = next;
  }

  private fail(id: HeldId, message: string | undefined) {
    const next = new Map(this.errors);

    if (message === undefined) next.delete(id);
    else next.set(id, message);

    this.errors = next;
  }

  private answer(
    item: Held,
    given: {
      readonly choice?: string;
      readonly text?: string;
      readonly scope?: PermissionScope;
    },
  ) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(item.id)) return;

    this.flag(item.id, true);
    this.fail(item.id, undefined);

    const closed = (held: Held, outcome: Outcome) => {
      this.items = applyHeld(this.items, held);
      this.note(outcome);
    };

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({ held: item.id, from: "dashboard", ...given }),
      ).pipe(
        Effect.match({
          onSuccess: (answered) =>
            closed(answered, {
              id: item.id,
              title: item.title,
              from: "dashboard",
              choice: given.choice,
              standing: false,
              text: `Answered ${this.labelOf(item, given.choice) ?? given.text ?? ""}`,
            }),
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                AlreadyAnswered: (standing) =>
                  closed(
                    patched(item, {
                      state: "answered",
                      answer: standing.answer,
                    }),
                    {
                      id: item.id,
                      title: item.title,
                      from: standing.answer.from,
                      choice: standing.answer.choice,
                      standing: true,
                      text: `Already answered from ${sources[standing.answer.from]}: ${this.labelOf(item, standing.answer.choice) ?? standing.answer.text ?? "an answer"}`,
                    },
                  ),
                HeldClosed: (closedItem) =>
                  closed(patched(item, { state: closedItem.state }), {
                    id: item.id,
                    title: item.title,
                    from: "dashboard",
                    choice: undefined,
                    standing: true,
                    text: `No longer open (${closedItem.state})`,
                  }),
                HeldNotFound: () =>
                  closed(patched(item, { state: "withdrawn" as const }), {
                    id: item.id,
                    title: item.title,
                    from: "dashboard",
                    choice: undefined,
                    standing: true,
                    text: "The server no longer has this item",
                  }),
                InvalidAnswer: (invalid) => this.fail(item.id, invalid.message),
              }),
            ),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.fail(item.id, "The server didn't answer. Try again."),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.flag(item.id, false))),
      ),
    );
  }

  private setSending(id: HeldId, state: Sending | undefined) {
    const next = new Map(this.sending);

    if (state === undefined) next.delete(id);
    else next.set(id, state);

    this.sending = next;
  }

  /** Shows the message Send to Inbox would send, made by the server without an agent. */
  private preview(item: Held) {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.setSending(item.id, { step: "loading" });
    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.inboxPayload({ held: item.id }),
      ).pipe(
        Effect.match({
          onSuccess: (payload) =>
            this.setSending(item.id, { step: "ready", payload }),
          onFailure: () =>
            this.setSending(item.id, {
              step: "failed",
              message: "This item is gone.",
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.setSending(item.id, {
              step: "failed",
              message: "The server didn't answer.",
            }),
          ),
        ),
      ),
    );
  }

  /** Sends the previewed message, only now that he pressed Send. */
  private send(item: Held, payload: InboxPayload) {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.setSending(item.id, { step: "sending", payload });
    this.calls.run(
      remote,
      Effect.flatMap(Inbox.Service, (inbox) =>
        inbox.sendHeld({ held: item.id }),
      ).pipe(
        Effect.match({
          onSuccess: (sent) => {
            this.setSending(item.id, undefined);

            const current = this.items.find((each) => each.id === item.id);

            if (current !== undefined)
              this.items = applyHeld(this.items, patched(current, { sent }));
          },
          onFailure: (error) =>
            this.setSending(item.id, {
              step: "failed",
              message: Predicate.isTagged(error, "InboxUnreachable")
                ? `The Inbox isn't reachable: ${error.message}`
                : "This item is gone.",
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.setSending(item.id, {
              step: "failed",
              message: "The server didn't answer.",
            }),
          ),
        ),
      ),
    );
  }

  private toggleScoping(id: HeldId) {
    const next = new Set(this.scoping);

    if (!next.delete(id)) next.add(id);

    this.scoping = next;
  }

  private draft(id: HeldId, text: string) {
    this.drafts = new Map(this.drafts).set(id, text);
  }

  private shown(filter: Filter) {
    const last = this.memo;

    if (
      last !== undefined &&
      last.items === this.items &&
      last.workTime === this.workTime &&
      last.filter.split === filter.split &&
      last.filter.coordinator === filter.coordinator
    )
      return last.shown;

    const shown = visible(this.items, filter, this.workTime);

    this.memo = { items: this.items, filter, workTime: this.workTime, shown };

    return shown;
  }

  private choiceButton(item: Held, choice: Held["choices"][number]) {
    const recommended = item.recommendation === choice.id;

    return html`<gw-button
      size="small"
      appearance=${recommended ? "accent" : "filled"}
      variant=${recommended ? "brand" : "neutral"}
      data-answer=${choice.id}
      ?disabled=${this.busy.has(item.id)}
      @click=${() => this.answer(item, { choice: choice.id })}
      >${choice.label}${
        choice.detail === undefined || choice.detail === ""
          ? nothing
          : html` <span class="muted">${choice.detail}</span>`
      }</gw-button
    >`;
  }

  private answers(item: Held) {
    if (item.choices.length === 0) {
      const text = this.drafts.get(item.id) ?? "";

      return html`<div class="row">
        <gw-input
          class="grow"
          label="Your answer"
          multiline
          rows="2"
          data-text-for=${item.id}
          .value=${text}
          @input=${(event: Event) => this.draft(item.id, valueOf(event))}
        ></gw-input>
        <gw-button
          size="small"
          data-answer-text
          ?disabled=${this.busy.has(item.id) || text.trim() === ""}
          @click=${() => this.answer(item, { text })}
          >Answer</gw-button
        >
      </div>`;
    }

    if (item.kind === "permission") {
      const groups = permissionGroups(item.choices);
      const scoping = this.scoping.has(item.id);

      return html`<div class="answers">
          ${groups.allow.map((choice) =>
            choice.id === "allow-for"
              ? html`<gw-button
                  size="small"
                  appearance="filled"
                  variant="neutral"
                  toggle
                  ?pressed=${scoping}
                  data-answer="allow-for"
                  @click=${() => this.toggleScoping(item.id)}
                  >${choice.label}</gw-button
                >`
              : this.choiceButton(item, choice),
          )}
          ${groups.other.map((choice) => this.choiceButton(item, choice))}
          ${groups.deny.map(
            (choice) =>
              html`<gw-button
                class="deny"
                size="small"
                appearance="outlined"
                variant="danger"
                data-answer=${choice.id}
                ?disabled=${this.busy.has(item.id)}
                @click=${() => this.answer(item, { choice: choice.id })}
                >${choice.label}</gw-button
              >`,
          )}
        </div>
        ${
          scoping
            ? html`<div class="row" data-scopes>
                <span class="muted">Allow for</span>
                ${scopes.map(
                  (scope) =>
                    html`<gw-button
                      size="small"
                      appearance="outlined"
                      data-scope=${scope.id}
                      ?disabled=${this.busy.has(item.id)}
                      @click=${() =>
                        this.answer(item, {
                          choice: "allow-for",
                          scope: scope.id,
                        })}
                      >${scope.label}</gw-button
                    >`,
                )}
              </div>`
            : nothing
        }`;
    }

    return html`<div class="answers">
      ${item.choices.map((choice) => this.choiceButton(item, choice))}
    </div>`;
  }

  private inbox(item: Held) {
    if (item.sent !== undefined)
      return html`<gw-chip tone="success" data-thread=${item.sent.thread}
        >In the Inbox: ${item.sent.thread}</gw-chip
      >`;

    const sending = this.sending.get(item.id);

    if (sending === undefined)
      return html`<gw-button
        size="small"
        appearance="plain"
        variant="neutral"
        data-send-preview
        @click=${() => this.preview(item)}
        >Send to Inbox</gw-button
      >`;

    if (sending.step === "loading")
      return html`<p class="muted" aria-busy="true">Making the message</p>`;

    if (sending.step === "failed")
      return html`<div class="error" data-send-failed>
        ${sending.message}
        <gw-button
          size="small"
          appearance="plain"
          data-send-cancel
          @click=${() => this.setSending(item.id, undefined)}
          >Close</gw-button
        >
      </div>`;

    const { payload } = sending;

    return html`<div class="preview" data-send-panel>
      <strong>${payload.subject}</strong>
      <pre>${payload.body}</pre>
      <div class="row">
        <gw-button
          size="small"
          data-send-confirm
          ?loading=${sending.step === "sending"}
          @click=${() => this.send(item, payload)}
          >Send</gw-button
        >
        <gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          data-send-cancel
          ?disabled=${sending.step === "sending"}
          @click=${() => this.setSending(item.id, undefined)}
          >Cancel</gw-button
        >
      </div>
    </div>`;
  }

  private row(item: Held, target: HeldId | undefined, nowMs: number) {
    const recommendation = item.recommendation;

    const recommended =
      recommendation === undefined
        ? undefined
        : (this.labelOf(item, recommendation) ?? recommendation);

    const error = this.errors.get(item.id);

    return html`<li
      class="item"
      data-held=${item.id}
      data-kind=${item.kind}
      data-area=${item.area}
      ?data-urgent=${item.urgent}
      ?data-target=${item.id === target}
    >
      <div class="row">
        <gw-chip size="small" tone="accent">${kindLabel[item.kind]}</gw-chip>
        <gw-chip size="small">${this.nameOf(item.coordinator)}</gw-chip>
        <gw-chip size="small">${item.area}</gw-chip>
        ${
          item.urgent
            ? html`<gw-chip size="small" tone="danger">Urgent</gw-chip>`
            : nothing
        }
        <span class="muted"
          >${ageText(nowMs, DateTime.toEpochMillis(item.createdAt))}</span
        >
      </div>
      <h4>${item.title}</h4>
      ${
        item.summary === ""
          ? nothing
          : html`<p data-summary>${item.summary}</p>`
      }
      ${
        recommended === undefined
          ? nothing
          : html`<p data-recommendation>
              <span class="muted">Recommended:</span> ${recommended}
            </p>`
      }
      ${this.answers(item)}
      ${
        error === undefined
          ? nothing
          : html`<p class="error" data-error>${error}</p>`
      }
      ${this.inbox(item)}
    </li>`;
  }

  protected override updated() {
    const target = this.open.value?.target;

    const wanted =
      target?.area === "decisions" ? target.params.held : undefined;

    if (wanted === undefined || this.scrolled === wanted) return;

    const row = this.renderRoot.querySelector(`[data-held="${wanted}"]`);

    if (row instanceof HTMLElement) {
      this.scrolled = wanted;
      row.scrollIntoView({ block: "nearest" });
    }
  }

  override render() {
    const selected = this.selected.value?.coordinator;

    const filter: Filter = {
      split: this.pick,
      coordinator: this.onlySelected ? selected : undefined,
    };

    const split = splitOf(filter, this.workTime);
    const items = this.shown(filter);
    const target = this.open.value?.target;
    const asked = target?.area === "decisions" ? target.params.held : undefined;
    const nowMs = Date.now();

    return html`<div class="stack">
      <div class="row" data-bar>
        ${splitLabels.map(
          (option) =>
            html`<gw-button
              size="small"
              appearance="filled"
              variant="neutral"
              toggle
              ?pressed=${split === option.id}
              data-split=${option.id}
              @click=${() => {
                this.pick = option.id;
              }}
              >${option.label}</gw-button
            >`,
        )}
        ${
          selected === undefined
            ? nothing
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                toggle
                ?pressed=${this.onlySelected}
                data-only-selected
                @click=${() => {
                  this.onlySelected = !this.onlySelected;
                }}
                >Only ${this.nameOf(selected)}</gw-button
              >`
        }
        <gw-chip size="small" data-count>${items.length}</gw-chip>
      </div>
      ${
        this.problem === undefined
          ? nothing
          : html`<p class="warn" data-problem>${this.problem}</p>`
      }
      ${
        this.outcomes.length === 0
          ? nothing
          : html`<ul class="list" data-outcomes>
              ${this.outcomes.map(
                (outcome) =>
                  html`<li
                    class="note"
                    data-outcome
                    data-held=${outcome.id}
                    data-from=${outcome.from}
                    data-choice=${outcome.choice ?? ""}
                    ?data-standing=${outcome.standing}
                  >
                    <strong>${outcome.title}</strong>: ${outcome.text}
                  </li>`,
              )}
            </ul>`
      }
      ${
        items.length === 0 && this.loaded
          ? html`<gw-empty-state heading="Nothing waiting on you"
              >Nothing is held under this view.</gw-empty-state
            >`
          : html`<ul class="list" data-items aria-busy=${!this.loaded}>
              ${repeat(
                items,
                (item) => item.id,
                (item) => this.row(item, asked, nowMs),
              )}
            </ul>`
      }
    </div>`;
  }
}

if (customElements.get("upkeep-decisions") === undefined)
  customElements.define("upkeep-decisions", Decisions);
