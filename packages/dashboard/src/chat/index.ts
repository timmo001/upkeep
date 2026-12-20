/**
 * The chat, `<upkeep-chat>`: the page. It shows the selected coordinator's
 * current session, or, when a worker is picked in the left column, that
 * worker's transcript read-only, and the composer under it always addresses
 * the coordinator. It mounts once and stays: picking another coordinator,
 * opening a sheet or resizing only changes what it shows.
 *
 * A session's newest page is read with `sessions.transcript`, then
 * `sessions.follow` brings what the runner writes; a message written again
 * with the same id replaces that one. The list is virtualised, each message
 * is rendered once per change (by id and content), and the scroll position is
 * kept per session, with new output following the bottom while he's there.
 * Messages that asked him link to the Decisions sheet rather than drawing a
 * card here, since there is one Decisions section. Every open permission is
 * pinned above the transcript, with its answers, whenever the Needs-you column
 * isn't showing (collapsed, or a sheet on a phone).
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "./about.ts";
import "../permission/list.ts";
import "../shell/phone-bar.ts";
import { ContextConsumer } from "@lit/context";
import { shareParams, type Share, shareText } from "@timmo001/groundwork-pwa";
import { VirtualizerController } from "@tanstack/lit-virtual";
import type {
  Coordinator,
  CoordinatorChange,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { HeldId, type CoordinatorId, type SessionId } from "@upkeep/api/ids";
import { unauthorized } from "@upkeep/api/remote";
import type {
  NoRunner,
  Session,
  SessionEnded,
  SessionNotFound,
  TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import {
  Cause,
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import { reconnecting } from "../sessions/watch.ts";
import { capitalised } from "../sessions/title.ts";
import { renderMarkdown } from "./markdown.ts";
import { enrich } from "./rich.ts";
import {
  applyMessage,
  empty,
  fingerprint,
  mergeLatest,
  prependPage,
  type Transcript,
} from "./transcript.ts";

type Status = "none" | "loading" | "live" | "ended" | "missing" | "unreachable";

/** What the chat knows of the session it shows. */
interface View {
  readonly status: Status;
  readonly session: Session | undefined;
  readonly work: Work | undefined;
  readonly transcript: Transcript;
  /** The session that took over from an ended one, when there is one. */
  readonly successor: SessionId | undefined;
}

/** A session left behind, with where he had scrolled to, so switching back returns there. */
interface Kept {
  readonly view: View;
  readonly top: number;
  readonly pinned: boolean;
}

type Item =
  | { readonly key: string; readonly divider: SessionId }
  | { readonly key: string; readonly message: TranscriptMessage };

interface Rendered {
  readonly print: string;
  readonly html: string;
  readonly renders: number;
}

interface Draft {
  readonly text: string;
  /** Made once for the message being written, so a retry sends it once. */
  readonly key: string | undefined;
  /** Why the last send of this coordinator's message didn't go, until he writes again. */
  readonly note: string | undefined;
}

type Connection =
  "loading" | "connected" | "reconnecting" | "refused" | "unpaired";

const none: View = {
  status: "none",
  session: undefined,
  work: undefined,
  transcript: empty,
  successor: undefined,
};

const loading: View = { ...none, status: "loading" };

const pageSize = 40;

/** Sessions kept in memory to switch back to. */
const keptSessions = 8;

const bottomGap = 48;

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ held: HeldId }));

/**
 * The held item a message asked him about, when the runner marked its parts
 * with one (`{ held: "<id>" }`, alone or among the parts).
 */
const askedHeld = (parts: TranscriptMessage["parts"]): HeldId | undefined =>
  [parts]
    .flat()
    .flatMap((part) => {
      const asked = decodeAsked(part);

      return Option.isSome(asked) ? [asked.value.held] : [];
    })
    .at(0);

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const roleName = (role: TranscriptMessage["role"]) =>
  Match.value(role).pipe(
    Match.when("user", () => "You"),
    Match.when("assistant", () => "Assistant"),
    Match.when("system", () => "System"),
    Match.exhaustive,
  );

type SendError = SessionNotFound | SessionEnded | NoRunner;

