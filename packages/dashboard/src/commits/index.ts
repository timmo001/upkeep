/**
 * The Commits sheet, `<upkeep-commits>`: every commit on the default branch of
 * a coordinator's repositories, or of every coordinator's, as a list on the
 * left and the picked commit on the right (`detail.ts`; a page of its own on a
 * narrow screen). A row has the message and whether the commit is live or only
 * pushed, then its short sha, repository (when there's more than one to show),
 * author, how long ago, and the connected machines still behind it. A
 * coordinator and a repository narrow the list; the right column's All commits
 * button opens it for the coordinator it follows, a commit there opens it on
 * that commit, and `?repo=` in the address opens it on one repository (across
 * every coordinator unless `?coordinator=` picks one), the address following
 * the filter as it changes. The picked commit is `?commit=owner/repo@sha`, so
 * picking one never filters the list, and it needn't be one the list has; a
 * comparison is picked the same way, as `owner/repo@base...head`. `?since=`
 * (Catch-up's See commits) lists only the commits made after that time, with
 * each repository's changes since as one comparison above them.
 * The server pages the commits (plain HTTP, as the column's are,
 * `needs/client.ts`): older ones are read from GitHub when Older commits is
 * pressed.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { Commit, CommitRange } from "@upkeep/api/sidebar";
import { ContextConsumer } from "@lit/context";
import { inOrder } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { Effect, Option, Schema } from "effect";
import { css, html, nothing, type PropertyValues } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { repeat } from "lit/directives/repeat.js";
import { Clock } from "../live/support.ts";
import { fetchCommit, fetchCommits, fetchCompare } from "../needs/client.ts";
import { whenText } from "../needs/view.ts";
import { Sheet, valueOf } from "../search/sheet.ts";
import { serverContext } from "../shell/contexts.ts";
import { PickedRow, pickedRowStyles } from "../shell/picked-row.ts";
import { Refused, serverOf } from "../shell/plain-http.ts";
import type { Remote } from "../shell/remote.ts";
import {
  followRepoInAddress,
  keepRepoInAddress,
  repoInAddress,
} from "../shell/repo-param.ts";
import {
  commitDetail,
  commitDetailStyles,
  type DetailState,
} from "./detail.ts";
import {
  appended,
  keyOf,
  refOf,
  showsRepository,
  standingLabel,
  standingTone,
  timeText,
} from "./view.ts";

/** The choice in a select that is no filter. */
const everything = "all";

const decodeCoordinator = Schema.decodeUnknownOption(CoordinatorId);
const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** The time the address keeps the commits to those after, in `?since=`. */
const sinceInAddress = () => {
  const since = Number(new URL(location.href).searchParams.get("since"));

  // The last is the latest time a date can hold
  return Number.isInteger(since) && since > 0 && since <= 8.64e15
    ? since
    : undefined;
};

const keepSinceInAddress = (since: number | undefined) => {
  const url = new URL(location.href);

  if (url.searchParams.get("since") === (since?.toString() ?? null)) return;

  if (since === undefined) url.searchParams.delete("since");
  else url.searchParams.set("since", String(since));

  history.replaceState(history.state, "", url);
};

const options = (
  list: ReadonlyArray<{ value: string; label: string; mark?: MarkData }>,
) => list;

export class CommitsSheet extends Sheet {
  static override readonly properties = {
    commits: { state: true },
    next: { state: true },
    repos: { state: true },
    failed: { state: true },
    coordinators: { state: true },
    scope: { state: true },
    repo: { state: true },
    since: { state: true },
    ranges: { state: true },
    loading: { state: true },
    paging: { state: true },
    error: { state: true },
  };

  static override readonly styles = [
    pickedRowStyles,
    commitDetailStyles,
    css`
      .bar > gw-chip {
        margin-inline-start: auto;
      }

      gw-alert.banner {
        margin: 0 var(--gw-space-3) var(--gw-space-2);
      }

      .item {
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-areas:
          "title standing"
          "meta meta";
      }

      .item > .open {
        grid-area: title;
      }

      .item > .standing {
        grid-area: standing;
      }

      .item > .meta {
        display: flex;
        grid-area: meta;
        flex-wrap: wrap;
        gap: 0 var(--gw-space-2);
        align-items: center;
        padding-block-end: var(--gw-space-1);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .older {
        display: block;
        margin: var(--gw-space-2) var(--gw-space-3);
      }

      .pane.detail > .empty {
        display: block;
      }
    `,
  ];

