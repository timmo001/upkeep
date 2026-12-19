/**
 * The left column, `<upkeep-sessions>`: the seven active coordinators, General
 * first, each with its description, its unread messages and its open work,
 * and under them the workers, nested by the session that started them.
 * Sessions nothing owned show under General with a mark. Picking a
 * coordinator or a worker sets the page's selection, which the chat shows.
 *
 * The first paint loads the coordinators, the open work, the running
 * sessions and each coordinator's unread messages once; after that each
 * stream change touches one row (`live.changes`, `coordinators.changes`,
 * `work.changes`), and a stream the server ends is followed again by loading
 * the snapshot, never on a timer. Changes that arrive while the snapshot
 * loads are applied over it, in the order they came. The text beside a
 * session (why it's waiting) is the server's own.
 */
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import { ContextConsumer } from "@lit/context";
import type { CoordinatorChange } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId, MessageId, SessionId } from "@upkeep/api/ids";
import type { LiveChange } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { unauthorized } from "@upkeep/api/remote";
import type { SessionState } from "@upkeep/api/sessions/Schema";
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
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { remoteContext, selectedContext } from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import {
  applyLive,
  applySession,
  type Branch,
  buildTree,
  emptyTree,
  type Node,
  type Tree,
  withCoordinators,
  withWork,
} from "./tree.ts";
import { reconnecting } from "./watch.ts";

type Connection =
  "loading" | "connected" | "reconnecting" | "refused" | "unpaired";

type Unread = ReadonlyMap<CoordinatorId, ReadonlySet<MessageId>>;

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

const stateTone = (state: string) =>
  Match.value(state).pipe(
    Match.whenOr("running", "starting", () => "success" as const),
    Match.when("waiting", () => "warning" as const),
    Match.orElse(() => "neutral" as const),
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

    nav {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
    }

    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }

    ul ul {
      margin-inline-start: var(--gw-space-3, 0.75rem);
      border-inline-start: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    button {
      all: unset;
      box-sizing: border-box;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      width: 100%;
      min-height: var(--gw-target-min, 2.75rem);
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      cursor: pointer;
    }

    button:hover {
      background: var(--gw-color-fill-neutral-hovered, rgb(128 128 128 / 0.15));
    }

    button:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
      outline-offset: -2px;
    }

    [aria-current="true"] > button,
    button[aria-current="true"] {
      background: var(--gw-color-fill-accent-quiet, rgb(128 128 255 / 0.2));
    }

    .coordinator {
      font-weight: var(--gw-font-weight-strong, 600);
    }

    .description {
      flex-basis: 100%;
      font-weight: normal;
      color: var(--gw-color-text-secondary, GrayText);
    }

    .count {
      margin-inline-start: auto;
      display: inline-flex;
      gap: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary, GrayText);
      font-weight: normal;
    }

    .unread {
      min-width: 1.25rem;
      padding: 0 var(--gw-space-1, 0.25rem);
      border-radius: var(--gw-radius-pill, 999px);
      background: var(--gw-color-fill-accent-resting, Highlight);
      color: var(--gw-color-on-accent, HighlightText);
      text-align: center;
    }

    .work-title {
      display: block;
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary, GrayText);
      font-weight: var(--gw-font-weight-strong, 600);
    }

    .title {
      flex: 1 1 8rem;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .until {
      flex-basis: 100%;
      color: var(--gw-color-text-secondary, GrayText);
    }

    .mark {
      color: var(--gw-color-warning, GrayText);
    }

    .note {
      margin: 0 0 var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary, GrayText);
    }
  `;

  declare private tree: Tree;
  declare private unread: Unread;
  declare private connection: Connection;

  private loaded = false;
  private remote: Remote | undefined;
  private watching: Fiber.Fiber<void> | undefined;
  /** The coordinator whose chat is open, and whether its unread messages have been read for this opening. */
  private opened: CoordinatorId | undefined;
  private read: CoordinatorId | undefined;

  private readonly selectedConsumer = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: (selected) => this.open(selected.coordinator),
  });

  constructor() {
    super();
    this.tree = emptyTree;
    this.unread = new Map();
    this.connection = "unpaired";

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stop();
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

  private select(branch: Branch, session?: SessionId) {
    const selected = this.selectedConsumer.value;

    if (selected === undefined) return;

    selected.select(branch.coordinator.id);

    if (session !== undefined) selected.selectSession(session);
  }

  private node(branch: Branch, node: Node): TemplateResult {
    const { row } = node;
    const selected = this.selectedConsumer.value;
    const current = selected?.session === row.id;

    return html`<li
      data-session=${row.id}
      data-state=${row.state}
      data-role=${row.role}
      data-parent=${row.parent ?? nothing}
      data-unowned=${row.unowned ? "" : nothing}
    >
      <button
        type="button"
        aria-current=${current}
        @click=${() => this.select(branch, row.id)}
      >
        <gw-dot tone=${stateTone(row.state)} label=${row.state}></gw-dot>
        <span class="title">${row.title}</span>
        <gw-chip size="xs">${row.role}</gw-chip>
        <span class="state">${row.state}</span>
        ${row.unowned ? html`<span class="mark" data-mark>Unowned</span>` : nothing}
        ${row.until === undefined ? nothing : html`<span class="until">${row.until}</span>`}
      </button>
      ${
        node.children.length === 0
          ? nothing
          : html`<ul>
              ${repeat(
                node.children,
                (child) => child.row.id,
                (child) => this.node(branch, child),
              )}
            </ul>`
      }
    </li>`;
  }

  private branch(branch: Branch) {
    const { coordinator } = branch;
    const selected = this.selectedConsumer.value;
    const current = selected?.coordinator === coordinator.id;
    const unread = this.unread.get(coordinator.id)?.size ?? 0;

    return html`<section data-coordinator=${coordinator.id}>
      <button
        type="button"
        class="coordinator"
        aria-current=${current && selected?.session === undefined}
        @click=${() => this.select(branch)}
      >
        <span>${coordinator.name}</span>
        <span class="count">
          ${
            unread === 0
              ? nothing
              : html`<span class="unread" data-unread=${unread}
                  >${unread}</span
                >`
          }
          <span data-open-work=${branch.work.length}
            >${branch.work.length} open</span
          >
        </span>
        <span class="description">${coordinator.description}</span>
      </button>
      <ul>
        ${repeat(
          branch.work,
          (group) => group.work.id,
          (group) =>
            html`<li data-work=${group.work.id}>
              <span class="work-title">${group.work.title}</span>
              ${
                group.sessions.length === 0
                  ? nothing
                  : html`<ul>
                      ${repeat(
                        group.sessions,
                        (each) => each.row.id,
                        (each) => this.node(branch, each),
                      )}
                    </ul>`
              }
            </li>`,
        )}
        ${repeat(
          branch.sessions,
          (each) => each.row.id,
          (each) => this.node(branch, each),
        )}
      </ul>
    </section>`;
  }

  override render() {
    const note = noteFor(this.connection);

    return html`${
        note === undefined
          ? nothing
          : html`<p class="note" role="status">${note}</p>`
      }
      <nav aria-label="Coordinators">
        ${repeat(
          this.tree.branches,
          (branch) => branch.coordinator.id,
          (branch) => this.branch(branch),
        )}
      </nav>`;
  }

  override updated() {
    this.dataset["connection"] = this.connection;
  }
}

customElements.define("upkeep-sessions", Sessions);
