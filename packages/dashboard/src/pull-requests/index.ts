/**
 * `<upkeep-pull-requests>`: the Issues and PRs sheet. Every open pull request
 * and issue that involves the user, with what needs them first and then by
 * repository (`model.ts`), as a list on the left and the picked item's detail
 * on the right (a page of its own on a narrow screen). It replaces Activity's
 * GitHub tab and does what the old Attention, Attention item and Shepherd
 * pages did.
 *
 * The list and its changes come from plain HTTP under `/api/pull-requests`
 * (`client.ts`): the list is loaded once, then the change feed applies one
 * item at a time, so nothing refetches. The detail (checks with log tails,
 * threads, conversation, the diff in the shared `<upkeep-diff>`) is read when
 * an item is picked and again when its fingerprint moves, and the next item
 * in the group is read ahead. Approve waits five seconds for an Undo, per
 * item, so you can step on while it counts down. Shepherd's pull requests are
 * a section of this sheet and a view of their own, opened from the sheet's
 * header, with their setting, state and what they need; a held fix shows as a
 * chip in the list and a banner in the detail, and is reviewed in the Review
 * sheet, not here. `?repo=` in the address opens the sheet on one repository's
 * items (across every scope, and in Shepherd's view too, where the repository
 * select stays), and the address and the filter follow each other, Back and
 * Forward included.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-action-button.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-filter-bar.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import { GwContextMenu } from "@timmo001/groundwork-ui/gw-context-menu.ts";
import {
  type FilterBarSet,
  GwFilterBar,
} from "@timmo001/groundwork-ui/gw-filter-bar.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import * as Automations from "@upkeep/api/automations/Service";
import type { Automation } from "@upkeep/api/automations/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as GitHub from "@upkeep/api/github/Service";
import type {
  ShepherdEvent,
  ShepherdHours,
  ShepherdPr,
  ShepherdSetting,
} from "@upkeep/api/github/Schema";
import type { Held } from "@upkeep/api/held/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";
import {
  type DetailHeader,
  type MergeMethod,
  PullRequestChange,
  type PullRequestDetailState,
  type PullRequestItem,
  type LinkedItem,
  type PullRequestList,
  type Scope,
  signalLabel,
} from "@upkeep/api/pull-requests";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { Effect, Match, Predicate } from "effect";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  render,
  type TemplateResult,
} from "lit";
import { keyed } from "lit/directives/keyed.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { openOutside } from "../android-app.ts";
import { copy } from "../sessions/actions.ts";
import { chosen, moreButton, type RowAction } from "../row-menu.ts";
import {
  phArrowLeft,
  phArrowRight,
  phArrowSquareOut,
  phChatCircle,
  phCheck,
  phCheckCircle,
  phCopy,
  phDotsThreeVertical,
  phEnvelopeOpen,
  phEye,
  phEyeClosed,
  phEyeSlash,
  phGitMerge,
  phGithubLogo,
  phNotePencil,
  phPause,
  phPlay,
  phRobot,
  phStop,
  phWarningCircle,
  phX,
  phArrowClockwise,
} from "../icons.ts";
import { Clock, since } from "../live/support.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
  serverContext,
  sheetActionsContext,
  type Target,
} from "../shell/contexts.ts";
import { entryHere } from "../shell/entry.ts";
import { heldContext, emptyHeld } from "../shell/held.ts";
import { followGithubLink, itemUrlOf } from "../shell/github-link.ts";
import { itemLink } from "../shell/item-link.ts";
import { PickedRow, pickedRowStyles } from "../shell/picked-row.ts";
import { Refused, type Server, serverOf } from "../shell/plain-http.ts";
import { uuid } from "../shell/uuid.ts";
import {
  followRepoInAddress,
  keepRepoInAddress,
  repoInAddress,
} from "../shell/repo-param.ts";
import "../diff/index.ts";
import { type Choices, choicesFor, generalOnly, send } from "./ask.ts";
import { homeContext } from "../shell/home.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { defaultAsk, messageOf } from "./brief.ts";
import {
  commentOn,
  fetchDetail,
  fetchList,
  followChanges,
  hideItem,
  markRead,
  mergeItem,
  refreshList,
  reviewItem,
} from "./client.ts";
import {
  aside,
  applyChange,
  approvalTemplates,
  checksTone,
  countOf,
  type Done,
  facetsOf,
  fillTemplate,
  forget,
  type Filters,
  type Group,
  groupIds,
  kinds,
  mineOf,
  needOf,
  rowsAtFirst,
  startsFolded,
  summaryOf,
  groupHelp,
  groupsOf,
  keptFilters,
  keptFor,
  labelStyle,
  linkOf,
  mergeBlock,
  type Neighbours,
  needsRead,
  neighboursAmong,
  neighboursOf,
  plainLabel,
  refOf,
  remember,
  reviewWords,
  signalColors,
  startingApproval,
  type Step,
  typing,
  undoMs,
  waysFor,
  mergeWays,
} from "./model.ts";
import {
  checksIcons,
  octBell,
  octComment,
  octicon,
  octIssueClosed,
  octIssueOpened,
  octMerge,
  octPullRequest,
  octPullRequestClosed,
  octPullRequestDraft,
} from "./octicons.ts";
import { detailStyles, rowStyles, shepherdStyles } from "./styles.ts";
import {
  heldFixOf,
  hoursWords,
  settingHelp,
  settingWords,
  stateTones,
  stateWords,
  urlOf,
  type Watched,
  watchedOf,
  watchedRepos,
} from "./watched.ts";

type Load = "loading" | "ready" | "unreachable" | "refused";

type DetailEntry =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly state: PullRequestDetailState;
      readonly refreshing: boolean;
      /** The list item's fingerprint the read was started for. */
      readonly asked: string;
    }
  | { readonly kind: "failed"; readonly message: string };

/** How the latest thing done to an item is going. */
interface Outcome {
  readonly kind: "working" | "done" | "failed";
  readonly text: string;
  /** The coordinator it was sent to, whose chat it can open. */
  readonly chat?: CoordinatorId;
}

interface Unsent {
  readonly words: string;
  readonly to: CoordinatorId;
  /** The message and its key, so sending the same again can't say it twice. */
  readonly text: string;
  readonly key: string;
}

/** Words going to GitHub, and which popover on which item they were written in. */
interface Written {
  readonly at: string;
  readonly words: string;
}

/** An approval waiting out its Undo. */
interface Approving {
  readonly merging: boolean;
  readonly deadline: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Meta {
  readonly refreshedAt: number | null;
  readonly refreshAt: number | null;
  readonly collecting: boolean;
  readonly opensOn: Scope;
  readonly staleDays: number;
  readonly login: string | null;
  readonly available: boolean;
  readonly error: string | null;
}

const emptyMeta: Meta = {
  refreshedAt: null,
  refreshAt: null,
  collecting: false,
  opensOn: "all",
  staleDays: 14,
  login: null,
  available: true,
  error: null,
};

const metaOf = (list: PullRequestList): Meta => ({
  refreshedAt: list.refreshedAt,
  refreshAt: list.refreshAt,
  collecting: list.collecting,
  opensOn: list.opensOn,
  staleDays: list.staleDays,
  login: list.login,
  available: list.available,
  error: list.error,
});

/** Where an action on an item was pressed: a button that stays, or a menu that has closed. */
type From = "button" | "menu";

/** Says how something went in the one toast of this page, for a control that's gone. */
const toasted = (message: string, tone: "success" | "danger") =>
  toast(message, { tone, key: "pull-request" });

/** The keys that step between items, and which way each goes. */
const stepKeys = new Map<string, "next" | "previous">([
  ["j", "next"],
  ["k", "previous"],
]);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);

    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** The most labels a row draws before `+N`. */
const rowLabels = 2;

const scopes: ReadonlyArray<Scope> = ["work", "personal", "all"];

const scopeWords: Readonly<Record<Scope, string>> = {
  work: "Work",
  personal: "Personal",
  all: "All",
};

const kindChoices: Readonly<Record<PullRequestItem["kind"], string>> = {
  pull: "PRs",
  issue: "Issues",
  notification: "Notifications",
};

const linkWords = (item: PullRequestItem) =>
  item.kind === "pull" ? "Closes" : "Fixed by";

const kindName: Readonly<Record<PullRequestItem["kind"], string>> = {
  pull: "Pull request",
  issue: "Issue",
  notification: "Notification",
};

/** Shorter, under a repository's heading */
const headedKind: Readonly<Record<PullRequestItem["kind"], string>> = {
  ...kindName,
  pull: "PR",
};

/** Shepherd's settings as menu items, the one that's on ticked, for the panel and a row's menu. */
const settingItems = (pr: ShepherdPr) =>
  (["hands-off", "light", "standard", "strict"] as const).map((setting) => ({
    value: setting,
    label: settingWords[setting],
    description: settingHelp[setting],
    checked: pr.setting === setting,
  }));

const hoursItems = (pr: ShepherdPr) =>
  (["work", "any"] as const).map((hours) => ({
    value: hours,
    label: hoursWords[hours],
    checked: (pr.hours ?? "work") === hours,
  }));

const linkActions = (link: string): ReadonlyArray<RowAction> => [
  {
    value: "github",
    label: "Open on GitHub",
    description: "Open it on GitHub, in a new tab",
    icon: phGithubLogo,
    run: () => openOutside(link),
  },
  {
    value: "copy",
    label: "Copy link",
    icon: phCopy,
    run: () => void copy(link, "the link"),
  },
];

export class UpkeepPullRequests extends LitElement {
  static override readonly properties = {
    items: { state: true },
    meta: { state: true },
    load: { state: true },
    refreshing: { state: true },
    query: { state: true },
    scopeChoice: { state: true },
    repo: { state: true },
    label: { state: true },
    kinds: { state: true },
    view: { state: true },
    revision: { state: true },
    trail: { state: true },
    prs: { state: true },
    watchEvents: { state: true },
    shepherdAutomations: { state: true },
    shepherdLoad: { state: true },
    coordinators: { state: true },
  };

  static override readonly styles = [
    pickedRowStyles,
    rowStyles,
    detailStyles,
    shepherdStyles,
    css`
      :host {
        --gw-section-gap: 0;
        /* The closed popovers after the split would each leave a gap under the frame */
        gap: 0;
      }

      .group > gw-section::part(header) {
        position: sticky;
        inset-block-start: 0;
        z-index: 1;
        background: var(--gw-color-surface-overlay);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .banner-row {
        margin: var(--gw-space-2) var(--gw-space-3);
      }

      /* The bar and the list in one frame, the list scrolling inside it. Each
         starts from its content's height, which a bottom sheet opens to */
      .frame {
        flex: 1 1 auto;
        min-height: 0;
        margin: var(--gw-space-3);
        --gw-card-background: var(--gw-color-surface-overlay);
        --gw-card-gap: 0;
        --gw-card-shadow: none;
      }

      /* Wide enough for the longest repository name with its mark and count:
         the open list is only as wide as the control */
      gw-filter-bar {
        --gw-filter-bar-select-width: 17rem;
      }

      .frame::part(body) {
        flex: 1 1 auto;
        min-height: 0;
      }

      .frame > .scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden auto;
        overscroll-behavior: contain;
      }

      @container (max-width: 30rem) {
        .frame {
          margin: var(--gw-space-2);
        }
      }

      .detail-empty {
        padding-block: var(--gw-space-8);
      }

      gw-popover gw-input,
      gw-popover gw-select {
        inline-size: 100%;
      }

      gw-popover .fields {
        display: grid;
        gap: var(--gw-space-3);
      }
    `,
  ];

  declare private items: ReadonlyArray<PullRequestItem>;
  declare private meta: Meta;
  declare private load: Load;
  declare private refreshing: boolean;
  declare private query: string;
  declare private scopeChoice: Scope | undefined;
  declare private repo: string | undefined;
  declare private label: string | undefined;
  declare private kinds: ReadonlyArray<PullRequestItem["kind"]>;
  declare private view: "list" | "shepherd";
  /** Bumped when something kept in a map changes, so the element draws again. */
  declare private revision: number;
  declare private trail: ReadonlyArray<Done>;
  declare private prs: ReadonlyArray<ShepherdPr>;
  declare private watchEvents: ReadonlyMap<
    string,
    ReadonlyArray<ShepherdEvent>
  >;
  declare private shepherdAutomations: ReadonlyArray<Automation>;
  declare private shepherdLoad: "idle" | "loading" | "ready" | "failed";
  /** Read when the sheet opens over a coordinator's chat, to put its own repositories first. */
  declare private coordinators: ReadonlyArray<Coordinator> | undefined;

  private over: CoordinatorId | undefined;
  private readFor: CoordinatorId | undefined;
  /** The groups whose every row is shown. */
  private readonly unrolled = new Set<string>();

  private readonly details = new Map<string, DetailEntry>();
  private readonly outcomes = new Map<string, Outcome>();
  private readonly approving = new Map<string, Approving>();
  private readonly expanded = new Set<string>();
  /** What didn't reach a coordinator, by item, to have again in the popover. */
  private readonly unsent = new Map<string, Unsent>();
  /** What didn't reach GitHub, by popover and item, to have again in the popover. */
  private readonly unposted = new Map<string, string>();
  private ticker: ReturnType<typeof setInterval> | undefined;
  private connection: AbortController | undefined;
  private reading: AbortController | undefined;
  private connected: { readonly server: Server } | undefined;
  /** Where the picked item stood when it last was in the list, to step on from after it leaves. */
  private lastPlace: (Neighbours & { readonly url: string }) | undefined;
  private lastAutoRead: string | undefined;
  /** The jump into this sheet last followed. */
  private seenTarget: Target | undefined;
  /** The item the sheet doesn't keep that's shown, read again each time it's come back to. */
  private lastOutside: string | undefined;
  private shepherdTimer: ReturnType<typeof setInterval> | undefined;
  private stopFollowing: (() => void) | undefined;

