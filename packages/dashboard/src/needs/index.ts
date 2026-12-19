/**
 * The right column, `<upkeep-needs>`: everything waiting on him and nothing
 * else. Every open permission prompt sits at the very top with its answers on
 * the row (`<upkeep-permission>`, answered with `held.answer`, as Decisions
 * does); under them the other held items in four groups, Now, Reviews and
 * decisions, GitHub asks you and Handovers, on a Groundwork nav list; and an
 * Activity card that opens the Activity sheet. Pressing a held item opens it
 * in Decisions, a handover opens its coordinator's chat.
 *
 * The held items come from the page's one feed (`heldContext`); the
 * handovers, the names the chips show and the counts on the Activity card are
 * followed here, one row at a time, and a dropped stream is followed again.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-nav-list.ts";
import type { NavItem } from "@timmo001/groundwork-ui/gw-nav-list.ts";
import {
  CoordinatorChange,
  type Message,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { Held } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import { HeldId, type CoordinatorId, MessageId } from "@upkeep/api/ids";
import type { LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { Effect, Fiber, Match, Predicate, Stream } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { applyChange } from "../live/apply.ts";
import { Clock, follow, type Following, stop } from "../live/support.ts";
import "../permission/index.ts";
import { type PermissionAnswer } from "../permission/index.ts";
import { Sheet } from "../search/sheet.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import { askerOf, needsOf } from "./groups.ts";

/** A handover a coordinator hasn't read: the rows under "Handovers". */
const isHandover = (message: Message) =>
  message.kind === "handover" && !message.read && message.state === "open";

const firstLine = (text: string) => text.split("\n")[0]?.trim() ?? "";

const notSession = Predicate.not(Predicate.isTagged("Session"));

export class Needs extends Sheet {
  static override readonly properties = {
    names: { state: true },
    handovers: { state: true },
    activity: { state: true },
    needing: { state: true },
    busy: { state: true },
    errors: { state: true },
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
      justify-content: space-between;
      gap: var(--gw-space-2, 0.5rem);
    }

    h2 {
      margin: 0;
      color: var(--gw-color-text-strong);
      font-size: var(--gw-font-size-l, 1.125rem);
    }

