/**
 * The Commits sheet, `<upkeep-commits>`: every commit on the default branch of
 * a coordinator's repositories, or of every coordinator's, in one Groundwork
 * table with its repository (when there's more than one to show), short sha
 * (a link to GitHub), message, author, how long ago, and whether it is live
 * (with the connected machines still behind it, when there are any) or only
 * pushed. A coordinator and a repository narrow it; the right column's All
 * commits button opens it for the coordinator it follows, and `?repo=` in the
 * address opens it on one repository (across every coordinator unless
 * `?coordinator=` picks one), the address following the filter as it changes.
 * The server pages the commits (plain HTTP, as the column's are,
 * `client.ts`): the table asks for the next page as its last rows come into
 * view, and the older commits are read from GitHub as they are asked for.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import type { TableColumn } from "@timmo001/groundwork-ui/gw-table.ts";
import { Effect, Option, Schema } from "effect";
import { css, html, nothing, type PropertyValues } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { Clock } from "../live/support.ts";
import { fetchCommits } from "../needs/client.ts";
import { webLink } from "../needs/view.ts";
import { Sheet, sheetStyles, valueOf } from "../search/sheet.ts";
import { serverContext } from "../shell/contexts.ts";
import { Refused, serverOf } from "../shell/plain-http.ts";
import type { Remote } from "../shell/remote.ts";
import {
  followRepoInAddress,
  keepRepoInAddress,
  repoInAddress,
} from "../shell/repo-param.ts";
import {
  appended,
  type CommitRow,
  rowOf,
  showsRepository,
  standingLabel,
  standingTone,
  timeText,
} from "./view.ts";

/** The choice in a select that is no filter. */
const everything = "all";

const decodeCoordinator = Schema.decodeUnknownOption(CoordinatorId);
const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

const options = (list: ReadonlyArray<{ value: string; label: string }>) => list;

/** The sha, a link to the commit on GitHub, as the table draws it. */
const shaCell = (row: CommitRow) => {
  const link = webLink(row.url);
  const code = document.createElement("code");

  code.textContent = row.sha;
  code.style.fontFamily = "var(--gw-font-mono)";

  if (link === undefined) return code;

  const anchor = document.createElement("a");

  anchor.href = link;
  anchor.target = "_blank";
  anchor.rel = "noopener";
  anchor.title = "Open on GitHub";
  anchor.style.color = "var(--gw-color-accent)";
  anchor.append(code);

  return anchor;
};

/** Live, pushed or not live as a chip, with the machines behind it named after it when there are any. */
const standingCell = (row: CommitRow) => {
  const wrap = document.createElement("span");
  const chip = document.createElement("gw-chip");

  wrap.style.display = "inline-flex";
  wrap.style.gap = "var(--gw-space-2)";
  wrap.style.alignItems = "center";
  chip.setAttribute("size", "xs");
  chip.setAttribute("tone", standingTone[row.standing]);
  chip.dataset["standing"] = row.standing;
  chip.textContent = standingLabel[row.standing];
  wrap.append(chip);

  if (row.behind !== "") {
    const behind = document.createElement("span");

    behind.dataset["behind"] = "";
    behind.style.color = "var(--gw-color-text-secondary)";
    behind.style.fontSize = "var(--gw-font-size-xs)";
    behind.textContent = `${row.behind} behind`;
    wrap.append(behind);
  }

  return wrap;
};