/** What the composer says when the message didn't go; a dropped link is a defect, so it has no error. */
const refusal = (name: string, error: SendError | undefined) =>
  Option.match(Option.fromNullishOr(error), {
    onNone: () => `${name}'s machine isn't reachable. Your message is kept.`,
    onSome: (known) =>
      Match.value(known).pipe(
        Match.tags({
          NoRunner: () =>
            `${name}'s machine isn't reachable. Your message is kept.`,
          SessionEnded: () =>
            `${name}'s session has ended. Your message is kept.`,
          SessionNotFound: () =>
            `${name}'s session isn't there. Your message is kept.`,
        }),
        Match.exhaustive,
      ),
  });

export class Chat extends LitElement {
  static override readonly properties = {
    coordinators: { state: true },
    view: { state: true },
    drafts: { state: true },
    sending: { state: true },
    connection: { state: true },
  };

  static override readonly styles = css`
    :host {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-m, 1rem);
    }

    header.bar {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      column-gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    header.bar h2 {
      flex: 1 1 auto;
      min-width: 0;
    }

    header.bar .subtitle {
      flex-basis: 100%;
      margin: 0;
    }

    h2 {
      margin: 0;
      font-size: var(--gw-font-size-l, 1.125rem);
    }

    .subtitle,
    .time {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .subtitle {
      margin: 0;
    }

    .banner {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      background: var(--gw-color-surface-raised, rgb(128 128 128 / 0.12));
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .link {
      all: unset;
      cursor: pointer;
      color: var(--gw-color-link, LinkText);
      text-decoration: underline;
      min-height: var(--gw-target-min, 2.75rem);
      display: inline-flex;
      align-items: center;
    }

    .link:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
    }

    .scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      position: relative;
    }

    .sizer {
      position: relative;
      width: 100%;
    }

    .row {
      position: absolute;
      inset: 0 0 auto 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      box-sizing: border-box;
    }

    .empty {
      margin: var(--gw-space-4, 1rem);
      color: var(--gw-color-text-secondary, GrayText);
    }

    .message {
      max-width: 60rem;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-radius: var(--gw-radius-panel, 0.5rem);
      background: var(--gw-color-surface-lower, rgb(128 128 128 / 0.08));
    }

    .message[data-role="user"] {
      background: var(--gw-color-fill-accent-quiet, rgb(128 128 255 / 0.15));
    }

    .message > header {
      display: flex;
      gap: var(--gw-space-2, 0.5rem);
      align-items: baseline;
      font-weight: var(--gw-font-weight-strong, 600);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .body {
      overflow-wrap: anywhere;
    }

    .body > :first-child {
      margin-block-start: 0;
    }

    .body > :last-child {
      margin-block-end: 0;
    }

    .body pre {
      overflow-x: auto;
      padding: var(--gw-space-2, 0.5rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(--gw-color-surface-default, rgb(128 128 128 / 0.12));
      font-family: var(--gw-font-mono, monospace);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .body table {
      border-collapse: collapse;
      display: block;
      overflow-x: auto;
    }

    .body th,
    .body td {
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      border: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    .body img {
      max-width: 100%;
    }

    details.parts {
      margin-block-start: var(--gw-space-1, 0.25rem);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    details.parts pre {
      overflow-x: auto;
      max-height: 16rem;
    }

    .divider {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .divider::before,
    .divider::after {
      content: "";
      flex: 1;
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    form.composer {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    textarea {
      flex: 1 1 14rem;
      box-sizing: border-box;
      min-height: var(--gw-target-min, 2.75rem);
      max-height: 40dvh;
      padding: var(--gw-space-2, 0.5rem);
      border: 1px solid var(--gw-color-border-normal, GrayText);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(--gw-color-surface-lower, Field);
      color: inherit;
      font: inherit;
      field-sizing: content;
      resize: none;
    }

    textarea:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
    }

    .note {
      flex-basis: 100%;
      margin: 0;
      color: var(--gw-color-warning, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .no-session {
      flex: 1;
      margin: 0;
      color: var(--gw-color-text-secondary, GrayText);
    }
  `;

  declare private coordinators: ReadonlyMap<CoordinatorId, Coordinator>;
  declare private view: View;
  declare private drafts: ReadonlyMap<CoordinatorId, Draft>;
  declare private sending: boolean;
  declare private connection: Connection;

