/**
 * The left column, `<upkeep-sessions>`: the seven active coordinators, General
 * first, on Groundwork's nav list, each with its own session's state and
 * how long it has run, its unread messages as a count, and its agents nested
 * under it, and the agents they started nested under those, so OpenCode's
 * own child sessions show under the agent that started them, folding like
 * any row. An agent waiting on a permission says so on its row. Sessions
 * nothing owned show under General, marked. No descriptions: those are in the
 * chat header's About. Picking a coordinator sets the page's selection, which
 * the chat shows; picking an agent opens a popover with its state, what it's
 * doing, role, machine and model, and its Open transcript sets the selection.
 *
 * The first paint loads the coordinators, the open work, the running
 * sessions and each coordinator's unread messages once; after that each
 * stream change touches one row (`live.changes`, `coordinators.changes`,
 * `work.changes`), and a stream the server ends is followed again by loading
 * the snapshot, never on a timer. Changes that arrive while the snapshot
 * loads are applied over it, in the order they came. The permissions asked
 * come from the page's one held feed.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-nav-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import {
  defaultSheetBelow,
  defaultSheetBelowHeight,
} from "@timmo001/groundwork-ui";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { ContextConsumer } from "@lit/context";
import type { CoordinatorChange } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, type MessageId, type SessionId } from "@upkeep/api/ids";
import type { LiveChange } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { unauthorized } from "@upkeep/api/remote";
import type { Repository } from "@upkeep/api/repositories";
import type { Session, SessionState } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { State as WorkState, Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import {
  type Cause,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Stream,
} from "effect";
import { css, html, LitElement, nothing, unsafeCSS } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { Clock, memoised } from "../live/support.ts";
import { heldContext, type OpenHeld } from "../shell/held.ts";
import {
  remoteContext,
  Running,
  selectedContext,
  serverContext,
} from "../shell/contexts.ts";
import { type Remote, storedToken, tokenKey } from "../shell/remote.ts";
import { repositoryOf } from "./names.ts";
import { coordinatorKey, navOf, parseKey, sessionKey } from "./nav.ts";
import { peekFacts } from "./peek.ts";
import { fetchRepositories, refreshEvery, sameList } from "./repositories.ts";
import { capitalised } from "./title.ts";
import {
  applyLive,
  applySession,
  buildTree,
  emptyTree,
  type Row,
  type Tree,
  withCoordinators,
  withWork,
} from "./tree.ts";
import { reconnecting } from "./watch.ts";

type Connection =
  "loading" | "connected" | "reconnecting" | "refused" | "unpaired";

/** Where the popover is not a bottom sheet: Groundwork's sheet rule, turned round. */
const beside = unsafeCSS(
  `(width >= ${defaultSheetBelow}px) and (height >= ${defaultSheetBelowHeight}px)`,
);

type Unread = ReadonlyMap<CoordinatorId, ReadonlySet<MessageId>>;

/** The agent whose facts the popover shows, and its record once that has arrived. */
interface Peek {
  readonly row: Row;
  readonly session: Session | undefined;
}

const liveStates: ReadonlyArray<SessionState> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

const openWork: ReadonlyArray<WorkState> = [
  "backlog",
  "todo",
  "in-progress",
  "review",
];

/** A coordinator's unread messages; one the server no longer finds has none. */
const unreadOf = (
  coordinators: Coordinators.Interface,
  coordinator: CoordinatorId,
): Effect.Effect<readonly [CoordinatorId, ReadonlySet<MessageId>]> =>
  coordinators.messages({ coordinator, unreadOnly: true }).pipe(
    Effect.map((messages): readonly [CoordinatorId, ReadonlySet<MessageId>] => [
      coordinator,
      new Set(messages.map((message) => message.id)),
    ]),
    Effect.orElseSucceed(
      (): readonly [CoordinatorId, ReadonlySet<MessageId>] => [
        coordinator,
        new Set(),
      ],
    ),
  );

const noteFor = (connection: Connection) =>
  Match.value(connection).pipe(
    Match.when("unpaired", () => "This page isn't paired with a server."),
    Match.when("refused", () => "The server refused this page. Pair it again."),
    Match.when("reconnecting", () => "Reconnecting to the server."),
    Match.orElse(() => undefined),
  );