export class CommitsSheet extends Sheet {
  static override readonly properties = {
    rows: { state: true },
    next: { state: true },
    repos: { state: true },
    failed: { state: true },
    coordinators: { state: true },
    scope: { state: true },
    repo: { state: true },
    loading: { state: true },
    error: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      .bar {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        margin-block-end: var(--gw-space-3);
      }

      .bar gw-select {
        flex: 1 1 12rem;
        min-width: 0;
        max-width: 20rem;
      }

      .bar gw-chip {
        margin-inline-start: auto;
      }

      gw-alert {
        margin-block-end: var(--gw-space-3);
      }

      gw-table {
        --gw-table-max-height: max(20rem, calc(100dvh - 12rem));
      }
    `,
  ];

  declare private rows: ReadonlyArray<CommitRow>;
  declare private next: string | undefined;
  declare private repos: ReadonlyArray<RepoSlug>;
  declare private failed: ReadonlyArray<RepoSlug>;
  declare private coordinators: ReadonlyArray<Coordinator>;
  /** The coordinator whose repositories are listed; every coordinator's when it's left out. Unset until the sheet knows which. */
  declare private scope: CoordinatorId | "all" | undefined;
  declare private repo: RepoSlug | undefined;
  declare private loading: boolean;
  declare private error: string | undefined;

  private readonly server = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  private seenTarget: unknown;
  /** The filters the rows on screen were read for, so a change of either reads again. */
  private readFor: string | undefined;
  private reading: AbortController | undefined;
  private stopFollowing: (() => void) | undefined;

  constructor() {
    super();
    new Clock(this);
    this.rows = [];
    this.next = undefined;
    this.repos = [];
    this.failed = [];
    this.coordinators = [];
    this.scope = undefined;
    this.repo = undefined;
    this.loading = true;
    this.error = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.stopFollowing = followRepoInAddress("commits", (repo) => {
      this.repo = repo;
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopFollowing?.();
    this.stopFollowing = undefined;
    this.reading?.abort();
    this.reading = undefined;
    this.readFor = undefined;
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
   * What the sheet was opened for, once: the coordinator and repository asked
   * for, else the repository the address names (across every coordinator,
   * unless the address picks one), else the coordinator the column follows.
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
    keepRepoInAddress(this.repo);
  }

  protected override willUpdate(changed: PropertyValues) {
    super.willUpdate(changed);
    this.settle();

    const filters = `${this.scope ?? ""}|${this.repo ?? ""}`;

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
    this.dataset["load"] = this.loading ? "loading" : "ready";
    this.dataset["rows"] = String(this.rows.length);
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

    if (!older) {
      this.rows = [];
      this.next = undefined;
      this.failed = [];
      this.loading = true;
      this.error = undefined;
    }

    try {
      const list = await fetchCommits(
        server,
        {
          coordinator: this.scope === everything ? undefined : this.scope,
          repo: this.repo,
          before: older ? this.next : undefined,
        },
        controller.signal,
      );

      if (controller.signal.aborted) return;

      const page = list.commits.map(rowOf);

      this.rows = older ? appended(this.rows, page) : page;
      this.next = list.next;
      this.repos = list.repos;
      this.failed = list.failed.map((each) => each.repo);
      this.error = undefined;
    } catch (error) {
      if (controller.signal.aborted) return;

      this.error =
        error instanceof Refused
          ? error.message
          : "The commits couldn't be read.";
      this.next = undefined;
    } finally {
      if (this.reading === controller) {
        this.reading = undefined;
        this.loading = false;
      }
    }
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

  private columns(now: number): ReadonlyArray<TableColumn<CommitRow>> {
    return [
      ...(showsRepository(this.repos, this.repo)
        ? [{ id: "repo", header: "Repository", sortable: false }]
        : []),
      {
        id: "sha",
        header: "Commit",
        sortable: false,
        cell: shaCell,
      },
      { id: "subject", header: "Message", sortable: false, wide: true },
      { id: "author", header: "Author", sortable: false },
      {
        id: "at",
        header: "When",
        sortable: false,
        cell: (row) => timeText(row.at, now),
      },
      {
        id: "standing",
        header: "Status",
        sortable: false,
        cell: standingCell,
      },
    ];
  }

  override render() {
    const now = Date.now();

    return html`<div class="bar" role="group" aria-label="Commit filters">
        <gw-select
          size="small"
          label="Coordinator"
          label-hidden
          data-filter="coordinator"
          .value=${this.scope ?? everything}
          .options=${options([
            { value: everything, label: "Every coordinator" },
            ...this.coordinators.map((found) => ({
              value: found.id,
              label: found.name,
            })),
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
              })),
          ])}
          @change=${(event: Event) => this.chooseRepo(event)}
        ></gw-select>
        <gw-chip size="small" data-count
          >${this.rows.length}${this.next === undefined ? "" : "+"}
          commits</gw-chip
        >
      </div>
      ${
        this.error === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-error>${this.error}</gw-alert>`
      }
      ${
        this.failed.length === 0
          ? nothing
          : html`<gw-alert tone="info" data-failed
              >Couldn't read ${this.failed.join(", ")}.</gw-alert
            >`
      }
      ${
        this.loading && this.rows.length === 0
          ? html`<gw-skeleton-lines
              lines="6"
              aria-busy="true"
            ></gw-skeleton-lines>`
          : keyed(
              `${this.scope ?? ""}|${this.repo ?? ""}`,
              html`<gw-table
                contained
                scroll-edges
                search="never"
                label="Commits"
                row-key="key"
                empty-label=${this.repo === undefined ? "No commits" : `No commits in ${this.repo}`}
                .columns=${this.columns(now)}
                .rows=${this.rows}
                ?more=${this.next !== undefined}
                @more=${() => void this.read(true)}
              ></gw-table>`,
            )
      }`;
  }
}

customElements.define("upkeep-commits", CommitsSheet);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-commits": CommitsSheet;
  }
}