  private remote: Remote | undefined;
  private coordinatorFiber: Fiber.Fiber<void> | undefined;
  private sessionFiber: Fiber.Fiber<void> | undefined;
  /** The session being followed: the selected worker, or the coordinator's own. */
  private following: SessionId | undefined;
  private readonly kept = new Map<SessionId, Kept>();
  private readonly rendered = new Map<string, Rendered>();
  private items: ReadonlyArray<Item> = [];
  private itemsOf: { messages: unknown; replaces: unknown } | undefined;
  private pinned = true;
  private top = 0;
  private restore:
    { readonly top: number; readonly pinned: boolean } | undefined;
  private loadingOlder = false;

  private readonly scroller = createRef<HTMLElement>();
  private readonly composer = createRef<HTMLTextAreaElement>();

  private readonly selectedConsumer = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: () => this.retarget(),
  });

  private readonly openConsumer = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly virtualizer = new VirtualizerController<
    HTMLElement,
    HTMLElement
  >(this, {
    count: 0,
    getScrollElement: () => this.scroller.value ?? null,
    estimateSize: () => 120,
    overscan: 8,
  });

  constructor() {
    super();
    this.coordinators = new Map();
    this.view = none;
    this.drafts = new Map();
    this.sending = false;
    this.connection = "unpaired";

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });
  }

  private readonly onShare = (event: Event) => {
    if (event instanceof CustomEvent) this.takeShare(event.detail);
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("gw-share", this.onShare);

    // The share target's parameters are taken off the address before the chat
    // loads, so the navigation that brought the page still has them
    const navigated = performance.getEntriesByType("navigation")[0];

    if (navigated !== undefined) {
      const params = new URL(navigated.name).searchParams;

      const share: Share = Object.fromEntries(
        Object.entries(shareParams).flatMap(([key, param]) => {
          const value = params.get(param);

          return value === null || value === "" ? [] : [[key, value]];
        }),
      );

      this.takeShare(share);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("gw-share", this.onShare);
    this.stop();
  }

  /** A share lands in the composer, unsent, for the selected coordinator. */
  private takeShare(share: Share) {
    const text = shareText(share);

    if (text === "") return;

    const coordinator = this.selectedConsumer.value?.coordinator;

    if (coordinator === undefined) return;

    const known = this.drafts.get(coordinator)?.text ?? "";

    this.setDraft(coordinator, known === "" ? text : `${known}\n\n${text}`);
  }

  private stop() {
    for (const fiber of [this.coordinatorFiber, this.sessionFiber])
      if (fiber !== undefined) void Effect.runFork(Fiber.interrupt(fiber));

    this.coordinatorFiber = undefined;
    this.sessionFiber = undefined;
  }

  private get coordinator(): Coordinator | undefined {
    const id = this.selectedConsumer.value?.coordinator;

    return id === undefined ? undefined : this.coordinators.get(id);
  }

  private watch(remote: Remote | undefined) {
    this.stop();
    this.remote = remote;
    this.following = undefined;

    if (remote === undefined) {
      this.connection = "unpaired";

      return;
    }

    this.connection = "loading";

    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "reconnecting";
    };

    const known = (change: CoordinatorChange) => {
      if (!Predicate.isTagged(change, "Coordinator")) return;

      this.coordinators = new Map(this.coordinators).set(
        change.coordinator.id,
        change.coordinator,
      );
      this.retarget();
    };

    const loaded = (list: ReadonlyArray<Coordinator>) => {
      this.coordinators = new Map(list.map((each) => [each.id, each]));
      this.connection = "connected";
      this.retarget();
    };

    const follow = Effect.gen(function* () {
      const coordinators = yield* Coordinators.Service;
      const early: Array<CoordinatorChange> = [];
      let listed = false;

      const following = yield* coordinators.changes().pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => (listed ? known(change) : early.push(change))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      loaded(yield* coordinators.list());

      for (const change of early) known(change);

      listed = true;
      early.length = 0;

      yield* Fiber.join(following);
    }).pipe(Effect.scoped);

    this.coordinatorFiber = remote.runFork(reconnecting(follow, failed));
  }

  /** The session the page asks for: the selected worker, or the selected coordinator's own. */
  private wanted(): SessionId | undefined {
    const selected = this.selectedConsumer.value;

    if (selected === undefined) return undefined;

    return (
      selected.session ?? this.coordinators.get(selected.coordinator)?.session
    );
  }

  private readonly revise = (id: SessionId, change: (view: View) => View) => {
    if (this.following !== id) return;

    const next = change(this.view);

    if (next !== this.view) this.view = next;
  };

  /** Shows the session the page now asks for, keeping where he was in the one it leaves. */
  private retarget() {
    const wanted = this.wanted();

    if (wanted === this.following && this.remote !== undefined) return;

    const remote = this.remote;

    if (this.following !== undefined)
      this.keep(
        this.following,
        this.view,
        this.scroller.value?.scrollTop ?? this.top,
        this.pinned,
      );

    if (this.sessionFiber !== undefined)
      void Effect.runFork(Fiber.interrupt(this.sessionFiber));

    this.sessionFiber = undefined;
    this.following = wanted;
    this.loadingOlder = false;

    if (wanted === undefined) {
      this.view = this.coordinators.size === 0 ? loading : none;
      this.restore = { top: 0, pinned: true };

      return;
    }

    const kept = this.kept.get(wanted);

    this.view = kept?.view ?? loading;
    this.restore = kept ?? { top: 0, pinned: true };

    if (remote === undefined) return;

    this.sessionFiber = remote.runFork(
      reconnecting(this.session(wanted), () => undefined),
    );
  }

  private keep(id: SessionId, view: View, top: number, pinned: boolean) {
    if (view.status === "loading" || view.status === "none") return;

    this.kept.delete(id);
    this.kept.set(id, { view, top, pinned });

    for (const [old] of this.kept) {
      if (this.kept.size <= keptSessions) break;

      this.kept.delete(old);
    }
  }

  /**
   * Loads the session and its newest page, and follows it. What the runner
   * writes while the page loads is held and applied over it, so nothing
   * between the two is missed; a session that has ended is read once.
   */
  private session(id: SessionId) {
    const apply = (message: TranscriptMessage) =>
      this.revise(id, (view) => {
        const transcript = applyMessage(view.transcript, message);

        return transcript === view.transcript ? view : { ...view, transcript };
      });

    const status = (next: Status) =>
      this.revise(id, (view) =>
        view.status === next ? view : { ...view, status: next },
      );

    const loaded = (
      session: Session,
      work: Work | undefined,
      page: {
        readonly messages: ReadonlyArray<TranscriptMessage>;
        readonly next?: string | undefined;
      },
    ) =>
      this.revise(id, (view) => ({
        ...view,
        session,
        work,
        transcript: mergeLatest(view.transcript, page),
        status: session.state === "ended" ? "ended" : "live",
      }));

    const successor = (found: SessionId | undefined) =>
      this.revise(id, (view) => ({ ...view, successor: found }));

    return Effect.gen(function* () {
      const sessions = yield* SessionsService.Service;
      const works = yield* WorkService.Service;

      const found = yield* Effect.result(sessions.get({ session: id }));

      if (Result.isFailure(found)) {
        status("missing");

        return yield* Effect.never;
      }

      const session = found.success;
      const early: Array<TranscriptMessage> = [];
      let listed = false;

      const following =
        session.state === "ended"
          ? undefined
          : yield* sessions.follow({ session: id }).pipe(
              Stream.runForEach((message) =>
                Effect.sync(() =>
                  listed ? apply(message) : early.push(message),
                ),
              ),
              Effect.forkScoped({ startImmediately: true }),
            );

      const work =
        session.owner.work === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* Effect.option(works.get({ work: session.owner.work })),
            );

      const page = yield* sessions
        .transcript({ session: id, limit: pageSize })
        .pipe(Effect.tapError(() => Effect.sync(() => status("unreachable"))));

      loaded(session, work, page);

      for (const message of early) apply(message);

      listed = true;
      early.length = 0;

      if (following === undefined) {
        const all = yield* sessions.list({
          coordinator: session.owner.coordinator,
        });

        successor(all.find((each) => each.replaces === id)?.id);

        return yield* Effect.never;
      }

      yield* Fiber.join(following);
    }).pipe(Effect.scoped);
  }

  private loadOlder() {
    const { remote, following, view } = this;
    const older = view.transcript.older;

    if (remote === undefined || following === undefined || older === undefined)
      return;

    if (this.loadingOlder) return;

    this.loadingOlder = true;

    const id = following;

    void remote.runFork(
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        return yield* sessions.transcript({
          session: id,
          before: older,
          limit: pageSize,
        });
      }).pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: (page) => page,
        }),
        Effect.tap((page) =>
          Effect.sync(() => {
            if (this.following !== id) return;

            this.loadingOlder = false;

            if (page === undefined) return;

            const before = this.view.transcript.messages.length;

            this.revise(id, (current) => ({
              ...current,
              transcript: prependPage(current.transcript, page),
            }));

            const added = this.view.transcript.messages.length - before;

            if (added === 0) return;

            // The divider, when there is one, is the row ahead of the messages
            const index =
              added + (this.view.session?.replaces === undefined ? 0 : 1);

            // Back to where he was, which the older messages pushed down
            void this.updateComplete.then(() => {
              if (this.following !== id) return;

              this.virtualizer
                .getVirtualizer()
                .scrollToIndex(index, { align: "start" });
            });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.following === id) this.loadingOlder = false;
          }),
        ),
      ),
    );
  }

  private setDraft(coordinator: CoordinatorId, text: string) {
    const known = this.drafts.get(coordinator);

    this.drafts = new Map(this.drafts).set(coordinator, {
      text,
      key: known?.text === text ? known.key : undefined,
      note: undefined,
    });
  }

  private setNote(coordinator: CoordinatorId, note: string | undefined) {
    const known = this.drafts.get(coordinator);

    this.drafts = new Map(this.drafts).set(coordinator, {
      text: known?.text ?? "",
      key: known?.key,
      note,
    });
  }

  private readonly onInput = (event: Event) => {
    const coordinator = this.selectedConsumer.value?.coordinator;

    if (
      coordinator === undefined ||
      !(event.target instanceof HTMLTextAreaElement)
    )
      return;

    this.setDraft(coordinator, event.target.value);
  };

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.send();
    }
  };

  private readonly onSubmit = (event: Event) => {
    event.preventDefault();
    this.send();
  };

  private send() {
    const { remote } = this;
    const coordinator = this.coordinator;

    if (remote === undefined || coordinator === undefined || this.sending)
      return;

    const session = coordinator.session;
    const draft = this.drafts.get(coordinator.id);
    const text = draft?.text.trim() ?? "";

    if (session === undefined || text === "") return;

    const key = draft?.key ?? `say_${crypto.randomUUID()}`;

    this.drafts = new Map(this.drafts).set(coordinator.id, {
      text: draft?.text ?? "",
      key,
      note: undefined,
    });
    this.sending = true;

    const sent = Effect.gen(function* () {
      const sessions = yield* SessionsService.Service;

      yield* sessions.say({ key, session, text });
    }).pipe(
      Effect.matchCause({
        onSuccess: () => {
          // What he typed since stays
          const now = this.drafts.get(coordinator.id);

          if (now?.key === key) {
            this.drafts = new Map(this.drafts).set(coordinator.id, {
              text: "",
              key: undefined,
              note: undefined,
            });
          } else this.setNote(coordinator.id, undefined);
        },
        onFailure: (cause) => {
          this.setNote(
            coordinator.id,
            refusal(
              coordinator.name,
              Option.getOrUndefined(Cause.findErrorOption(cause)),
            ),
          );
        },
      }),
      Effect.ensuring(
        Effect.sync(() => {
          this.sending = false;
        }),
      ),
    );

    void remote.runFork(sent);
  }

  private focused = false;

  private readonly onScroll = () => {
    const scroller = this.scroller.value;

    if (scroller === undefined) return;

    this.top = scroller.scrollTop;
    this.pinned =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <
      bottomGap;

    if (scroller.scrollTop < 240) this.loadOlder();
  };

  override willUpdate() {
    const { transcript, session } = this.view;
    const replaces = session?.replaces;

    if (
      this.itemsOf?.messages !== transcript.messages ||
      this.itemsOf.replaces !== replaces
    ) {
      this.itemsOf = { messages: transcript.messages, replaces };

      const items: ReadonlyArray<Item> = [
        ...(replaces === undefined
          ? []
          : [{ key: "divider", divider: replaces }]),
        ...transcript.messages.map((message) => ({
          key: message.id,
          message,
        })),
      ];

      this.items = items;

      this.virtualizer.setOptions({
        count: items.length,
        getItemKey: (index) => items[index]?.key ?? index,
      });
    }
  }

  override updated() {
    void enrich(this.renderRoot);

    const composer = this.composer.value;

    // The composer mounts once the coordinators have loaded, not on first render
    if (!this.focused && composer !== undefined) {
      this.focused = true;

      if (document.activeElement === document.body) composer.focus();
    }

    const scroller = this.scroller.value;

    if (scroller === undefined) return;

    if (this.restore !== undefined && this.view.status !== "loading") {
      this.pinned = this.restore.pinned;
      scroller.scrollTop = this.restore.pinned
        ? scroller.scrollHeight
        : this.restore.top;
      this.top = scroller.scrollTop;
      this.restore = undefined;
    } else if (this.pinned) {
      scroller.scrollTop = scroller.scrollHeight;
      this.top = scroller.scrollTop;
    }

    this.dataset["session"] = this.following ?? "";
    this.dataset["status"] = this.view.status;
    this.dataset["connection"] = this.connection;
    this.dataset["coordinator"] =
      this.selectedConsumer.value?.coordinator ?? "";
    this.dataset["worker"] = this.selectedConsumer.value?.session ?? "";
  }

  /** A message's HTML, made again only when its content changed. */
  private markup(message: TranscriptMessage): Rendered {
    const print = fingerprint(message);
    const known = this.rendered.get(message.id);

    if (known?.print === print) return known;

    const next: Rendered = {
      print,
      html: renderMarkdown(message.text),
      renders: (known?.renders ?? 0) + 1,
    };

    this.rendered.delete(message.id);
    this.rendered.set(message.id, next);

    for (const [old] of this.rendered) {
      if (this.rendered.size <= 600) break;

      this.rendered.delete(old);
    }

    return next;
  }

  private message(message: TranscriptMessage) {
    const { html: body, renders } = this.markup(message);
    const held = askedHeld(message.parts);
    const open = this.openConsumer.value;

    return html`<article
      class="message"
      data-id=${message.id}
      data-role=${message.role}
      data-renders=${renders}
    >
      <header>
        <span>${roleName(message.role)}</span>
        <span class="time">${time.format(DateTime.toDateUtc(message.at))}</span>
      </header>
      <div class="body">${unsafeHTML(body)}</div>
      ${
        held === undefined
          ? nothing
          : html`<button
              type="button"
              class="link"
              data-held=${held}
              @click=${() =>
                open?.open({ area: "decisions", params: { held } })}
            >
              Open in Decisions
            </button>`
      }
      ${
        message.parts === undefined
          ? nothing
          : html`<details class="parts">
              <summary>Details</summary>
              <pre>${JSON.stringify(message.parts, null, 2)}</pre>
            </details>`
      }
    </article>`;
  }

  private row(item: Item) {
    if ("message" in item) return this.message(item.message);

    const selected = this.selectedConsumer.value;

    return html`<div class="divider" data-divider=${item.divider}>
      <span>Continues from</span>
      <button
        type="button"
        class="link"
        @click=${() => selected?.selectSession(item.divider)}
      >
        the session before it
      </button>
    </div>`;
  }

  private header(coordinator: Coordinator | undefined) {
    const { session, work } = this.view;
    const selected = this.selectedConsumer.value;
    const worker = selected?.session !== undefined;

    if (coordinator === undefined)
      return html`<header class="bar"><h2>Chat</h2></header>`;

    if (!worker)
      return html`<header class="bar" data-view="coordinator">
        <h2>${coordinator.name}</h2>
        <upkeep-about .coordinator=${coordinator}></upkeep-about>
      </header>`;

    return html`<header class="bar" data-view="worker">
      <h2>${session === undefined ? "Worker" : capitalised(session.title)}</h2>
      <upkeep-about
        .coordinator=${coordinator}
        .session=${session}
        .work=${work}
      ></upkeep-about>
      <p class="subtitle">
        <gw-chip size="xs">${session?.role ?? "worker"}</gw-chip>
        <span data-coordinator>${coordinator.name}</span>
        ${
          work === undefined
            ? nothing
            : html` · <span data-work>${work.title}</span>`
        }
        · read only, write to ${coordinator.name} below ·
        <button
          type="button"
          class="link"
          @click=${() => selected?.select(coordinator.id)}
        >
          Back to ${coordinator.name}
        </button>
      </p>
    </header>`;
  }

  private banner(coordinator: Coordinator | undefined) {
    const { status, successor } = this.view;
    const selected = this.selectedConsumer.value;

    if (status === "ended" || status === "missing")
      return html`<p class="banner" role="status" data-banner="ended">
        ${status === "missing" ? "This session isn't there any more." : "This session has ended."}
        ${
          successor === undefined
            ? nothing
            : html`<button
                type="button"
                class="link"
                data-successor=${successor}
                @click=${() =>
                  successor === coordinator?.session
                    ? selected?.select(coordinator.id)
                    : selected?.selectSession(successor)}
              >
                Go to its successor
              </button>`
        }
        ${
          selected?.session !== undefined && coordinator !== undefined
            ? html`<button
                type="button"
                class="link"
                @click=${() => selected.select(coordinator.id)}
              >
                Back to ${coordinator.name}
              </button>`
            : nothing
        }
      </p>`;

    if (status === "unreachable")
      return html`<p class="banner" role="status" data-banner="unreachable">
        The machine running this session isn't reachable. What's here is what
        was read last.
      </p>`;

    if (this.connection === "reconnecting")
      return html`<p class="banner" role="status" data-banner="reconnecting">
        Reconnecting to the server.
      </p>`;

    return nothing;
  }

  private list() {
    const virtualizer = this.virtualizer.getVirtualizer();
    const { status, transcript } = this.view;

    return html`<div
      class="scroll"
      data-scroller
      ${ref(this.scroller)}
      @scroll=${this.onScroll}
    >
      ${
        transcript.messages.length === 0 && status !== "loading"
          ? html`<p class="empty">
              ${status === "none" ? "Nothing to show yet." : "No messages yet."}
            </p>`
          : nothing
      }
      <div class="sizer" style="height: ${virtualizer.getTotalSize()}px">
        ${repeat(
          virtualizer.getVirtualItems(),
          (virtual) => virtual.key,
          (virtual) => {
            const item = this.items[virtual.index];

            return item === undefined
              ? nothing
              : html`<div
                  class="row"
                  data-index=${virtual.index}
                  style="transform: translateY(${virtual.start}px)"
                  ${ref((element) => {
                    if (element instanceof HTMLElement)
                      virtualizer.measureElement(element);
                  })}
                >
                  ${this.row(item)}
                </div>`;
          },
        )}
      </div>
    </div>`;
  }

  private form(coordinator: Coordinator | undefined) {
    if (coordinator === undefined) return nothing;

    if (coordinator.session === undefined)
      return html`<form class="composer">
        <p class="no-session" data-no-session>
          ${coordinator.name} has no running session.
        </p>
      </form>`;

    const draft = this.drafts.get(coordinator.id);
    const text = draft?.text ?? "";
    const note = draft?.note;

    return html`<form class="composer" @submit=${this.onSubmit}>
      <textarea
        data-composer
        rows="1"
        aria-label=${`Message ${coordinator.name}`}
        placeholder=${`Message ${coordinator.name}`}
        .value=${text}
        @input=${this.onInput}
        @keydown=${this.onKey}
        ${ref(this.composer)}
      ></textarea>
      <gw-button
        type="submit"
        data-send
        ?disabled=${this.sending || text.trim() === ""}
        >Send</gw-button
      >
      ${
        note === undefined
          ? nothing
          : html`<p class="note" role="status" data-note>${note}</p>`
      }
    </form>`;
  }

  override render() {
    const coordinator = this.coordinator;
    const open = this.openConsumer.value;

    // The Needs-you column answers permissions where it's showing; when it's
    // collapsed or a sheet they are pinned here, so one is never out of sight
    const pinned =
      open !== undefined &&
      (open.drawers.includes("right") || open.collapsed.includes("right"));

    return html`${this.header(coordinator)}
      ${pinned ? html`<upkeep-permissions pinned></upkeep-permissions>` : nothing}
      ${this.banner(coordinator)} ${this.list()}
      <upkeep-phone-bar></upkeep-phone-bar>
      ${this.form(coordinator)}`;
  }
}

customElements.define("upkeep-chat", Chat);