  private readonly picks = new PickedRow<string>(this, {
    sheet: "pull-requests",
    param: "item",
    widthKey: "upkeep.pull-requests.list.width",
    listLabel: "Issues and pull requests",
    detailLabel: "Issue or pull request",
    transition: false,
    // Each draw of the list sets the stops to the rows it has on show
    shown: (id) => {
      const row = this.renderRoot.querySelector(
        `[data-open="${CSS.escape(id)}"]`,
      );

      return row === null || row.closest("gw-section[collapsed]") === null;
    },
    decode: (raw) => (raw === null || raw === "" ? undefined : raw),
  });

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });

  /** Read as Ask coordinator opens, for the order it offers them in. */
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });

  private readonly server = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
    callback: () => this.connect(),
  });

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => this.loadShepherd(),
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly held = new ContextConsumer(this, {
    context: heldContext,
    subscribe: true,
  });

  private readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
  });

  /** The sheet header's place, for Refresh and Shepherd. */
  private readonly headerSlot = new ContextConsumer(this, {
    context: sheetActionsContext,
    subscribe: true,
  });

  constructor() {
    super();
    // The list has the whole width until something is open beside it
    this.picks.listAlone = true;
    this.picks.listFallbackRem = 44;
    new Clock(this);
    this.addEventListener("click", (event) =>
      followGithubLink(event, this.open.value, this.picks.selected),
    );
    this.items = [];
    this.meta = emptyMeta;
    this.load = "loading";
    this.refreshing = false;
    this.query = "";
    this.repo = repoInAddress();
    // A repository asked for in the address shows whole, whatever the default scope hides
    this.scopeChoice = this.repo === undefined ? undefined : "all";
    this.label = undefined;
    this.kinds = [];
    this.view = "list";
    this.revision = 0;
    this.trail = [];
    this.prs = [];
    this.watchEvents = new Map();
    this.shepherdAutomations = [];
    this.shepherdLoad = "idle";
  }

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("keydown", this.onKeys);
    this.stopFollowing = followRepoInAddress("pull-requests", (repo) => {
      this.repo = repo;

      if (repo !== undefined) this.scopeChoice = "all";
    });
    keepRepoInAddress(this.repo);
    this.connect();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();

    const header = this.headerSlot.value;

    if (header !== undefined) render(nothing, header);

    window.removeEventListener("keydown", this.onKeys);
    this.stopFollowing?.();
    this.stopFollowing = undefined;
    this.connection?.abort();
    this.reading?.abort();
    this.connection = undefined;
    this.connected = undefined;

    for (const waiting of this.approving.values()) clearTimeout(waiting.timer);

    this.approving.clear();
    clearInterval(this.ticker);
    clearInterval(this.shepherdTimer);
    this.ticker = undefined;
    this.shepherdTimer = undefined;
  }

  private touch() {
    this.revision = this.revision + 1;
  }

  /** Sets the repository filter and keeps the address in step with it. */
  private setRepo(repo: string | undefined) {
    this.repo = repo;
    keepRepoInAddress(repo);
  }

  private get scope(): Scope {
    return this.scopeChoice ?? this.meta.opensOn;
  }

  // The list and its change feed

  private connect() {
    const server = serverOf(this.server.value);

    if (server === undefined || !this.isConnected) return;

    if (
      this.connected?.server.base === server.base &&
      this.connected.server.token === server.token
    )
      return;

    this.connection?.abort();

    const controller = new AbortController();

    this.connection = controller;
    this.connected = { server };
    this.load = "loading";
    void this.follow(server, controller.signal);
  }

  /** Follows the feed and loads the list, and again after a drop, until the sheet leaves or the token is refused. */
  private async follow(server: Server, signal: AbortSignal) {
    while (!signal.aborted) {
      // Changes that land before the list does are applied over it
      const early: Array<PullRequestChange> = [];
      let listed = false;

      const feed = followChanges(
        server,
        (change) => {
          if (listed) this.take(change);
          else early.push(change);
        },
        signal,
      );

      try {
        const list = await fetchList(server);

        if (signal.aborted) return;

        this.items = list.items;
        this.meta = metaOf(list);
        this.load = "ready";

        for (const change of early) this.take(change);

        listed = true;
        await feed;
      } catch (error) {
        if (signal.aborted) return;

        if (error instanceof Refused && error.status === 401) {
          this.load = "refused";

          return;
        }

        this.load = "unreachable";
      }

      listed = true;
      await sleep(5000, signal);
    }
  }

  private take(change: PullRequestChange) {
    Match.value(change).pipe(
      Match.tags({
        Collecting: () => {
          this.meta = { ...this.meta, collecting: true };
        },
        Collected: ({ at, error }) => {
          this.meta = {
            ...this.meta,
            collecting: false,
            refreshedAt: at,
            error,
          };
        },
        Upsert: () => {
          this.items = applyChange(this.items, change);
        },
        Remove: () => {
          this.items = applyChange(this.items, change);
        },
      }),
      Match.exhaustive,
    );
  }

  /** Writes an item the server answered with over the list, or takes it out when it has left. */
  private settle(url: string, item: PullRequestItem | null) {
    this.take(
      item === null
        ? PullRequestChange.cases.Remove.make({ url })
        : PullRequestChange.cases.Upsert.make({ item }),
    );
  }

  private collecting: Promise<void> | undefined;

  /** Collects again, or waits for the collect already running. It throws why it couldn't, for the button to show under itself. */
  private refresh() {
    return (this.collecting ??= this.collect().finally(() => {
      this.collecting = undefined;
    }));
  }

  private async collect() {
    const server = serverOf(this.server.value);

    if (server === undefined) throw new Error("Couldn't collect.");

    this.refreshing = true;

    try {
      const list = await refreshList(server, false);

      this.items = list.items;
      this.meta = metaOf(list);
      this.load = "ready";
    } catch (error) {
      throw new Error(
        error instanceof Refused ? error.message : "Couldn't collect.",
        { cause: error },
      );
    } finally {
      this.refreshing = false;
    }
  }

  // The detail, and reading ahead

  private selectedItem() {
    const url = this.picks.selected;

    return url === undefined
      ? undefined
      : this.items.find((item) => item.url === url);
  }

  /** The picked address, when it's a pull request or issue the sheet doesn't keep. */
  private outsideSelected() {
    const url = this.picks.selected;

    return url !== undefined &&
      (this.load === "ready" || this.load === "refused") &&
      this.selectedItem() === undefined &&
      itemUrlOf(url) === url
      ? url
      : undefined;
  }

  private wantsDetail(item: PullRequestItem) {
    return item.kind !== "notification";
  }

  private ensureDetail(item: PullRequestItem, fresh: boolean, show: boolean) {
    if (this.wantsDetail(item))
      this.readDetail(item.url, item.fingerprint, fresh, show);
  }

  /**
   * Reads a detail unless the one held is of the item's present state; `fresh`
   * reads it past the server's cache, and `again` asks the server whatever is
   * held. One the sheet doesn't keep has an empty fingerprint.
   */
  private readDetail(
    url: string,
    fingerprint: string,
    fresh: boolean,
    show: boolean,
    again = false,
  ) {
    const server = serverOf(this.server.value);

    if (server === undefined) return;

    const held = this.details.get(url);

    const revisited =
      again &&
      (held?.kind === "failed" || (held?.kind === "ready" && !held.refreshing));

    if (!revisited && !needsRead(held, fingerprint, fresh)) return;

    this.details.set(
      url,
      held?.kind === "ready"
        ? { ...held, refreshing: true }
        : { kind: "loading" },
    );

    if (show) this.touch();

    void fetchDetail(server, url, fresh)
      .then((state) => {
        this.details.set(url, {
          kind: "ready",
          state,
          refreshing: false,
          asked: fingerprint,
        });
      })
      .catch((error: Error) => {
        this.details.set(url, {
          kind: "failed",
          message:
            error instanceof Refused
              ? error.message
              : "The server didn't answer for it.",
        });
      })
      .finally(() => this.touch());
  }

  /** Follows a link in one item's page to another's. */
  private readonly followItem = (url: string) => {
    this.picks.follow(keptFor(this.items, url)?.url ?? url);
  };

  /** Shows what a jump into the sheet asked for. */
  private followTarget() {
    const target = this.open.value?.target;

    if (target === this.seenTarget) return;

    this.seenTarget = target;

    const asked =
      target?.area === "pull-requests" ? target.params?.item : undefined;

    if (asked === undefined) return;

    const url = keptFor(this.items, asked)?.url ?? asked;

    if (this.picks.selected === undefined) this.picks.pick(url);
    else this.picks.follow(url);
  }

  /** The address takes the item's own, once the sheet or the read says what that is. */
  private settleAddress() {
    const url = this.picks.selected;

    if (url === undefined || this.itemOf(url) !== undefined) return;

    const held = this.details.get(url);
    const own = held?.kind === "ready" ? held.state.detail.header.url : url;
    const to = keptFor(this.items, own)?.url ?? own;

    if (to === url) return;

    if (held !== undefined && !this.details.has(to)) this.details.set(to, held);

    // The same page by another address, so it isn't read for that
    if (this.lastOutside === url) this.lastOutside = to;

    this.picks.rename(to);
  }

  // Keys

  private readonly onKeys = (event: KeyboardEvent) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      typing(event)
    )
      return;

    const step = stepKeys.get(event.key);

    if (step === undefined) return;

    const place = this.placeOf();
    const to = step === "next" ? place?.next : place?.previous;

    if (to === undefined || this.picks.selected === undefined) return;

    event.preventDefault();
    this.picks.pick(to.url);
  };

  // Where the picked item stands

  private filters(): Filters {
    return {
      scope: this.scope,
      query: this.query,
      repo: this.repo,
      label: this.label,
      kinds: this.kinds,
    };
  }

  private groups(): ReadonlyArray<Group> {
    return groupsOf(
      this.items,
      this.filters(),
      mineOf(this.coordinators ?? [], this.over),
    );
  }

  /** The coordinator whose chat the sheet was opened over, `undefined` when it was opened any other way. */
  private chatOver() {
    // Read only while this sheet is in the address, so what slides away as it closes stays as it was
    if (
      new URL(location.href).searchParams.get("sheet") === "pull-requests" &&
      this.remote.value !== undefined
    )
      this.over = entryHere().chat;

    return this.over;
  }

  private readCoordinators() {
    this.remote.value?.runFork(
      Effect.flatMap(Coordinators.Service, (coordinators) =>
        coordinators.list(),
      ).pipe(
        Effect.catchCause(() => Effect.succeed([])),
        Effect.tap((list) =>
          Effect.sync(() => {
            this.coordinators = list;
          }),
        ),
      ),
    );
  }

  private placeOf(): Neighbours | undefined {
    const url = this.picks.selected;

    if (url === undefined) return undefined;

    if (this.view === "shepherd")
      return neighboursAmong(
        this.watchedShown().map((found) => ({
          url: found.url,
          title: found.item?.title ?? `${found.pr.repo}#${found.pr.number}`,
        })),
        url,
      );

    const found = neighboursOf(this.groups(), url);

    if (found !== undefined) {
      this.lastPlace = { ...found, url };

      return found;
    }

    // An item that left (merged, closed) still lets you step on from where it was
    const last = this.lastPlace;

    if (
      last === undefined ||
      last.url !== url ||
      this.items.some((each) => each.url === url)
    )
      return undefined;

    const alive = (step: Step | undefined) =>
      step !== undefined && this.items.some((each) => each.url === step.url)
        ? step
        : undefined;

    return {
      ...last,
      previous: alive(last.previous),
      next: alive(last.next),
    };
  }

  // Actions

  private itemOf(url: string) {
    return this.items.find((item) => item.url === url);
  }

  private say(url: string, outcome: Outcome | undefined) {
    if (outcome === undefined) this.outcomes.delete(url);
    else this.outcomes.set(url, outcome);

    this.touch();
  }

  private note(item: PullRequestItem, did?: string) {
    const entry = { url: item.url, title: item.title };

    this.trail = remember(
      this.trail,
      did === undefined ? entry : { ...entry, did },
    );
  }

  /**
   * Runs one of the server's actions on an item, saying how it went in the
   * item's detail and settling the item it answers with. It says so in a toast
   * too when the button pressed is gone: it came from a menu, or another item
   * is picked. `did` is what the trail says of it once the server has said yes.
   */
  private act(
    item: PullRequestItem,
    working: string,
    run: (server: Server) => Promise<{
      readonly message: string;
      readonly merged?: string;
      readonly notMerged?: string;
      readonly item: PullRequestItem | null;
    }>,
    from: From = "button",
    did?: string,
    written?: Written,
  ) {
    const server = serverOf(this.server.value);

    if (written !== undefined) this.unposted.delete(written.at);

    const failed = (text: string) => {
      if (written !== undefined && written.words !== "")
        this.unposted.set(written.at, written.words);

      this.say(item.url, { kind: "failed", text: `Couldn't: ${text}` });

      if (this.gone(item, from)) toasted(text, "danger");
    };

    if (did !== undefined) this.note(item);

    if (server === undefined) {
      failed("The server didn't answer.");

      return;
    }

    this.say(item.url, { kind: "working", text: working });

    void run(server)
      .then((result) => {
        if (did !== undefined)
          this.note(item, result.notMerged === undefined ? did : "Approved");

        this.settle(item.url, result.item);

        const extra =
          result.notMerged === undefined ? "" : ` ${result.notMerged}`;

        this.say(item.url, {
          kind: "done",
          text: `${result.message}${extra}`,
        });

        if (this.gone(item, from)) toasted(result.message, "success");

        this.ensureDetail(item, true, false);
      })
      .catch((error: Error) =>
        failed(
          error instanceof Refused
            ? error.message
            : "The server didn't answer.",
        ),
      );
  }

  /** Whether the control that ran something on an item is no longer on screen. */
  private gone(item: PullRequestItem, from: From) {
    return (
      from === "menu" || !this.isConnected || this.picks.selected !== item.url
    );
  }

  /** How a menu's action went, in a toast, since the menu has closed. */
  private fromMenu(run: Promise<void>, done?: string) {
    void run.then(
      () => {
        if (done !== undefined) toasted(done, "success");
      },
      (error: Error) => toasted(error.message, "danger"),
    );
  }

  /** A detail button's action, with a toast for a failure whose button has gone by then. */
  private async fromButton(item: PullRequestItem, run: Promise<void>) {
    try {
      await run;
    } catch (error) {
      if (error instanceof Error && this.gone(item, "button"))
        toasted(error.message, "danger");

      throw error;
    }
  }

  private startTicker() {
    if (this.ticker !== undefined) return;

    this.ticker = setInterval(() => {
      if (this.approving.size === 0) {
        clearInterval(this.ticker);
        this.ticker = undefined;
      }

      this.touch();
    }, 1000);
  }

  /** Approve after a few seconds, which Undo calls off; each item waits on its own, so you can go on to the next. */
  private approve(
    item: PullRequestItem,
    body: string,
    method: MergeMethod | undefined,
  ) {
    const timer = setTimeout(() => {
      this.approving.delete(item.url);
      this.act(
        item,
        method === undefined ? "Approving…" : "Approving and merging…",
        (server) => {
          const base = {
            url: item.url,
            event: "approve",
            body: body === "" ? null : body,
          } as const;

          return reviewItem(
            server,
            method === undefined ? base : { ...base, merge: method },
          );
        },
        "button",
        method === undefined ? "Approved" : "Approved and merging",
        { at: `approve ${item.url}`, words: body },
      );
    }, undoMs);

    this.approving.set(item.url, {
      merging: method !== undefined,
      deadline: Date.now() + undoMs,
      timer,
    });
    // For Undo to be in reach from the other items
    this.note(item);
    this.startTicker();
    this.touch();
  }

  private undoApprove(url: string) {
    const waiting = this.approving.get(url);

    if (waiting !== undefined) clearTimeout(waiting.timer);

    this.approving.delete(url);
    this.trail = forget(this.trail, url);
    this.touch();
  }

  private async hide(
    item: PullRequestItem,
    how: "shown" | "until-changed" | "forever",
  ) {
    const server = serverOf(this.server.value);
    const failed = `Couldn't ${how === "shown" ? "show" : "hide"} it.`;

    if (server === undefined) throw new Error(failed);

    try {
      const answered = await hideItem(server, { url: item.url, hide: how });

      if (how === "until-changed") this.note(item, "Hid");

      if (how === "forever") this.note(item, "Hid forever");

      if (how === "shown") this.trail = forget(this.trail, item.url);

      this.settle(item.url, answered);
    } catch (error) {
      throw new Error(error instanceof Refused ? error.message : failed, {
        cause: error,
      });
    }
  }

  private readNotification(item: PullRequestItem, from: From) {
    this.act(
      item,
      "Marking read…",
      (server) => markRead(server, { url: item.url }),
      from,
    );
  }

  private async addToShepherd(item: PullRequestItem) {
    const remote = this.remote.value;

    if (item.number === null) return;

    if (remote === undefined) throw new Error("Couldn't hand it to Shepherd.");

    const { number } = item;

    try {
      await remote.runPromise(
        Effect.flatMap(GitHub.Service, (service) =>
          service.shepherdAdd({ repo: item.repo, number }),
        ),
      );
    } catch (error) {
      // A refusal says why, such as someone else's fork
      throw new Error(
        Predicate.isTagged(error, "ShepherdRefused") && error instanceof Error
          ? error.message
          : "Couldn't hand it to Shepherd.",
        { cause: error },
      );
    }

    this.note(item, "Gave to Shepherd");
    this.loadShepherd();
  }

  private openInGitHub(item: PullRequestItem) {
    const link = linkOf(item.url);

    if (link !== undefined) openOutside(link);
  }

  // Popovers

  /**
   * Words that didn't reach a coordinator or GitHub are kept to send again, and
   * words may still be being typed in the comment or coordinator popover, which
   * Back passes by, so the sheet asks before closing over either.
   */
  get holdsText() {
    const typed = (prompt: GwPopover | undefined, input: GwInput | undefined) =>
      prompt?.open === true && (input?.value.trim() ?? "") !== "";

    return (
      typed(this.textPrompt, this.textInput) ||
      typed(this.askPrompt, this.askInput) ||
      this.unposted.size > 0 ||
      [...this.unsent.values()].some((each) => each.words !== "")
    );
  }

  private approvalPrompt: GwPopover | undefined;
  private approvalInput: GwInput | undefined;
  private approvalFor:
    | {
        readonly item: PullRequestItem;
        readonly method: MergeMethod | undefined;
      }
    | undefined;

  private askApproval(
    event: Event,
    item: PullRequestItem,
    method: MergeMethod | undefined,
  ) {
    const prompt = this.approvalPrompt;
    const input = this.approvalInput;

    if (prompt === undefined || input === undefined) return;

    const entry = this.details.get(item.url);

    const association =
      entry?.kind === "ready" ? entry.state.detail.authorAssociation : null;

    this.approvalFor = { item, method };
    prompt.heading =
      method === undefined
        ? `Approve #${item.number ?? ""}`
        : `Approve and merge #${item.number ?? ""}`;
    input.value =
      this.unposted.get(`approve ${item.url}`) ??
      startingApproval(item, association);
    this.requestUpdate();
    prompt.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  private approvalAnswered() {
    const asked = this.approvalFor;

    if (this.approvalPrompt?.returnValue === "approve" && asked !== undefined)
      this.approve(
        asked.item,
        this.approvalInput?.value.trim() ?? "",
        asked.method,
      );

    this.approvalFor = undefined;
  }

  private textPrompt: GwPopover | undefined;
  private textInput: GwInput | undefined;
  private onText: ((text: string) => void) | undefined;
  private textOptional = false;

  /** Asks for some text beside the control pressed, such as a comment. */
  private askText(
    event: Event,
    heading: string,
    label: string,
    optional: boolean,
    start: string,
    save: (text: string) => void,
  ) {
    const prompt = this.textPrompt;
    const input = this.textInput;

    if (prompt === undefined || input === undefined) return;

    prompt.heading = heading;
    input.label = label;
    input.value = start;
    this.onText = save;
    this.textOptional = optional;
    prompt.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  private textAnswered() {
    const text = this.textInput?.value.trim() ?? "";

    if (
      this.textPrompt?.returnValue === "save" &&
      (text !== "" || this.textOptional)
    )
      this.onText?.(text);

    this.onText = undefined;
  }

  private mergePrompt: GwPopover | undefined;
  private mergeFor:
    | {
        readonly item: PullRequestItem;
        readonly way: (typeof mergeWays)[number];
      }
    | undefined;

  private askMerge(
    anchor: EventTarget | null,
    item: PullRequestItem,
    way: (typeof mergeWays)[number],
  ) {
    if (this.mergePrompt === undefined) return;

    this.mergeFor = { item, way };
    this.mergePrompt.heading = `${way.label} #${item.number ?? ""}?`;
    this.requestUpdate();
    this.mergePrompt.show(anchor instanceof Element ? anchor : undefined);
  }

  private mergeAnswered() {
    const asked = this.mergeFor;

    if (this.mergePrompt?.returnValue === "merge" && asked !== undefined) {
      this.act(
        asked.item,
        "Merging…",
        (server) =>
          mergeItem(server, { url: asked.item.url, method: asked.way.value }),
        "button",
        "Merged",
      );
    }

    this.mergeFor = undefined;
  }

  private askPrompt: GwPopover | undefined;
  private askInput: GwInput | undefined;
  private askWhom: GwSelect | undefined;
  private asking:
    | { readonly item: PullRequestItem; readonly from: From; choices?: Choices }
    | undefined;

  private askCoordinator(
    anchor: EventTarget | null,
    item: PullRequestItem,
    from: From,
  ) {
    const prompt = this.askPrompt;
    const remote = this.remote.value;

    if (prompt === undefined) return;

    const asked: NonNullable<typeof this.asking> = { item, from };
    const unsent = this.unsent.get(item.url);

    this.asking = asked;
    prompt.heading = `Ask a coordinator about ${refOf(item)}`;

    if (this.askInput !== undefined) this.askInput.value = unsent?.words ?? "";

    if (this.askWhom !== undefined) this.askWhom.value = "";

    // For the branch, checks and threads, when it's asked from a row
    this.ensureDetail(item, false, false);
    this.requestUpdate();

    // A row asked from may have been redrawn away since its menu opened
    prompt.show(
      anchor instanceof Element && anchor.isConnected ? anchor : undefined,
    );

    const offer = async (choices: Choices) => {
      if (this.asking !== asked) return;

      asked.choices = choices;
      this.requestUpdate();
      await this.updateComplete;

      if (this.askWhom !== undefined)
        this.askWhom.value =
          choices.coordinators.find((each) => each.id === unsent?.to)?.id ??
          choices.suggested;
    };

    if (remote === undefined) {
      void offer(generalOnly);

      return;
    }

    void remote.runFork(
      Effect.flatMap(Coordinators.Service, (coordinators) =>
        choicesFor(coordinators, item.repo, this.homeCoordinator.value),
      ).pipe(Effect.flatMap((choices) => Effect.promise(() => offer(choices)))),
    );
  }

  private askAnswered() {
    const asked = this.asking;

    const coordinator = asked?.choices?.coordinators.find(
      (each) => each.id === this.askWhom?.value,
    );

    if (
      this.askPrompt?.returnValue === "send" &&
      asked !== undefined &&
      coordinator !== undefined
    )
      this.sendAsk(
        asked.item,
        coordinator,
        this.askInput?.value.trim() ?? "",
        asked.from,
      );

    this.asking = undefined;
  }

  private sendAsk(
    item: PullRequestItem,
    coordinator: Choices["coordinators"][number],
    words: string,
    from: From,
  ) {
    const remote = this.remote.value;
    const entry = this.details.get(item.url);
    const to = coordinator.id;

    const text = messageOf(
      item,
      entry?.kind === "ready" ? entry.state.detail : null,
      words,
    );

    const last = this.unsent.get(item.url);
    const key = last?.to === to && last.text === text ? last.key : uuid();

    const notSent = () => {
      const failed = `Couldn't send it to ${coordinator.name}.`;

      this.unsent.set(item.url, { words, to, text, key });
      this.say(item.url, { kind: "failed", text: failed });

      if (this.gone(item, from)) toasted(failed, "danger");
    };

    this.unsent.delete(item.url);
    this.note(item);

    if (remote === undefined) {
      notSent();

      return;
    }

    this.say(item.url, {
      kind: "working",
      text: `Sending to ${coordinator.name}…`,
    });
    void remote.runFork(
      Effect.all([Coordinators.Service, SessionsService.Service]).pipe(
        Effect.flatMap(([coordinators, sessions]) =>
          send(
            {
              get: coordinators.get,
              freshSession: coordinators.freshSession,
              say: sessions.say,
            },
            { to, text, key },
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            this.note(item, `Asked ${coordinator.name} about`);
            this.say(item.url, {
              kind: "done",
              text: `Sent to ${coordinator.name}.`,
              chat: to,
            });

            if (this.gone(item, from))
              toasted(`Sent to ${coordinator.name}`, "success");
          }),
        ),
        Effect.catchCause(() => Effect.sync(notSent)),
      ),
    );
  }

  private openChat(coordinator: CoordinatorId) {
    this.selected.value?.select(coordinator);
    this.open.value?.open("chat");
  }

  // Shepherd

  private loadShepherd() {
    const remote = this.remote.value;

    if (remote === undefined || !this.isConnected) return;

    if (this.shepherdLoad === "idle") this.shepherdLoad = "loading";

    remote.runFork(
      Effect.gen(function* () {
        const github = yield* GitHub.Service;
        const prs = yield* github.shepherdList({});

        const events = yield* Effect.forEach(
          prs,
          (pr) =>
            github
              .shepherdEvents({ repo: pr.repo, number: pr.number, limit: 40 })
              .pipe(Effect.map((found) => [urlOf(pr), found] as const)),
          { concurrency: 4 },
        );

        const automations = yield* Effect.flatMap(
          Automations.Service,
          (service) => service.list({}),
        );

        return { prs, events, automations };
      }).pipe(
        Effect.tap(({ prs, events, automations }) =>
          Effect.sync(() => {
            this.prs = prs;
            this.watchEvents = new Map(events);
            this.shepherdAutomations = automations.filter((found) =>
              found.definition.steps.some(Predicate.isTagged("shepherd")),
            );
            this.shepherdLoad = "ready";
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.shepherdLoad = "failed";
          }),
        ),
      ),
    );

    if (this.shepherdTimer === undefined)
      this.shepherdTimer = setInterval(() => {
        if (this.view === "shepherd") this.loadShepherd();
      }, 60_000);
  }

  /** Asks Shepherd for a change, then reads what it has now. It throws when it couldn't. */
  private async shepherdCall(
    run: (service: GitHub.Interface) => Effect.Effect<unknown, unknown>,
  ) {
    const remote = this.remote.value;

    if (remote === undefined) throw new Error("Shepherd couldn't do that.");

    try {
      await remote.runPromise(Effect.flatMap(GitHub.Service, run));
    } catch (error) {
      throw new Error("Shepherd couldn't do that.", { cause: error });
    } finally {
      this.loadShepherd();
    }
  }

  private setSetting(pr: ShepherdPr, setting: ShepherdSetting) {
    // The menu button's label says the new one, so only a failure needs saying
    this.fromMenu(
      this.shepherdCall((service) =>
        service.shepherdUpdate({ repo: pr.repo, number: pr.number, setting }),
      ),
    );
  }

  private setHours(pr: ShepherdPr, hours: ShepherdHours) {
    this.fromMenu(
      this.shepherdCall((service) =>
        service.shepherdUpdate({ repo: pr.repo, number: pr.number, hours }),
      ),
    );
  }

  private stopShepherd(pr: ShepherdPr) {
    return this.shepherdCall((service) =>
      service.shepherdStop({ repo: pr.repo, number: pr.number }),
    );
  }

  private get paused() {
    return (
      this.shepherdAutomations.length > 0 &&
      this.shepherdAutomations.every((found) => !found.enabled)
    );
  }

  private async pauseShepherd(paused: boolean) {
    const remote = this.remote.value;

    if (remote === undefined) throw new Error("Couldn't change Shepherd.");

    try {
      await remote.runPromise(
        Effect.flatMap(Automations.Service, (service) =>
          Effect.forEach(
            this.shepherdAutomations,
            (found) =>
              service.setEnabled({
                automation: found.definition.id,
                enabled: !paused,
              }),
            { discard: true },
          ),
        ),
      );
    } catch (error) {
      throw new Error("Couldn't change Shepherd.", { cause: error });
    } finally {
      this.loadShepherd();
    }
  }

  /** The held fix of a pull request on the sheet that Shepherd looks after, from the page's held items. */
  private heldOf(item: PullRequestItem): Held | undefined {
    return item.shepherd === null
      ? undefined
      : heldFixOf((this.held.value ?? emptyHeld).items, item);
  }

  /** The held fix of a pull request Shepherd has, on the sheet or not. */
  private heldOfPr(pr: ShepherdPr): Held | undefined {
    return heldFixOf((this.held.value ?? emptyHeld).items, pr);
  }

  /** The held fix of the pull request at a page, by the Shepherd record it has, so one that isn't on the sheet still shows it. */
  private heldFor(
    url: string,
    item: PullRequestItem | undefined,
  ): Held | undefined {
    const pr = this.prs.find((each) =>
      item === undefined
        ? urlOf(each) === url
        : each.number === item.number &&
          each.repo.toLowerCase() === item.repo.toLowerCase(),
    );

    return pr === undefined
      ? item === undefined
        ? undefined
        : this.heldOf(item)
      : this.heldOfPr(pr);
  }

  private reviewFix(held: Held) {
    this.open.value?.open(
      held.kind === "review"
        ? { area: "review", params: { held: held.id } }
        : { area: "decisions", params: { held: held.id } },
    );
  }

  private inDecisions(held: Held) {
    this.open.value?.open({ area: "decisions", params: { held: held.id } });
  }

  // Drawing: the list

  private stateIcon(item: PullRequestItem) {
    if (item.kind === "issue")
      return html`<span class="state issue" title="Issue"
        >${octicon(octIssueOpened)}</span
      >`;

    if (item.kind === "notification")
      return html`<span class="state notification" title="Notification"
        >${octicon(octBell)}</span
      >`;

    const draft = item.signals.some((signal) => signal.kind === "draft");

    return html`<span
      class="state ${draft ? "draft" : "open"}"
      role="img"
      aria-label=${draft ? "Draft pull request" : "Open pull request"}
      title=${draft ? "Draft pull request" : "Open pull request"}
      >${octicon(draft ? octPullRequestDraft : octPullRequest)}</span
    >`;
  }

  private pills(item: PullRequestItem) {
    const colors = item.github?.labelColors ?? {};

    const all = [
      ...item.signals.map((signal) => ({
        key: `signal:${signal.kind}`,
        text: `${signalLabel[signal.kind]}${signal.detail === null ? "" : ` (${signal.detail})`}`,
        color: signalColors[signal.kind],
      })),
      ...item.labels.map((label) => ({
        key: `label:${label}`,
        text: label,
        color: colors[label] ?? plainLabel,
      })),
    ];

    return all;
  }

  private tagsOf(
    item: PullRequestItem,
    limit: number | undefined,
    fold = false,
    all = this.pills(item),
  ) {
    const shown = limit === undefined ? all : all.slice(0, limit);
    const rest = all.length - shown.length;

    return html`${shown.map(
      (pill) =>
        html`<span class="label" style=${labelStyle(pill.color)}
          >${pill.text}</span
        >`,
    )}
    ${
      rest > 0
        ? html`<button
            type="button"
            class="more-labels"
            title=${all
              .slice(shown.length)
              .map((pill) => pill.text)
              .join(", ")}
            aria-label=${`${rest} more ${rest === 1 ? "label" : "labels"}`}
            @click=${(event: Event) => {
              event.stopPropagation();
              this.expanded.add(item.url);
              this.touch();
            }}
          >
            +${rest}
          </button>`
        : fold &&
            limit === undefined &&
            this.expanded.has(item.url) &&
            all.length > rowLabels
          ? html`<button
              type="button"
              class="more-labels"
              aria-label="Show fewer labels"
              @click=${(event: Event) => {
                event.stopPropagation();
                this.expanded.delete(item.url);
                this.touch();
              }}
            >
              Fewer
            </button>`
          : nothing
    }`;
  }

  // The rows' menus

  /** The open row menu's actions, held from when it opened, so a redraw under it can't change what they act on. */
  private rowChoices: ReadonlyArray<RowAction> = [];

  /** A pull request, issue or notification row's menu: the detail's narrow ⋮, with the link and the coordinator besides. */
  private rowMenu(
    item: PullRequestItem,
    row: Element,
  ): ReadonlyArray<RowAction> {
    const link = linkOf(item.url);

    const own = this.secondary(item, "menu").filter(
      (action) => action.value !== "github",
    );

    return [
      ...(link === undefined ? [] : linkActions(link)),
      ...own.filter((action) => action.value !== "shepherd"),
      ...(item.kind === "notification"
        ? []
        : [
            {
              value: "coordinator",
              label: "Ask coordinator",
              description: "Hand it to a coordinator, with where it stands",
              icon: phRobot,
              run: () => this.askCoordinator(row, item, "menu"),
            },
          ]),
      ...own.filter((action) => action.value === "shepherd"),
    ];
  }

  /** A Shepherd row's menu: what its panel does, without opening it. */
  private shepherdMenu(found: Watched): ReadonlyArray<RowAction> {
    const { pr } = found;
    const held = this.heldOfPr(pr);
    const link = linkOf(found.url);
    const setting = `Setting: ${pr.setting === undefined ? "its repository's" : settingWords[pr.setting]}`;

    const hours = `Hours: ${hoursWords[pr.hours ?? "work"]}`;

    return [
      ...(held === undefined
        ? []
        : [
            {
              value: "review",
              label: held.kind === "review" ? "Review fix" : "Review follow-up",
              run: () => this.reviewFix(held),
            },
          ]),
      ...(link === undefined ? [] : linkActions(link)),
      ...settingItems(pr).map((item) => ({
        ...item,
        value: `setting:${item.value}`,
        group: setting,
        run: () => this.setSetting(pr, item.value),
      })),
      ...hoursItems(pr).map((item) => ({
        ...item,
        value: `hours:${item.value}`,
        group: hours,
        run: () => this.setHours(pr, item.value),
      })),
      ...(pr.state === "stopped"
        ? []
        : [
            {
              value: "stop",
              label: "Stop",
              description: "Take it away from Shepherd",
              icon: phStop,
              danger: true,
              run: () => this.fromMenu(this.stopShepherd(pr)),
            },
          ]),
    ];
  }

  private showMenu(
    event: Event,
    name: string,
    actions: ReadonlyArray<RowAction>,
  ) {
    const menu = event.currentTarget;

    if (!(menu instanceof GwContextMenu)) return;

    this.rowChoices = actions;
    menu.label = `Actions for ${name}`;
    menu.items = actions;
  }

  private readonly openRowMenu = (event: CustomEvent<{ target: Element }>) => {
    const row = event.detail.target;
    const item = this.itemOf(row.getAttribute("data-row") ?? "");

    if (item === undefined) event.preventDefault();
    else this.showMenu(event, refOf(item), this.rowMenu(item, row));
  };

  private readonly openShepherdMenu = (
    event: CustomEvent<{ target: Element }>,
  ) => {
    const url = event.detail.target.getAttribute("data-row");
    const found = this.watchedShown().find((each) => each.url === url);

    if (found === undefined) event.preventDefault();
    else
      this.showMenu(
        event,
        `${found.pr.repo}#${found.pr.number}`,
        this.shepherdMenu(found),
      );
  };

  private readonly chooseFromRow = (event: Event) => {
    const value = chosen(event);

    this.rowChoices.find((action) => action.value === value)?.run();
  };

  private rowActions(item: PullRequestItem) {
    return html`<div class="row-actions">
      <gw-button
        class="github"
        size="xs"
        appearance="plain"
        variant="neutral"
        labels="hide"
        icon=${phGithubLogo}
        label="Open on GitHub"
        title="Open on GitHub"
        data-action="github"
        @click=${(event: Event) => {
          event.stopPropagation();
          this.openInGitHub(item);
        }}
        >Open on GitHub</gw-button
      >
      ${moreButton}
    </div>`;
  }

  /** What a row is and its number. Across repositories it names its repository too. */
  private whatItIs(item: PullRequestItem, headed: boolean) {
    const number = item.number === null ? "" : `#${item.number}`;

    if (headed) return html`<span>${headedKind[item.kind]} ${number}</span>`;

    const short = item.repo.slice(item.repo.indexOf("/") + 1);

    return html`<span
      >${kindName[item.kind]} ·
      <strong title=${item.repo} aria-hidden="true"
        >${
          // Filtered to one repository, every row would have the same mark
          this.repo === undefined
            ? withMark(markFor(this.marks.value, item.repo, short), short)
            : short
        }</strong
      ><span class="visually-hidden">${item.repo}</span> ${number}</span
    >`;
  }

  /**
   * One row. Under a repository's heading it leaves the repository out, and
   * the chip saying what it needs leads; under Needs you and the other lifted
   * headings only Needs you has something left to say.
   */
  private row(
    item: PullRequestItem,
    now: number,
    tabbable: boolean,
    under: Group["id"],
  ) {
    const headed = under.startsWith("repo:") || under.startsWith("mine:");

    const need =
      headed ||
      under === "lone" ||
      under === "needs-you" ||
      under === "approve" ||
      under === "decide"
        ? needOf(item)
        : undefined;

    // Under Ready to approve and Needs a decision the heading has said it
    const chip =
      need === undefined || under === "approve" || under === "decide"
        ? nothing
        : html`<gw-chip class="need" size="xs" tone=${need.tone}
            >${need.text}</gw-chip
          >`;

    // The grey icon says draft and the bold title unread
    const said = new Set([
      `signal:${need?.signal}`,
      "signal:draft",
      "signal:unread",
    ]);

    const pills = this.pills(item).filter((pill) => !said.has(pill.key));

    const picked = this.picks.selected === item.url;
    const github = item.github;
    const held = this.heldOf(item);
    const waiting = this.approving.get(item.url);
    const limit = this.expanded.has(item.url) ? undefined : rowLabels;

    const checks = github?.checks ?? null;
    const tone = checks === null ? undefined : checksTone(checks.state);

    return html`<li
      class="item listed"
      data-row=${item.url}
      data-section=${item.section}
      data-kind=${item.kind}
      data-title=${item.title}
      data-read=${item.notification?.unread === true ? "false" : "true"}
      aria-current=${picked ? "true" : nothing}
      @click=${(event: Event) => {
        if (
          event
            .composedPath()
            .some(
              (each) =>
                each instanceof HTMLElement &&
                each.classList.contains("row-actions"),
            )
        )
          return;

        this.picks.pick(item.url);
      }}
    >
      <button
        type="button"
        class="open"
        data-open=${item.url}
        tabindex=${tabbable ? 0 : -1}
      >
        ${this.stateIcon(item)}
        <span class="title">${item.title}</span>
        ${
          held === undefined
            ? nothing
            : html`<gw-chip class="fix-chip" size="xs" tone="important"
                >${held.kind === "review" ? "Fix held" : "Follow-up held"}</gw-chip
              >`
        }
        ${
          waiting === undefined
            ? nothing
            : html`<gw-chip class="fix-chip" size="xs" tone="success"
                >Approving</gw-chip
              >`
        }
      </button>
      <div class="counts">
        ${
          tone === undefined || checks === null
            ? nothing
            : html`<span
                class=${tone}
                title=${`Checks: ${checks.passed} of ${checks.total} passed`}
                >${octicon(checksIcons[tone])}${
                  tone === "pass" ? "" : `${checks.passed}/${checks.total}`
                }</span
              >`
        }
        ${
          (github?.comments ?? 0) > 0
            ? html`<span title=${`${github?.comments ?? 0} comments`}
                >${octicon(octComment)}${github?.comments ?? 0}</span
              >`
            : nothing
        }
      </div>
      <div class="meta">
        ${headed ? chip : nothing} ${this.whatItIs(item, headed)}
        ${headed ? nothing : chip}
        ${
          item.author === null
            ? nothing
            : html`<span class="by"
                >${
                  github?.avatar === null || github?.avatar === undefined
                    ? nothing
                    : html`<img
                        class="avatar"
                        src=${github.avatar}
                        alt=""
                        width="16"
                        height="16"
                        loading="lazy"
                      />`
                }${item.author}</span
              >`
        }
        <span title=${new Date(item.activityAt).toLocaleString()}
          >${since(item.activityAt, now)}</span
        >
        ${this.tagsOf(item, limit, true, pills)}
      </div>
      ${this.linkLines(item)} ${this.rowActions(item)}
    </li>`;
  }

  /** Shows the rest of a group's rows, below the ones already there, with the focus on the first of them. */
  private async unroll(group: Group, from: number) {
    this.unrolled.add(group.id);
    this.touch();
    await this.updateComplete;

    const next = group.items[from];

    if (next === undefined) return;

    const row = this.renderRoot.querySelector(
      `[data-open="${CSS.escape(next.url)}"]`,
    );

    if (row instanceof HTMLElement) row.focus({ preventScroll: true });
  }

  private groupView(
    group: Group,
    now: number,
    tabbable: string | undefined,
    rows: number,
  ) {
    const first = group.items[0];
    const section = groupIds.find((id) => id === group.id);
    const repository = section === undefined && group.id !== "lone";
    const more = group.items.length - rows;

    return html`${
        group.band === undefined
          ? nothing
          : html`<h3 class="band">${group.band}</h3>`
      }
      <div class="group" data-group=${group.id}>
        <gw-section
          heading=${group.heading}
          .mark=${
            repository
              ? markFor(this.marks.value, group.heading, group.heading)
              : undefined
          }
          count=${group.items.length}
          storage-key=${
            section === undefined
              ? `upkeep.pull-requests.repo.${group.id}`
              : `upkeep.pull-requests.section.${group.id}`
          }
          ?collapsed=${startsFolded(group, this.filters())}
          title=${section === undefined ? group.heading : groupHelp[section]}
        >
          <span slot="actions" class="count-actions">
            ${
              repository
                ? summaryOf(group.items).map(
                    (each) =>
                      html`<gw-chip class="summary" size="xs" tone=${each.tone}
                        >${each.text}</gw-chip
                      >`,
                  )
                : nothing
            }
            ${
              first === undefined ||
              group.id === "hidden-forever" ||
              group.id === "lone"
                ? nothing
                : html`<gw-button
                    class="go-through"
                    size="xs"
                    appearance="plain"
                    variant="neutral"
                    icon=${phArrowRight}
                    data-action="go-through"
                    title=${`Go through ${group.heading}, one after another (j and k step)`}
                    @click=${() => {
                      const found = this.renderRoot.querySelector(
                        `[data-group="${CSS.escape(group.id)}"] gw-section`,
                      );

                      if (found instanceof HTMLElement)
                        found.removeAttribute("collapsed");

                      this.picks.pick(first.url);
                    }}
                    >Go through</gw-button
                  >`
            }
          </span>
          <ul>
            ${repeat(
              group.items.slice(0, rows),
              (each) => each.url,
              (each) => this.row(each, now, each.url === tabbable, group.id),
            )}
          </ul>
          ${
            more === 0
              ? nothing
              : html`<gw-button
                  class="more-rows"
                  size="small"
                  appearance="plain"
                  variant="neutral"
                  data-action="show-rows"
                  @click=${() => void this.unroll(group, rows)}
                  >Show ${more} more
                  ${
                    group.id === "lone"
                      ? "repositories"
                      : `in ${group.heading.slice(group.heading.indexOf("/") + 1)}`
                  }</gw-button
                >`
          }
        </gw-section>
      </div>`;
  }

  private bar() {
    const filters = this.filters();
    const shepherd = this.view === "shepherd";
    const facets = facetsOf(this.items, this.scope);

    // The scope the sheet opens on is the bar's choice of nothing, so Clear filters goes back to it
    const scopeValue = (scope: Scope) =>
      scope === this.meta.opensOn ? "" : scope;

    const counted = (
      found: ReadonlyArray<{ readonly value: string }>,
      chosen: string | undefined,
      count: (value: string) => number,
    ) => [
      ...found.map(({ value }) => ({
        value,
        label: value,
        count: count(value),
      })),
      // The one chosen stays on offer when nothing has it now
      ...(chosen === undefined || found.some((each) => each.value === chosen)
        ? []
        : [{ value: chosen, label: chosen, count: 0 }]),
    ];

    const repository = (
      found: ReadonlyArray<{ readonly value: string }>,
      count: (value: string) => number,
    ): FilterBarSet => ({
      id: "repo",
      label: "Repository",
      as: "select",
      allLabel: "Any repository",
      choices: counted(found, this.repo, count).map((choice) => ({
        ...choice,
        mark: markFor(this.marks.value, choice.value, choice.value),
      })),
    });

    const watched = watchedRepos(this.prs);

    const sets: ReadonlyArray<FilterBarSet> = shepherd
      ? [
          repository(
            watched,
            (repo) => watched.find((found) => found.value === repo)?.count ?? 0,
          ),
        ]
      : [
          {
            id: "scope",
            label: "Scope",
            as: "segmented",
            choices: scopes.map((scope) => ({
              value: scopeValue(scope),
              label: scopeWords[scope],
              count: countOf(this.items, filters, { scope }),
            })),
          },
          {
            id: "kind",
            label: "Kind",
            choices: kinds.map((kind) => ({
              value: kind,
              label: kindChoices[kind],
              count: countOf(this.items, filters, { kinds: [kind] }),
            })),
          },
          repository(facets.repos, (repo) =>
            countOf(this.items, filters, { repo }),
          ),
          {
            id: "label",
            label: "Label",
            as: "select",
            allLabel: "Any label",
            choices: counted(facets.labels, this.label, (label) =>
              countOf(this.items, filters, { label }),
            ),
          },
        ];

    const on = (value: string | undefined) =>
      value === undefined || value === "" ? [] : [value];

    return html`<gw-filter-bar
      filters-label="Filters"
      .sets=${sets}
      .values=${{
        scope: on(scopeValue(this.scope)),
        kind: this.kinds,
        repo: on(this.repo),
        label: on(this.label),
      }}
      .query=${this.query}
      @change=${this.filtered}
    ></gw-filter-bar>`;
  }

  private readonly filtered = (event: Event) => {
    const bar = event.currentTarget;

    if (!(bar instanceof GwFilterBar)) return;

    const one = (id: string) => bar.values[id]?.[0];

    this.query = bar.query;

    if (this.view === "shepherd") {
      this.setRepo(one("repo"));

      return;
    }

    this.kinds = kinds.filter((kind) => bar.values["kind"]?.includes(kind));
    this.label = one("label");

    const picked = one("scope");
    const scope = scopes.find((each) => each === picked) ?? this.meta.opensOn;
    let repo = one("repo");

    if (scope !== this.scope) {
      this.scopeChoice = scope;

      const kept = keptFilters(this.items, scope, repo, this.label);

      repo = kept.repo;
      this.label = kept.label;
    }

    this.setRepo(repo);
  };

  /** Refresh and Shepherd, in the sheet's header. */
  private headerView() {
    const stamp =
      this.meta.collecting || this.refreshing
        ? "Collecting…"
        : this.meta.refreshedAt === null
          ? ""
          : `Collected ${since(this.meta.refreshedAt, Date.now())} ago`;

    const tooSoon =
      this.meta.refreshAt !== null && this.meta.refreshAt > Date.now();

    const looked = this.prs.filter((each) => each.state !== "stopped").length;

    return html`<span data-collected>${stamp}</span>
      <gw-action-button
        size="small"
        appearance="plain"
        variant="neutral"
        icon=${phArrowClockwise}
        labels="hide"
        label="Refresh"
        data-action="refresh"
        ?disabled=${tooSoon || (this.meta.collecting && !this.refreshing)}
        title=${tooSoon ? "Collected a moment ago" : "Collect from GitHub again"}
        .action=${() => this.refresh()}
        >Refresh</gw-action-button
      >
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        toggle
        data-action="shepherd"
        .pressed=${this.view === "shepherd"}
        @click=${() => {
          this.view = this.view === "shepherd" ? "list" : "shepherd";

          if (this.view === "shepherd") this.loadShepherd();
        }}
        >Shepherd${this.prs.length === 0 ? "" : ` ${looked}`}</gw-button
      >`;
  }

  private banners() {
    return html`${
      !this.meta.available && this.load === "ready"
        ? html`<gw-alert class="banner-row" tone="warning" data-unavailable
            >Upkeep has no GitHub token for you, so there's nothing to show. Set
            <code>UPKEEP_GITHUB_USER_TOKEN</code> or sign in with
            <code>gh auth login</code> on the server's machine.</gw-alert
          >`
        : nothing
    }
    ${
      this.meta.error === null || !this.meta.available
        ? nothing
        : html`<gw-alert class="banner-row" tone="warning" data-unavailable
            >GitHub isn't available: ${this.meta.error}. The list is what was
            last collected.</gw-alert
          >`
    }
    ${
      this.load === "unreachable"
        ? html`<gw-alert class="banner-row" tone="warning" urgent
            >The server didn't answer. Trying again.</gw-alert
          >`
        : nothing
    }
    ${
      this.load === "refused"
        ? html`<gw-alert class="banner-row" tone="danger" urgent
            >The server refused this page's token. Pair the page
            again.</gw-alert
          >`
        : nothing
    }`;
  }

  private listView(now: number) {
    // Its repositories aren't known yet, and drawing without them would move every row
    const waiting = this.over !== undefined && this.coordinators === undefined;
    const groups = waiting ? [] : this.groups();
    const filters = this.filters();

    const rows = groups.map((group) => {
      const first = rowsAtFirst(group, filters);

      // Stepping or a link onto a row further down shows the whole group, and it stays
      if (
        group.items.findIndex((each) => each.url === this.picks.selected) >=
        first
      )
        this.unrolled.add(group.id);

      return this.unrolled.has(group.id) ? group.items.length : first;
    });

    this.picks.stops = groups.flatMap((group, index) =>
      group.items.slice(0, rows[index]).map((each) => each.url),
    );

    const tabbable = this.picks.tabbable();

    if (this.view === "shepherd") return this.shepherdList(now);

    const alone =
      this.repo !== undefined &&
      this.query === "" &&
      this.label === undefined &&
      this.kinds.length === 0;

    const empty =
      alone && this.repo !== undefined
        ? {
            heading: `No open issues or PRs in ${this.repo}`,
            body: "Pick another repository, or clear the filter to see everything.",
          }
        : this.items.length === 0
          ? {
              heading: "Nothing needs a look",
              body: "Pull requests and issues that involve you show here.",
            }
          : {
              heading: "Nothing matches",
              body: "Change the search or the filters.",
            };

    return html`<gw-card class="frame" flush>
      ${this.bar()} ${this.banners()}
      <div class="scroll">
        ${
          groups.length === 0
            ? this.load === "loading" || waiting
              ? html`<gw-skeleton-lines
                  lines="4"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
              : html`<gw-empty-state
                  class="empty"
                  data-empty
                  data-row="empty"
                  data-heading=${empty.heading}
                  heading=${empty.heading}
                  >${empty.body}</gw-empty-state
                >`
            : html`<gw-context-menu
                targets="li.item"
                @open=${this.openRowMenu}
                @select=${this.chooseFromRow}
              >
                ${repeat(
                  groups,
                  (group) => group.id,
                  (group, index) =>
                    this.groupView(group, now, tabbable, rows[index] ?? 0),
                )}
              </gw-context-menu>`
        }
      </div>
    </gw-card>`;
  }

  // Drawing: the Shepherd view

  private watchedShown() {
    return watchedOf(this.prs, this.items, this.watchEvents).filter(
      (found) =>
        (this.repo === undefined ||
          found.pr.repo.toLowerCase() === this.repo.toLowerCase()) &&
        (this.query === "" ||
          `${found.pr.repo}#${found.pr.number} ${found.item?.title ?? ""}`
            .toLowerCase()
            .includes(this.query.toLowerCase())),
    );
  }

  private shepherdList(now: number) {
    const watched = this.watchedShown();

    this.picks.stops = watched.map((found) => found.url);

    const tabbable = this.picks.tabbable();
    const live = this.prs.filter((each) => each.state !== "stopped").length;

    const empty =
      this.repo === undefined
        ? {
            heading: "Shepherd has nothing yet",
            body: "Add a pull request from its menu and Shepherd looks after it.",
          }
        : {
            heading: `Shepherd has nothing in ${this.repo}`,
            body: "Pick another repository, or clear the filter to see everything.",
          };

    return html`<gw-card class="frame" flush>
      ${this.bar()}
      <div class="pause">
        ${
          this.shepherdAutomations.length === 0
            ? nothing
            : html`<gw-action-button
                size="small"
                appearance="outlined"
                variant=${this.paused ? "success" : "neutral"}
                icon=${this.paused ? phPlay : phPause}
                data-action="pause"
                title=${
                  this.paused
                    ? "Turn Shepherd's automations on again"
                    : "Turn Shepherd's automations off: nothing is read or fixed until you carry on"
                }
                .action=${() => this.pauseShepherd(!this.paused)}
                >${this.paused ? "Carry on" : "Pause Shepherd"}</gw-action-button
              >`
        }
        <span class="description"
          >Looking after ${live} pull request${live === 1 ? "" : "s"}</span
        >
      </div>
      ${
        this.paused
          ? html`<gw-alert class="banner-row" tone="warning" data-paused
              >Shepherd is paused: nothing is read or fixed until you carry
              on.</gw-alert
            >`
          : nothing
      }
      <div class="scroll">
        ${
          this.shepherdLoad === "loading"
            ? html`<gw-skeleton-lines
                lines="3"
                data-empty
                aria-busy="true"
              ></gw-skeleton-lines>`
            : this.shepherdLoad === "failed"
              ? html`<gw-alert class="banner-row" tone="warning"
                  >Couldn't read Shepherd's pull requests.</gw-alert
                >`
              : watched.length === 0
                ? html`<gw-empty-state
                    class="empty"
                    data-empty
                    data-row="empty"
                    data-heading=${empty.heading}
                    heading=${empty.heading}
                    >${empty.body}</gw-empty-state
                  >`
                : html`<gw-context-menu
                    targets="li.item"
                    @open=${this.openShepherdMenu}
                    @select=${this.chooseFromRow}
                  >
                    <ul>
                      ${repeat(
                        watched,
                        (found) => found.url,
                        (found) => {
                          const held = this.heldOfPr(found.pr);

                          return html`<li
                            class="item watched"
                            data-row=${found.url}
                            data-state=${found.pr.state}
                            aria-current=${this.picks.selected === found.url ? "true" : nothing}
                            @click=${() => this.picks.pick(found.url)}
                          >
                            <button
                              type="button"
                              class="open"
                              data-open=${found.url}
                              tabindex=${found.url === tabbable ? 0 : -1}
                            >
                              ${found.item === undefined ? nothing : this.stateIcon(found.item)}
                              <span class="title"
                                >${found.item?.title ?? `${found.pr.repo}#${found.pr.number}`}</span
                              >
                              ${
                                held === undefined || held === null
                                  ? nothing
                                  : html`<gw-chip
                                      class="fix-chip"
                                      size="xs"
                                      tone="important"
                                      >${held.kind === "review" ? "Fix held" : "Follow-up held"}</gw-chip
                                    >`
                              }
                            </button>
                            <gw-chip
                              class="state-chip"
                              size="xs"
                              tone=${stateTones[found.pr.state]}
                              >${stateWords[found.pr.state]}</gw-chip
                            >
                            <div class="watched-meta">
                              <span
                                >${
                                  found.pr.setting === undefined
                                    ? "Its repository's setting"
                                    : `${settingWords[found.pr.setting]}, its own`
                                }</span
                              >
                              <span title="Where it sits in a stack"
                                >Stack: none read</span
                              >
                              <span
                                >${
                                  found.last === undefined
                                    ? "Nothing noticed yet"
                                    : `${found.last.text} ${since(found.last.at.epochMilliseconds, now)} ago`
                                }</span
                              >
                              ${
                                found.toFix > 0
                                  ? html`<span
                                      >${found.toFix}
                                      thing${found.toFix === 1 ? "" : "s"} to
                                      fix</span
                                    >`
                                  : nothing
                              }
                            </div>
                            <div class="row-actions">${moreButton}</div>
                          </li>`;
                        },
                      )}
                    </ul>
                  </gw-context-menu>`
        }
      </div>
    </gw-card>`;
  }

  private shepherdPanel(url: string, item: PullRequestItem | undefined) {
    const pr = this.prs.find((each) =>
      item === undefined
        ? urlOf(each) === url
        : each.number === item.number &&
          each.repo.toLowerCase() === item.repo.toLowerCase(),
    );

    if (pr === undefined) return nothing;

    const events = this.watchEvents.get(urlOf(pr)) ?? [];
    const stopped = pr.state === "stopped";

    return html`<div class="shepherd-panel" data-shepherd=${pr.state}>
      <div class="bar-actions">
        <gw-chip size="small" tone=${stateTones[pr.state]}
          >${stateWords[pr.state]}</gw-chip
        >
        <gw-menu-button
          size="small"
          appearance="outlined"
          label=${`Setting: ${pr.setting === undefined ? "its repository's" : settingWords[pr.setting]}`}
          heading="How much Shepherd does without asking"
          data-action="shepherd-setting"
          .items=${settingItems(pr)}
          @select=${(event: Event) => {
            const value = chosen(event);

            const picked = settingItems(pr).find(
              (each) => each.value === value,
            );

            if (picked !== undefined) this.setSetting(pr, picked.value);
          }}
        ></gw-menu-button>
        <gw-menu-button
          size="small"
          appearance="outlined"
          label=${`Hours: ${hoursWords[pr.hours ?? "work"]}`}
          heading="When Shepherd reads and fixes it"
          data-action="shepherd-hours"
          .items=${hoursItems(pr)}
          @select=${(event: Event) => {
            const value = chosen(event);

            const picked = hoursItems(pr).find((each) => each.value === value);

            if (picked !== undefined) this.setHours(pr, picked.value);
          }}
        ></gw-menu-button>
        ${
          stopped
            ? html`<span class="description">${pr.stopped ?? "Stopped"}</span>`
            : keyed(
                urlOf(pr),
                html`<gw-action-button
                  size="small"
                  appearance="outlined"
                  variant="danger"
                  icon=${phStop}
                  data-action="shepherd-stop"
                  title="Take it away from Shepherd"
                  .action=${() => this.stopShepherd(pr)}
                  >Stop</gw-action-button
                >`,
              )
        }
      </div>
      ${
        events.length === 0
          ? nothing
          : html`<details>
              <summary>
                What Shepherd noticed and did (${events.length})
              </summary>
              <ul>
                ${events
                  .slice(0, 12)
                  .map(
                    (event) =>
                      html`<li class="description">
                        <strong>${event.kind}</strong> ${event.text}
                        ${since(event.at.epochMilliseconds, Date.now())} ago
                      </li>`,
                  )}
              </ul>
            </details>`
      }
    </div>`;
  }

  // Drawing: the detail

  private status(url: string, about?: string) {
    const lead =
      about === undefined ? nothing : html`<strong>${about}:</strong> `;

    const waiting = this.approving.get(url);

    if (waiting !== undefined) {
      const left = Math.max(
        0,
        Math.ceil((waiting.deadline - Date.now()) / 1000),
      );

      return html`<p class="status" data-approving=${url}>
        <span
          >${lead}${waiting.merging ? "Approving and merging" : "Approving"} in
          ${left} second${left === 1 ? "" : "s"}.</span
        >
        <gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          icon=${phX}
          data-action="undo"
          title="Don't approve it"
          @click=${() => this.undoApprove(url)}
          >Undo</gw-button
        >
      </p>`;
    }

    const outcome = this.outcomes.get(url);

    if (outcome === undefined) return nothing;

    if (outcome.kind === "working")
      return html`<p class="status">
        <gw-spinner size="small" label="Working"></gw-spinner>
        <span>${lead}${outcome.text}</span>
      </p>`;

    return html`<p class="status ${outcome.kind}" data-outcome=${outcome.kind}>
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path
          fill="currentColor"
          d=${outcome.kind === "done" ? phCheckCircle : phWarningCircle}
        ></path>
      </svg>
      <span>${lead}${outcome.text}</span>
      ${this.chatButton(outcome.chat)}
    </p>`;
  }

  private chatButton(coordinator: CoordinatorId | undefined) {
    return coordinator === undefined
      ? nothing
      : html`<gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          icon=${phChatCircle}
          data-action="open-chat"
          @click=${() => this.openChat(coordinator)}
          >Open chat</gw-button
        >`;
  }

  /** What was done on the other items this visit, with Show for the hidden ones. */
  private trailLines(item: PullRequestItem | undefined) {
    return this.trail
      .filter((each) => each.url !== item?.url)
      .map((each) => {
        const unclaimed =
          each.did === undefined ||
          this.outcomes.get(each.url)?.kind === "failed";

        return each.did === "Hid" || each.did === "Hid forever"
          ? html`<p class="status" data-trail=${each.url}>
              <span
                ><strong>Hid “${each.title}”</strong>
                ${each.did === "Hid" ? "until it changes" : "for good"}.</span
              >
              <gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                icon=${phEye}
                title="Put it back in its section"
                @click=${() => {
                  const target = this.itemOf(each.url);

                  if (target !== undefined)
                    this.fromMenu(this.hide(target, "shown"));
                  else this.trail = forget(this.trail, each.url);
                }}
                >Show</gw-button
              >
            </p>`
          : html`<div data-trail=${each.url}>
              ${this.status(
                each.url,
                unclaimed ? `“${each.title}”` : `${each.did} “${each.title}”`,
              )}
              ${
                unclaimed ||
                this.approving.has(each.url) ||
                this.outcomes.has(each.url)
                  ? nothing
                  : html`<p class="status">
                      <span><strong>${each.did}</strong> “${each.title}”.</span>
                    </p>`
              }
            </div>`;
      });
  }

  private stepBar(place: Neighbours | undefined) {
    const button = (
      to: Step | undefined,
      label: string,
      key: string,
      icon: string,
      kind: "previous" | "next",
    ) => {
      const entry = to === undefined ? undefined : this.details.get(to.url);

      return html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        icon=${icon}
        data-step=${kind}
        ?disabled=${to === undefined}
        title=${
          to === undefined
            ? label
            : `${label}: ${to.title} (${key})${kind === "next" && entry?.kind === "ready" ? ", read ahead" : ""}`
        }
        @click=${() => {
          if (to !== undefined) this.picks.pick(to.url);
        }}
        >${label}</gw-button
      >`;
    };

    return html`<div class="step-bar">
      <div class="where">
        ${this.picks.backButton("Back to the list")}
        ${
          place === undefined
            ? nothing
            : html`<span data-place
                >${place.heading} · ${place.at} of ${place.total}</span
              >`
        }
      </div>
      <div class="nav">
        ${button(place?.previous, "Previous", "k", phArrowLeft, "previous")}
        ${button(place?.next, "Next", "j", phArrowRight, "next")}
      </div>
    </div>`;
  }

  private header(item: PullRequestItem, entry: DetailEntry | undefined) {
    const github = item.github;

    const review =
      github?.review === null || github?.review === undefined
        ? undefined
        : reviewWords.get(github.review);

    return this.headView(
      {
        icon: this.stateIcon(item),
        title: item.title,
        number: item.number,
        repo: item.repo,
        author: item.author,
        avatar: github?.avatar ?? null,
        openedAt: github?.createdAt ?? item.activityAt,
        state: undefined,
        review,
      },
      entry,
      html`${
        this.pills(item).length === 0
          ? nothing
          : html`<div class="tags">${this.tagsOf(item, undefined)}</div>`
      }
      ${this.actions(item, entry?.kind === "ready" ? entry.state.detail : undefined)}
      ${this.status(item.url)}`,
    );
  }

  /** The title and facts above a page, and what a kept item's or an outside one's adds under them. */
  private headView(
    shown: {
      readonly icon: unknown;
      readonly title: string;
      readonly number: number | null;
      readonly repo: string;
      readonly author: string | null;
      readonly avatar: string | null;
      readonly openedAt: number;
      /** How it ended, when it has. */
      readonly state: string | undefined;
      readonly review: string | undefined;
    },
    entry: DetailEntry | undefined,
    under: TemplateResult,
  ) {
    const detail = entry?.kind === "ready" ? entry.state.detail : undefined;

    return html`<div class="head">
      <h2>
        ${shown.icon}
        <span
          >${shown.title}
          ${
            shown.number === null
              ? nothing
              : html`<span class="number">#${shown.number}</span>`
          }</span
        >
      </h2>
      <div class="facts">
        ${shown.state === undefined ? nothing : html`<span data-state>${shown.state}</span>`}
        <span title=${shown.repo}
          >${withMark(
            markFor(this.marks.value, shown.repo, shown.repo),
            shown.repo,
          )}</span
        >
        ${
          shown.author === null
            ? nothing
            : html`<span
                >${
                  shown.avatar === null
                    ? nothing
                    : html`<img
                        class="avatar"
                        src=${shown.avatar}
                        alt=""
                        width="20"
                        height="20"
                      />`
                }
                ${shown.author} opened ${since(shown.openedAt, Date.now())}
                ago</span
              >`
        }
        ${
          detail?.head === null || detail?.head === undefined
            ? nothing
            : html`<span
                ><code>${detail.head}</code> into
                <code>${detail.base ?? ""}</code></span
              >`
        }
        ${
          detail?.additions === null ||
          detail?.additions === undefined ||
          detail.deletions === null
            ? nothing
            : html`<span
                ><span class="added">+${detail.additions}</span>
                <span class="removed">−${detail.deletions}</span> in
                ${detail.changedFiles ?? 0}
                file${detail.changedFiles === 1 ? "" : "s"}</span
              >`
        }
        ${shown.review === undefined ? nothing : html`<span>${shown.review}</span>`}
        ${
          entry?.kind === "loading" ||
          (entry?.kind === "ready" && entry.refreshing)
            ? html`<span
                ><gw-spinner size="small" label="Reading"></gw-spinner>
                ${entry.kind === "loading" ? "Reading it from GitHub" : "Refreshing"}</span
              >`
            : nothing
        }
      </div>
      ${under}
    </div>`;
  }

  /** The page of a pull request or issue the sheet doesn't keep: all there is to read, and nothing to act with. */
  private outsidePage(url: string, entry: DetailEntry | undefined) {
    const github = html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      icon=${phGithubLogo}
      data-action="github"
      @click=${() => openOutside(url)}
      >Open in GitHub</gw-button
    >`;

    if (entry === undefined || entry.kind === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
        data-detail-loading
      ></gw-skeleton-lines>`;

    if (entry.kind === "failed")
      return html`<gw-alert tone="warning" data-detail-failed
        >${entry.message}
        <span slot="actions">
          <gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            @click=${() => this.readDetail(url, "", true, true)}
            >Try again</gw-button
          >
          ${github}
        </span></gw-alert
      >`;

    const { header, state, draft } = entry.state.detail;

    return html`${this.headView(
      {
        icon: this.outsideIcon(header.kind, state, draft),
        title: header.title,
        number: header.number,
        repo: header.repo,
        author: header.author,
        avatar: header.avatar,
        openedAt: header.createdAt,
        state: Match.value(state).pipe(
          Match.when("OPEN", () => (draft ? "Draft" : undefined)),
          Match.when("MERGED", () => "Merged"),
          Match.orElse(() => "Closed"),
        ),
        review: undefined,
      },
      entry,
      html`<div data-part="actions">${github}</div>`,
    )}
    ${this.content({ url, title: header.title }, entry.state.detail)}`;
  }

  private outsideIcon(
    kind: DetailHeader["kind"],
    state: string,
    draft: boolean,
  ) {
    const [look, title, icon] =
      kind === "issue"
        ? state === "OPEN"
          ? (["issue", "Open issue", octIssueOpened] as const)
          : (["closed issue", "Closed issue", octIssueClosed] as const)
        : state === "MERGED"
          ? (["merged", "Merged pull request", octMerge] as const)
          : state === "CLOSED"
            ? (["closed", "Closed pull request", octPullRequestClosed] as const)
            : draft
              ? (["draft", "Draft pull request", octPullRequestDraft] as const)
              : (["open", "Open pull request", octPullRequest] as const);

    return html`<span class="state ${look}" title=${title}
      >${octicon(icon)}</span
    >`;
  }

  private secondary(item: PullRequestItem, from: From) {
    return [
      {
        value: "github",
        label: "Open on GitHub",
        description: "Open it on GitHub, in a new tab",
        icon: phGithubLogo,
        press: undefined,
        run: () => this.openInGitHub(item),
      },
      ...(item.notification?.unread === true
        ? [
            {
              value: "read",
              label: "Mark read",
              description: "Clear its GitHub notification",
              icon: phEnvelopeOpen,
              press: undefined,
              // The detail's line says how it went
              run: () => this.readNotification(item, from),
            },
          ]
        : []),
      ...(item.hidden || item.hiddenForever
        ? [
            {
              value: "show",
              label: "Show",
              description: "Put it back in its section",
              icon: phEye,
              press: () => this.hide(item, "shown"),
              run: () => this.fromMenu(this.hide(item, "shown")),
            },
          ]
        : [
            {
              value: "hide",
              label: "Hide",
              description: "Hide it until anything about it changes",
              icon: phEyeSlash,
              press: () => this.hide(item, "until-changed"),
              run: () => this.fromMenu(this.hide(item, "until-changed")),
            },
            {
              value: "hide-forever",
              label: "Hide forever",
              description: "Never show it again, whatever changes",
              icon: phEyeClosed,
              press: () => this.hide(item, "forever"),
              run: () => this.fromMenu(this.hide(item, "forever")),
            },
          ]),
      ...(item.kind === "pull" && item.shepherd === null && item.number !== null
        ? [
            {
              value: "shepherd",
              label: "Add to Shepherd",
              description: "Let Shepherd look after it",
              icon: phGitMerge,
              press: () => this.addToShepherd(item),
              run: () =>
                this.fromMenu(
                  this.addToShepherd(item),
                  `Shepherd is on ${refOf(item)}`,
                ),
            },
          ]
        : []),
    ];
  }

  private actions(
    item: PullRequestItem,
    detail: PullRequestDetailState["detail"] | undefined,
  ) {
    const pull = item.kind === "pull";
    const approving = this.approving.has(item.url);
    const ways = waysFor(detail ?? null);
    const [way] = ways;
    const reviewable = pull && !item.yours;
    const blocked = mergeBlock(item, detail ?? null);
    const mergeMenu = ways.length > 1 && blocked === null;
    // The buttons of a wide detail, and the menu a narrow one has instead
    const secondary = this.secondary(item, "button");
    const menu = this.secondary(item, "menu");

    return html`<div class="bar-actions">
      ${
        reviewable
          ? html`<gw-button
                size="small"
                variant="success"
                icon=${phCheck}
                data-action="approve"
                ?disabled=${approving}
                title="Approve it as you, on GitHub, with a comment if you like. You get 5 seconds to undo"
                @click=${(event: Event) =>
                  this.askApproval(event, item, undefined)}
                >Approve</gw-button
              >
              ${
                way === undefined
                  ? nothing
                  : html`<gw-button
                      size="small"
                      appearance="outlined"
                      variant="success"
                      icon=${phGitMerge}
                      data-action="approve-merge"
                      ?disabled=${approving || blocked !== null}
                      title=${blocked ?? `Approve it as you, then ${way.label.toLowerCase()} if GitHub lets it now. It never turns on auto-merge. You get 5 seconds to undo`}
                      @click=${(event: Event) =>
                        this.askApproval(event, item, way.value)}
                      >Approve and merge</gw-button
                    >`
              }
              <gw-button
                size="small"
                appearance="outlined"
                variant="warning"
                icon=${phNotePencil}
                data-action="request-changes"
                title="Ask for changes as you, on GitHub, saying what to change"
                @click=${(event: Event) =>
                  this.askText(
                    event,
                    "Request changes",
                    "What to change",
                    false,
                    this.unposted.get(`request-changes ${item.url}`) ?? "",
                    (body) => {
                      this.act(
                        item,
                        "Asking for changes…",
                        (server) =>
                          reviewItem(server, {
                            url: item.url,
                            event: "request-changes",
                            body,
                          }),
                        "button",
                        "Asked for changes on",
                        { at: `request-changes ${item.url}`, words: body },
                      );
                    },
                  )}
                >Request changes</gw-button
              >`
          : nothing
      }
      ${
        pull && way !== undefined
          ? html`<gw-context-menu
              label="Merge, as you"
              .items=${ways.map((each) => ({
                value: each.value,
                label: each.label,
                description: each.description,
              }))}
              ?disabled=${!mergeMenu}
              @select=${(event: Event) => {
                const picked = ways.find(
                  (each) => each.value === chosen(event),
                );

                // The menu has no box of its own, so the button anchors the question
                const button =
                  event.currentTarget instanceof Element
                    ? event.currentTarget.firstElementChild
                    : null;

                if (picked !== undefined) this.askMerge(button, item, picked);
              }}
            >
              <gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phGitMerge}
                data-action="merge"
                ?disabled=${blocked !== null}
                title=${blocked ?? `${way.label} as you: ${way.description}${mergeMenu ? ". Right-click or hold for other ways to merge" : ""}`}
                aria-haspopup=${mergeMenu ? "menu" : nothing}
                aria-keyshortcuts=${mergeMenu ? "Shift+F10 ContextMenu" : nothing}
                @click=${(event: Event) =>
                  this.askMerge(event.currentTarget, item, way)}
                >${way.label}</gw-button
              >
            </gw-context-menu>`
          : nothing
      }
      ${
        item.kind === "notification"
          ? nothing
          : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phChatCircle}
                data-action="comment"
                title="Comment on it as you, on GitHub"
                @click=${(event: Event) =>
                  this.askText(
                    event,
                    "Comment",
                    "Your comment",
                    false,
                    this.unposted.get(`comment ${item.url}`) ?? "",
                    (body) => {
                      this.act(
                        item,
                        "Commenting…",
                        (server) => commentOn(server, { url: item.url, body }),
                        "button",
                        "Commented on",
                        { at: `comment ${item.url}`, words: body },
                      );
                    },
                  )}
                >Comment</gw-button
              >
              <gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phRobot}
                data-action="coordinator"
                title="Hand it to a coordinator, with where it stands"
                @click=${(event: Event) =>
                  this.askCoordinator(event.currentTarget, item, "button")}
                >Ask coordinator</gw-button
              >`
      }
      ${repeat(
        secondary,
        (action) => `${item.url} ${action.value}`,
        (action) => {
          const { press } = action;

          return press === undefined
            ? html`<gw-button
                class="secondary"
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${action.icon}
                data-action=${action.value}
                title=${action.description}
                @click=${() => action.run()}
                >${action.label}</gw-button
              >`
            : html`<gw-action-button
                class="secondary"
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${action.icon}
                data-action=${action.value}
                title=${action.description}
                .action=${() => this.fromButton(item, press())}
                >${action.label}</gw-action-button
              >`;
        },
      )}
      <gw-menu-button
        class="more"
        size="small"
        appearance="outlined"
        labels="hide"
        icon=${phDotsThreeVertical}
        label="More actions"
        title="Open on GitHub, mark read, hide or hand to Shepherd"
        .items=${menu.map((action) => ({
          value: action.value,
          label: action.label,
          description: action.description,
          icon: action.icon,
        }))}
        @select=${(event: Event) =>
          menu.find((action) => action.value === chosen(event))?.run()}
      ></gw-menu-button>
    </div>`;
  }

  private heldBanner(held: Held | undefined) {
    if (held === undefined) return nothing;

    return html`<gw-alert tone="info" data-held=${held.id} class="banner">
      <strong>${held.title}</strong>
      <span class="description"
        >${held.summary} Held
        ${since(held.createdAt.epochMilliseconds, Date.now())} ago.</span
      >
      <span class="buttons">
        <gw-button
          size="small"
          variant="accent"
          icon=${phArrowSquareOut}
          data-action="review-fix"
          @click=${() => this.reviewFix(held)}
          >${held.kind === "review" ? "Review fix" : "Open in Decisions"}</gw-button
        >
        ${
          held.kind === "review"
            ? html`<gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                data-action="in-decisions"
                @click=${() => this.inDecisions(held)}
                >In Decisions</gw-button
              >`
            : nothing
        }
      </span>
    </gw-alert>`;
  }

  private who(said: {
    readonly author: string | null;
    readonly avatar: string | null;
    readonly at: number;
    readonly review?: string | undefined;
  }) {
    return html`<div class="who">
      ${
        said.avatar === null
          ? nothing
          : html`<img
              class="avatar"
              src=${said.avatar}
              alt=""
              width="20"
              height="20"
              loading="lazy"
            />`
      }
      <strong>${said.author ?? "Someone"}</strong>
      ${said.review === undefined ? nothing : html`<span>${said.review}</span>`}
      <span title=${new Date(said.at).toLocaleString()}
        >${since(said.at, Date.now())} ago</span
      >
    </div>`;
  }

  private markdown(text: string) {
    return html`<gw-markdown .content=${text}></gw-markdown>`;
  }

  private checks(detail: PullRequestDetailState["detail"]) {
    if (detail.checks.length === 0) return nothing;

    const tones = {
      passed: "pass",
      failed: "fail",
      pending: "pending",
      skipped: "pending",
    } as const;

    const failed = detail.checks.filter((check) => check.state === "failed");
    const rest = detail.checks.filter((check) => check.state !== "failed");

    const line = (check: (typeof detail.checks)[number]) => {
      const tone = tones[check.state];

      return html`<span class="check ${tone}"
        >${octicon(checksIcons[tone])}
        ${
          check.url === null || linkOf(check.url) === undefined
            ? check.name
            : html`<a
                href=${linkOf(check.url) ?? ""}
                target="_blank"
                rel="noopener noreferrer"
                >${check.name}</a
              >`
        }
        ${check.state === "skipped" ? html`<span class="description">skipped</span>` : nothing}</span
      >`;
    };

    return html`<gw-section
      heading="Checks"
      count=${detail.checks.length}
      storage-key="upkeep.pull-requests.checks"
      data-part="checks"
    >
      <ul>
        ${failed.map(
          (check) =>
            html`<li>
              ${line(check)}
              ${check.log === null ? nothing : html`<pre>${check.log}</pre>`}
            </li>`,
        )}
        ${
          rest.length === 0
            ? nothing
            : html`<li>
                <details ?open=${failed.length === 0 && rest.length <= 8}>
                  <summary>
                    ${rest.filter((check) => check.state === "passed").length}
                    passed${
                      rest.some((check) => check.state === "pending")
                        ? `, ${rest.filter((check) => check.state === "pending").length} still running`
                        : ""
                    }
                  </summary>
                  <ul>
                    ${rest.map((check) => html`<li>${line(check)}</li>`)}
                  </ul>
                </details>
              </li>`
        }
      </ul>
    </gw-section>`;
  }

  private threads(detail: PullRequestDetailState["detail"]) {
    if (detail.threads.length === 0) return nothing;

    return html`<gw-section
      heading="Open review threads"
      count=${detail.threads.length}
      storage-key="upkeep.pull-requests.threads"
      data-part="threads"
    >
      <div class="details">
        ${detail.threads.map(
          (thread) =>
            html`<gw-card>
              <div class="details">
                <div class="file">
                  <span
                    >${thread.path}${thread.line === null ? "" : `:${thread.line}`}${
                      thread.outdated ? " (outdated)" : ""
                    }</span
                  >
                </div>
                ${thread.hunk === null ? nothing : html`<pre>${thread.hunk}</pre>`}
                ${thread.comments.map(
                  (comment) =>
                    html`<div class="said">
                      ${this.who(comment)} ${this.markdown(comment.body)}
                    </div>`,
                )}
              </div>
            </gw-card>`,
        )}
      </div>
    </gw-section>`;
  }

  private conversation(detail: PullRequestDetailState["detail"]) {
    const reviewStates = new Map([
      ["APPROVED", "approved"],
      ["CHANGES_REQUESTED", "asked for changes"],
      ["COMMENTED", "reviewed"],
      ["DISMISSED", "had a review dismissed"],
    ]);

    const said = [
      ...detail.comments.map((comment) => ({ ...comment, review: undefined })),
      ...detail.reviews.flatMap((review) =>
        review.body === "" && review.state === "COMMENTED"
          ? []
          : [{ ...review, review: reviewStates.get(review.state) ?? "" }],
      ),
    ].toSorted((a, b) => a.at - b.at);

    if (said.length === 0) return nothing;

    return html`<gw-section
      heading="Conversation"
      count=${said.length}
      storage-key="upkeep.pull-requests.conversation"
      data-part="conversation"
    >
      <gw-card>
        <div class="details">
          ${said.map(
            (each) =>
              html`<div class="said">
                ${this.who(each)}
                ${
                  each.body === ""
                    ? nothing
                    : each.bot
                      ? html`<details>
                          <summary>What it said</summary>
                          ${this.markdown(each.body)}
                        </details>`
                      : this.markdown(each.body)
                }
              </div>`,
          )}
        </div>
      </gw-card>
    </gw-section>`;
  }

  private files(
    page: { readonly url: string; readonly title: string },
    detail: PullRequestDetailState["detail"],
  ) {
    if (detail.files.length === 0) return nothing;

    return html`<gw-section
      heading="Files changed"
      count=${detail.changedFiles ?? detail.files.length}
      storage-key="upkeep.pull-requests.files"
      data-part="files"
    >
      ${
        detail.diff === null
          ? html`<p class="description">
                GitHub didn't give the diff, which it won't for a very large
                change, so each file links to it there.
              </p>
              <ul>
                ${detail.files.map(
                  (file) =>
                    html`<li class="file">
                      <a
                        data-outside
                        href=${linkOf(`${page.url}/files`) ?? ""}
                        target="_blank"
                        rel="noopener noreferrer"
                        >${file.path}</a
                      >
                      <span class="added">+${file.additions}</span>
                      <span class="removed">−${file.deletions}</span>
                    </li>`,
                )}
              </ul>`
          : html`<upkeep-diff
              .patch=${detail.diff}
              .semantic=${detail.semantic}
              .name=${page.title}
              controls
              copy
            ></upkeep-diff>`
      }
    </gw-section>`;
  }

  private notificationBody(item: PullRequestItem) {
    const note = item.notification;

    return html`<div data-detail-notification>
      <p class="description">
        ${
          note === null
            ? "GitHub notified you of this."
            : `GitHub sent this as ${note.reason.replaceAll("_", " ")}${note.unread ? " and it's unread" : ""}, ${since(note.updatedAt, Date.now())} ago.`
        }
      </p>
      <p class="description">
        <a
          data-outside
          href=${linkOf(item.url) ?? ""}
          target="_blank"
          rel="noopener noreferrer"
          >Open on GitHub</a
        >
      </p>
    </div>`;
  }

  private body(item: PullRequestItem, entry: DetailEntry | undefined) {
    if (item.kind === "notification") return this.notificationBody(item);

    if (entry === undefined || entry.kind === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
        data-detail-loading
      ></gw-skeleton-lines>`;

    if (entry.kind === "failed")
      return html`<gw-alert tone="warning" data-detail-failed
        >${entry.message}
        <gw-button
          slot="actions"
          size="small"
          appearance="outlined"
          variant="neutral"
          @click=${() => this.ensureDetail(item, true, true)}
          >Try again</gw-button
        ></gw-alert
      >`;

    return this.content(item, entry.state.detail);
  }

  private content(
    page: { readonly url: string; readonly title: string },
    detail: PullRequestDetailState["detail"],
  ) {
    const kept = keptFor(this.items, page.url);

    return html`${
      detail.body === ""
        ? html`<p class="description">No description.</p>`
        : html`<gw-card data-part="body"
            >${this.markdown(detail.body)}</gw-card
          >`
    }
    ${
      detail.closes.length === 0 || kept?.links !== undefined
        ? nothing
        : html`<p class="description">
            Closes
            ${detail.closes.map(
              (issue, index) =>
                html`${index === 0 ? "" : ", "}${itemLink(issue.url, issue.title, this.followItem)}`,
            )}
          </p>`
    }
    ${this.checks(detail)} ${this.threads(detail)} ${this.conversation(detail)}
    ${this.files(page, detail)}`;
  }

  /** The state of a linked pull request or issue, as GitHub draws it. */
  private linkIcon(link: LinkedItem) {
    const pull = link.url.includes("/pull/");

    const [tone, paths] =
      link.state === "MERGED"
        ? ["merged", octMerge]
        : link.state === "CLOSED"
          ? pull
            ? ["closed", octPullRequestClosed]
            : ["closed issue", octIssueClosed]
          : pull
            ? ["open", octPullRequest]
            : ["issue", octIssueOpened];

    const words = `${link.state.toLowerCase()} ${pull ? "pull request" : "issue"}`;

    return html`<span
      class="state ${tone}"
      role="img"
      aria-label=${words}
      title=${words}
      >${octicon(paths)}</span
    >`;
  }

  /** A row's third line: what it closes, or what fixes it. */
  private linkLines(item: PullRequestItem) {
    if (item.links === undefined) return nothing;

    return html`<div class="links">
      ${item.links.map(
        (link) =>
          html`<div class="linked">
            <span aria-hidden="true">↳</span>${this.linkIcon(link)}
            <span class="linked-text" title=${link.title}
              ><span class="linked-ref"
                >${linkWords(item)} ${link.repo}#${link.number}</span
              >
              ${link.title}</span
            >
          </div>`,
      )}
    </div>`;
  }

  /** The same, on the item's own page, each one a way to it. */
  private linkCard(item: PullRequestItem | undefined) {
    if (item?.links === undefined) return nothing;

    return html`<gw-card data-part="links">
      ${item.links.map(
        (link) =>
          html`<div class="link-card">
            ${this.linkIcon(link)}
            <div>
              <div class="link-ref">
                ${linkWords(item)}
                ${withMark(
                  markFor(this.marks.value, link.repo, link.repo),
                  `${link.repo}#${link.number}`,
                )}
              </div>
              <div>${itemLink(link.url, link.title, this.followItem)}</div>
            </div>
          </div>`,
      )}
    </gw-card>`;
  }

  private detailView() {
    const url = this.picks.selected;

    if (url === undefined)
      return html`<gw-empty-state
        class="empty"
        heading="Pick an issue or pull request"
        data-empty="detail"
        >Its checks, conversation and changes show here.</gw-empty-state
      >`;

    const item = this.selectedItem();
    const place = this.placeOf();

    if (item === undefined) {
      if (this.load !== "ready" && this.load !== "refused")
        return html`<gw-skeleton-lines
          lines="4"
          aria-busy="true"
        ></gw-skeleton-lines>`;

      // A pull request or issue the sheet doesn't keep, or one that has just left it
      if (itemUrlOf(url) === url) {
        const outside = this.details.get(url);

        return html`<div
          class="details"
          data-detail=${url}
          data-detail-outside
          data-row=${`detail:${url}`}
        >
          ${this.stepBar(place)} ${this.trailLines(undefined)}
          ${this.status(url)} ${this.heldBanner(this.heldFor(url, undefined))}
          ${this.view === "shepherd" || this.prs.length > 0 ? this.shepherdPanel(url, undefined) : nothing}
          ${this.outsidePage(url, outside)}
        </div>`;
      }

      return html`<div class="details">
        ${this.stepBar(place)} ${this.trailLines(undefined)} ${this.status(url)}
        ${this.heldBanner(this.heldFor(url, undefined))}
        <gw-empty-state
          class="empty"
          heading="That one isn't on the sheet"
          data-empty="missing"
          >It closed, was merged, or no longer involves you.
          <a
            data-outside
            href=${linkOf(url) ?? ""}
            target="_blank"
            rel="noopener noreferrer"
            >Open it on GitHub</a
          ></gw-empty-state
        >
        ${this.view === "shepherd" || this.prs.length > 0 ? this.shepherdPanel(url, undefined) : nothing}
      </div>`;
    }

    const entry = this.details.get(item.url);

    return html`<div
      class="details"
      data-detail=${item.url}
      data-row=${`detail:${item.url}`}
    >
      ${this.stepBar(place)} ${this.trailLines(item)}
      ${this.header(item, entry)}
      ${this.heldBanner(this.heldFor(item.url, item))}
      ${this.shepherdPanel(item.url, item)} ${this.linkCard(item)}
      ${this.body(item, entry)}
    </div>`;
  }

  private popovers() {
    const approval = this.approvalFor;

    return html`<gw-popover
        ${ref((element) => {
          this.approvalPrompt =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.approvalAnswered()}
      >
        <div class="templates">
          ${approvalTemplates.map(
            (template) =>
              html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                title=${
                  template.text === ""
                    ? "Approve with nothing said"
                    : approval === undefined
                      ? template.text
                      : fillTemplate(template.text, approval.item.author)
                }
                @click=${() => {
                  if (
                    this.approvalInput === undefined ||
                    approval === undefined
                  )
                    return;

                  this.approvalInput.value = fillTemplate(
                    template.text,
                    approval.item.author,
                  );
                  this.approvalInput.focus();
                }}
                >${template.label}</gw-button
              >`,
          )}
        </div>
        <gw-input
          multiline
          rows="3"
          label="What it says, if anything"
          ${ref((element) => {
            this.approvalInput =
              element instanceof GwInput ? element : undefined;
          })}
        ></gw-input>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="success"
          value="approve"
          icon=${approval?.method === undefined ? phCheck : phGitMerge}
          >${approval?.method === undefined ? "Approve" : "Approve and merge"}</gw-button
        >
      </gw-popover>
      <gw-popover
        ${ref((element) => {
          this.textPrompt = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.textAnswered()}
      >
        <gw-input
          multiline
          rows="4"
          ${ref((element) => {
            this.textInput = element instanceof GwInput ? element : undefined;
          })}
        ></gw-input>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button slot="actions" size="small" value="save" icon=${phCheck}
          >Send</gw-button
        >
      </gw-popover>
      <gw-popover
        confirm
        ${ref((element) => {
          this.mergePrompt = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.mergeAnswered()}
      >
        <p>${this.mergeFor?.way.description ?? ""}</p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="success"
          value="merge"
          icon=${phGitMerge}
          >Merge</gw-button
        >
      </gw-popover>
      <gw-popover
        ${ref((element) => {
          this.askPrompt = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.askAnswered()}
      >
        <div class="fields">
          <gw-select
            label="Coordinator"
            .options=${(this.asking?.choices?.coordinators ?? []).map(
              (each) => ({
                value: each.id,
                label: each.name,
                mark: markFor(this.marks.value, each.id, each.name),
                ...(each.id === this.asking?.choices?.suggested && {
                  description: "Suggested",
                }),
              }),
            )}
            ${ref((element) => {
              this.askWhom = element instanceof GwSelect ? element : undefined;
            })}
          ></gw-select>
          <gw-input
            multiline
            rows="3"
            label="What to ask, or leave empty for where it stands"
            placeholder=${defaultAsk}
            ${ref((element) => {
              this.askInput = element instanceof GwInput ? element : undefined;
            })}
          ></gw-input>
        </div>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          value="send"
          icon=${phRobot}
          ?disabled=${this.asking?.choices === undefined}
          >Send</gw-button
        >
      </gw-popover>`;
  }

  protected override willUpdate(changed: PropertyValues) {
    const over = this.chatOver();

    if (over !== this.readFor) {
      this.readFor = over;

      if (over !== undefined) this.readCoordinators();
    }

    this.followTarget();

    if (this.load === "ready" || this.load === "refused") this.settleAddress();

    // A sheet opened to a pull request that isn't in the scope shown still finds it: widen to all
    const url = this.picks.selected;

    if (
      url !== undefined &&
      this.scopeChoice === undefined &&
      this.load === "ready" &&
      !changed.has("view")
    ) {
      const found = this.itemOf(url);

      if (
        found !== undefined &&
        !found.hiddenForever &&
        (aside(found, this.scope) ||
          (this.scope === "work"
            ? !(found.work || found.crossover)
            : found.work && this.scope === "personal"))
      )
        this.scopeChoice = "all";
    }
  }

  override render() {
    const now = Date.now();

    const list = this.listView(now);
    const detail = this.detailView();

    return html`${this.picks.render(list, detail)} ${this.popovers()}`;
  }

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["view"] = this.view;
    this.dataset["scope"] = this.scope;
    this.dataset["count"] = String(this.items.length);
    this.dataset["query"] = this.query;
    this.dataset["repo"] = this.repo ?? "";
    this.dataset["kinds"] = this.kinds.join(" ");
    this.dataset["shepherdLoad"] = this.shepherdLoad;
    this.dataset["approving"] = [...this.approving.keys()].join(" ");

    const header = this.headerSlot.value;

    // It updates once more after the sheet has gone to another area
    if (header !== undefined && this.isConnected)
      render(this.headerView(), header, { host: this });

    const item = this.selectedItem();
    const outside = this.outsideSelected();

    if (outside !== undefined)
      this.readDetail(outside, "", false, true, outside !== this.lastOutside);

    this.lastOutside = outside;

    if (item !== undefined) {
      this.ensureDetail(item, false, true);

      // Read ahead, so stepping on shows the next at once
      const next = this.placeOf()?.next;

      const ahead =
        next === undefined
          ? undefined
          : this.items.find((each) => each.url === next.url);

      if (
        next !== undefined &&
        ahead !== undefined &&
        this.lastAutoRead !== `${item.url}>${next.url}`
      ) {
        this.lastAutoRead = `${item.url}>${next.url}`;
        this.ensureDetail(ahead, false, false);
      }
    }

    if (
      this.view === "shepherd" &&
      this.shepherdLoad === "idle" &&
      this.remote.value !== undefined
    )
      this.loadShepherd();
  }
}

if (customElements.get("upkeep-pull-requests") === undefined)
  customElements.define("upkeep-pull-requests", UpkeepPullRequests);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-pull-requests": UpkeepPullRequests;
  }
}