  declare private commits: ReadonlyArray<Commit>;
  declare private next: string | undefined;
  declare private repos: ReadonlyArray<RepoSlug>;
  declare private failed: ReadonlyArray<RepoSlug>;
  declare private coordinators: ReadonlyArray<Coordinator>;
  /** The coordinator whose repositories are listed; every coordinator's when it's left out. Unset until the sheet knows which. */
  declare private scope: CoordinatorId | "all" | undefined;
  declare private repo: RepoSlug | undefined;
  /** Only the commits made after this are listed, with each repository's changes since. */
  declare private since: number | undefined;
  declare private ranges: ReadonlyArray<CommitRange>;
  declare private loading: boolean;
  /** Older commits are being read. */
  declare private paging: boolean;
  declare private error: string | undefined;

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });

  private readonly server = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  private readonly picks = new PickedRow<string>(this, {
    sheet: "commits",
    param: "commit",
    widthKey: "upkeep.commits.list.width",
    listLabel: "Commits",
    detailLabel: "Commit",
    decode: (raw) =>
      raw === null || refOf(raw) === undefined ? undefined : raw,
  });

  private seenTarget: unknown;
  /** The commit the sheet was opened for, until it is picked. */
  private wanted: string | undefined;
  /** The filters the rows on screen were read for, so a change of either reads again. */
  private readFor: string | undefined;
  private reading: AbortController | undefined;
  private stopFollowing: (() => void) | undefined;
  private readonly details = new Map<string, DetailState>();
  /** The commit whose detail was last asked for. */
  private asked: string | undefined;

  constructor() {
    super();
    new Clock(this);
    this.commits = [];
    this.next = undefined;
    this.repos = [];
    this.failed = [];
    this.coordinators = [];
    this.scope = undefined;
    this.repo = undefined;
    this.since = undefined;
    this.ranges = [];
    this.loading = true;
    this.paging = false;
    this.error = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.stopFollowing = followRepoInAddress("commits", (repo) => {
      this.repo = repo;
      this.since = sinceInAddress();
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopFollowing?.();
    this.stopFollowing = undefined;
    this.reading?.abort();
    this.reading = undefined;
    this.readFor = undefined;
    this.asked = undefined;
  }

  protected override opened(remote: Remote) {
    this.calls.run(remote, this.loadCoordinators());
  }

  private loadCoordinators() {
    return Effect.flatMap(Coordinators.Service, (service) =>
      service.list(),
    ).pipe(
      Effect.tap((list) =>
        Effect.sync(() => {
          this.coordinators = list.filter((found) => found.state === "active");
        }),
      ),
      Effect.ignore,
    );
  }

  /**
   * What the sheet was opened for, once: the coordinator, repository, time and
   * commit or comparison asked for, else the repository the address names
   * (across every coordinator, unless the address picks one), else the
   * coordinator the column follows.
   */
  private settle() {
    const target = this.open.value?.target;

    if (this.scope !== undefined && target === this.seenTarget) return;

    const asked = target?.area === "commits" ? target.params : undefined;
    const addressed = target === undefined ? repoInAddress() : undefined;

    const followed =
      asked?.coordinator ??
      (addressed !== undefined &&
      !new URL(location.href).searchParams.has("coordinator")
        ? everything
        : this.selected.value?.coordinator);

    if (followed === undefined) return;

    this.seenTarget = target;
    this.scope = followed;
    this.repo = asked?.repo ?? addressed;
    this.since = target === undefined ? sinceInAddress() : asked?.since;

    const wanted = asked?.commit ?? asked?.range;

    this.wanted = wanted === undefined ? undefined : keyOf(wanted);
    keepRepoInAddress(this.repo);
    keepSinceInAddress(this.since);
  }

  protected override willUpdate(changed: PropertyValues) {
    super.willUpdate(changed);
    this.settle();

    const filters = `${this.scope ?? ""}|${this.repo ?? ""}|${this.since ?? ""}`;

    if (
      this.scope === undefined ||
      filters === this.readFor ||
      serverOf(this.server.value) === undefined
    )
      return;

    this.readFor = filters;
    void this.read(false);
  }

  protected override updated(changed: PropertyValues) {
    super.updated(changed);
    this.dataset["scope"] = this.scope ?? "";
    this.dataset["repo"] = this.repo ?? "";
    this.dataset["since"] = String(this.since ?? "");
    this.dataset["load"] = this.loading ? "loading" : "ready";
    this.dataset["rows"] = String(this.commits.length);

    const { wanted } = this;

    // Picked here, once the list is drawn, so a narrow screen has a list to go back to
    if (wanted !== undefined) {
      this.wanted = undefined;
      this.picks.pick(wanted);
    }

    const picked = this.picks.selected;

    if (picked !== this.asked && serverOf(this.server.value) !== undefined) {
      this.asked = picked;
      this.picks.found(".pane.detail")?.scrollIntoView({ block: "start" });

      if (picked !== undefined) void this.readPicked(picked);
    }
  }

  /** The first page for the filters, replacing the rows, or the next one after them. */
  private async read(older: boolean) {
    const server = serverOf(this.server.value);

    if (server === undefined || this.scope === undefined) return;

    if (older && (this.next === undefined || this.reading !== undefined))
      return;

    this.reading?.abort();

    const controller = new AbortController();

    this.reading = controller;
    this.paging = older;

    if (!older) {
      this.commits = [];
      this.ranges = [];
      this.next = undefined;
      this.failed = [];
      this.loading = true;
    }

    this.error = undefined;

    try {
      const list = await fetchCommits(
        server,
        {
          coordinator: this.scope === everything ? undefined : this.scope,
          repo: this.repo,
          since: this.since,
          before: older ? this.next : undefined,
        },
        controller.signal,
      );

      if (controller.signal.aborted) return;

      this.commits = older
        ? appended(this.commits, list.commits)
        : list.commits;
      this.next = list.next;
      this.repos = list.repos;
      this.ranges = list.ranges ?? [];
      this.failed = list.failed.map((each) => each.repo);
    } catch (error) {
      if (controller.signal.aborted) return;

      this.error =
        error instanceof Refused
          ? error.message
          : "The commits couldn't be read.";
    } finally {
      if (this.reading === controller) {
        this.reading = undefined;
        this.loading = false;
        this.paging = false;
      }
    }
  }

  /** Reads the detail of a commit or a comparison, showing what was last read of it meanwhile: only a commit's standing, or a branch's tip, can have changed. */
  private async readPicked(key: string) {
    const server = serverOf(this.server.value);
    const ref = refOf(key);

    if (server === undefined || ref === undefined) return;

    if (this.details.get(key)?.kind !== "ready")
      this.details.set(key, { kind: "loading" });

    this.requestUpdate();

    try {
      this.details.set(key, {
        kind: "ready",
        detail: await ("sha" in ref
          ? fetchCommit(server, ref)
          : fetchCompare(server, ref)),
      });
    } catch (error) {
      if (this.details.get(key)?.kind !== "ready")
        this.details.set(key, {
          kind: "failed",
          message:
            error instanceof Refused
              ? error.message
              : "sha" in ref
                ? "The commit couldn't be read."
                : "The comparison couldn't be read.",
        });
    }

    this.requestUpdate();
  }

  private chooseScope(event: Event) {
    const chosen = valueOf(event);

    this.scope = Option.getOrElse(decodeCoordinator(chosen), () => everything);
    this.repo = undefined;
    this.repos = [];
    keepRepoInAddress(undefined);
  }

  private chooseRepo(event: Event) {
    this.repo = Option.getOrUndefined(decodeRepo(valueOf(event)));
    keepRepoInAddress(this.repo);
  }

  /** Back to every commit, not only those since the time the sheet was opened with. */
  private anyTime() {
    this.since = undefined;
    keepSinceInAddress(undefined);
  }

  private bar() {
    return html`<div class="bar" role="group" aria-label="Commit filters">
      <gw-select
        size="small"
        label="Coordinator"
        label-hidden
        data-filter="coordinator"
        .value=${this.scope ?? everything}
        .options=${options([
          { value: everything, label: "Every coordinator" },
          ...inOrder(this.coordinators, this.homeCoordinator.value).map(
            (found) => ({
              value: found.id,
              label: found.name,
              mark: markFor(this.marks.value, found.id, found.name),
            }),
          ),
        ])}
        @change=${(event: Event) => this.chooseScope(event)}
      ></gw-select>
      <gw-select
        size="small"
        label="Repository"
        label-hidden
        data-filter="repo"
        .value=${this.repo ?? everything}
        .options=${options([
          { value: everything, label: "Any repository" },
          ...[
            ...new Set([
              ...this.repos,
              ...(this.repo === undefined ? [] : [this.repo]),
            ]),
          ]
            .toSorted()
            .map((repo) => ({
              value: repo,
              label: repo,
              mark: markFor(this.marks.value, repo, repo),
            })),
        ])}
        @change=${(event: Event) => this.chooseRepo(event)}
      ></gw-select>
      ${
        this.since === undefined
          ? nothing
          : html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              toggle
              pressed
              data-filter="since"
              title="Show every commit"
              @click=${() => this.anyTime()}
              >Since ${whenText(this.since, Date.now())}</gw-button
            >`
      }
      <gw-chip size="small" data-count
        >${this.commits.length}${this.next === undefined ? "" : "+"}
        commits</gw-chip
      >
    </div>`;
  }

  private row(commit: Commit, now: number, tabbable: boolean, named: boolean) {
    const key = keyOf(commit);

    return html`<li
      class="item"
      data-row=${key}
      aria-current=${this.picks.selected === key ? "true" : nothing}
      @click=${() => this.picks.pick(key)}
    >
      <button
        type="button"
        class="open"
        data-open=${key}
        tabindex=${tabbable ? 0 : -1}
        title=${commit.subject}
      >
        <span class="title">${commit.subject}</span>
      </button>
      <gw-chip
        class="standing"
        size="xs"
        tone=${standingTone[commit.standing]}
        data-standing=${commit.standing}
        >${standingLabel[commit.standing]}</gw-chip
      >
      <div class="meta">
        <span class="mono">${commit.sha.slice(0, 7)}</span>
        ${
          named
            ? html`<span
                >${withMark(
                  markFor(this.marks.value, commit.repo, commit.repo),
                  commit.repo,
                )}</span
              >`
            : nothing
        }
        <span>${commit.author}</span>
        <span title=${new Date(commit.at).toLocaleString()}
          >${timeText(commit.at, now)}</span
        >
        ${
          commit.behind === undefined
            ? nothing
            : html`<span data-behind>${commit.behind.join(", ")} behind</span>`
        }
      </div>
    </li>`;
  }

  /** One repository's changes since the time listed from, as one diff. */
  private rangeRow(range: CommitRange, tabbable: boolean, named: boolean) {
    const key = keyOf(range);
    const title = named ? `${range.repo}: all changes` : "All changes";

    return html`<li
      class="item"
      data-row=${key}
      aria-current=${this.picks.selected === key ? "true" : nothing}
      @click=${() => this.picks.pick(key)}
    >
      <button
        type="button"
        class="open"
        data-open=${key}
        tabindex=${tabbable ? 0 : -1}
        title=${title}
      >
        <span class="title">${title}</span>
      </button>
      <div class="meta">
        <span
          >${range.commits} ${range.commits === 1 ? "commit" : "commits"} as one
          diff</span
        >
      </div>
    </li>`;
  }

  private rows(now: number) {
    const tabbable = this.picks.tabbable();
    const named = showsRepository(this.repos, this.repo);

    const commits = html`<ul aria-label="Commits">
      ${repeat(this.commits, keyOf, (commit) =>
        this.row(commit, now, keyOf(commit) === tabbable, named),
      )}
    </ul>`;

    if (this.ranges.length === 0) return commits;

    return html`<h3 class="subheading">Changes together</h3>
      <ul aria-label="Changes together" data-ranges>
        ${repeat(this.ranges, keyOf, (range) =>
          this.rangeRow(range, keyOf(range) === tabbable, named),
        )}
      </ul>
      <h3 class="subheading">Commits</h3>
      ${commits}`;
  }

  private list(now: number) {
    this.picks.stops = [...this.ranges, ...this.commits].map(keyOf);

    return html`${this.bar()}
    ${
      this.error === undefined
        ? nothing
        : html`<gw-alert class="banner" tone="warning" data-error
            >${this.error}</gw-alert
          >`
    }
    ${
      this.failed.length === 0
        ? nothing
        : html`<gw-alert class="banner" tone="info" data-failed
            >Couldn't read ${this.failed.join(", ")}.</gw-alert
          >`
    }
    ${keyed(
      `${this.scope ?? ""}|${this.repo ?? ""}|${this.since ?? ""}`,
      html`<div class="scroll">
        ${
          this.loading && this.commits.length === 0
            ? html`<gw-skeleton-lines
                lines="6"
                aria-busy="true"
              ></gw-skeleton-lines>`
            : this.commits.length === 0 && this.error === undefined
              ? html`<gw-empty-state
                  class="empty"
                  data-empty
                  heading=${this.emptyText(now)}
                ></gw-empty-state>`
              : this.rows(now)
        }
        ${
          this.next === undefined
            ? nothing
            : html`<gw-button
                class="older"
                size="small"
                appearance="outlined"
                variant="neutral"
                data-action="older"
                ?loading=${this.paging}
                @click=${() => void this.read(true)}
                >Older commits</gw-button
              >`
        }
      </div>`,
    )}`;
  }

  private emptyText(now: number) {
    const where = this.repo === undefined ? "" : ` in ${this.repo}`;

    return this.since === undefined
      ? `No commits${where}`
      : `No commits${where} since ${whenText(this.since, now)}`;
  }

  private detail(now: number) {
    const picked = this.picks.selected;
    const ref = picked === undefined ? undefined : refOf(picked);

    if (picked === undefined || ref === undefined)
      return html`<gw-empty-state class="empty" heading="Pick a commit"
        >Its message and diff show here.</gw-empty-state
      >`;

    return commitDetail({
      picked: ref,
      state: this.details.get(picked) ?? { kind: "loading" },
      now,
      back: this.picks.backButton("Back to the commits"),
      marks: this.marks.value,
      onPick: (commit) => this.picks.pick(keyOf(commit)),
      onRetry: () => void this.readPicked(picked),
    });
  }

  override render() {
    const now = Date.now();

    return this.picks.render(this.list(now), this.detail(now));
  }
}

customElements.define("upkeep-commits", CommitsSheet);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-commits": CommitsSheet;
  }
}