    .permissions {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .quiet {
      margin: 0;
      color: var(--gw-color-text-secondary);
    }

    gw-card {
      margin-block-start: auto;
    }
  `;

  declare private names: ReadonlyMap<CoordinatorId, string>;
  declare private handovers: ReadonlyArray<Message>;
  declare private activity: ReadonlyArray<LiveItem>;
  declare private needing: OpenHeld;
  declare private busy: ReadonlySet<HeldId>;
  declare private errors: ReadonlyMap<HeldId, string>;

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
    this.names = new Map();
    this.handovers = [];
    this.activity = [];
    this.needing = { items: [], connection: "unpaired" };
    this.busy = new Set();
    this.errors = new Map();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    this.following = undefined;
  }

  protected override opened(remote: Remote) {
    stop(this.following);

    this.following = follow(remote, this.watch(), () => undefined);
  }

  /** The names, the unread handovers and the live runs and checks, then each change to them. */
  private watch() {
    const changed = (change: CoordinatorChange) =>
      CoordinatorChange.match(change, {
        Coordinator: ({ coordinator }) => {
          this.names = new Map(this.names).set(
            coordinator.id,
            coordinator.name,
          );
        },
        Message: ({ message }) => {
          const at = this.handovers.findIndex((each) => each.id === message.id);

          if (!isHandover(message)) {
            if (at !== -1)
              this.handovers = this.handovers.filter((_, i) => i !== at);

            return;
          }

          this.handovers =
            at === -1
              ? [message, ...this.handovers]
              : this.handovers.with(at, message);
        },
      });

    return Effect.gen({ self: this }, function* () {
      const coordinators = yield* Coordinators.Service;
      const live = yield* Live.Service;

      const following = yield* Effect.forEach(
        [
          coordinators
            .changes()
            .pipe(
              Stream.runForEach((change) => Effect.sync(() => changed(change))),
            ),
          live.changes({}).pipe(
            Stream.runForEach((change) =>
              Effect.sync(() => {
                this.activity = applyChange(this.activity, change).filter(
                  notSession,
                );
              }),
            ),
          ),
        ],
        (stream) => Effect.forkScoped(stream, { startImmediately: true }),
      );

      const list = yield* coordinators.list();
      const active = list.filter((each) => each.state === "active");

      const unread = yield* Effect.forEach(
        active,
        (each) =>
          coordinators
            .messages({ coordinator: each.id, unreadOnly: true })
            .pipe(Effect.orElseSucceed((): ReadonlyArray<Message> => [])),
        { concurrency: "unbounded" },
      );

      const snapshot = yield* live.snapshot({});

      this.names = new Map(list.map((each) => [each.id, each.name]));
      this.handovers = unread.flat().filter(isHandover);
      this.activity = snapshot.filter(notSession);

      yield* Effect.raceAllFirst(following.map((fiber) => Fiber.join(fiber)));
    });
  }

  private nameOf(id: CoordinatorId) {
    return this.names.get(id) ?? id;
  }

  private answer(item: Held, answer: PermissionAnswer) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(item.id)) return;

    this.busy = new Set(this.busy).add(item.id);
    this.errors = new Map([...this.errors].filter(([id]) => id !== item.id));

    const settled = () => {
      const rest = new Set(this.busy);

      rest.delete(item.id);
      this.busy = rest;
    };

    const fail = (message: string) => {
      this.errors = new Map(this.errors).set(item.id, message);
    };

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({ held: item.id, from: "dashboard", ...answer }),
      ).pipe(
        Effect.match({
          onSuccess: () => undefined,
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                // The feed takes the item off the column once it hears the answer that stood
                AlreadyAnswered: () => fail("Already answered somewhere else."),
                HeldClosed: () => fail("No longer open."),
                HeldNotFound: () => fail("The server no longer has this."),
                InvalidAnswer: (invalid) => fail(invalid.message),
              }),
            ),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => fail("The server didn't answer. Try again.")),
        ),
        Effect.ensuring(Effect.sync(settled)),
      ),
    );
  }

  private permission(item: Held) {
    return html`<li data-held=${item.id} data-kind="permission">
      <upkeep-permission
        .item=${item}
        .agent=${askerOf(item)}
        .busy=${this.busy.has(item.id)}
        .error=${this.errors.get(item.id)}
        @answer=${(event: CustomEvent<PermissionAnswer>) =>
          this.answer(item, event.detail)}
      ></upkeep-permission>
    </li>`;
  }

  private items(groups: ReturnType<typeof needsOf>["groups"]): NavItem[] {
    const held = groups.map((group) => ({
      label: `${group.label} · ${group.items.length}`,
      heading: true,
      children: group.items.map((item) => ({
        label: item.title,
        value: `held:${item.id}`,
        chip: this.nameOf(item.coordinator),
        chipTone: item.urgent ? ("danger" as const) : ("neutral" as const),
      })),
    }));

    if (this.handovers.length === 0) return held;

    return [
      ...held,
      {
        label: `Handovers · ${this.handovers.length}`,
        heading: true,
        children: this.handovers.map((message) => ({
          label: firstLine(message.body) || "Handover",
          value: `message:${message.id}`,
          chip: this.nameOf(message.to),
        })),
      },
    ];
  }

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    const [kind, id] = event.detail.value.split(/:(.*)/s);

    if (kind === "held" && id !== undefined)
      this.open.value?.open({
        area: "decisions",
        params: { held: HeldId.make(id) },
      });

    if (kind === "message" && id !== undefined) {
      const message = this.handovers.find(
        (each) => each.id === MessageId.make(id),
      );

      if (message !== undefined) this.selected.value?.select(message.to);
    }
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

  override render() {
    const needs = needsOf(this.needing.items);
    const count = this.needing.items.length;
    const rows = this.items(needs.groups);

    return html`<header>
        <h2>Needs you</h2>
        <gw-badge
          data-count=${count}
          size="xs"
          tone=${count === 0 ? "neutral" : "warning"}
          >${count}</gw-badge
        >
      </header>
      ${
        needs.permissions.length === 0
          ? nothing
          : html`<ul
              class="permissions"
              data-permissions
              aria-label="Permissions"
            >
              ${repeat(
                needs.permissions,
                (item) => item.id,
                (item) => this.permission(item),
              )}
            </ul>`
      }
      ${
        rows.length === 0 && needs.permissions.length === 0
          ? html`<p class="quiet" data-empty>Nothing needs you.</p>`
          : html`<gw-nav-list
              label="Needs you"
              .items=${rows}
              @pick=${this.onPick}
            ></gw-nav-list>`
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
    this.dataset["count"] = String(this.needing.items.length);
  }
}

customElements.define("upkeep-needs", Needs);