export class Sessions extends LitElement {
  static override readonly properties = {
    tree: { state: true },
    unread: { state: true },
    connection: { state: true },
    held: { state: true },
    repositories: { state: true },
    peek: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: block;
      box-sizing: border-box;
      min-height: 100%;
      padding: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    /* The chips carry the state and the time: give them room to read. A name
       comes first: it wraps to three lines, the first of them the repository's
       name when the row has one (a line break in the label), so the topic
       keeps a line however long that is, and a chip that has no room beside
       it drops under it rather than cutting the name */
    gw-nav-list {
      --gw-nav-list-chip-scale: 0.7;
    }

    gw-nav-list::part(link) {
      flex-wrap: wrap;
      row-gap: 0;
      padding-block: var(--gw-space-1, 0.25rem);
    }

    gw-nav-list::part(label) {
      flex: 1 1 6rem;
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      white-space: pre-line;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }

    .note {
      display: block;
      margin: 0 0 var(--gw-space-2, 0.5rem);
    }

    /* The popover keeps one readable width, its heading and the longest line
       of what the agent is doing wrapping inside it. On a desktop it opens
       beside the column, from its row's top edge and inside the window, never
       over the app bar or the rows under it; a phone keeps Groundwork's
       bottom sheet */
    gw-popover[data-peek] {
      --gw-popover-width: 24rem;
      --gw-popover-position-area: inline-end span-block-end;
    }

    @media ${beside} {
      gw-popover[data-peek]::part(surface) {
        margin-inline-start: var(--gw-space-6, 1.5rem);
      }
    }

    .peek {
      max-height: 60dvh;
      overflow: auto;
      font-size: var(--gw-font-size-s, 0.875rem);
    }
  `;

  declare private tree: Tree;
  declare private unread: Unread;
  declare private connection: Connection;
  declare private held: OpenHeld;
  declare private repositories: ReadonlyArray<Repository>;
  declare private peek: Peek | undefined;

  private readonly panel = createRef<GwPopover>();
  private readonly list = createRef<HTMLElement>();
  private loaded = false;
  /** The running count the page was last told, so it hears of a change only. */
  private told = -1;
  private remote: Remote | undefined;
  private watching: Fiber.Fiber<void> | undefined;
  private refreshing: ReturnType<typeof setInterval> | undefined;
  /** The coordinator whose chat is open, and whether its unread messages have been read for this opening. */
  private opened: CoordinatorId | undefined;
  private read: CoordinatorId | undefined;

  private readonly selectedConsumer = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: (selected) => this.open(selected.coordinator),
  });

  private readonly serverConsumer = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  constructor() {
    super();
    this.tree = emptyTree;
    this.unread = new Map();
    this.connection = "unpaired";
    this.held = { items: [], connection: "unpaired" };
    this.repositories = [];
    this.peek = undefined;
    new Clock(this);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (held) => {
        this.held = held;
      },
    });

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });
  }

  override connectedCallback() {
    super.connectedCallback();
    this.refreshing = setInterval(() => void this.refresh(), refreshEvery);
  }

  /** The shell moves the column between its dock and its drawer; the feed and the timer go on. */
  connectedMoveCallback() {}

  override disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this.refreshing);
    this.refreshing = undefined;
    this.stop();
  }

  /**
   * The repositories the rows are named after, asked of the server when the
   * page connects and every quarter of an hour, so a rename in dotfiles shows
   * without a reload. The last answer stays when the server can't be asked.
   */
  private async refresh() {
    const server = this.serverConsumer.value;
    const token = storedToken(localStorage.getItem(tokenKey));

    if (server === undefined || token === undefined) return;

    const listed = await fetchRepositories(server, token);

    if (listed !== undefined && !sameList(listed, this.repositories))
      this.repositories = listed;
  }

  private stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  /** His opening a coordinator's chat reads that coordinator's unread messages, once. */
  private open(coordinator: CoordinatorId) {
    if (coordinator === this.opened) return;

    this.opened = coordinator;
    this.read = undefined;
    this.markRead();
  }

  private markRead() {
    const { opened, remote } = this;

    if (!this.loaded || opened === undefined || remote === undefined) return;

    if (this.read === opened) return;

    this.read = opened;

    const ids = [...(this.unread.get(opened) ?? [])];

    if (ids.length === 0) return;

    void remote.runFork(
      Effect.gen(function* () {
        const coordinators = yield* Coordinators.Service;

        yield* Effect.forEach(
          ids,
          (message) => coordinators.markRead({ message }).pipe(Effect.ignore),
          { concurrency: 4, discard: true },
        );
      }),
    );
  }

  private readonly setUnread = (
    coordinator: CoordinatorId,
    message: MessageId,
    unread: boolean,
  ) => {
    const known = this.unread.get(coordinator) ?? new Set<MessageId>();

    if (known.has(message) === unread) return;

    const next = new Set(known);

    if (unread) next.add(message);
    else next.delete(message);

    this.unread = new Map(this.unread).set(coordinator, next);
  };

  private readonly onCoordinator = (change: CoordinatorChange) => {
    if (Predicate.isTagged(change, "Message")) {
      this.setUnread(
        change.message.to,
        change.message.id,
        !change.message.read,
      );

      return;
    }

    const { coordinator } = change;
    const known = this.tree.coordinators;

    this.tree = withCoordinators(
      this.tree,
      known.some((each) => each.id === coordinator.id)
        ? known.map((each) => (each.id === coordinator.id ? coordinator : each))
        : [...known, coordinator],
    );
  };

  private readonly onWork = (item: Work) => {
    this.tree = withWork(this.tree, [
      ...this.tree.work.filter((each) => each.id !== item.id),
      item,
    ]);
  };

  /** Applies a live change; the id of a session the tree didn't know, which the server's own record completes. */
  private readonly onLive = (change: LiveChange): SessionId | undefined => {
    const row =
      Predicate.isTagged(change, "Upsert") &&
      Predicate.isTagged(change.item, "Session")
        ? this.tree.rows.get(change.item.session)
        : undefined;

    const unknown =
      Predicate.isTagged(change, "Upsert") &&
      Predicate.isTagged(change.item, "Session") &&
      change.item.state !== "ended" &&
      (row === undefined || row.unowned)
        ? change.item.session
        : undefined;

    this.tree = applyLive(this.tree, change);

    return unknown;
  };

  private watch(remote: Remote | undefined) {
    this.stop();
    this.remote = remote;

    if (remote === undefined) {
      this.connection = "unpaired";

      return;
    }

    this.connection = this.loaded ? "reconnecting" : "loading";
    void this.refresh();

    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "reconnecting";
    };

    const complete = (id: SessionId) =>
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        const found = yield* Effect.option(sessions.get({ session: id }));

        if (Option.isSome(found))
          install((tree) => applySession(tree, found.value));
      });

    const install = (change: (tree: Tree) => Tree) => {
      this.tree = change(this.tree);
    };

    const loaded = (tree: Tree, unread: Unread) => {
      this.tree = tree;
      this.unread = unread;
      this.loaded = true;
      this.connection = "connected";
    };

    type Arrived =
      | { readonly kind: "live"; readonly change: LiveChange }
      | { readonly kind: "coordinator"; readonly change: CoordinatorChange }
      | { readonly kind: "work"; readonly item: Work };

    /** Applies a change; the id of a session it showed that the tree didn't know. */
    const arrive = (arrived: Arrived): SessionId | undefined => {
      if (arrived.kind === "coordinator") {
        this.onCoordinator(arrived.change);

        return undefined;
      }

      if (arrived.kind === "work") {
        this.onWork(arrived.item);

        return undefined;
      }

      return this.onLive(arrived.change);
    };

    const read = () => this.markRead();

    const follow = Effect.gen(function* () {
      const coordinators = yield* Coordinators.Service;
      const work = yield* WorkService.Service;
      const sessions = yield* SessionsService.Service;
      const live = yield* Live.Service;

      // Changes that land before the snapshot does are applied over it
      const early: Array<Arrived> = [];
      let listed = false;

      const deliver = (arrived: Arrived) =>
        Effect.suspend(() => {
          if (!listed) {
            early.push(arrived);

            return Effect.void;
          }

          const unknown = arrive(arrived);

          return unknown === undefined ? Effect.void : complete(unknown);
        });

      const following = yield* Effect.forEach(
        [
          live
            .changes({})
            .pipe(
              Stream.runForEach((change) => deliver({ kind: "live", change })),
            ),
          coordinators
            .changes()
            .pipe(
              Stream.runForEach((change) =>
                deliver({ kind: "coordinator", change }),
              ),
            ),
          work
            .changes()
            .pipe(Stream.runForEach((item) => deliver({ kind: "work", item }))),
        ],
        (stream) => Effect.forkScoped(stream, { startImmediately: true }),
      );

      const [list, open, running] = yield* Effect.all(
        [
          coordinators.list(),
          work.list({ states: openWork }),
          sessions.list({ states: liveStates }),
        ],
        { concurrency: "unbounded" },
      );

      const unread = yield* Effect.forEach(
        list.filter((each) => each.state === "active"),
        (each) => unreadOf(coordinators, each.id),
        { concurrency: "unbounded" },
      );

      loaded(buildTree(list, open, running), new Map(unread));

      // What arrived first goes over the snapshot, oldest first, with no wait
      // between, so a change delivered now can't overtake one held back
      const unknown = early.flatMap((arrived) => {
        const id = arrive(arrived);

        return id === undefined ? [] : [id];
      });

      listed = true;
      early.length = 0;

      yield* Effect.sync(read);

      yield* Effect.forEach(unknown, complete, {
        concurrency: "unbounded",
        discard: true,
      });

      yield* Effect.raceAllFirst(following.map((fiber) => Fiber.join(fiber)));
    }).pipe(Effect.scoped);

    this.watching = remote.runFork(reconnecting(follow, failed));
  }

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    const selected = this.selectedConsumer.value;
    const picked = parseKey(event.detail.value);

    if (selected === undefined || picked === undefined) return;

    if ("coordinator" in picked) {
      selected.select(picked.coordinator);

      return;
    }

    const row = this.tree.rows.get(picked.session);

    if (row === undefined) return;

    // An agent shows its facts first, beside its row; Open transcript is what opens its chat
    const anchor = this.list.value?.shadowRoot?.querySelector(
      `[data-key="${sessionKey(row.id)}"]`,
    );

    this.peek = { row, session: undefined };
    this.panel.value?.show(anchor ?? undefined);
    this.describe(row.id);
  };

  private readonly openTranscript = () => {
    const selected = this.selectedConsumer.value;
    const row = this.peek?.row;

    if (selected === undefined || row === undefined) return;

    // Another coordinator's agent opens that coordinator first, then the agent
    if (row.coordinator !== selected.coordinator)
      selected.select(row.coordinator);

    selected.selectSession(row.id);
  };

  /** The repository the pressed agent belongs to, found as its row's badge is. */
  private peekRepository(row: Row) {
    return repositoryOf(this.repositories, {
      title: row.title,
      directory: row.directory,
      slugs: this.tree.work.find((item) => item.id === row.work)?.repos ?? [],
    });
  }

  /** The session's own record for the popover, dropped if another agent was pressed since. */
  private describe(id: SessionId) {
    const remote = this.remote;

    if (remote === undefined) return;

    void remote.runFork(
      Effect.gen({ self: this }, function* () {
        const sessions = yield* SessionsService.Service;
        const session = yield* sessions.get({ session: id });

        if (this.peek?.row.id === id)
          this.peek = { row: this.peek.row, session };
      }).pipe(Effect.ignore),
    );
  }

  /** The permissions each session has asked and not had answered, one slot memoised on the held list. */
  private readonly askingOf = memoised(
    (held: OpenHeld): ReadonlyMap<SessionId, number> => {
      const asking = new Map<SessionId, number>();

      for (const item of held.items) {
        const session = item.about.session;

        if (item.kind === "permission" && session !== undefined)
          asking.set(session, (asking.get(session) ?? 0) + 1);
      }

      return asking;
    },
  );

  /** The rows, drawn again only when what they show changes, and once a minute for the times on them. */
  private readonly nav = memoised(
    (
      branches: Tree["branches"],
      work: Tree["work"],
      unread: Unread,
      asking: ReadonlyMap<SessionId, number>,
      repositories: ReadonlyArray<Repository>,
      minute: number,
    ) =>
      navOf({
        branches,
        work,
        unread,
        asking,
        repositories,
        now: minute * 60_000,
      }),
  );

  override render() {
    const note = noteFor(this.connection);
    const selected = this.selectedConsumer.value;

    const current =
      selected?.session === undefined
        ? coordinatorKey(selected?.coordinator ?? CoordinatorId.make("general"))
        : sessionKey(selected.session);

    return html`${
        note === undefined
          ? nothing
          : html`<gw-alert class="note" tone="neutral">${note}</gw-alert>`
      }
      <gw-nav-list
        label="Coordinators"
        storage-key="upkeep.nav.coordinators"
        current=${current}
        .items=${this.nav(
          this.tree.branches,
          this.tree.work,
          this.unread,
          this.askingOf(this.held),
          this.repositories,
          Math.floor(Date.now() / 60_000),
        )}
        @pick=${this.onPick}
        ${ref(this.list)}
      ></gw-nav-list>
      <gw-popover
        heading=${capitalised(this.peek?.row.title ?? "")}
        data-peek
        ${ref(this.panel)}
      >
        <div class="peek">
          <gw-facts
            .items=${this.peek === undefined ? [] : peekFacts(this.peek.row, this.peek.session, Date.now(), this.peekRepository(this.peek.row))}
          ></gw-facts>
        </div>
        <gw-button
          slot="actions"
          size="small"
          value="open"
          data-open-transcript
          @click=${this.openTranscript}
          >Open transcript</gw-button
        >
      </gw-popover>`;
  }

  override updated() {
    this.dataset["connection"] = this.connection;

    let running = 0;

    for (const row of this.tree.rows.values())
      if (row.state === "running" || row.state === "starting") running += 1;

    if (running !== this.told) {
      this.told = running;
      this.dispatchEvent(new Running(running));
    }
  }
}

customElements.define("upkeep-sessions", Sessions);
