/**
 * `upkeep-attention`: what needs you on GitHub, in place of a daily brief.
 * Pull requests and issues by section, each in its own section's order:
 * what needs you, the review queue, what's blocked, what's going stale and
 * what waits on others, with the rest folded away under Watching. Each row
 * is compact: the title and a row of tags, a line of where and who, and the
 * agent's note, with its actions showing on hover. A filter splits work from
 * personal, defaulting by whether it's work time. Opening the page notes the
 * visit and queues a collection when the last one is old.
 */
import { Domain } from "@upkeep/api";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import type {
  TableColumn,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import { firstMachine, hereOf, machinesFor, pickMachine } from "./machines.ts";
import {
  phArrowClockwise,
  phArrowsLeftRight,
  phBriefcase,
  phChatCircle,
  phCheck,
  phCheckCircle,
  phDotsThreeVertical,
  phEnvelopeOpen,
  phEye,
  phEyeClosed,
  phEyeSlash,
  phGithubLogo,
  phPlay,
  phRobot,
  phRocketLaunch,
  phSquaresFour,
  phUser,
  phWarningCircle,
} from "./icons.ts";
import {
  chosen,
  empty,
  externalLink,
  icon,
  shared,
  octicon,
  repoLink,
  skeletonRows,
  time,
  trackedOf,
  view,
  written,
} from "./ui.ts";
import {
  octBell,
  octComment,
  octIssueOpened,
  octPullRequest,
  octPullRequestDraft,
} from "./octicons.ts";
import { type CellContent, type CellSize, cell } from "./upkeep-cell.ts";
import {
  agents,
  attention,
  attentionItemHref,
  chatHref,
  commentAttention,
  here,
  hideAttention,
  jobs,
  launchIssue,
  markNotificationRead,
  navigate,
  openAttention,
  releaseHref,
  releasesHref,
  releasesPage,
  repos,
  runHref,
  runs,
  shepherdPrHref,
  startAgent,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-notes.ts";
import { aside, defaultScope, inScope, type Scope } from "./summary.ts";
import {
  checksIcons,
  checksTone,
  folded,
  labelStyle,
  order,
  placesFor,
  plainLabel,
  reviewWords,
  sections,
  signalColor,
  workspaceName,
} from "./attention-shared.ts";

const scopes: ReadonlyArray<{
  readonly value: Scope;
  readonly label: string;
  readonly icon: string;
}> = [
  { value: "work", label: "Work", icon: phBriefcase },
  { value: "personal", label: "Personal", icon: phUser },
  { value: "all", label: "All", icon: phSquaresFour },
];

/** Where a folded section's panel keeps whether it's open. */
const sectionKey = (id: string) => `upkeep.attention.section.${id}`;

const isScope = (value: string): value is Scope =>
  scopes.some((scope) => scope.value === value);

/** A name without case, spaces or punctuation, for telling two apart. */
const bare = (name: string) => name.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

/** A table column's cell, drawn from the row's own record by its ID. */
const drawFrom =
  <T>(byId: ReadonlyMap<string, T>) =>
  (content: (each: T) => CellContent, size: CellSize) =>
  (row: TableRow) => {
    const each = byId.get(String(row.id));

    return cell(each === undefined ? "" : content(each), size);
  };

/** What moved on items, or their going, as a table of its own. */
const changeTable = (
  changes: ReadonlyArray<Domain.AttentionChange>,
  label: string,
) => {
  const draw = drawFrom(
    new Map(changes.map((change, index) => [String(index), change])),
  );

  const columns: TableColumn[] = [
    {
      id: "repo",
      header: "Repository",
      cell: draw((change) => change.repo, "fit"),
    },
    {
      id: "title",
      header: "Item",
      wide: true,
      cell: draw((change) => externalLink(change.url, change.title), "fill"),
    },
    {
      id: "what",
      header: "What moved",
      sortable: false,
      cell: draw(
        (change) =>
          change.gone
            ? [html`<gw-chip size="xs" tone="success">Gone</gw-chip>`]
            : change.what.map(
                (what) => html`<gw-chip size="xs">${what}</gw-chip>`,
              ),
        "fit",
      ),
    },
    {
      id: "at",
      header: "When",
      searchable: false,
      cell: draw((change) => time(change.at), "fit"),
    },
  ];

  return html`<gw-table
    label=${label}
    contained
    row-key="id"
    sort="at"
    descending
    search-label="Search"
    .columns=${columns}
    .rows=${changes.map((change, index) => ({
      id: String(index),
      repo: change.repo,
      title: change.title,
      what: change.gone ? "Gone" : change.what.join(", "),
      at: change.at,
    }))}
  ></gw-table>`;
};

/** Something to narrow the page by, and how many items in scope have it. */
interface Counted {
  readonly key: string;
  readonly name: string;
  readonly count: number;
}

/** What the items have, counted, most first, then by name. */
const countedBy = (
  items: ReadonlyArray<Domain.AttentionItem>,
  keys: (
    item: Domain.AttentionItem,
  ) => ReadonlyArray<{ readonly key: string; readonly name: string }>,
): Array<Counted> => {
  const counts = new Map<string, Counted>();

  for (const item of items) {
    for (const { key, name } of new Map(
      keys(item).map((each) => [each.key, each]),
    ).values()) {
      counts.set(key, {
        key,
        name,
        count: (counts.get(key)?.count ?? 0) + 1,
      });
    }
  }

  return [...counts.values()].toSorted(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
};

/** How long a finished agent start shows on its item. */
const startShownFor = 10 * 60_000;

/** How long a start waits for the server's answer before it's let go. */
const pendingFor = 30_000;

export class UpkeepAttention extends LitElement {
  static override styles = [
    shared,
    css`
      .when,
      .meta {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      ul {
        margin: 0;
        padding: 0;
        list-style: none;
      }

      /* Rows read like GitHub's pull request and issue lists, compacted:
         the state icon beside the title, up to two lines, with checks and
         comments at the end; one line that never wraps, of where and who,
         the tags and the actions; then the agent's note */
      .items li {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: 2px var(--gw-space-2);
        padding: var(--gw-space-2) 0;
      }

      .items li > .state {
        grid-row: 1 / span 3;
        align-self: start;
      }

      .line {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        min-width: 0;
      }

      .line > .row-title {
        display: -webkit-box;
        flex: 1 1 auto;
        overflow: hidden;
        min-width: 0;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }

      .stats {
        display: inline-flex;
        flex: none;
        gap: var(--gw-space-2);
        align-items: center;
        margin-left: auto;
        font-size: var(--gw-font-size-s);
      }

      /* Where and who keep their room; the tags take what's left on the same
         line, or a line of their own when too little is, never wrapping
         within it; the actions sit at the end */
      .second {
        flex-wrap: wrap;
        row-gap: 2px;
      }

      .second > .meta {
        flex: 0 1 auto;
        flex-wrap: nowrap;
        overflow: hidden;
        max-width: 100%;
        min-width: 0;
        white-space: nowrap;
      }

      .tag-row {
        display: flex;
        flex: 1 1 14rem;
        gap: var(--gw-space-1);
        align-items: flex-start;
        min-width: min(14rem, 100%);
      }

      /* One row of whole tags: those that don't fit wrap onto a second row
         that's cut off, and +N counts them, so no tag shows cut in half.
         Opened, the row grows to every tag, wrapped, and shrinks back */
      .tags {
        display: flex;
        flex: 0 1 auto;
        flex-wrap: wrap;
        gap: 1rem var(--gw-space-1);
        align-items: center;
        overflow: hidden;
        /* One pill: 18px of text and its border */
        height: 20px;
        min-width: 0;
        interpolate-size: allow-keywords;
        transition:
          height 180ms ease-out,
          row-gap 180ms ease-out;
      }

      .tag-row.expanded > .tags {
        row-gap: var(--gw-space-1);
        height: auto;
      }

      @media (prefers-reduced-motion: reduce) {
        .tags {
          transition: none;
        }
      }

      .tags > * {
        flex: none;
        white-space: nowrap;
      }

      .more-tags {
        flex: none;
      }

      /* Every tag shows once opened, so +N steps aside, keeping its room */
      .tag-row.expanded > .more-tags {
        visibility: hidden;
      }

      /* On the title's line, after the checks and comments, so a phone,
         which always shows them, doesn't give them a line of their own */
      .line > .actions {
        position: relative;
        display: flex;
        flex: none;
        gap: 0;
        align-items: center;
      }

      /* A narrow list, such as on a phone, gives the title the room: the
         checks show as their icon, and GitHub is in the row's menu */
      .items {
        container-type: inline-size;
      }

      @container (width < 32rem) {
        .actions > .github,
        .checks > .count {
          display: none;
        }
      }

      .extra {
        display: flex;
        flex-direction: column;
        gap: 2px;
        grid-column: 2;
        min-width: 0;
      }

      .extra:empty {
        display: none;
      }

      /* Actions wait for a hover, or for keyboard focus inside the row, so
         a list of rows stays quiet; a screen without hover always shows
         them, as two small buttons */
      @media (hover: hover) {
        .line > .actions {
          opacity: 0;
          transition: opacity 120ms ease-out;
        }

        .items li:hover .line > .actions,
        .items li:focus-within .line > .actions {
          opacity: 1;
        }
      }

      /* The Start agent picker opens from the row's menu, so it stays out of
         sight; its list opens in the top layer, which the clip doesn't hide */
      .start {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
      }

      /* The agent's note on one line, all of it in its tooltip */
      .note {
        display: flex;
        gap: var(--gw-space-1);
        align-items: center;
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .note-text {
        overflow: hidden;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .more-tags {
        padding: 0 7px;
        border: 1px solid var(--gw-color-border);
        border-radius: 2em;
        background: none;
        color: var(--gw-color-text-secondary);
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        cursor: pointer;
      }

      .more-tags:hover,
      .more-tags:focus-visible {
        color: var(--gw-color-text-strong);
      }

      .items li + li {
        border-top: 1px solid var(--gw-color-border-quiet);
      }

      .state {
        display: inline-flex;
        margin-top: 0.2em;
      }

      .state .icon,
      .comments .icon,
      .checks .icon {
        width: 16px;
        height: 16px;
      }

      /* GitHub's own colours, as its light and dark themes draw them */
      .state.open {
        color: light-dark(#1a7f37, #3fb950);
      }

      .state.draft {
        color: light-dark(#59636e, #9198a1);
      }

      .state.notification {
        color: var(--gw-color-text-secondary);
      }

      .row-title {
        color: var(--gw-color-text-strong);
        font-weight: 600;
        text-decoration: none;
        overflow-wrap: anywhere;
      }

      .row-title:hover,
      .row-title:focus-visible {
        color: light-dark(#0969da, #4493f8);
        text-decoration: underline;
      }

      .meta .avatar {
        width: 16px;
        height: 16px;
        border-radius: 50%;
        vertical-align: text-bottom;
      }

      .checks {
        display: inline-flex;
        gap: 2px;
        align-items: center;
      }

      .checks.pass {
        color: light-dark(#1a7f37, #3fb950);
      }

      .checks.fail {
        color: light-dark(#d1242f, #f85149);
      }

      .checks.pending {
        color: light-dark(#9a6700, #d29922);
      }

      /* A picker that acts on a pick sits in a row of buttons, so it takes
         only the room its label and value need */
      .action-picker {
        width: auto;
      }

      .filters {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
      }

      .label {
        padding: 0 7px;
        border: 1px solid
          light-dark(
            transparent,
            color-mix(in srgb, var(--label) 30%, transparent)
          );
        border-radius: 2em;
        background: light-dark(
          var(--label),
          color-mix(in srgb, var(--label) 18%, transparent)
        );
        color: light-dark(
          var(--label-ink),
          color-mix(in oklab, var(--label) 70%, white)
        );
        font-size: 12px;
        font-weight: 500;
        line-height: 18px;
        white-space: nowrap;
      }

      .comments {
        display: inline-flex;
        gap: var(--gw-space-1);
        align-items: center;
        color: var(--gw-color-text-secondary);
      }

      /* The unreleased changes' row links cover their rows, which only a
         positioned row holds */
      .unreleased::part(row) {
        position: relative;
      }

      gw-table {
        --gw-table-max-height: 24rem;
      }

      .meta {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
        align-items: center;
      }

      .description {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .context {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        margin: 0;
        font-size: var(--gw-font-size-s);
      }

      .context > span {
        flex: 1 1 20ch;
        min-width: 0;
      }

      .context > .icon {
        color: var(--gw-color-text-secondary);
      }

      /* A review write-up's longer read, folded under its note */
      .detail {
        font-size: var(--gw-font-size-s);
      }

      .detail > summary {
        cursor: pointer;
        color: var(--gw-color-text-secondary);
      }

      .context.failed > .icon {
        color: var(--gw-color-danger);
      }

      .pending {
        color: var(--gw-color-text-secondary);
      }

      /* The scope and Collect controls drop below the title when they don't
         fit beside it, rather than squeezing it */
      gw-page-header {
        flex-wrap: wrap;
      }
    `,
  ];

  readonly #attention = new AtomController(this, () => attention, always);

  readonly #unreleased = new AtomController(this, () => releasesPage);

  readonly #jobs = new AtomController(this, () => jobs, always);

  /** The scope picked, or none to follow work time. */
  #scope: Scope | undefined;

  /** The area the page is narrowed to, by its ID, or every area. */
  #area: string | null = null;

  /** The label the page is narrowed to, in lower case, or any label. */
  #label: string | null = null;

  /** Your latest comments, shown on what each is about. */
  #comments: ReadonlyArray<Domain.AttentionComment> = [];

  #prompt: GwPopover | undefined;

  #promptInput: GwInput | undefined;

  /** What to do with the text the prompt asked for, once saved. */
  #onSave: ((text: string) => void) | undefined;

  /** Ask for a line of text beside the control clicked, such as a name. */
  #ask(
    event: Event,
    heading: string,
    label: string,
    value: string,
    save: (text: string) => void,
  ) {
    if (this.#prompt === undefined || this.#promptInput === undefined) return;

    this.#prompt.heading = heading;
    this.#promptInput.label = label;
    this.#promptInput.value = value;
    this.#onSave = save;
    this.#prompt.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  #asked() {
    const text = this.#promptInput?.value.trim() ?? "";

    if (
      this.#prompt?.returnValue === "save" &&
      (text !== "" || this.#optional)
    ) {
      this.#onSave?.(text);
    }

    this.#onSave = undefined;
    this.#optional = false;
  }

  /** Whether the prompt open now saves with nothing typed. */
  #optional = false;

  /** Workers that can open an agent, and the one used last here. */
  readonly #agents = new AtomController(this, () => agents, always);

  readonly #here = new AtomController(this, () => here);

  /** The machine switched to on this visit, over the one offered first. */
  #worker: string | undefined;

  /** The tracked repositories, offered as places to start an agent. */
  readonly #repos = new AtomController(this, () => repos);

  /**
   * The latest command runs, for how each agent start is going. They're
   * polled while one is on its way, and left alone otherwise.
   */
  readonly #commands = new AtomController(
    this,
    () => runs("command"),
    (result) =>
      this.#starting.size > 0 ||
      (AsyncResult.isSuccess(result) &&
        result.value.some(
          (each) =>
            each.command?.kind === "start-agent" &&
            (each.state === "queued" || each.state === "running"),
        )),
  );

  /**
   * Starts asked for here that the server hasn't answered yet, by what
   * they're on, with the latest run on it then and when, so the click shows
   * at once.
   */
  readonly #starting = new Map<
    string,
    { readonly before: string | null; readonly at: number }
  >();

  /** The agent starts on an item, newest first. */
  #startsOn(url: string) {
    const result = this.#commands.value;

    if (!AsyncResult.isSuccess(result)) return [];

    return result.value.filter((each) => {
      const command = each.command;

      return command?.kind === "start-agent" && command.url === url;
    });
  }

  /** The tracked repositories, or none before they've loaded. */
  #tracked() {
    return AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];
  }

  /**
   * What a row calls its repository: your list's name for it, the name or
   * title it's tracked by, or its own name tidied.
   */
  #workspaceOf(item: Domain.AttentionItem) {
    return workspaceName(item, this.#tracked());
  }

  /**
   * Where an agent can start on an item: its repository first, as
   * suggested, then Upkeep, to move or sort issues from, then every other
   * tracked repository.
   */
  #places(url: string) {
    const page = this.#attention.value;

    const item = AsyncResult.isSuccess(page)
      ? page.value.items.find((each) => each.url === url)
      : undefined;

    return placesFor(item?.repo, this.#tracked());
  }

  /**
   * The workers that can open an agent, and the one an agent starts on: one
   * switched to on this visit, then this machine, then the rest.
   */
  #launchers() {
    const result = this.#agents.value;

    const workers = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "launch")
      : [];

    const worker =
      workers.find((each) => each === this.#worker) ??
      firstMachine(workers, hereOf(this.#here.value));

    return { workers, worker };
  }

  /**
   * Start an agent on an item: a searchable picker of where to start it,
   * the item's own repository suggested first, then a prompt for what to ask
   * it, which can be left empty for a look at where it stands. It starts on
   * the worker used last here, with the others offered under the places.
   * The row's menu opens it too, which is how a phone reaches it.
   */
  #launchIssue(event: Event, item: Domain.AttentionItem) {
    const number = item.number;

    if (number === null) return;

    this.#ask(
      event,
      `Launch ${item.repo}#${number} in coordinator`,
      "Optional guidance for the general agent, or leave empty",
      "",
      (text) => {
        const ask = text.trim();

        registry.set(launchIssue, {
          repo: item.repo,
          number,
          title: item.title,
          url: item.url,
          ...(ask !== "" && { ask }),
        });
        navigate(chatHref);
      },
    );
    this.#optional = true;
  }

  #startPicker(item: Domain.AttentionItem) {
    if (item.kind === "issue" && item.number !== null) {
      return html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${phRocketLaunch}
        title="Hand this issue to the general agent"
        @click=${(event: Event) => this.#launchIssue(event, item)}
        >Launch</gw-button
      >`;
    }

    const { url } = item;
    const { workers, worker } = this.#launchers();

    if (worker === undefined) return nothing;

    const [latest] = this.#startsOn(url);

    const busy =
      this.#starting.has(url) ||
      latest?.state === "queued" ||
      latest?.state === "running";

    const start = (event: Event, repo: string, label: string) => {
      this.#ask(
        event,
        `Start an agent in ${label}`,
        "What to ask it, or leave empty for where it stands",
        "",
        (text) => {
          this.#starting.set(url, {
            before: latest?.id ?? null,
            at: Date.now(),
          });
          registry.set(startAgent, {
            worker,
            url,
            repo,
            prompt: text === "" ? null : text,
          });
          this.requestUpdate();
        },
      );
      this.#optional = true;
    };

    const places = this.#places(url);

    // It acts on a pick, so it goes back to empty after each
    return html`<gw-select
      class="action-picker start"
      size="small"
      label=${workers.length > 1 ? `Start agent on ${worker}` : "Start agent"}
      title=${`Open a coding agent on ${worker} with where this stands, in the repository you pick`}
      inline-label
      placeholder="in…"
      search="always"
      search-label="Search repositories"
      ?disabled=${busy}
      .value=${""}
      .options=${[
        ...places,
        ...workers
          .filter((each) => each !== worker)
          .map((each) => ({
            value: `worker:${each}`,
            label: `Use ${each} instead`,
            icon: phArrowsLeftRight,
            group: "Worker",
          })),
      ]}
      @change=${(event: Event) => {
        const select =
          event.currentTarget instanceof GwSelect
            ? event.currentTarget
            : undefined;

        const value = select?.value ?? "";

        if (select !== undefined) select.value = "";

        if (value.startsWith("worker:")) {
          this.#worker = value.slice("worker:".length);
          pickMachine(this.#worker);
          this.requestUpdate();

          return;
        }

        const place = places.find((each) => each.value === value);

        if (place !== undefined) start(event, place.value, place.label);
      }}
    ></gw-select>`;
  }

  /**
   * How the latest agent start on an item is going: on its way to a worker,
   * waiting for one, starting, started or failed, with its run. A finished
   * one shows for a few minutes.
   */
  #startStatus(url: string) {
    const [latest] = this.#startsOn(url);
    const pending = this.#starting.get(url);

    // The server has answered once a newer run than the one before shows; a
    // request that never got there stops waiting after a while
    if (
      pending !== undefined &&
      ((latest !== undefined && latest.id !== pending.before) ||
        Date.now() - pending.at > pendingFor)
    ) {
      this.#starting.delete(url);
    }

    if (this.#starting.has(url)) {
      return html`<p class="context">
        <gw-spinner size="small" label="Starting"></gw-spinner>
        <span>Asking for an agent…</span>
      </p>`;
    }

    if (latest === undefined) return nothing;

    const command = latest.command;

    const where =
      command?.kind === "start-agent" && command.repo !== undefined
        ? ` in ${command.repo}`
        : "";

    const on =
      latest.worker ?? (command?.kind === "start-agent" ? command.worker : "");

    const link = html`<a href=${runHref(latest.id)}>Run</a>`;

    if (latest.state === "queued") {
      return html`<p class="context">
        <gw-spinner size="small" label="Waiting"></gw-spinner>
        <span>Waiting for ${on} to pick up the agent${where}. ${link}</span>
      </p>`;
    }

    if (latest.state === "running") {
      return html`<p class="context">
        <gw-spinner size="small" label="Starting"></gw-spinner>
        <span
          >${on} is gathering the brief and opening the agent${where}.
          ${link}</span
        >
      </p>`;
    }

    if (
      latest.finishedAt === null ||
      Date.now() - latest.finishedAt > startShownFor
    ) {
      return nothing;
    }

    return latest.state === "succeeded"
      ? html`<p class="context">
          ${icon(phCheckCircle)}
          <span
            >Agent started${where} on ${on} ${time(latest.finishedAt)}.
            ${link}</span
          >
        </p>`
      : html`<p class="context failed">
          ${icon(phWarningCircle)}
          <span
            >Couldn't start the agent${where}: ${latest.error ?? latest.state}.
            ${link}</span
          >
        </p>`;
  }

  /** The popover the prompts share, kept outside the page header. */
  #promptPopover() {
    return html`<gw-popover
      ${ref((element) => {
        this.#prompt = element instanceof GwPopover ? element : undefined;
      })}
      @close=${() => this.#asked()}
    >
      <gw-input
        ${ref((element) => {
          this.#promptInput = element instanceof GwInput ? element : undefined;
        })}
      ></gw-input>
      <gw-button slot="actions" size="small" value="save" icon=${phCheck}
        >Save</gw-button
      >
    </gw-popover>`;
  }

  /** Each row's line of tags, as drawn, for counting what doesn't fit. */
  readonly #tagRows = new Set<Element>();

  /** Counts each row's tags again when the page changes width. */
  readonly #resized = new ResizeObserver(() => this.#countTags());

  /** A press anywhere but an open row of tags closes it. */
  readonly #pressedAway = (event: PointerEvent) => {
    const path = event.composedPath();

    for (const row of this.#tagRows) {
      if (row.classList.contains("expanded") && !path.includes(row)) {
        this.#close(row);
      }
    }
  };

  override connectedCallback() {
    super.connectedCallback();
    registry.set(openAttention, undefined);
    this.#resized.observe(this);
    document.addEventListener("pointerdown", this.#pressedAway);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#resized.disconnect();
    document.removeEventListener("pointerdown", this.#pressedAway);
  }

  /** Grow a row of tags to every one of them, when some are out of sight. */
  #open(row: EventTarget | null) {
    if (!(row instanceof Element) || !row.classList.contains("overflowing")) {
      return;
    }

    row.classList.add("expanded");
    row.querySelector(".more-tags")?.setAttribute("aria-expanded", "true");
  }

  /** Shrink a row of tags back to the one line. */
  #close(row: EventTarget | null) {
    if (!(row instanceof Element)) return;

    row.classList.remove("expanded");
    row.querySelector(".more-tags")?.setAttribute("aria-expanded", "false");
  }

  override updated() {
    // After the chips have drawn their own width
    requestAnimationFrame(() => this.#countTags());
  }

  /**
   * Each row's +N: how many of its tags wrapped past the one row that
   * shows, hidden when they all fit.
   */
  #countTags() {
    for (const row of this.#tagRows) {
      // A row the page has since dropped
      if (!row.isConnected) {
        this.#tagRows.delete(row);

        continue;
      }

      const tags = row.querySelector(".tags");
      const more = row.querySelector(".more-tags");

      if (!(tags instanceof HTMLElement) || !(more instanceof HTMLElement)) {
        continue;
      }

      // A tag that starts a line below the first wrapped out of sight, open
      // or not; tags of different heights sit a few pixels apart in a line
      const tops = [...tags.children].map(
        (child) => child.getBoundingClientRect().top,
      );

      const first = Math.min(...tops);
      const hidden = tops.filter((top) => top - first > 12).length;

      more.hidden = hidden === 0;
      more.textContent = `+${hidden}`;
      row.classList.toggle("overflowing", hidden > 0);
    }
  }

  /** Whether the attention job is queued or running now. */
  #collecting() {
    const result = this.#jobs.value;

    if (!AsyncResult.isSuccess(result)) return false;

    const state = result.value.find((job) => job.id === "attention")?.lastRun
      ?.state;

    return state === "queued" || state === "running";
  }

  /** Your comments on an item or a group, and what the agent did about each. */
  #commentLines(about: (comment: Domain.AttentionComment) => boolean) {
    return this.#comments.filter(about).map(
      (comment) =>
        html`<p class="context">
          ${icon(phChatCircle)}
          <span
            >You said: ${comment.text}.
            ${
              comment.outcome === null
                ? html`<span class="pending">Waiting for the agent.</span>`
                : html`Agent: ${comment.outcome}`
            }</span
          >
        </p>`,
    );
  }

  /**
   * What the context agent says about an item, on one line clipped to the
   * row with all of it on hover, the review write-up's longer read folded
   * under it, then your comments with what it did about them.
   */
  #context(item: Domain.AttentionItem) {
    const { note } = item;

    const recheck =
      note?.recheckAt === null || note?.recheckAt === undefined
        ? ""
        : ` Recheck ${new Date(note.recheckAt).toLocaleDateString()}.`;

    const old =
      note === null || note.fingerprint === item.fingerprint
        ? ""
        : " (before its last change)";

    return html`
      ${
        note === null
          ? nothing
          : html`<p class="note" title=${`${note.text}${recheck}${old}`}>
              ${icon(phRobot)}
              <span class="note-text"
                >${note.text}${
                  recheck === "" && old === ""
                    ? nothing
                    : html`<span class="pending">${recheck}${old}</span>`
                }</span
              >
            </p>`
      }
      ${
        note?.detail === null || note?.detail === undefined
          ? nothing
          : html`<details class="detail">
              <summary>Agent's read</summary>
              ${written(note.detail)}
            </details>`
      }
      ${this.#commentLines((comment) => comment.url === item.url)}
    `;
  }

  /**
   * The row's actions behind one button, each saying what it does, so a
   * phone shows that too: Mark read, Hide, Start agent and Tell the agent.
   */
  #menu(item: Domain.AttentionItem) {
    const unread = item.notification?.unread === true;
    const canStart = this.#launchers().worker !== undefined;

    return html`<gw-menu-button
      size="small"
      appearance="plain"
      labels="hide"
      icon=${phDotsThreeVertical}
      label="More actions"
      title="Mark read, hide, start an agent or tell the agent"
      .items=${[
        {
          value: "github",
          label: "Open on GitHub",
          description: "Open it on GitHub, in a new tab",
          icon: phGithubLogo,
        },
        ...(unread
          ? [
              {
                value: "read",
                label: "Mark read",
                description:
                  "Clear its GitHub notification; it stays on this page",
                icon: phEnvelopeOpen,
              },
            ]
          : []),
        ...(item.hidden
          ? [
              {
                value: "show",
                label: "Show",
                description: "Put it back in its section",
                icon: phEye,
              },
            ]
          : [
              {
                value: "hide",
                label: "Hide",
                description: "Hide it until anything about it changes",
                icon: phEyeSlash,
              },
              {
                value: "hide-forever",
                label: "Hide forever",
                description:
                  "Never show it again, whatever changes; Show brings it back from the bottom of this page",
                icon: phEyeClosed,
              },
            ]),
        ...(item.kind === "issue" && item.number !== null
          ? [
              {
                value: "launch-issue",
                label: "Launch in coordinator",
                description: "Hand this issue to the general agent to work on",
                icon: phRocketLaunch,
              },
            ]
          : canStart
            ? [
                {
                  value: "agent",
                  label: "Start agent",
                  description:
                    "Open a coding agent with where it stands, in a repository you pick",
                  icon: phRocketLaunch,
                },
              ]
            : []),
        {
          value: "comment",
          label: "Tell the agent",
          description:
            "Give the context agent a note on it, such as what it waits on",
          icon: phChatCircle,
        },
      ]}
      @select=${(event: Event) => {
        const value = chosen(event);

        if (value === "github") {
          window.open(item.url, "_blank", "noopener,noreferrer");
        } else if (value === "read" && item.notification !== null) {
          registry.set(markNotificationRead, item.notification.id);
        } else if (value === "show") {
          registry.set(hideAttention, { url: item.url, hide: "shown" });
        } else if (value === "hide") {
          registry.set(hideAttention, { url: item.url, hide: "until-changed" });
        } else if (value === "hide-forever") {
          registry.set(hideAttention, { url: item.url, hide: "forever" });
        } else if (value === "launch-issue") {
          this.#launchIssue(event, item);
        } else if (value === "agent") {
          // The row's own picker, which a phone keeps out of sight
          const picker =
            event.currentTarget instanceof Element
              ? event.currentTarget
                  .closest("li")
                  ?.querySelector("gw-select.start")
              : null;

          if (picker instanceof GwSelect) picker.show();
        } else if (value === "comment") {
          this.#ask(
            event,
            "Tell the agent",
            "Such as: waiting on the December release",
            "",
            (text) => registry.set(commentAttention, { url: item.url, text }),
          );
        }
      }}
    ></gw-menu-button>`;
  }

  /** Standing instructions the agent follows, yours or from your comments. */
  #rules(page: Domain.Attention) {
    return html`<gw-section
      heading="Agent rules"
      count=${page.rules.length}
      collapsed
      storage-key=${sectionKey("rules")}
    >
      <gw-stack gap="s">
        <p class="description">
          Standing instructions the context agent follows on every run
        </p>
        <gw-card
          ><upkeep-notes
            scope="attention"
            empty="None yet. A comment that's a standing instruction becomes one."
          ></upkeep-notes
        ></gw-card>
      </gw-stack>
    </gw-section>`;
  }

  /**
   * Upkeep's read of it, then its labels as GitHub draws them, on one row
   * that never wraps: the first few, clipped to the room there is, then
   * `+N`. Hovering the row of tags, or pressing `+N`, as a phone can't
   * hover, opens a panel over the rows below with every one of them.
   */
  #tags(item: Domain.AttentionItem) {
    const tags = [
      ...item.signals.map((signal) => {
        const name = `${Domain.signalLabel(signal.kind)}${
          signal.detail === null ? "" : ` (${signal.detail})`
        }`;

        return {
          name,
          // A pill like the labels beside it, the same size
          drawn: html`<span
            class="label"
            style=${labelStyle(signalColor(signal.kind))}
            >${name}</span
          >`,
        };
      }),
      ...item.labels.map((label) => ({
        name: label,
        drawn: html`<span
          class="label"
          style=${labelStyle(item.github?.labelColors[label] ?? plainLabel)}
          >${label}</span
        >`,
      })),
    ];

    if (tags.length === 0) return nothing;

    // Every tag goes in the row; #countTags shows +N once some don't fit.
    // The pointer entering opens it and leaving closes it; a tap on +N does
    // on a touch screen, where a tap anywhere else closes it again
    return html`<span
      class="tag-row"
      ${ref((element) => {
        if (element !== undefined) this.#tagRows.add(element);
      })}
      @pointerenter=${(event: PointerEvent) => {
        if (event.pointerType === "mouse") this.#open(event.currentTarget);
      }}
      @pointerleave=${(event: PointerEvent) => {
        if (event.pointerType === "mouse") this.#close(event.currentTarget);
      }}
      @focusin=${(event: FocusEvent) => this.#open(event.currentTarget)}
      @focusout=${(event: FocusEvent) => {
        const row = event.currentTarget;

        if (
          !(row instanceof Element) ||
          !(event.relatedTarget instanceof Node) ||
          !row.contains(event.relatedTarget)
        ) {
          this.#close(row);
        }
      }}
    >
      <span class="tags">${tags.map((tag) => tag.drawn)}</span>
      <button
        class="more-tags"
        type="button"
        hidden
        title=${`Every tag: ${tags.map((tag) => tag.name).join(", ")}`}
        aria-expanded="false"
        @click=${(event: Event) => {
          const row =
            event.currentTarget instanceof Element
              ? event.currentTarget.closest(".tag-row")
              : null;

          if (row?.classList.contains("expanded")) this.#close(row);
          else this.#open(row);
        }}
      ></button>
    </span>`;
  }

  /**
   * The line under the title: its number, its repository by name, linking
   * to the repository's page when tracked, its area when that says more,
   * who opened it and when, and a review that's decided.
   */
  #meta(item: Domain.AttentionItem) {
    const { github } = item;
    const workspace = this.#workspaceOf(item);

    const review =
      github?.review === "APPROVED" || github?.review === "CHANGES_REQUESTED"
        ? reviewWords.get(github.review)
        : undefined;

    const parts = [
      ...(item.number === null ? [] : [html`#${item.number}`]),
      html`<span class="workspace" title=${item.repo}
        >${repoLink(item.repo, trackedOf(this.#repos.value), workspace)}</span
      >`,
      // An area that's only its repository's name again says nothing, how
      // ever it's written, such as app-voice-support for App Voice Support
      ...(item.kind === "notification" ||
      item.area.id === "other" ||
      [workspace, item.repo.split("/").at(-1) ?? ""].some(
        (name) => bare(name) === bare(item.area.name),
      )
        ? []
        : [
            html`<gw-chip size="small" tone="neutral" title="Area"
              >${item.area.name}</gw-chip
            >`,
          ]),
      this.#who(item),
      ...(review === undefined ? [] : [html`${review}`]),
      ...(item.shepherd === undefined
        ? []
        : [
            html`<a
              href=${shepherdPrHref(item.shepherd)}
              title="Shepherd looks after it: what it's fixing, and what it holds for you"
              >On Shepherd</a
            >`,
          ]),
    ];

    return parts.flatMap((part, index) =>
      index === 0
        ? [html`<span>${part}</span>`]
        : [html`<span aria-hidden="true">·</span>`, html`<span>${part}</span>`],
    );
  }

  /** Who opened it and when, or for a notification when it was last active. */
  #who(item: Domain.AttentionItem) {
    const { github } = item;

    if (github === null) return html`active ${time(item.activityAt)}`;

    if (item.author === null) return html`opened ${time(github.createdAt)}`;

    return html`${
      github.avatar === null
        ? nothing
        : html`<img
            class="avatar"
            src=${github.avatar}
            alt=""
            width="16"
            height="16"
            loading="lazy"
          />`
    }
    ${item.author} opened ${time(github.createdAt)}`;
  }

  /** Its checks and comment count, at the end of the title's line. */
  #stats(item: Domain.AttentionItem) {
    const checks = item.github?.checks ?? null;
    const comments = item.github?.comments ?? 0;

    return html`<span class="stats">
      ${
        checks === null || checks.total === 0
          ? nothing
          : html`<span
              class="checks ${checksTone(checks.state)}"
              title=${`${checks.passed} of ${checks.total} checks passed`}
              >${octicon(checksIcons[checksTone(checks.state)])}<span
                class="count"
                >${checks.passed}/${checks.total}</span
              ></span
            >`
      }
      ${
        comments === 0
          ? nothing
          : html`<span
              class="comments"
              title=${`${comments} comment${comments === 1 ? "" : "s"}`}
              >${octicon(octComment)} ${comments}</span
            >`
      }
    </span>`;
  }

  /** The state icon GitHub shows for it, in GitHub's colour. */
  #state(item: Domain.AttentionItem) {
    if (item.kind === "notification") {
      return html`<span class="state notification">${octicon(octBell)}</span>`;
    }

    if (item.kind === "issue") {
      return html`<span class="state open" title="Open issue"
        >${octicon(octIssueOpened)}</span
      >`;
    }

    const draft = item.signals.some((signal) => signal.kind === "draft");

    return draft
      ? html`<span class="state draft" title="Draft pull request"
          >${octicon(octPullRequestDraft)}</span
        >`
      : html`<span class="state open" title="Open pull request"
          >${octicon(octPullRequest)}</span
        >`;
  }

  /**
   * An item as a compact row: the title, up to two lines, with checks and
   * comments at the end; then one line that never wraps, of where and who,
   * its tags and, on hover, its actions; then the agent's note, your
   * comments and an agent start.
   */
  #item(item: Domain.AttentionItem) {
    // A pull request or issue opens its own page; anything else, GitHub
    const page = attentionItemHref(item.url);

    return html`<li>
      ${this.#state(item)}
      <div class="line">
        ${
          page === undefined
            ? html`<a
                class="row-title"
                href=${item.url}
                title=${item.title}
                target="_blank"
                rel="noopener noreferrer"
                >${item.title}</a
              >`
            : html`<a class="row-title" href=${page} title=${item.title}
                >${item.title}</a
              >`
        }
        ${this.#stats(item)}
        <div class="actions">
          <gw-button
            class="github"
            size="small"
            appearance="plain"
            variant="neutral"
            labels="hide"
            icon=${phGithubLogo}
            title="Open it on GitHub, in a new tab"
            ><a href=${item.url} target="_blank" rel="noopener noreferrer"
              >GitHub</a
            ></gw-button
          >
          ${this.#menu(item)} ${this.#startPicker(item)}
        </div>
      </div>
      <div class="line second">
        <div class="meta">${this.#meta(item)}</div>
        ${this.#tags(item)}
      </div>
      <div class="extra">
        ${this.#context(item)} ${this.#startStatus(item.url)}
      </div>
    </li>`;
  }

  /**
   * Go through, at the end of a section's heading: its first item's own
   * page, where Next and acting on an item carry on down the section.
   */
  #goThrough(items: ReadonlyArray<Domain.AttentionItem>) {
    const href = items
      .values()
      .map((item) => attentionItemHref(item.url))
      .find((each) => each !== undefined);

    return href === undefined
      ? nothing
      : html`<gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          icon=${phPlay}
          title="Open the first item here on its own page; Next, or acting on it, carries on down the section"
          ><a href=${href}>Go through</a></gw-button
        >`;
  }

  /** The latest release of each repository with something in scope. */
  #releases(
    page: Domain.Attention,
    shown: ReadonlyArray<Domain.AttentionItem>,
  ) {
    const repos = new Set(shown.map((item) => item.repo.toLowerCase()));

    const releases = page.releases.filter((release) =>
      repos.has(release.repo.toLowerCase()),
    );

    return releases.length === 0
      ? nothing
      : html`<gw-section
          heading="Latest releases"
          count=${releases.length}
          collapsed
          storage-key=${sectionKey("releases")}
        >
          <gw-stack gap="s">
            <p class="description">Of the repositories above, newest first</p>
            ${this.#releaseTable(page, releases)}
          </gw-stack>
        </gw-section>`;
  }

  #releaseTable(
    page: Domain.Attention,
    releases: Domain.Attention["releases"],
  ) {
    const draw = drawFrom(
      new Map(releases.map((release, index) => [String(index), release])),
    );

    const columns: TableColumn[] = [
      {
        id: "repo",
        header: "Repository",
        wide: true,
        cell: draw(
          (release) => repoLink(release.repo, trackedOf(this.#repos.value)),
          "fill",
        ),
      },
      {
        id: "tag",
        header: "Release",
        cell: draw((release) => externalLink(release.url, release.tag), "fit"),
      },
      {
        id: "seen",
        header: "Seen",
        searchable: false,
        cell: draw(
          (release) =>
            html`${time(release.seenAt)}${
              page.since !== null && release.seenAt > page.since
                ? html` <gw-chip size="xs" tone="accent">New</gw-chip>`
                : nothing
            }`,
          "fit",
        ),
      },
    ];

    return html`<gw-table
      label="Latest releases"
      contained
      row-key="id"
      sort="seen"
      descending
      search-label="Search releases"
      .columns=${columns}
      .rows=${releases.map((release, index) => ({
        id: String(index),
        repo: release.repo,
        tag: release.tag,
        seen: release.seenAt,
      }))}
    ></gw-table>`;
  }

  /**
   * The repositories whose changes since their last release are worth one,
   * each linking to its comparison on the Releases page.
   */
  #unreleasedSection() {
    const result = this.#unreleased.value;

    const waiting = AsyncResult.isSuccess(result)
      ? result.value.repos.filter((entry) => entry.needsRelease)
      : [];

    if (waiting.length === 0) return nothing;

    const draw = drawFrom(new Map(waiting.map((entry) => [entry.repo, entry])));

    const columns: TableColumn[] = [
      {
        id: "name",
        header: "Repository",
        wide: true,
        cell: draw(
          (entry) =>
            html`<a class="row-link" href=${releaseHref(entry.repo)}
              >${entry.name}</a
            >`,
          "fill",
        ),
      },
      {
        id: "suggestion",
        header: "Suggests",
        cell: draw(
          (entry) =>
            `${entry.snapshot?.suggestion ?? ""}${entry.stale ? ", stale" : ""}`,
          "fit",
        ),
      },
      {
        id: "next",
        header: "Next",
        cell: draw((entry) => entry.nextVersion ?? "", "fit"),
      },
      {
        id: "since",
        header: "Since",
        cell: draw((entry) => entry.snapshot?.releaseTag ?? "none yet", "fit"),
      },
    ];

    return html`<gw-section
      heading="Unreleased changes"
      count=${waiting.length}
      collapsed
      storage-key=${sectionKey("unreleased")}
    >
      <gw-stack gap="s">
        <p class="description">
          Repositories with changes worth a release, reviewed on the Releases
          page
        </p>
        <gw-table
          class="unreleased"
          label="Unreleased changes"
          contained
          row-key="id"
          search-label="Search repositories"
          .columns=${columns}
          .rows=${waiting.map((entry) => ({
            id: entry.repo,
            name: entry.name,
            suggestion: entry.snapshot?.suggestion ?? "",
            next: entry.nextVersion ?? "",
            since: entry.snapshot?.releaseTag ?? "",
          }))}
        ></gw-table>
        <a href=${releasesHref}>Every repository on the Releases page</a>
      </gw-stack>
    </gw-section>`;
  }

  /** What went over the last week, whatever the scope, as a history. */
  #gone(page: Domain.Attention) {
    const gone = page.changes.filter((change) => change.gone);

    return gone.length === 0
      ? nothing
      : html`<gw-section
          heading="Gone"
          count=${gone.length}
          collapsed
          storage-key=${sectionKey("gone")}
        >
          <gw-stack gap="s">
            <p class="description">
              Closed, or no longer involving you, over the last week
            </p>
            ${changeTable(gone, "Gone")}
          </gw-stack>
        </gw-section>`;
  }

  /**
   * One searchable picker that narrows the page: what's picked, or "any",
   * from each choice in scope with how many items have it, most first.
   */
  #picker(
    heading: string,
    any: string,
    choices: ReadonlyArray<Counted>,
    picked: string | null,
    pick: (next: string | null) => void,
  ) {
    return html`<gw-select
      size="small"
      label=${heading}
      inline-label
      search="always"
      search-label=${`Search ${heading.toLowerCase()}s`}
      .value=${picked ?? ""}
      .options=${[
        { value: "", label: any },
        ...choices.map((each) => ({
          value: each.key,
          label: each.name,
          description: plural(each.count, "item"),
        })),
      ]}
      @change=${(event: Event) => {
        const value =
          event.currentTarget instanceof GwSelect
            ? event.currentTarget.value
            : "";

        pick(value === "" ? null : value);
        this.requestUpdate();
      }}
    ></gw-select>`;
  }

  /** The row that narrows the page: an area picker and a label picker. */
  #filters(
    areas: ReadonlyArray<Counted>,
    area: string | null,
    labels: ReadonlyArray<Counted>,
    label: string | null,
  ) {
    return html`<div class="filters" role="group" aria-label="Narrow by">
      ${this.#picker("Area", "All areas", areas, area, (next) => {
        this.#area = next;
      })}
      ${
        labels.length === 0
          ? nothing
          : this.#picker("Label", "Any label", labels, label, (next) => {
              this.#label = next;
            })
      }
    </div>`;
  }

  #render(page: Domain.Attention) {
    const scope = this.#scope ?? defaultScope(page);

    const visible = page.items.filter((item) => !item.hidden);
    const inScopeNow = visible.filter((item) => inScope(item, scope));

    // The areas and labels to narrow by, from what's in scope, most first
    const areas = countedBy(inScopeNow, (item) => [
      { key: item.area.id, name: item.area.name },
    ]);

    const labels = countedBy(inScopeNow, (item) =>
      item.labels.map((label) => ({ key: label.toLowerCase(), name: label })),
    );

    // A narrowing whose area or label went falls away by itself
    const area = areas.some((each) => each.key === this.#area)
      ? this.#area
      : null;

    const label = labels.some((each) => each.key === this.#label)
      ? this.#label
      : null;

    const inView = inScopeNow.filter(
      (item) =>
        (area === null || item.area.id === area) &&
        (label === null ||
          item.labels.some((each) => each.toLowerCase() === label)),
    );

    // Crossover under Work is folded away on its own, out of its section
    const shown = inView.filter((item) => !aside(item, scope));

    const crossover = inView
      .filter((item) => aside(item, scope))
      .toSorted((a, b) => b.activityAt - a.activityAt);

    const hidden = page.items
      .filter(
        (item) => item.hidden && !item.hiddenForever && inScope(item, scope),
      )
      .toSorted((a, b) => b.activityAt - a.activityAt);

    // Hidden for good sits last, whatever the scope, so nothing is lost
    const hiddenForever = page.items
      .filter((item) => item.hiddenForever)
      .toSorted((a, b) => b.activityAt - a.activityAt);

    this.#comments = page.comments;

    const of = (section: Domain.AttentionSection) =>
      shown.filter((item) => item.section === section).toSorted(order(section));

    const count = (section: Domain.AttentionSection) => of(section).length;

    const needs = shown.filter((item) => item.section === "needs-you").length;
    const collecting = this.#collecting();

    // A refresh this soon after the last collection would queue nothing
    const minutesLeft =
      page.refreshAt === null
        ? 0
        : Math.ceil((page.refreshAt - Date.now()) / 60_000);

    return html`
      <gw-stack gap="l">
        <gw-page-header
          heading="Attention"
          description=${
            page.collectedAt === null
              ? "Nothing collected yet"
              : `${needs === 0 ? "Nothing needs you" : `${plural(needs, "item")} need you`}. Collected ${new Date(page.collectedAt).toLocaleString()}`
          }
        >
          <gw-segmented
            slot="actions"
            size="small"
            label="Scope"
            value=${scope}
            .options=${scopes.map((option) => ({
              value: option.value,
              icon: option.icon,
              label: `${option.label} ${
                visible.filter((item) => inScope(item, option.value)).length
              }`,
            }))}
            @change=${(event: Event) => {
              const value =
                event.currentTarget instanceof GwSegmented
                  ? event.currentTarget.value
                  : "";

              if (isScope(value)) {
                this.#scope = value;
                this.requestUpdate();
              }
            }}
          ></gw-segmented>
          <gw-button
            slot="actions"
            appearance="outlined"
            variant="neutral"
            icon=${phArrowClockwise}
            ?loading=${collecting}
            ?disabled=${collecting || minutesLeft > 0}
            @click=${() => registry.set(openAttention, undefined)}
            >${
              collecting
                ? "Collecting"
                : minutesLeft > 0
                  ? `Refresh in ${minutesLeft} min`
                  : "Refresh"
            }</gw-button
          >
        </gw-page-header>

        ${
          page.collectedAt === null
            ? empty(
                phArrowClockwise,
                "The first collection is queued. Items show here once a worker sends them.",
              )
            : html`
                ${this.#filters(areas, area, labels, label)}
                ${sections.map((section) => {
                  const items = of(section.id);

                  return html`<gw-section
                    heading=${section.heading}
                    count=${count(section.id)}
                    storage-key=${sectionKey(section.id)}
                  >
                    ${this.#goThrough(items)}
                    <gw-stack gap="s">
                      <p class="description">${section.description}</p>
                      ${
                        items.length === 0
                          ? nothing
                          : html`<gw-card
                              ><ul class="items">
                                ${items.map((item) => this.#item(item))}
                              </ul></gw-card
                            >`
                      }
                    </gw-stack>
                  </gw-section>`;
                })}
                ${folded.map((section) => {
                  const items = of(section.id);

                  return html`<gw-section
                    heading=${section.heading}
                    count=${count(section.id)}
                    collapsed
                    storage-key=${sectionKey(section.id)}
                  >
                    ${this.#goThrough(items)}
                    <gw-stack gap="s">
                      <p class="description">${section.description}</p>
                      ${
                        items.length === 0
                          ? nothing
                          : html`<gw-card
                              ><ul class="items">
                                ${items.map((item) => this.#item(item))}
                              </ul></gw-card
                            >`
                      }
                    </gw-stack>
                  </gw-section>`;
                })}
                ${
                  crossover.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Crossover"
                        count=${crossover.length}
                        collapsed
                        storage-key=${sectionKey("crossover")}
                      >
                        <gw-stack gap="s">
                          <p class="description">
                            Personal work that touches work, such as
                            integrations you maintain, shown in full under
                            Personal
                          </p>
                          <gw-card
                            ><ul class="items">
                              ${crossover.map((item) => this.#item(item))}
                            </ul></gw-card
                          >
                        </gw-stack>
                      </gw-section>`
                }
                ${
                  hidden.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Hidden"
                        count=${hidden.length}
                        collapsed
                        storage-key=${sectionKey("hidden")}
                      >
                        <gw-stack gap="s">
                          <p class="description">
                            Each comes back once anything about it changes
                          </p>
                          <gw-card
                            ><ul class="items">
                              ${hidden.map((item) => this.#item(item))}
                            </ul></gw-card
                          >
                        </gw-stack>
                      </gw-section>`
                }
                ${this.#unreleasedSection()} ${this.#releases(page, shown)}
                ${this.#gone(page)} ${this.#rules(page)}
                ${
                  hiddenForever.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Hidden forever"
                        count=${hiddenForever.length}
                        collapsed
                        storage-key=${sectionKey("hidden-forever")}
                      >
                        <gw-stack gap="s">
                          <p class="description">
                            Never shown or notified, whatever changes; Show puts
                            one back in its section
                          </p>
                          <gw-card
                            ><ul class="items">
                              ${hiddenForever.map((item) => this.#item(item))}
                            </ul></gw-card
                          >
                        </gw-stack>
                      </gw-section>`
                }
              `
        }
      </gw-stack>
      ${this.#promptPopover()}
    `;
  }

  override render() {
    return view(
      this.#attention.value,
      (page) => this.#render(page),
      // Its pickers, then each section as it shows, its rows in a card
      html`<gw-stack gap="l" aria-busy="true">
        <gw-page-header heading="Attention"></gw-page-header>
        <div class="filters">
          <gw-chip loading></gw-chip>
          <gw-chip loading></gw-chip>
        </div>
        ${sections.map(
          (section) =>
            html`<gw-section
              heading=${section.heading}
              storage-key=${sectionKey(section.id)}
            >
              <gw-stack gap="s">
                <p class="description">${section.description}</p>
                <gw-card>${skeletonRows(3)}</gw-card>
              </gw-stack>
            </gw-section>`,
        )}
      </gw-stack>`,
    );
  }
}

customElements.define("upkeep-attention", UpkeepAttention);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-attention": UpkeepAttention;
  }
}
