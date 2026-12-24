/**
 * The right column, `<upkeep-needs>`: the context of the coordinator whose
 * chat is open (`selectedContext`), in as little room as it can. Top to
 * bottom: every open permission prompt, whoever it's for, with its answers on
 * the row (`<upkeep-permissions>`); the coordinator's name with a Here / All
 * switch; what needs the user on one line, with the first of it and how many
 * are elsewhere, opening Decisions; since the user last pressed Caught up, what
 * landed, in one line; each machine's load (`<upkeep-machines-card>`); the
 * Status rows Upkeep fills for the coordinator
 * (session, model, version, CI on main, running) and its own notes, open
 * unless closed; the commits, folded, each naming its repository when the
 * coordinator has more than one, with how many aren't live yet and an All
 * commits button that opens the Commits sheet for the coordinator; and the
 * work, folded. A panel that is cut short (the Needs-you card with more than
 * its first line, the work past the few listed) ends in a Show all button,
 * which opens its sheet filtered to the coordinator; a panel that shows
 * everything has none.
 *
 * The held items come from the page's one feed (`heldContext`); the
 * handovers, the names and the coordinator's work and workers are followed one
 * row at a time on the page's runtime, the status is read again each minute
 * and when a session or run changes state, and the commits and the catch-up
 * are plain HTTP (`client.ts`), read again every minute (the server keeps the
 * commits until a push webhook lands, so a read costs GitHub nothing).
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import type { Tile } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, type RepoSlug, type WorkId } from "@upkeep/api/ids";
import { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import type { CatchUp, Commit, CommitList } from "@upkeep/api/sidebar";
import { isQuiet } from "@upkeep/api/sidebar";
import type { Work as WorkItem } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import { DateTime, Effect, Fiber, Queue, Stream } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Roster } from "../decisions/roster.ts";
import { applyChange, keyOf } from "../live/apply.ts";
import { Clock, follow, type Following, stop } from "../live/support.ts";
import "../machines/card.ts";
import "../permission/list.ts";
import { Sheet } from "../search/sheet.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import { Refused, type Server, serverOf } from "../shell/plain-http.ts";
import type { Remote } from "../shell/remote.ts";
import { serverContext } from "../shell/contexts.ts";
import { followGithubLink } from "../shell/github-link.ts";
import { isPlainClick } from "../shell/plain-click.ts";
import { caughtUp, fetchCatchUp, fetchCommits } from "./client.ts";
import { needsOf } from "./groups.ts";
import {
  catchUpText,
  columnOf,
  commitsShown,
  type Need,
  lineOf,
  repoLabel,
  type Scope,
  scopes,
  shortSha,
  tileTones,
  webLink,
} from "./view.ts";

/** The coordinator a column with no selection reads as. */
const generalId = CoordinatorId.make("general");

/** Work in these states is open, as the coordinator's brief counts it. */
const openStates = ["backlog", "todo", "in-progress", "review"] as const;

/** How many open pieces of work the Work fold lists before it points to the sheet. */
const workListed = 8;

/** How often the commits, the catch-up and the tiles are read again. */
const refreshMs = 60_000;

/** Where the page keeps which of Here and All the user last chose. */
const scopeKey = "upkeep.needs-scope";

const storedScope = (): Scope =>
  localStorage.getItem(scopeKey) === "all" ? "all" : "here";

