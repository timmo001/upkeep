/**
 * `upkeep-attention`: what needs you on GitHub, in place of a daily brief.
 * Pull requests and issues by section, each in its own section's order:
 * what needs you, the review queue, what's blocked, what's going stale and
 * what waits on others, with the rest folded away under Watching. Groups of
 * work, from GitHub's links or made by hand, don't move their items: each
 * item names its group, and the groups' panels, with what each waits on
 * outside GitHub, fold away under Groups. A group pinned for Today shows its
 * items at the top instead, and a parked one folds them away. A filter splits
 * work from personal, defaulting by whether it's work time. Opening the page
 * notes the visit and queues a collection when the last one is old.
 */
import { Domain } from "@upkeep/api";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import type {
  TableColumn,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import { firstMachine, hereOf, machinesFor, pickMachine } from "./machines.ts";
import {
  phArchive,
  phArrowClockwise,
  phArrowsLeftRight,
  phBookBookmark,
  phBriefcase,
  phChatCircle,
  phCheck,
  phCheckCircle,
  phClock,
  phDotsThreeVertical,
  phEnvelopeOpen,
  phEye,
  phEyeSlash,
  phFolder,
  phFolderMinus,
  phFolderPlus,
  phPencilSimple,
  phPushPin,
  phRobot,
  phRocketLaunch,
  phSquaresFour,
  phTrash,
  phUser,
  phWarningCircle,
  phX,
} from "./icons.ts";
import {
  chosen,
  drawn,
  empty,
  externalLink,
  icon,
  shared,
  octicon,
  time,
  view,
  written,
} from "./ui.ts";
import {
  octBell,
  octCheck,
  octComment,
  octDotFill,
  octIssueOpened,
  octPullRequest,
  octPullRequestDraft,
  octX,
} from "./octicons.ts";
import { type CellContent, type CellSize, cell } from "./upkeep-cell.ts";
import {
  addWait,
  agents,
  attention,
  commentAttention,
  createGroup,
  deleteGroup,
  here,
  hideAttention,
  jobs,
  linkAttention,
  markNotificationRead,
  openAttention,
  releaseHref,
  releasesHref,
  releasesPage,
  removeWait,
  repos,
  runHref,
  runs,
  startAgent,
  updateGroup,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-notes.ts";

type Scope = "work" | "personal" | "all";

const scopes: ReadonlyArray<{
  readonly value: Scope;
  readonly label: string;
  readonly icon: string;
}> = [
  { value: "work", label: "Work", icon: phBriefcase },
  { value: "personal", label: "Personal", icon: phUser },
  { value: "all", label: "All", icon: phSquaresFour },
];

/** Where groups were kept folded before each panel kept its own state. */
const collapsedKey = "upkeep.attention.collapsed";

/** Where a group's panel keeps whether it's open. */
const groupKey = (id: string) => `upkeep.attention.group.${id}`;

/** Where a folded section's panel keeps whether it's open. */
const sectionKey = (id: string) => `upkeep.attention.section.${id}`;

const decodeCollapsed = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** Moves the groups folded under the old shared key to their own keys, once. */
const migrateCollapsed = () => {
  const old = localStorage.getItem(collapsedKey);

  if (old === null) return;

  const store = getStorage();

  for (const id of Option.getOrElse(
    decodeCollapsed(old),
    (): ReadonlyArray<string> => [],
  )) {
    store.set(groupKey(id), false);
  }

  localStorage.removeItem(collapsedKey);
};

const isScope = (value: string): value is Scope =>
  scopes.some((scope) => scope.value === value);

/** The sections in the order they show, each with what it means. */
const sections: ReadonlyArray<{
  readonly id: Exclude<Domain.AttentionSection, "backlog" | "watching">;
  readonly heading: string;
  readonly description: string;
}> = [
  {
    id: "needs-you",
    heading: "Needs you",
    description:
      "Reviews asked of you, changes requested, replies, mentions, and yours ready to merge",
  },
  {
    id: "approve",
    heading: "Ready to approve",
    description:
      "Others' pull requests you can merge, approved or recommended by Copilot from a maintainer or for agreed work, with checks passing and nothing open",
  },
  {
    id: "decide",
    heading: "Needs a decision",
    description:
      "Others' pull requests clear to review whose write-up says a maintainer's call comes first, such as a new feature with no agreed spec",
  },
  {
    id: "review",
    heading: "Needs your review",
    description:
      "Others' pull requests you can merge that are clear to review: checks passing, no conflicts and no open threads",
  },
  {
    id: "blocked",
    heading: "Blocked",
    description:
      "Your pull requests with failing checks, conflicts, or an Upkeep run waiting",
  },
  {
    id: "stale",
    heading: "Going stale",
    description:
      "Yours, where others took part, with no activity from anyone lately",
  },
  {
    id: "waiting",
    heading: "Waiting on others",
    description: "Yours, where others took part and the next move is theirs",
  },
];

/** The sections folded away, with what each means. */
const folded: ReadonlyArray<{
  readonly id: Extract<Domain.AttentionSection, "backlog" | "watching">;
  readonly heading: string;
  readonly description: string;
}> = [
  {
    id: "backlog",
    heading: "Your backlog",
    description: "Your drafts, and your issues nobody else has taken part in",
  },
  {
    id: "watching",
    heading: "Watching",
    description:
      "Open on tracked repositories or involving you, with nothing asked of you",
  },
];

const tones: Record<Domain.SignalKind, string> = {
  "review-requested": "accent",
  "changes-requested": "warning",
  unresolved: "warning",
  "new-comment": "accent",
  mentioned: "accent",
  "failing-checks": "danger",
  conflicts: "danger",
  "base-moved": "warning",
  upkeep: "warning",
  approved: "success",
  ready: "success",
  draft: "neutral",
  unread: "info",
  approvable: "success",
  reviewable: "accent",
};

const focuses: ReadonlyArray<{
  readonly value: Domain.AttentionFocus;
  readonly label: string;
  readonly description: string;
  readonly icon: string;
}> = [
  {
    value: "today",
    label: "Today",
    description: "Pinned at the top",
    icon: phPushPin,
  },
  {
    value: "watching",
    label: "Watching",
    description: "In the section of its most urgent item",
    icon: phEye,
  },
  {
    value: "parked",
    label: "Parked",
    description: "Folded away at the end",
    icon: phArchive,
  },
];

const isFocus = (value: string): value is Domain.AttentionFocus =>
  focuses.some((focus) => focus.value === value);

/** Sections from most to least urgent, which a group takes the first of. */
const urgency: ReadonlyArray<Domain.AttentionSection> = [
  "needs-you",
  "approve",
  "decide",
  "review",
  "blocked",
  "stale",
  "waiting",
  "backlog",
  "watching",
];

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

/** A group with the items it shows now, and the section it sits in. */
interface Block {
  readonly group: Domain.AttentionGroup;
  readonly items: ReadonlyArray<Domain.AttentionItem>;
  readonly section: Domain.AttentionSection;
}

/**
 * Whether an item shows in a scope. Crossover, personal work that touches
 * work, is personal, and shows under Work too, folded away.
 */
const inScope = (
  item: { readonly work: boolean; readonly crossover: boolean },
  scope: Scope,
) =>
  scope === "all" ||
  (scope === "work" ? item.work || item.crossover : !item.work);

/** Whether an item is crossover folded away under Work, not in its section. */
const aside = (item: Domain.AttentionItem, scope: Scope) =>
  scope === "work" && item.crossover && !item.work;

/** Where an item's status label puts it: most pressing first, none mid-way. */
const statusRank = (item: Domain.AttentionItem) => {
  const status = Domain.statusOf(item.labels);

  return status === null
    ? Domain.statusLabels.indexOf("blocked") - 0.5
    : Domain.statusLabels.indexOf(status);
};

/** Where an item comes by its priority label, those without one last. */
const priorityRank = (item: Domain.AttentionItem) =>
  item.priority ?? Number.MAX_SAFE_INTEGER;

/** A maintainer's approval ahead of Copilot's recommendation alone. */
const approvedRank = (item: Domain.AttentionItem) =>
  item.signals.some(
    (signal) => signal.kind === "approvable" && signal.detail === "approved",
  )
    ? 0
    : 1;

/**
 * Most recent first, except stale items, which show the longest quiet first,
 * the backlog, which goes by status label first, and the review queue, which
 * goes by priority label, then approvals ahead of Copilot's recommendations.
 */
const order =
  (section: Domain.AttentionSection) =>
  (a: Domain.AttentionItem, b: Domain.AttentionItem) => {
    if (section === "stale") return a.activityAt - b.activityAt;

    if (section === "approve" || section === "decide" || section === "review") {
      return (
        priorityRank(a) - priorityRank(b) ||
        approvedRank(a) - approvedRank(b) ||
        b.activityAt - a.activityAt
      );
    }

    if (section === "backlog") {
      return statusRank(a) - statusRank(b) || b.activityAt - a.activityAt;
    }

    return b.activityAt - a.activityAt;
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

/** GitHub's grey for a label it has no colour for. */
const plainLabel = "ededed";

/**
 * A label's colours as GitHub draws them: its own colour as the fill on a
 * light theme, with dark or white text to read on it, and a tint with a
 * lighter text on a dark one.
 */
const labelStyle = (color: string) => {
  const hex = /^[0-9a-f]{6}$/i.test(color) ? color : plainLabel;

  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((at) =>
    Number.parseInt(hex.slice(at, at + 2), 16),
  );

  const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;

  return `--label: #${hex}; --label-ink: ${light ? "#1f2328" : "#ffffff"}`;
};

/** GitHub's word for a pull request's review decision. */
const reviewWords = new Map([
  ["APPROVED", "Approved"],
  ["CHANGES_REQUESTED", "Changes requested"],
  ["REVIEW_REQUIRED", "Review required"],
]);

/** Whether a pull request's checks passed, failed or are still going. */
const checksTone = (state: string) => {
  if (state === "SUCCESS") return "pass";

  return state === "FAILURE" || state === "ERROR" ? "fail" : "pending";
};

/** The icon beside a pull request's checks, by how they went. */
const checksIcons = {
  pass: octCheck,
  fail: octX,
  pending: octDotFill,
} as const;

/** What an agent starts on: an item, by its URL, or a group. */
type About = { readonly url: string } | { readonly group: string };

const key = (about: About) =>
  "url" in about ? `url:${about.url}` : `group:${about.group}`;

/**
 * Upkeep's own repository, always offered as a place to start an agent, so
 * it can move or sort issues with Upkeep's tools at hand.
 */
const upkeepRepo = "timmo001/upkeep";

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

      /* Rows read like GitHub's pull request and issue lists: its state
         icon, the title, a line of who and when, then the labels, with the
         comment count at the end */
      .items li {
        display: grid;
        grid-template-columns: auto 1fr auto;
        gap: var(--gw-space-1) var(--gw-space-2);
        padding: var(--gw-space-2) 0;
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

      .filters {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
        align-items: center;
      }

      .filters .count {
        opacity: 0.7;
      }

      .tags {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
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
        align-self: start;
        margin-top: 0.2em;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      /* The unreleased changes' row links cover their rows, which only a
         positioned row holds */
      .unreleased::part(row) {
        position: relative;
      }

      gw-table {
        --gw-table-max-height: 24rem;
      }

      .body {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        min-width: 0;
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

      .gone {
        text-decoration: line-through;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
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

      .waits li {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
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

  /** Every group, for each item's Group menu. */
  #groups: ReadonlyArray<Domain.AttentionGroup> = [];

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

  /** The agent starts on an item or a group, newest first. */
  #startsOn(about: About) {
    const result = this.#commands.value;

    if (!AsyncResult.isSuccess(result)) return [];

    return result.value.filter((each) => {
      const command = each.command;

      if (command?.kind !== "start-agent") return false;

      return "url" in about
        ? command.url === about.url && command.group === null
        : command.group === about.group;
    });
  }

  /**
   * Where an agent can start, for an item or a group: the repositories it's
   * on first, as suggested, then Upkeep, to move or sort issues from, then
   * every other tracked repository.
   */
  #places(about: About) {
    const page = this.#attention.value;
    const items = AsyncResult.isSuccess(page) ? page.value.items : [];

    const urls =
      "url" in about
        ? [about.url]
        : (this.#groups
            .find((group) => group.id === about.group)
            ?.items.flatMap((link) => (link.suggested ? [] : [link.url])) ??
          []);

    const suggested = [
      ...new Set(
        items.flatMap((item) => (urls.includes(item.url) ? [item.repo] : [])),
      ),
    ];

    const tracked = AsyncResult.isSuccess(this.#repos.value)
      ? this.#repos.value.value
      : [];

    const nameOf = (repo: string) => {
      const found = tracked.find(
        (each) => each.repo.toLowerCase() === repo.toLowerCase(),
      );

      return found?.name ?? found?.title ?? repo;
    };

    const taken = new Set(suggested.map((repo) => repo.toLowerCase()));

    const upkeep = taken.has(upkeepRepo.toLowerCase()) ? [] : [upkeepRepo];

    const others = tracked
      .map((each) => each.repo)
      .filter(
        (repo) =>
          !taken.has(repo.toLowerCase()) &&
          repo.toLowerCase() !== upkeepRepo.toLowerCase(),
      )
      .toSorted((a, b) => nameOf(a).localeCompare(nameOf(b)));

    const place = (repo: string, group: string, description?: string) => ({
      value: repo,
      label: nameOf(repo),
      description: description ?? (nameOf(repo) === repo ? undefined : repo),
      icon: phBookBookmark,
      group,
    });

    return [
      ...suggested.map((repo) => place(repo, "Suggested")),
      ...upkeep.map((repo) =>
        place(repo, "Upkeep", "Move or sort the issues from here"),
      ),
      ...others.map((repo) => place(repo, "Tracked repositories")),
    ];
  }

  /**
   * Start an agent on an item or a group: a menu of where to start it, the
   * item's own repository suggested first, then a prompt for what to ask it,
   * which can be left empty for a look at where it stands. It starts on the
   * worker used last here, with the others offered under the places.
   */
  #startMenu(about: About) {
    const result = this.#agents.value;

    const workers = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "launch")
      : [];

    // One switched to on this visit wins, then this machine and the rest
    const worker =
      workers.find((each) => each === this.#worker) ??
      firstMachine(workers, hereOf(this.#here.value));

    if (worker === undefined) return nothing;

    const [latest] = this.#startsOn(about);

    const busy =
      this.#starting.has(key(about)) ||
      latest?.state === "queued" ||
      latest?.state === "running";

    const start = (event: Event, repo: string, label: string) => {
      this.#ask(
        event,
        `Start an agent in ${label}`,
        "What to ask it, or leave empty for where it stands",
        "",
        (text) => {
          this.#starting.set(key(about), {
            before: latest?.id ?? null,
            at: Date.now(),
          });
          registry.set(startAgent, {
            worker,
            url: "url" in about ? about.url : null,
            group: "group" in about ? about.group : null,
            repo,
            prompt: text === "" ? null : text,
          });
          this.requestUpdate();
        },
      );
      this.#optional = true;
    };

    const places = this.#places(about);

    return html`<gw-menu-button
      size="xs"
      appearance="plain"
      icon=${phRocketLaunch}
      label="Start agent"
      heading=${workers.length > 1 ? `Start in, on ${worker}` : "Start in"}
      ?loading=${busy}
      .items=${places}
      .actions=${workers
        .filter((each) => each !== worker)
        .map((each) => ({
          value: `worker:${each}`,
          label: `Use ${each} instead`,
          icon: phArrowsLeftRight,
        }))}
      @select=${(event: Event) => {
        const value = chosen(event);

        if (value.startsWith("worker:")) {
          this.#worker = value.slice("worker:".length);
          pickMachine(this.#worker);
          this.requestUpdate();

          return;
        }

        const place = places.find((each) => each.value === value);

        if (place !== undefined) start(event, place.value, place.label);
      }}
    ></gw-menu-button>`;
  }

  /**
   * How the latest agent start on an item or a group is going: on its way
   * to a worker, waiting for one, starting, started or failed, with its run.
   * A finished one shows for a few minutes.
   */
  #startStatus(about: About) {
    const [latest] = this.#startsOn(about);
    const pending = this.#starting.get(key(about));

    // The server has answered once a newer run than the one before shows; a
    // request that never got there stops waiting after a while
    if (
      pending !== undefined &&
      ((latest !== undefined && latest.id !== pending.before) ||
        Date.now() - pending.at > pendingFor)
    ) {
      this.#starting.delete(key(about));
    }

    if (this.#starting.has(key(about))) {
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

  /** An item's Group menu: move it into a group, a new one, or out. */
  #groupMenu(item: Domain.AttentionItem) {
    const current = this.#groups.find((group) =>
      group.items.some((link) => link.url === item.url && !link.suggested),
    );

    const byYou = current?.items.some(
      (link) => link.url === item.url && link.source !== "github",
    );

    return html`<gw-menu-button
      size="xs"
      appearance="plain"
      icon=${phFolder}
      label="Group"
      heading=${current === undefined ? "Group" : `In ${current.name}`}
      empty="No groups yet"
      .items=${this.#groups
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map((group) => ({
          value: group.id,
          label: group.name,
          icon: phFolder,
          checked: group.id === current?.id,
        }))}
      .actions=${[
        { value: "new", label: "New group", icon: phFolderPlus },
        ...(byYou === true
          ? [
              {
                value: "none",
                label: "Out of this group",
                icon: phFolderMinus,
              },
            ]
          : []),
      ]}
      @select=${(event: Event) => {
        const value = chosen(event);

        if (value === "new") {
          this.#ask(event, "New group", "Name", item.title, (name) =>
            registry.set(createGroup, { name, items: [item.url] }),
          );
        } else if (value === "none") {
          registry.set(linkAttention, { url: item.url, group: null });
        } else if (value !== "" && value !== current?.id) {
          registry.set(linkAttention, { url: item.url, group: value });
        }
      }}
    ></gw-menu-button>`;
  }

  /**
   * A group as a panel that folds like the sections around it: its items,
   * what it waits on, and its controls beside the heading.
   */
  #block(block: Block) {
    const { group } = block;

    const focus =
      focuses.find((each) => each.value === group.focus) ?? focuses[1];

    return html`<gw-expansion
      heading=${group.name}
      description=${`${group.source === "github" ? "Linked on GitHub" : "Grouped by you"}, ${plural(block.items.length, "item")}`}
      open
      storage-key=${groupKey(group.id)}
      .draw=${drawn(() => this.#blockBody(block))}
    >
      <span slot="actions">${this.#startMenu({ group: group.id })}</span>
      <gw-menu-button
        slot="actions"
        size="xs"
        appearance="plain"
        heading="Focus"
        icon=${focus?.icon ?? phEye}
        label=${focus?.label ?? ""}
        .items=${focuses.map((each) => ({
          value: each.value,
          label: each.label,
          description: each.description,
          icon: each.icon,
          checked: each.value === group.focus,
        }))}
        @select=${(event: Event) => {
          const value = chosen(event);

          if (isFocus(value)) {
            registry.set(updateGroup, { id: group.id, focus: value });
          }
        }}
      ></gw-menu-button>
      <gw-menu-button
        slot="actions"
        size="xs"
        appearance="plain"
        labels="hide"
        icon=${phDotsThreeVertical}
        label="More"
        .items=${[
          {
            value: "wait",
            label: "Add an outside wait",
            icon: phClock,
          },
          {
            value: "comment",
            label: "Tell the agent",
            icon: phChatCircle,
          },
          { value: "rename", label: "Rename", icon: phPencilSimple },
          ...(group.source === "github"
            ? []
            : [
                {
                  value: "remove",
                  label: "Remove group",
                  icon: phTrash,
                },
              ]),
        ]}
        @select=${(event: Event) => {
          const value = chosen(event);

          if (value === "wait") {
            this.#ask(event, "Waiting on", "What, and when", "", (text) =>
              registry.set(addWait, { group: group.id, text }),
            );
          } else if (value === "comment") {
            this.#ask(
              event,
              "Tell the agent",
              "Such as: close the tracking issue once these land",
              "",
              (text) =>
                registry.set(commentAttention, { group: group.id, text }),
            );
          } else if (value === "rename") {
            this.#ask(event, "Rename group", "Name", group.name, (name) =>
              registry.set(updateGroup, { id: group.id, name }),
            );
          } else if (value === "remove") {
            registry.set(deleteGroup, group.id);
          }
        }}
      ></gw-menu-button>
    </gw-expansion>`;
  }

  /** What a group shows open: follow-up, comments, waits and items. */
  #blockBody(block: Block) {
    const { group } = block;

    return html`<gw-stack gap="s">
      ${this.#startStatus({ group: group.id })}
      ${
        group.followUp === null
          ? nothing
          : html`<p class="context">
              ${icon(phRobot)}
              <span>${group.followUp.text}</span>
            </p>`
      }
      ${this.#commentLines((comment) => comment.group === group.id)}
      ${
        group.waits.length === 0
          ? nothing
          : html`<ul class="waits">
              ${group.waits.map(
                (wait) =>
                  html`<li>
                    ${icon(phClock)}
                    <span
                      >Waiting on
                      ${wait.url === null ? wait.text : externalLink(wait.url, wait.text)}</span
                    >
                    <gw-button
                      size="xs"
                      appearance="plain"
                      variant="neutral"
                      labels="hide"
                      icon=${phX}
                      label="Remove"
                      @click=${() => registry.set(removeWait, wait.id)}
                    ></gw-button>
                  </li>`,
              )}
            </ul>`
      }
      <ul class="items">
        ${block.items.map((item) => this.#item(item, true))}
      </ul>
    </gw-stack>`;
  }

  override connectedCallback() {
    super.connectedCallback();
    migrateCollapsed();
    registry.set(openAttention, undefined);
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
   * What the context agent says about an item: its note, a group it suggests,
   * and your comments with what it did about them.
   */
  #context(item: Domain.AttentionItem) {
    const { note } = item;

    const suggested = this.#groups.find((group) =>
      group.items.some((link) => link.url === item.url && link.suggested),
    );

    return html`
      ${
        note === null
          ? nothing
          : html`<p class="context">
              ${icon(phRobot)}
              <span
                >${note.text}${
                  note.recheckAt === null
                    ? nothing
                    : html` <span class="pending"
                        >Recheck
                        ${new Date(note.recheckAt).toLocaleDateString()}</span
                      >`
                }${
                  note.fingerprint === item.fingerprint
                    ? nothing
                    : html` <span class="pending"
                        >(before its last change)</span
                      >`
                }</span
              >
            </p>`
      }
      ${
        note?.detail === null || note?.detail === undefined
          ? nothing
          : html`<details class="detail">
              <summary>More</summary>
              ${written(note.detail)}
            </details>`
      }
      ${
        suggested === undefined
          ? nothing
          : html`<p class="context">
              ${icon(phFolder)}
              <span>The agent suggests ${suggested.name}</span>
              <gw-button
                size="xs"
                appearance="plain"
                icon=${phCheck}
                @click=${() =>
                  registry.set(linkAttention, {
                    url: item.url,
                    group: suggested.id,
                  })}
                >Accept</gw-button
              >
              <gw-button
                size="xs"
                appearance="plain"
                variant="neutral"
                icon=${phX}
                @click=${() =>
                  registry.set(linkAttention, { url: item.url, group: null })}
                >Dismiss</gw-button
              >
            </p>`
      }
      ${this.#commentLines((comment) => comment.url === item.url)}
    `;
  }

  /** A button asking for a comment for the agent, about an item or a group. */
  #commentButton(about: About) {
    return html`<gw-button
      size="xs"
      appearance="plain"
      variant="neutral"
      icon=${phChatCircle}
      @click=${(event: Event) =>
        this.#ask(
          event,
          "Tell the agent",
          "Such as: waiting on the December release",
          "",
          (text) => registry.set(commentAttention, { ...about, text }),
        )}
      >Comment</gw-button
    >`;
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

  /** Its labels as GitHub draws them, in their own colours. */
  #labels(item: Domain.AttentionItem) {
    return item.labels.map(
      (label) =>
        html`<span
          class="label"
          style=${labelStyle(item.github?.labelColors[label] ?? plainLabel)}
          >${label}</span
        >`,
    );
  }

  /** What Upkeep makes of it, beside GitHub's own labels. */
  #signals(item: Domain.AttentionItem) {
    return item.signals.map(
      (signal) =>
        html`<gw-chip size="xs" tone=${tones[signal.kind]}
          >${Domain.signalLabel(signal.kind)}${
            signal.detail === null ? nothing : html` (${signal.detail})`
          }</gw-chip
        >`,
    );
  }

  /**
   * The line under the title, as GitHub's lists write it: where it is, who
   * opened it and when, when it was updated, and for a pull request its
   * review and checks.
   */
  #meta(item: Domain.AttentionItem) {
    const { github } = item;
    const where = `${item.repo}${item.number === null ? "" : `#${item.number}`}`;

    if (github === null) {
      return html`<span>${where}</span><span>·</span
        ><span>active ${time(item.activityAt)}</span>`;
    }

    const review =
      github.review === null ? undefined : reviewWords.get(github.review);

    const parts = [
      html`${where}`,
      item.author === null
        ? html`opened ${time(github.createdAt)}`
        : html`${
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
          ${item.author} opened ${time(github.createdAt)}`,
      html`Updated ${time(item.updatedAt)}`,
      ...(review === undefined ? [] : [html`${review}`]),
      ...(github.checks === null || github.checks.total === 0
        ? []
        : [
            html`<span class="checks ${checksTone(github.checks.state)}"
              >${octicon(checksIcons[checksTone(github.checks.state)])}
              ${github.checks.passed}/${github.checks.total}</span
            >`,
          ]),
    ];

    return parts.flatMap((part, index) =>
      index === 0
        ? [html`<span>${part}</span>`]
        : [html`<span>·</span>`, html`<span>${part}</span>`],
    );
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
   * An item as a row. Outside its group's own panel it names the group, so
   * the link between them shows wherever the item sits.
   */
  #item(item: Domain.AttentionItem, inGroup = false) {
    const group = inGroup
      ? undefined
      : this.#groups.find((each) =>
          each.items.some((link) => link.url === item.url && !link.suggested),
        );

    const comments = item.github?.comments ?? 0;

    return html`<li>
      ${this.#state(item)}
      <div class="body">
        <a
          class="row-title"
          href=${item.url}
          target="_blank"
          rel="noopener noreferrer"
          >${item.title}</a
        >
        <div class="meta">${this.#meta(item)}</div>
        ${
          item.kind === "notification"
            ? nothing
            : html`<div class="tags">
                <gw-chip size="xs" tone="neutral" title="Area"
                  >${item.area.name}</gw-chip
                >
                ${this.#labels(item)}
                ${
                  group === undefined
                    ? nothing
                    : html`<gw-chip
                        size="xs"
                        tone="neutral"
                        title="In this group"
                        >${icon(phFolder)} ${group.name}</gw-chip
                      >`
                }
                ${this.#signals(item)}
              </div>`
        }
        ${this.#context(item)} ${this.#startStatus({ url: item.url })}
        <div class="actions">
          ${
            item.notification?.unread === true
              ? html`<gw-button
                  size="xs"
                  appearance="plain"
                  variant="neutral"
                  icon=${phEnvelopeOpen}
                  @click=${() => {
                    if (item.notification !== null) {
                      registry.set(markNotificationRead, item.notification.id);
                    }
                  }}
                  >Mark read</gw-button
                >`
              : nothing
          }
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            icon=${item.hidden ? phEye : phEyeSlash}
            @click=${() =>
              registry.set(hideAttention, {
                url: item.url,
                hidden: !item.hidden,
              })}
            >${item.hidden ? "Show" : "Hide"}</gw-button
          >
          ${this.#groupMenu(item)} ${this.#commentButton({ url: item.url })}
          ${this.#startMenu({ url: item.url })}
        </div>
      </div>
      ${
        comments === 0
          ? html`<span></span>`
          : html`<span
              class="comments"
              title=${`${comments} comment${comments === 1 ? "" : "s"}`}
              >${octicon(octComment)} ${comments}</span
            >`
      }
    </li>`;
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
        cell: draw((release) => release.repo, "fill"),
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
   * The row that narrows the page: a button for each area with something in
   * scope, most first, and a menu of the labels the items carry. Pressing
   * the area that's on, or All areas, shows every area again.
   */
  #filters(
    areas: ReadonlyArray<Counted>,
    area: string | null,
    labels: ReadonlyArray<Counted>,
    label: string | null,
  ) {
    const pick = (next: string | null) => {
      this.#area = next;
      this.requestUpdate();
    };

    return html`<div class="filters" role="group" aria-label="Narrow by">
      <gw-button
        size="xs"
        appearance=${area === null ? "filled" : "outlined"}
        variant=${area === null ? "accent" : "neutral"}
        aria-pressed=${area === null ? "true" : "false"}
        @click=${() => pick(null)}
        >All areas</gw-button
      >
      ${areas.map(
        (each) =>
          html`<gw-button
            size="xs"
            appearance=${each.key === area ? "filled" : "outlined"}
            variant=${each.key === area ? "accent" : "neutral"}
            aria-pressed=${each.key === area ? "true" : "false"}
            @click=${() => pick(each.key === area ? null : each.key)}
            >${each.name} <span class="count">${each.count}</span></gw-button
          >`,
      )}
      ${
        labels.length === 0
          ? nothing
          : html`<gw-menu-button
              size="xs"
              appearance=${label === null ? "outlined" : "filled"}
              variant=${label === null ? "neutral" : "accent"}
              heading="Label"
              label=${
                label === null
                  ? "Label"
                  : `Label: ${labels.find((each) => each.key === label)?.name ?? label}`
              }
              .items=${[
                { value: "", label: "Any label", checked: label === null },
                ...labels.map((each) => ({
                  value: each.key,
                  label: each.name,
                  description: plural(each.count, "item"),
                  checked: each.key === label,
                })),
              ]}
              @select=${(event: Event) => {
                const value = chosen(event);

                this.#label = value === "" ? null : value;
                this.requestUpdate();
              }}
            ></gw-menu-button>`
      }
    </div>`;
  }

  #render(page: Domain.Attention) {
    const scope =
      this.#scope ??
      (page.workTime === null ? "all" : page.workTime ? "work" : "personal");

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
      .filter((item) => item.hidden && inScope(item, scope))
      .toSorted((a, b) => b.activityAt - a.activityAt);

    this.#groups = page.groups;
    this.#comments = page.comments;

    const groupOf = new Map(
      page.groups.flatMap((group) =>
        group.items.flatMap((link) =>
          link.suggested ? [] : [[link.url, group.id] as const],
        ),
      ),
    );

    const rank = (section: Domain.AttentionSection) => urgency.indexOf(section);

    // Each group with what it shows now; one with nothing in scope stays out,
    // unless it's new and empty, waiting for its first item
    const blocks = page.groups.flatMap((group): Array<Block> => {
      const items = shown
        .filter((item) => groupOf.get(item.url) === group.id)
        .toSorted(
          (a, b) =>
            rank(a.section) - rank(b.section) || b.activityAt - a.activityAt,
        );

      if (items.length === 0 && group.items.length > 0) return [];

      return [{ group, items, section: items[0]?.section ?? "waiting" }];
    });

    const pinned = blocks.filter((block) => block.group.focus === "today");
    const parked = blocks.filter((block) => block.group.focus === "parked");
    const watched = blocks.filter((block) => block.group.focus === "watching");

    // Today pins a group's items above the sections and Parked folds them
    // away; every other item sits in its own section, in that section's
    // order, so a group can't pull its quiet items in after its urgent one
    const held = new Set(
      [...pinned, ...parked].flatMap((block) =>
        block.items.map((item) => item.url),
      ),
    );

    const of = (section: Domain.AttentionSection) =>
      shown
        .filter((item) => item.section === section && !held.has(item.url))
        .toSorted(order(section));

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
                ${
                  pinned.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Today"
                        count=${pinned.length}
                        storage-key=${sectionKey("today")}
                      >
                        <gw-stack gap="s">
                          <p class="description">Groups you set to today</p>
                          ${pinned.map((block) => this.#block(block))}
                        </gw-stack>
                      </gw-section>`
                }
                ${sections.map((section) => {
                  const items = of(section.id);

                  return html`<gw-section
                    heading=${section.heading}
                    count=${count(section.id)}
                    storage-key=${sectionKey(section.id)}
                  >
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
                  watched.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Groups"
                        count=${watched.length}
                        collapsed
                        storage-key=${sectionKey("groups")}
                      >
                        <gw-stack gap="s">
                          <p class="description">
                            Linked work, for its waits, follow-ups, comments and
                            focus. Each item also sits in its own section
                          </p>
                          ${watched.map((block) => this.#block(block))}
                        </gw-stack>
                      </gw-section>`
                }
                ${
                  parked.length === 0
                    ? nothing
                    : html`<gw-section
                        heading="Parked"
                        count=${parked.length}
                        collapsed
                        storage-key=${sectionKey("parked")}
                      >
                        <gw-stack gap="s">
                          <p class="description">Groups put away for now</p>
                          ${parked.map((block) => this.#block(block))}
                        </gw-stack>
                      </gw-section>`
                }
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
      html`<gw-stack gap="l" aria-busy="true">
        <gw-page-header heading="Attention"></gw-page-header>
        <gw-card loading lines="2"></gw-card>
        ${sections.map(
          (section) =>
            html`<gw-section heading=${section.heading}>
              <gw-card loading lines="3"></gw-card>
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
