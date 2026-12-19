/**
 * The Search sheet, `<upkeep-search>`: one query asked of `wiki.search`,
 * `work.search`, `sessions.search` and `log.search` at once, each group
 * showing as its own answer arrives. Coordinators are matched in the page by
 * name from the one list loaded on open, with no call per keystroke. A result
 * opens where it lives: a wiki page in its sheet, work in the Work sheet, a
 * session in the chat, a log row in the Log.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import type { Entry } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import type { IndexEntry } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import type { Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import { Effect, Fiber } from "effect";
import { css, html, nothing, type TemplateResult } from "lit";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import type { Remote } from "../shell/remote.ts";
import { type Services, Sheet, sheetStyles, valueOf } from "./sheet.ts";

interface Results {
  readonly wiki?: ReadonlyArray<IndexEntry>;
  readonly work?: ReadonlyArray<Work>;
  readonly sessions?: ReadonlyArray<Session>;
  readonly log?: ReadonlyArray<Entry>;
}

const limit = 8;

export class SearchSheet extends Sheet {
  static override readonly properties = {
    text: { state: true },
    only: { state: true },
    results: { state: true },
    coordinators: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      .group {
        display: grid;
        gap: var(--gw-space-2);
      }

      .hit {
        display: grid;
        gap: var(--gw-space-1);
        width: 100%;
        min-height: var(--gw-target-min, 2.75rem);
        padding: var(--gw-space-2) var(--gw-space-3);
        text-align: start;
        font: inherit;
        color: inherit;
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-control);
        cursor: pointer;
        overflow-wrap: anywhere;
      }

      .hit:hover,
      .hit:focus-visible {
        border-color: var(--gw-color-border-accent);
      }

      .hit strong {
        color: var(--gw-color-text-strong);
      }
    `,
  ];

  declare private text: string;
  declare private only: boolean;
  declare private results: Results;
  declare private coordinators: ReadonlyArray<Coordinator>;

  private searching: Fiber.Fiber<unknown> | undefined;
  private asked: string | undefined;
  private searchedFor: CoordinatorId | undefined;

  constructor() {
    super();
    this.text = "";
    this.only = false;
    this.results = {};
    this.coordinators = [];
  }

  protected override opened(remote: Remote) {
    this.calls.run(
      remote,
      Effect.flatMap(Coordinators.Service, (service) => service.list()).pipe(
        Effect.tap((list) =>
          Effect.sync(() => {
            this.coordinators = list;
          }),
        ),
        Effect.ignore,
      ),
    );

    this.search();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.searching = undefined;
  }

  /** Asks the four services, after a short pause so typing doesn't ask for every letter. */
  private search() {
    const remote = this.remote.value;
    const text = this.text.trim();

    const coordinator = this.selected.value?.coordinator;

    this.searchedFor = coordinator;

    this.searching?.interruptUnsafe();
    this.searching = undefined;

    this.results = {};

    if (remote === undefined || text === "") return;

    const query =
      this.only && coordinator !== undefined
        ? { text, limit, coordinator }
        : { text, limit };

    const answer = <A>(
      effect: Effect.Effect<ReadonlyArray<A>, never, Services>,
      keep: (list: ReadonlyArray<A>) => Results,
    ) =>
      effect.pipe(
        Effect.catchCause(() => Effect.succeed<ReadonlyArray<A>>([])),
        Effect.tap((list) =>
          Effect.sync(() => {
            this.results = { ...this.results, ...keep(list) };
          }),
        ),
      );

    this.searching = this.calls.run(
      remote,
      Effect.sleep("250 millis").pipe(
        Effect.andThen(
          Effect.all(
            [
              answer(
                Effect.flatMap(Wiki.Service, (service) =>
                  service.search(query),
                ),
                (wiki) => ({ wiki }),
              ),
              answer(
                Effect.flatMap(WorkService.Service, (service) =>
                  service.search(query),
                ),
                (work) => ({ work }),
              ),
              answer(
                Effect.flatMap(Sessions.Service, (service) =>
                  service.search(query),
                ),
                (sessions) => ({ sessions }),
              ),
              answer(
                Effect.flatMap(Log.Service, (service) => service.search(query)),
                (log) => ({ log }),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          ),
        ),
      ),
    );
  }

  protected override updated() {
    if (this.only && this.selected.value?.coordinator !== this.searchedFor)
      this.search();

    const target = this.open.value?.target;
    const wanted = target?.area === "search" ? target.params.query : undefined;

    if (wanted !== undefined && wanted !== this.asked) {
      this.asked = wanted;
      this.text = wanted;
      this.search();
    }
  }

  private matching(): ReadonlyArray<Coordinator> {
    const text = this.text.trim().toLowerCase();

    return text === ""
      ? []
      : this.coordinators.filter(
          (found) =>
            found.name.toLowerCase().includes(text) ||
            found.id.toLowerCase().includes(text),
        );
  }

  private group<A>(
    key: string,
    title: string,
    list: ReadonlyArray<A> | undefined,
    hit: (item: A) => TemplateResult,
  ) {
    return html`<section
      class="group"
      data-group=${key}
      aria-busy=${list === undefined}
    >
      <h3>${title}</h3>
      ${
        list === undefined
          ? html`<p class="muted">Searching</p>`
          : list.length === 0
            ? html`<p class="muted" data-none>No matches</p>`
            : html`<ul class="stack">
                ${list.map((item) => html`<li>${hit(item)}</li>`)}
              </ul>`
      }
    </section>`;
  }

  private openSession(session: Session) {
    const selected = this.selected.value;

    selected?.select(session.owner.coordinator);
    selected?.selectSession(session.id);
    this.open.value?.close();
  }

  private pick(coordinator: CoordinatorId) {
    this.selected.value?.select(coordinator);
    this.open.value?.close();
  }

  override render() {
    const selected = this.selected.value?.coordinator;
    const names = this.matching();
    const asked = this.text.trim() !== "";
    const { wiki, work, sessions, log } = this.results;

    return html`<div class="stack">
      <div class="row">
        <gw-input
          class="grow"
          label="Search"
          data-query
          placeholder="Wiki, work, sessions, the log, coordinators"
          .value=${this.text}
          @input=${(event: Event) => {
            this.text = valueOf(event);
            this.search();
          }}
        ></gw-input>
        ${
          selected === undefined
            ? nothing
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                toggle
                ?pressed=${this.only}
                data-only-selected
                @click=${() => {
                  this.only = !this.only;
                  this.search();
                }}
                >Only
                ${this.coordinators.find((found) => found.id === selected)?.name ?? selected}</gw-button
              >`
        }
      </div>
      ${
        asked
          ? html`
              ${
                names.length === 0
                  ? nothing
                  : this.group(
                      "coordinators",
                      "Coordinators",
                      names,
                      (found) =>
                        html`<button
                          class="hit"
                          type="button"
                          data-hit="coordinator"
                          data-id=${found.id}
                          @click=${() => this.pick(found.id)}
                        >
                          <strong>${found.name}</strong>
                          <span class="muted">${found.description}</span>
                        </button>`,
                    )
              }
              ${this.group(
                "wiki",
                "Wiki",
                wiki,
                (entry) =>
                  html`<button
                    class="hit"
                    type="button"
                    data-hit="wiki"
                    data-id=${entry.path}
                    @click=${() =>
                      this.open.value?.open({
                        area: "wiki",
                        params: { path: entry.path },
                      })}
                  >
                    <strong>${entry.title}</strong>
                    <span class="muted">${entry.path}</span>
                  </button>`,
              )}
              ${this.group(
                "work",
                "Work",
                work,
                (item) =>
                  html`<button
                    class="hit"
                    type="button"
                    data-hit="work"
                    data-id=${item.id}
                    @click=${() =>
                      this.open.value?.open({
                        area: "work",
                        params: { work: item.id },
                      })}
                  >
                    <strong>${item.title}</strong>
                    <span class="muted">${item.kind}, ${item.state}</span>
                  </button>`,
              )}
              ${this.group(
                "sessions",
                "Sessions",
                sessions,
                (session) =>
                  html`<button
                    class="hit"
                    type="button"
                    data-hit="session"
                    data-id=${session.id}
                    @click=${() => this.openSession(session)}
                  >
                    <strong>${session.title}</strong>
                    <span class="muted">${session.role}, ${session.state}</span>
                  </button>`,
              )}
              ${this.group(
                "log",
                "Log",
                log,
                (entry) =>
                  html`<button
                    class="hit"
                    type="button"
                    data-hit="log"
                    data-id=${entry.id}
                    @click=${() =>
                      this.open.value?.open({
                        area: "log",
                        params: { entry: entry.id },
                      })}
                  >
                    <strong>${entry.text}</strong>
                    <span class="muted">${entry.kind}</span>
                  </button>`,
              )}
            `
          : html`<p class="muted">
              Search the wiki, work, sessions, the log and coordinators.
            </p>`
      }
    </div>`;
  }
}

if (customElements.get("upkeep-search") === undefined)
  customElements.define("upkeep-search", SearchSheet);
