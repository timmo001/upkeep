/**
 * The coordinator panel, `<upkeep-rail>`: the selected coordinator's name,
 * description and remit as `coordinators.get` returns them, its unread
 * messages, and its knowledge list, `wiki.brief`: the remit's pages, his
 * decisions and fresh verified facts only. A page opens in the shell's wiki
 * sheet from that list. Messages and the record are kept current by
 * `coordinators.changes`, which carries every coordinator's changes, so a
 * change for another coordinator is let go and one for this one changes one
 * row. Editing the description or remit is Settings'.
 */
import { ContextConsumer } from "@lit/context";
import type { CoordinatorId } from "@upkeep/api/ids";
import {
  type Coordinator,
  CoordinatorChange,
  type Message,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { BriefPages } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import {
  Clock,
  follow,
  type Following,
  memoised,
  panel,
  since,
  stop,
} from "../live/support.ts";

type Load = "loading" | "ready" | "unreachable";

const newest = (a: Message, b: Message) =>
  DateTime.toEpochMillis(b.at) - DateTime.toEpochMillis(a.at);

/** The unread messages after `change`: this coordinator's own, one row at a time. */
const applyMessage = (
  coordinator: CoordinatorId,
  messages: ReadonlyArray<Message>,
  message: Message,
) => {
  const at = messages.findIndex((found) => found.id === message.id);
  const shown = message.to === coordinator && !message.read;

  if (!shown) return at === -1 ? messages : messages.filter((_, i) => i !== at);

  if (at !== -1) return messages.with(at, message);

  return [...messages, message].toSorted(newest);
};

export class RailPanel extends LitElement {
  static override readonly properties = {
    record: { state: true },
    messages: { state: true },
    brief: { state: true },
    load: { state: true },
  };

  static override readonly styles = [panel];

  declare private record: Coordinator | undefined | "missing";
  declare private messages: ReadonlyArray<Message>;
  declare private brief: BriefPages | undefined;
  declare private load: Load;

  private following: Following | undefined;
  private generation = 0;
  private followed: { remote: Remote; coordinator: CoordinatorId } | undefined;
  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly remitOf = memoised(
    (
      record: Coordinator,
    ): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => {
      const remit = record.remit;

      const entries: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        ["Repositories", remit.repos],
        ["Owners", remit.ownerGlobs],
        ["Paths", remit.paths.map((each) => `${each.repo}: ${each.path}`)],
        ["Machines", remit.machines],
        ["Topics", remit.topics],
      ];

      return entries.filter(([, values]) => values.length > 0);
    },
  );

  constructor() {
    super();
    new Clock(this);
    this.record = undefined;
    this.messages = [];
    this.brief = undefined;
    this.load = "loading";
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    this.following = undefined;
    this.followed = undefined;
  }

  private reopen() {
    const remote = this.remote.value;
    const selected = this.selected.value;

    if (remote === undefined || selected === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    if (
      this.followed?.remote === remote &&
      this.followed.coordinator === selected.coordinator
    )
      return;

    stop(this.following);
    const generation = ++this.generation;

    this.followed = { remote, coordinator: selected.coordinator };
    this.record = undefined;
    this.messages = [];
    this.brief = undefined;
    this.load = "loading";
    this.following = follow(
      remote,
      this.watch(selected.coordinator, () => this.generation === generation),
      () => {
        if (this.generation === generation) this.load = "unreachable";
      },
    );
  }

  private watch(coordinator: CoordinatorId, current: () => boolean) {
    const loaded = (
      record: Coordinator | undefined,
      messages: ReadonlyArray<Message>,
      brief: BriefPages,
    ) => {
      if (!current()) return;

      this.record = record ?? "missing";
      this.messages = messages;
      this.brief = brief;
      this.load = "ready";
    };

    const changed = (change: CoordinatorChange) => {
      if (!current()) return;

      CoordinatorChange.match(change, {
        Coordinator: (found) => {
          if (found.coordinator.id === coordinator)
            this.record = found.coordinator;
        },
        Message: (found) => {
          const next = applyMessage(coordinator, this.messages, found.message);

          if (next !== this.messages) this.messages = next;
        },
      });
    };

    return Effect.gen(function* () {
      const coordinators = yield* Coordinators.Service;
      const wiki = yield* Wiki.Service;
      // Changes that land before the reads do are applied over them
      const early: Array<CoordinatorChange> = [];
      let listed = false;

      const following = yield* coordinators.changes().pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => (listed ? changed(change) : early.push(change))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const [record, messages, brief] = yield* Effect.all([
        coordinators
          .get({ coordinator })
          .pipe(
            Effect.catchTag("CoordinatorNotFound", () =>
              Effect.succeed(undefined),
            ),
          ),
        coordinators.messages({ coordinator, unreadOnly: true }),
        wiki.brief({ coordinator }),
      ]);

      loaded(record, messages, brief);

      for (const change of early) changed(change);

      listed = true;

      yield* Fiber.join(following);
    });
  }

  override render() {
    const record = this.record;
    const now = Date.now();

    if (record === "missing")
      return html`<header><h2>Coordinator</h2></header>
        <p>That coordinator isn't there.</p>`;

    return html`
      <header>
        <h2 data-row=${`name:${record?.id ?? ""}`} data-name>
          ${record?.name ?? "Coordinator"}
        </h2>
        ${
          record?.state === "retired"
            ? html`<gw-chip tone="warning">Retired</gw-chip>`
            : nothing
        }
      </header>
      ${
        this.load === "unreachable"
          ? html`<p role="alert">The server didn't answer. Trying again.</p>`
          : nothing
      }
      <div class="scroll">
        ${
          record === undefined
            ? html`<p class="quiet">Loading</p>`
            : html`
                <p data-row=${`description:${record.id}`} data-description>
                  ${record.description}
                </p>
                <dl class="quiet" data-remit>
                  ${this.remitOf(record).map(
                    ([label, values]) =>
                      html`<dt>${label}</dt>
                        <dd>${values.join(", ")}</dd>`,
                  )}
                </dl>
              `
        }
        <h3>Messages</h3>
        ${
          this.messages.length === 0
            ? html`<p class="quiet" data-empty="messages">Nothing unread.</p>`
            : html`<ul data-messages>
                ${repeat(
                  this.messages,
                  (message) => message.id,
                  (message) =>
                    html`<li
                      data-row=${message.id}
                      data-kind=${message.kind}
                      data-from=${message.from}
                    >
                      <div class="line">
                        <gw-chip tone="info">${message.kind}</gw-chip>
                        <span class="grow">${message.from}</span>
                        <span class="quiet"
                          >${since(DateTime.toEpochMillis(message.at), now)}</span
                        >
                      </div>
                      <div>${message.body}</div>
                    </li>`,
                )}
              </ul>`
        }
        <h3>Knowledge</h3>
        ${
          this.brief === undefined || this.brief.pages.length === 0
            ? html`<p class="quiet" data-empty="knowledge">
                No pages in its brief.
              </p>`
            : html`<ul data-knowledge>
                ${repeat(
                  this.brief.pages,
                  (page) => page.path,
                  (page) =>
                    html`<li
                      data-row=${page.path}
                      data-decisions=${page.decisions.length}
                    >
                      <button
                        class="link"
                        type="button"
                        @click=${() =>
                          this.open.value?.open({
                            area: "wiki",
                            params: { path: page.path },
                          })}
                      >
                        ${page.title}
                      </button>
                      <span class="quiet">
                        ${page.decisions.length}
                        decisions${page.facts === "" ? "" : ", fresh facts"}
                      </span>
                    </li>`,
                )}
              </ul>`
        }
      </div>
    `;
  }

  override updated() {
    this.dataset["load"] = this.load;
  }
}

customElements.define("upkeep-rail", RailPanel);