export class Needs extends Sheet {
  static override readonly properties = {
    needing: { state: true },
    scope: { state: true },
    commits: { state: true },
    commitsError: { state: true },
    catchUp: { state: true },
    tiles: { state: true },
    work: { state: true },
    sessions: { state: true },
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
      flex: 1;
      min-width: 0;
      margin: 0;
      overflow: hidden;
      color: var(--gw-color-text-strong);
      font-size: var(--gw-font-size-l, 1.125rem);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* The one-line cards: little padding, the heading at the size of text */
    .line {
      --gw-card-padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      --gw-card-gap: var(--gw-space-1, 0.25rem);
      --gw-card-shadow: none;
    }

    .line::part(heading) {
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .needs[data-some] {
      --gw-card-border-color: var(--gw-color-border-warning);
    }

    .heading {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
    }

    .sub {
      display: flex;
      gap: var(--gw-space-1, 0.25rem);
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .first {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .elsewhere {
      flex: none;
      font-weight: normal;
    }

    /* The status and notes rows: labels kept narrow so values have room */
    gw-facts {
      --gw-facts-label-width: 5.5rem;
    }

    gw-facts dd {
      display: flex;
      align-items: flex-start;
      gap: var(--gw-space-1-5, 0.375rem);
    }

    /* On the first line's middle, so a value that wraps stays clear of it */
    gw-facts gw-dot {
      margin-block-start: calc(0.5lh - var(--gw-dot-size, 0.5rem) / 2);
    }

    /* A note's link is pressable on touch, its row no taller for it */
    @media (pointer: coarse) {
      gw-facts a {
        position: relative;
      }

      gw-facts a::after {
        position: absolute;
        inset: min(0px, calc((100% - var(--gw-target-min, 2.75rem)) / 2));
        content: "";
      }
    }

    ul.rows {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-1, 0.25rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .commit {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      column-gap: var(--gw-space-2, 0.5rem);
      align-items: baseline;
      min-width: 0;
      color: inherit;
      text-decoration: none;
    }

    .under {
      grid-column: 2;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    /* The whole owner/name, for a screen reader in place of the short one */
    .spoken {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .commit:hover .subject {
      text-decoration: underline;
    }

    .commit code {
      flex: none;
      color: var(--gw-color-accent);
      font-family: var(--gw-font-mono);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .commit[data-standing="not-live"] .subject {
      color: var(--gw-color-warning);
    }

    .subject {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .quiet {
      margin: 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .behind {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }
  `;

  declare private needing: OpenHeld;
  declare private scope: Scope;
  declare private commits: CommitList | undefined;
  declare private commitsError: string | undefined;
  declare private catchUp: CatchUp | undefined;
  declare private tiles: ReadonlyArray<Tile>;
  declare private work: ReadonlyMap<WorkId, WorkItem>;
  declare private sessions: ReadonlyArray<LiveItem>;

  private readonly roster = new Roster(this);

  private readonly server = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  /** The coordinator the column is following, and what follows it. */
  private followed: CoordinatorId | undefined;
  private following: Following | undefined;
  private reading: AbortController | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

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
    this.needing = { items: [], connection: "unpaired" };
    this.scope = storedScope();
    this.commits = undefined;
    this.commitsError = undefined;
    this.catchUp = undefined;
    this.tiles = [];
    this.work = new Map();
    this.sessions = [];
  }

  override connectedCallback() {
    super.connectedCallback();
    this.timer = setInterval(() => this.read(), refreshMs);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this.timer);
    this.timer = undefined;
    this.reading?.abort();
    this.reading = undefined;
    stop(this.following);
    this.following = undefined;
    this.followed = undefined;
  }

  protected override opened(remote: Remote) {
    stop(this.following);
    this.following = undefined;
    this.followed = undefined;

    this.roster.start(remote);
    this.follow(remote);
  }

  override updated() {
    const remote = this.remote.value;

    if (
      remote !== undefined &&
      this.selected.value?.coordinator !== this.followed
    )
      this.follow(remote);

    const line = this.line();

    this.dataset["count"] = String(line.count);
    this.dataset["elsewhere"] = String(line.elsewhere);
    this.dataset["permissions"] = String(this.permissions().length);
  }

  /** Follows the selected coordinator's work, workers and tiles, and reads its commits and catch-up. */
  private follow(remote: Remote) {
    const coordinator = this.selected.value?.coordinator;

    if (coordinator === undefined) return;

    stop(this.following);

    this.followed = coordinator;
    this.commits = undefined;
    this.commitsError = undefined;
    this.catchUp = undefined;
    this.tiles = [];
    this.work = new Map();
    this.sessions = [];

    this.following = follow(remote, this.watch(coordinator), () => undefined);
    this.read();
  }

  /** Reads the commits and the catch-up of the followed coordinator, the last reading giving way to this one. */
  private read() {
    const coordinator = this.followed;
    const server = serverOf(this.server.value);

    if (coordinator === undefined || server === undefined) return;

    this.reading?.abort();

    const controller = new AbortController();

    this.reading = controller;

    void this.readCommits(server, coordinator, controller.signal);
    void this.readCatchUp(server, coordinator, controller.signal);
  }

  private async readCommits(
    server: Server,
    coordinator: CoordinatorId,
    signal: AbortSignal,
  ) {
    try {
      const commits = await fetchCommits(server, { coordinator }, signal);

      if (signal.aborted) return;

      this.commits = commits;
      this.commitsError = undefined;
    } catch (error) {
      if (!signal.aborted && error instanceof Refused)
        this.commitsError = error.message;
    }
  }

  private async readCatchUp(
    server: Server,
    coordinator: CoordinatorId,
    signal: AbortSignal,
  ) {
    try {
      const catchUp = await fetchCatchUp(server, coordinator, signal);

      if (!signal.aborted) this.catchUp = catchUp;
    } catch {
      // The line stays as it was; the next reading tries again
    }
  }

  private async pressCaughtUp() {
    const coordinator = this.followed;
    const server = serverOf(this.server.value);

    if (coordinator === undefined || server === undefined) return;

    try {
      const catchUp = await caughtUp(server, coordinator);

      if (this.followed === coordinator) this.catchUp = catchUp;
    } catch {
      // The button stays, so it can be pressed again
    }
  }

  /** The coordinator's open work, its workers and its tiles, then each change to them. */
  private watch(coordinator: CoordinatorId) {
    return Effect.gen({ self: this }, function* () {
      const live = yield* Live.Service;
      const work = yield* WorkService.Service;
      const coordinators = yield* Coordinators.Service;

      const pokes = yield* Queue.sliding<void>(1);
      const states = new Map<string, string>();

      const liveFollow = yield* Effect.forkScoped(
        live.changes({ coordinator }).pipe(
          Stream.runForEach((change) =>
            Effect.suspend(() => {
              this.sessions = applyChange(this.sessions, change).filter(
                isWorker,
              );

              // The status rows are read again when a session or run moves
              // to another state, not on every step it takes
              return moved(states, change)
                ? Queue.offer(pokes, undefined)
                : Effect.void;
            }),
          ),
        ),
        { startImmediately: true },
      );

      const workFollow = yield* Effect.forkScoped(
        work.changes().pipe(
          Stream.runForEach((item) =>
            Effect.sync(() => {
              this.work = withWork(this.work, item, coordinator);
            }),
          ),
        ),
        { startImmediately: true },
      );

      this.sessions = (yield* live.snapshot({ coordinator })).filter(isWorker);

      this.work = new Map(
        (yield* work.list({ coordinator, states: openStates })).map((item) => [
          item.id,
          item,
        ]),
      );

      const tiles = Stream.merge(
        Stream.tick("1 minute"),
        Stream.fromQueue(pokes),
      ).pipe(
        Stream.runForEach(() =>
          coordinators.status({ coordinator }).pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                this.tiles = found;
              }),
            ),
          ),
        ),
      );

      yield* Effect.all(
        [Fiber.join(liveFollow), Fiber.join(workFollow), tiles],
        { concurrency: "unbounded", discard: true },
      );
    });
  }

  private permissions() {
    return needsOf(this.needing.items).permissions;
  }

  /** What waits on the user besides permissions: the open held items in the server's order, then the handovers. */
  private needs(): ReadonlyArray<Need> {
    return [
      ...needsOf(this.needing.items).groups.flatMap((group) =>
        group.items.map((item) => ({
          coordinator: item.coordinator,
          title: item.title,
        })),
      ),
      ...this.roster.handovers.map((message) => ({
        coordinator: message.to,
        title: `Handover from ${this.roster.nameOf(message.from)}`,
      })),
    ];
  }

  private line() {
    return lineOf(
      this.needs(),
      this.scope,
      this.selected.value?.coordinator ?? generalId,
    );
  }

  private chooseScope(event: Event) {
    const value = event.currentTarget;

    if (!(value instanceof HTMLElement) || !("value" in value)) return;

    this.scope = value.value === "all" ? "all" : "here";
    localStorage.setItem(scopeKey, this.scope);
  }

  /** Opens a sheet over the page, filtered to the coordinator the column follows when it is the scope the panel shows. */
  private openSheet(sheet: "commits" | "work" | "decisions", filtered = true) {
    const coordinator = filtered ? this.followed : undefined;

    this.open.value?.open(
      coordinator === undefined
        ? sheet
        : { area: sheet, params: { coordinator } },
    );
  }

  /** The button at the bottom of a panel that is cut short, opening its sheet with all of it. */
  private showAll(sheet: "work" | "decisions", filtered = true) {
    return html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      data-show-all=${sheet}
      @click=${() => this.openSheet(sheet, filtered)}
      >Show all</gw-button
    >`;
  }

  private needsCard() {
    const line = this.line();

    return html`<gw-card
      class="line needs"
      level="3"
      data-needs
      ?data-some=${line.count > 0}
    >
      <span slot="heading" class="heading">
        <gw-badge
          data-count=${line.count}
          size="xs"
          tone=${line.count === 0 ? "neutral" : "warning"}
          >${line.count}</gw-badge
        >
        <span>needs you</span>
      </span>
      <span class="sub">
        <span class="first">
          ${line.count === 0 ? "Nothing here." : (line.first ?? "")}
        </span>
        ${
          line.elsewhere === 0
            ? nothing
            : html`<span class="elsewhere" data-elsewhere>
                +${line.elsewhere} elsewhere
              </span>`
        }
      </span>
      ${
        line.count > 1 || line.elsewhere > 0
          ? this.showAll("decisions", this.scope === "here" && line.count > 1)
          : nothing
      }
    </gw-card>`;
  }

  private catchUpCard() {
    const catchUp = this.catchUp;

    if (catchUp === undefined) return nothing;

    return html`<gw-card
      class="line"
      data-catch-up
      description=${catchUpText(catchUp, Date.now())}
    >
      ${
        isQuiet(catchUp)
          ? nothing
          : html`<gw-button
                slot="actions"
                size="small"
                appearance="outlined"
                variant="neutral"
                data-caught-up
                @click=${() => this.pressCaughtUp()}
                >Caught up</gw-button
              >
              ${
                catchUp.commits === 0
                  ? nothing
                  : html`<gw-button
                      size="small"
                      appearance="plain"
                      variant="brand"
                      data-catch-up-commits
                      @click=${() => this.openSince(catchUp)}
                      >See commits</gw-button
                    >`
              }`
      }
    </gw-card>`;
  }

  /** The Commits sheet on what landed since the catch-up's point, for its coordinator. */
  private openSince(catchUp: CatchUp) {
    this.open.value?.open({
      area: "commits",
      params: { coordinator: catchUp.coordinator, since: catchUp.since },
    });
  }

  private statusRows(status: ReadonlyArray<Tile>) {
    if (status.length === 0) return nothing;

    return html`<gw-card class="line" level="3" heading="Status" data-status>
      <gw-facts>
        ${repeat(
          status,
          (tile) => tile.label,
          // The text says the state, so the dot needs no label
          (tile) =>
            html`<dt>${tile.label}</dt>
              <dd data-tile=${tile.label} data-state=${tile.state}>
                <gw-dot tone=${tileTones[tile.state]}></gw-dot>
                ${tile.value}
              </dd>`,
        )}
      </gw-facts>
    </gw-card>`;
  }

  private notesFold(notes: ReadonlyArray<Tile>) {
    if (notes.length === 0) return nothing;

    return html`<gw-expansion
      open
      data-notes
      heading="Notes"
      description=${`${notes.length} ${notes.length === 1 ? "note" : "notes"}`}
      storage-key="upkeep.needs-notes"
    >
      <gw-facts>
        ${repeat(
          notes,
          (note) => note.label,
          (note) => {
            const link = webLink(note.link);

            return html`<dt>
                ${
                  link === undefined
                    ? note.label
                    : html`<a
                        href=${link}
                        target="_blank"
                        rel="noopener"
                        @click=${(event: Event) =>
                          followGithubLink(event, this.open.value)}
                        >${note.label}</a
                      >`
                }
              </dt>
              <dd data-tile=${note.label} data-state=${note.state}>
                <gw-dot
                  tone=${tileTones[note.state]}
                  label=${note.state === "warn" ? "Warning" : ""}
                ></gw-dot>
                ${note.value}
              </dd>`;
          },
        )}
      </gw-facts>
    </gw-expansion>`;
  }

  /** A commit pressed in the column opens in the Commits sheet; with a modifier or the middle button it is still a link to GitHub. */
  private openCommit(event: MouseEvent, commit: Commit) {
    const open = this.open.value;

    if (open === undefined || !isPlainClick(event)) return;

    event.preventDefault();

    const coordinator = this.followed;
    const params = { commit: { repo: commit.repo, sha: commit.sha } };

    open.open({
      area: "commits",
      params: coordinator === undefined ? params : { ...params, coordinator },
    });
  }

  /** A commit's row; with several repositories, a quiet line under its subject names its own, beside the machines behind it. */
  private commitRow(commit: Commit, repos: ReadonlyArray<RepoSlug>) {
    const repo = repoLabel(commit.repo, repos);

    const behind =
      commit.behind === undefined
        ? undefined
        : `${commit.behind.join(", ")} behind`;

    return html`<li>
      <a
        class="commit"
        href=${commit.url}
        target="_blank"
        rel="noopener"
        data-commit=${commit.sha}
        data-standing=${commit.standing}
        title=${repo === undefined ? commit.subject : `${commit.repo}\n${commit.subject}`}
        @click=${(event: MouseEvent) => this.openCommit(event, commit)}
      >
        <code>${shortSha(commit)}</code>
        <span class="subject">${commit.subject}</span>
        ${
          repo === undefined
            ? nothing
            : html`<span class="behind under" data-repo=${commit.repo}
                ><span aria-hidden="true">${repo}</span
                ><span class="spoken">${commit.repo}</span
                >${behind === undefined ? nothing : ` · ${behind}`}</span
              >`
        }
      </a>
      ${
        repo !== undefined || behind === undefined
          ? nothing
          : html`<span class="behind">${behind}</span>`
      }
    </li>`;
  }

  private commitsSection() {
    const list = this.commits;

    if (list === undefined && this.commitsError === undefined) return nothing;

    if (
      list !== undefined &&
      list.commits.length === 0 &&
      list.failed.length === 0
    )
      return nothing;

    const shown = list === undefined ? [] : commitsShown(list.commits);

    return html`<gw-expansion
      data-commits
      heading="Commits"
      description=${
        list === undefined
          ? (this.commitsError ?? "")
          : `Latest ${shown.length} on the default branch`
      }
      storage-key="upkeep.needs-commits"
    >
      ${
        list === undefined || list.notLive === 0
          ? nothing
          : html`<gw-chip slot="actions" size="xs" tone="warning" data-not-live
              >${list.notLive} not live</gw-chip
            >`
      }
      ${
        shown.length === 0
          ? html`<p class="quiet">No commits read.</p>`
          : html`<ul class="rows">
              ${repeat(
                shown,
                (commit) => `${commit.repo}@${commit.sha}`,
                (commit) => this.commitRow(commit, list?.repos ?? []),
              )}
            </ul>`
      }
      ${
        list === undefined || list.failed.length === 0
          ? nothing
          : html`<p class="quiet">
              Couldn't read ${list.failed.map((each) => each.repo).join(", ")}.
            </p>`
      }
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-all-commits
        @click=${() => this.openSheet("commits")}
        >All commits</gw-button
      >
    </gw-expansion>`;
  }

  private workSection() {
    const open = [...this.work.values()];

    const waiting = this.sessions.filter(
      (item) => LiveItem.guards.Session(item) && item.queued === true,
    ).length;

    const workers = this.sessions.length - waiting;

    return html`<gw-expansion
      data-work
      heading="Work"
      description=${`${open.length} open · ${workers} ${workers === 1 ? "worker" : "workers"}${waiting === 0 ? "" : `, ${waiting} waiting for a machine`}`}
      storage-key="upkeep.needs-work"
    >
      ${
        open.length === 0
          ? html`<p class="quiet">Nothing open.</p>`
          : html`<ul class="rows">
                ${repeat(
                  open.slice(0, workListed),
                  (item) => item.id,
                  (item) =>
                    html`<li>
                      ${item.title} <span class="behind">${item.state}</span>
                    </li>`,
                )}
              </ul>
              ${
                open.length > workListed
                  ? html`<p class="quiet">+${open.length - workListed} more</p>`
                  : nothing
              }`
      }
      ${open.length > workListed ? this.showAll("work") : nothing}
    </gw-expansion>`;
  }

  override render() {
    const coordinator = this.selected.value?.coordinator;
    const permissions = this.permissions();
    const column = columnOf(this.tiles, DateTime.makeUnsafe(Date.now()));

    return html`${
        permissions.length === 0
          ? nothing
          : html`<upkeep-permissions
              .names=${this.roster.names}
            ></upkeep-permissions>`
      }
      <header>
        <h2 data-coordinator>
          ${coordinator === undefined ? "" : this.roster.nameOf(coordinator)}
        </h2>
        <gw-segmented
          size="xs"
          label="Needs you for"
          value=${this.scope}
          .options=${scopes.map((value) => ({
            value,
            label: value === "here" ? "Here" : "All",
          }))}
          @change=${(event: Event) => this.chooseScope(event)}
        ></gw-segmented>
      </header>
      ${this.needsCard()} ${this.catchUpCard()}
      <upkeep-machines-card></upkeep-machines-card>
      ${this.statusRows(column.status)} ${this.notesFold(column.notes)}
      ${this.commitsSection()} ${this.workSection()}`;
  }
}

/**
 * Whether a change takes a session or run to another state than `states` has
 * it in, keeping `states` current.
 */
const moved = (states: Map<string, string>, change: LiveChange) =>
  LiveChange.match(change, {
    Upsert: ({ item }) => {
      const key = keyOf(item);

      const state = LiveItem.match(item, {
        // A start waiting for a machine reads as `waiting` too, and is counted apart
        Session: (found) => (found.queued === true ? "queued" : found.state),
        Run: (found) => found.until ?? "",
        Check: () => "",
      });

      if (LiveItem.guards.Check(item) || states.get(key) === state)
        return false;

      states.set(key, state);

      return true;
    },
    // One that was only in the first snapshot isn't in `states`, and still counts
    Remove: ({ key }) => {
      states.delete(key);

      return true;
    },
  });

/** A session that works for the coordinator, not the coordinator's own. */
const isWorker = (item: LiveItem) =>
  LiveItem.guards.Session(item) && item.role !== "coordinator";

/** Whether work in this state is open. */
const isOpen = (state: WorkItem["state"]) =>
  openStates.some((open) => open === state);

/** `work` with `item` in it while it's the coordinator's and open, and without it otherwise. */
const withWork = (
  work: ReadonlyMap<WorkId, WorkItem>,
  item: WorkItem,
  coordinator: CoordinatorId,
): ReadonlyMap<WorkId, WorkItem> => {
  const next = new Map(work);

  if (item.coordinator === coordinator && isOpen(item.state))
    next.set(item.id, item);
  else next.delete(item.id);

  return next;
};

customElements.define("upkeep-needs", Needs);
