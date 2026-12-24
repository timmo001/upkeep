/**
 * Just ask, the simple page: what a light token gets, `<upkeep-light>`, and
 * what every other token has beside its dashboard, `<upkeep-just-ask>` in a
 * sheet or `<upkeep-light full>` as a page of its own (`?view=simple`). It
 * shows the thread and a box to ask for something, with Ideas in Send's place
 * while it's empty, and Start from scratch. A light token's page has their name, the theme and
 * sign out, and draws nothing else of the dashboard, which the server would
 * refuse it anyway. A full token's page has the theme and Dashboard, the way
 * back. A reply arrives on the thread's stream, which reconnects by itself;
 * starting from scratch ends it, so every page of this token reads the thread
 * again.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import { ContextConsumer } from "@lit/context";
import { type Share, shareText } from "@timmo001/groundwork-pwa";
import type { ShellShare } from "@timmo001/groundwork-mobile/view";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { measureLayout } from "@timmo001/groundwork-ui/motion.ts";
import * as InfraService from "@upkeep/api/infra/Service";
import { pictureTypes, type RequestFile } from "@upkeep/api/files";
import { unauthorized } from "@upkeep/api/remote";
import type { Message } from "@upkeep/api/requests/Schema";
import * as RequestsService from "@upkeep/api/requests/Service";
import {
  type Cause,
  DateTime,
  Effect,
  Fiber,
  Option,
  Schedule,
  Schema,
  Stream,
} from "effect";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  render,
} from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { type Attached, sendingLabel, sizeLabel } from "../chat/attachments.ts";
import {
  fileStrip,
  fileStripStyles,
  type StripFile,
  undrawable,
} from "../chat/file-strip.ts";
import {
  replyPictures,
  replyPictureStyles,
  type ReplyPicture,
} from "../chat/reply-pictures.ts";
import {
  type Composer,
  type ComposerSend,
  readDraft,
  writeDraft,
} from "../chat/composer.ts";
import { save, stored, upload } from "../chat/files.ts";
import { StoredPictures } from "../chat/stored-pictures.ts";
import {
  messageStatus,
  messageStatusStyles,
  StatusAnnouncer,
} from "../chat/message-status.ts";
import {
  Copies,
  messageHeader,
  messageRowStyles,
} from "../chat/message-row.ts";
import { emptyView, loadingView, stateStyles } from "../chat/states.ts";
import "@timmo001/groundwork-ui/define/gw-image-viewer.ts";
import type { GwImageViewer } from "@timmo001/groundwork-ui/gw-image-viewer.ts";
import { androidApp } from "../android-app.ts";
import { phNotePencil, phSignOut, phSquaresFour } from "../icons.ts";
import { type Ideas } from "./ideas.ts";
import "./ideas.ts";
import {
  openContext,
  serverUrl,
  sheetActionsContext,
  transportOf,
} from "../shell/contexts.ts";
import { Refused, type Server } from "../shell/plain-http.ts";
import "../shell/reload.ts";
import { addressOf, followGithubLink } from "../shell/github-link.ts";
import { followAddress } from "../shell/route.ts";
import { reconnecting } from "../shell/reconnecting.ts";
import { passOn, takePendingShares } from "../shell/share.ts";
import { signOut } from "../shell/sign-out.ts";
import { bindTheme } from "../shell/theme.ts";
import { storedToken, tokenKey } from "../shell/token.ts";
import { type Remote, remote } from "./remote.ts";

/** What the composer's draft is kept under. */
const draft = "light";

/** The reply whose suggestions have been opened, so they're no longer counted. */
const openedKey = "upkeep.light.ideas";

const storage = getStorage();

const Opened = Schema.String;

const when = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

type Connection = "connecting" | "connected" | "unreachable" | "refused";

/** Words and files on their way, until the server has them. */
interface Pending {
  readonly key: number;
  readonly text: string;
  readonly files: ReadonlyArray<Attached>;
  /** How many of its files' bytes have gone. */
  readonly sent?: number;
}

/** A picture as the viewer takes it. */
interface Viewed {
  readonly src: string;
  readonly name: string;
}

const offline = "Couldn't send that. Check you're on the home network.";

const revoke = (files: ReadonlyArray<Attached>) => {
  for (const file of files)
    if (file.preview !== undefined) URL.revokeObjectURL(file.preview);
};

export class Light extends LitElement {
  static override readonly properties = {
    full: { type: Boolean },
    name: { state: true },
    messages: { state: true },
    pending: { state: true },
    connection: { state: true },
    problem: { state: true },
    opened: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr) auto auto;
      /* Or the bar's content widens the column, and the bar folds nothing */
      grid-template-columns: minmax(0, 1fr);
      container-type: inline-size;
      height: 100dvh;
      overflow: hidden;
    }

    /* In the dashboard's sheet: no header of its own, filling the sheet */
    :host([sheet]) {
      grid-template-rows: minmax(0, 1fr) auto auto;
      flex: 1 1 100dvh;
      height: auto;
      min-height: 0;
    }

    h1 {
      /* Kept before the header folds anything, or it shrinks to nothing */
      min-inline-size: 3rem;
      margin: 0;
      overflow: hidden;
      font-size: var(--gw-font-size-l, 1.25rem);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* The page of its own is always "Just ask": whole, before the bar folds */
    :host([full]) h1 {
      min-inline-size: 4.5rem;
    }

    .thread {
      min-height: 0;
      overflow-y: auto;
      /* A scrollbar that takes room is matched on the other side, and what's in
         the thread gives up that much padding, so it stays over the chat box */
      scrollbar-gutter: stable both-edges;
    }

    .thread > * {
      padding-inline: max(
          0px,
          max(var(--gw-space-3, 0.75rem), env(safe-area-inset-left)) -
            (100cqw - 100%) / 2
        )
        max(
          0px,
          max(var(--gw-space-3, 0.75rem), env(safe-area-inset-right)) -
            (100cqw - 100%) / 2
        );
    }

    .column {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-4, 1rem);
      padding-block: var(--gw-space-2, 0.5rem);
    }

    ol {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-4, 1rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    ${messageRowStyles}
    ${messageStatusStyles}

    time,
    .quiet {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .text {
      margin: 0;
      white-space: pre-wrap;
    }

    ${fileStripStyles}

    ${replyPictureStyles}

    /* The app's WebView can't open a picture's address in a tab */
    gw-image-viewer[data-app]::part(open-original) {
      display: none;
    }

    ${stateStyles}

    .problem {
      box-sizing: border-box;
      inline-size: 100%;
      max-inline-size: 60rem;
      margin-inline: auto;
      padding-inline: var(--gw-space-3, 0.75rem);
    }
  `;

  /** A full token's page, with the way back to the dashboard. */
  declare full: boolean;
  declare private name: string;
  declare private messages: ReadonlyArray<Message>;
  declare private pending: ReadonlyArray<Pending>;
  declare private connection: Connection;
  declare private problem: string | undefined;
  /** The id of the reply whose suggestions were last opened. */
  declare private opened: string | undefined;

  /** Drawn in the dashboard's sheet, which has its own header. */
  protected readonly sheet: boolean = false;

  /** The dashboard's sheets, when this is drawn in one. */
  private readonly app = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private remote: Remote | undefined;
  private server: Server | undefined;
  private watching: Fiber.Fiber<void> | undefined;
  private sent = 0;
  /** Messages on their way, which finish even if the page is put away. */
  private readonly sending = new Set<Promise<void>>();
  /** The stored pictures, told as "pictures" so a thread at its end stays there. */
  private readonly pictures = new StoredPictures(() =>
    this.requestUpdate("pictures"),
  );
  private readonly copies = new Copies(
    this,
    { copy: "Copy message", copied: "Copied" },
    () => {
      this.problem = "Couldn't copy the message.";
    },
  );
  /** Pictures uploaded whose message isn't on the thread yet, by file id. */
  private readonly uploaded = new Map<string, Attached>();
  private readonly announcer = new StatusAnnouncer();
  /** The messages as last drawn, to tell what has changed. */
  private drawn: ReadonlyArray<Message> = [];
  /** Holds the thread's place once a change of rows has drawn. */
  private settle: (() => void) | undefined;
  /** Whether the thread is scrolled to its end, so a new message keeps it there. */
  private atEnd = true;
  private signOutPopover: GwPopover | undefined;
  private freshPopover: GwPopover | undefined;
  private bound = false;
  private stopShares: (() => void) | undefined;
  /** The page's title before this took it over. */
  private titled: string | undefined;

  private readonly thread = createRef<HTMLDivElement>();
  private readonly composer = createRef<Composer>();
  private readonly viewer = createRef<GwImageViewer>();
  /** The pictures the viewer was last opened on, in its order. */
  private viewed: ReadonlyArray<Viewed> = [];
  private readonly ideas = createRef<Ideas>();

  constructor() {
    super();
    this.full = false;
    this.name = "";
    this.messages = [];
    this.pending = [];
    this.connection = "connecting";
    this.problem = undefined;
    this.opened = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();

    // The page and the sheet share it, so it's read as each is put up
    this.opened = Option.getOrUndefined(
      Schema.decodeUnknownOption(Opened)(storage.get(openedKey)),
    );

    // In the sheet, the dashboard keeps its title and takes its own shares
    if (!this.sheet) {
      this.titled = document.title;
      document.title = "Just ask";
      this.stopShares = takePendingShares((share) => this.onShare(share));
    }

    const token = storedToken(localStorage.getItem(tokenKey));

    if (token === undefined) {
      this.connection = "refused";

      return;
    }

    this.server = { base: serverUrl(location), token };
    this.remote = remote(serverUrl(location), token, transportOf(location));
    this.follow(this.remote);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopShares?.();
    this.stopShares = undefined;

    if (this.titled !== undefined) document.title = this.titled;

    this.titled = undefined;

    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    const connected = this.remote;

    void Promise.allSettled(this.sending).then(() => connected?.dispose());
    this.watching = undefined;
    this.remote = undefined;
    this.pictures.clear();
  }

  private follow(connected: Remote) {
    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "unreachable";
    };

    const follow = Effect.gen({ self: this }, function* () {
      const infra = yield* InfraService.Service;
      const requests = yield* RequestsService.Service;
      const me = yield* infra.whoami();

      this.name = me.name;

      // Replaced rather than added to: it may have started from scratch
      const thread = yield* requests.list({});

      // What was already there as the page opened isn't read out
      if (this.messages.length === 0) this.announcer.seed(thread);

      this.messages = thread;

      this.connection = "connected";

      // The stream replays the thread first, so nothing falls between the two
      yield* requests
        .changes({})
        .pipe(
          Stream.runForEach((message) => Effect.sync(() => this.take(message))),
        );
    }).pipe(
      Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
      Effect.sandbox,
      // A refused token stays refused until the device pairs again
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );

    this.watching = connected.runFork(follow);
  }

  private take(message: Message) {
    // What this page uploaded is already here, so it needn't be fetched
    for (const file of message.files ?? []) {
      const own = this.uploaded.get(file.id);

      if (own === undefined) continue;

      this.uploaded.delete(file.id);

      if (pictureTypes.has(file.mime))
        this.pictures.keep(file.id, URL.createObjectURL(own.file));
    }

    const had = this.messages.find((each) => each.id === message.id);

    // Sent again only when its status has changed or gone
    if (
      had !== undefined &&
      had.status?.kind === message.status?.kind &&
      had.status?.text === message.status?.text
    )
      return;

    this.messages = [
      ...this.messages.filter((each) => each.id !== message.id),
      message,
    ].toSorted((a, b) => (a.id < b.id ? -1 : 1));
  }

  private readonly onSend = (event: Event) => {
    const connected = this.remote;
    const server = this.server;

    if (!(event instanceof CustomEvent)) return;

    if (connected === undefined || server === undefined) {
      event.preventDefault();

      return;
    }

    const { text, attachments }: ComposerSend = event.detail;
    const key = ++this.sent;

    this.pending = [...this.pending, { key, text, files: attachments }];
    this.problem = undefined;
    this.atEnd = true;

    const ids: Array<string> = [];

    const kept = (id: string, file: Attached) => {
      ids.push(id);
      this.uploaded.set(id, file);
    };

    const progress = (sent: number) => {
      this.pending = this.pending.map((each) =>
        each.key === key ? { ...each, sent } : each,
      );
    };

    const done = () => {
      this.pending = this.pending.filter((each) => each.key !== key);
    };

    const back = (problem: string) => {
      for (const id of ids) this.uploaded.delete(id);
      done();
      this.problem = problem;

      // Their words and files go back in the box, unless they've typed more
      if (readDraft(draft) === "") writeDraft(draft, text);
      this.composer.value?.restore(attachments);
    };

    const sending = connected.runPromise(
      Effect.gen(function* () {
        // Ahead of the send: its message can arrive ahead of the reply
        const files = yield* Effect.tryPromise({
          try: (signal) =>
            upload(server, attachments, { signal, progress, kept }),
          // What the server said of a file, or that it never answered
          catch: (error) =>
            error instanceof Refused && error.status !== 0
              ? error
              : new Refused(0, offline),
        });

        const requests = yield* RequestsService.Service;

        return yield* requests.send(
          files.length === 0 ? { text } : { text, files },
        );
      }).pipe(
        Effect.match({
          onSuccess: (message) => {
            // Sent before a start from scratch, or since put away, it's not on this screen
            const shown =
              this.isConnected && this.pending.some((each) => each.key === key);

            done();
            revoke(attachments);

            // The stream's copy of it may be here already, and is the newer
            if (shown && !this.messages.some((each) => each.id === message.id))
              this.take(message);
          },
          onFailure: (error) => back(error.message),
        }),
        Effect.catchCause(() => Effect.sync(() => back(offline))),
      ),
    );

    this.finishing(sending);
  };

  /** Lets go of the pictures no longer on the thread; the rest are fetched as drawn. */
  private showPictures() {
    this.pictures.retain(
      new Set(
        this.messages
          .flatMap((each) => each.files ?? [])
          .map((file) => file.id),
      ),
    );
  }

  private async download(file: RequestFile) {
    const server = this.server;

    if (server === undefined) return;

    this.problem = undefined;

    try {
      await save(file, await stored(server, file));
    } catch {
      this.problem =
        "Couldn't get that file. Check you're on the home network.";
    }
  }

  /** A share sent to a coordinator's chat is the dashboard's, so a full token's page goes there. */
  private onShare(share: ShellShare) {
    if (!this.full || share.shortcutId === undefined) {
      this.takeShare(share);

      return;
    }

    passOn(share);
    queueMicrotask(() => followAddress(new URL("./", document.baseURI)));
  }

  /** A share from another app lands unsent in the box, after what's there. */
  private takeShare(share: Share) {
    const text = shareText(share);

    if (text === "") return;

    const known = readDraft(draft);

    writeDraft(draft, known === "" ? text : `${known}\n\n${text}`);
    // One held since before the page drew has no box to focus yet
    void this.updateComplete.then(() => this.composer.value?.focus());
  }

  private startFresh() {
    const failed = Effect.sync(() => {
      this.problem =
        "Couldn't start from scratch. Check you're on the home network.";
    });

    this.problem = undefined;

    const connected = this.remote;

    if (connected === undefined) return;

    this.finishing(
      connected.runPromise(
        Effect.flatMap(RequestsService.Service, (requests) =>
          requests.fresh(),
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              this.messages = [];
              this.pending = [];
              this.pictures.clear();
            }),
          ),
          Effect.catchCause(() => failed),
        ),
      ),
    );
  }

  /** Holds the connection open until `work` is done, though the page is put away. */
  private finishing(work: Promise<void>) {
    this.sending.add(work);
    void work.finally(() => this.sending.delete(work));
  }

  private readonly onScroll = () => {
    const thread = this.thread.value;

    if (thread !== undefined)
      this.atEnd =
        thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
  };

  private readonly keepPopover = (element: Element | undefined) => {
    this.signOutPopover = element instanceof GwPopover ? element : undefined;
  };

  private readonly keepFreshPopover = (element: Element | undefined) => {
    this.freshPopover = element instanceof GwPopover ? element : undefined;
  };

  private readonly bindPicker = (element: Element | undefined) => {
    if (this.bound || !(element instanceof GwThemePicker)) return;

    this.bound = true;
    bindTheme(element);
  };

  private readonly onSignOut = () => {
    if (this.signOutPopover?.returnValue === "sign-out") signOut();
  };

  private readonly onStartFresh = () => {
    if (this.freshPopover?.returnValue === "fresh") this.startFresh();
  };

  override willUpdate(changed: PropertyValues) {
    if (!changed.has("messages")) return;

    this.announcer.hear(this.messages, Date.now());

    const drawn = new Map(this.drawn.map((each) => [each.id, each.status]));

    // A row only changes height when its status comes or goes
    if (
      this.messages.some(
        (each) =>
          drawn.has(each.id) &&
          (drawn.get(each.id) === undefined) !== (each.status === undefined),
      )
    )
      this.settle = this.holdPlace();
  }

  /**
   * Measures the thread ahead of rows changing height, and returns what keeps
   * the end, or what's being read further up, where it was, and slides the
   * other rows to their places.
   */
  private holdPlace() {
    const thread = this.thread.value;
    const list = thread?.querySelector("ol");

    if (thread === undefined || list === null || list === undefined)
      return undefined;

    const atBottom =
      thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2;

    // The first row with more than its foot in view
    const edge = thread.getBoundingClientRect().top + 40;

    const row = [...list.children].find(
      (each) => each.getBoundingClientRect().bottom > edge,
    );

    const top = row?.getBoundingClientRect().top;
    const slide = measureLayout(list);

    return () => {
      if (atBottom) thread.scrollTop = thread.scrollHeight;
      else if (row?.isConnected && top !== undefined) {
        const moved = row.getBoundingClientRect().top - top;

        // Where the browser anchors the scroll itself, it hasn't moved
        if (Math.abs(moved) >= 1) thread.scrollTop += moved;
      }

      slide();
    };
  }

  override updated(changed: PropertyValues) {
    const known = new Set(this.drawn.map((each) => each.id));
    const added = this.messages.some((each) => !known.has(each.id));

    this.drawn = this.messages;
    this.settle?.();
    this.settle = undefined;

    if (changed.has("messages")) this.showPictures();

    if (!this.atEnd) return;

    // A status changing alone never pulls the thread to its end
    if (!added && !changed.has("pending") && !changed.has("pictures")) return;

    const thread = this.thread.value;

    // After the replies' Markdown has drawn, which changes their height
    if (thread !== undefined)
      requestAnimationFrame(() => {
        thread.scrollTop = thread.scrollHeight;
      });
  }

  private stripView(files: ReadonlyArray<StripFile>) {
    return fileStrip({
      files,
      label: "Files",
      openLabel: (name) => `Open ${name} full size`,
      saveLabel: (name) => `Save ${name}`,
      open: (src) =>
        this.view(
          files.flatMap(({ name, picture }) =>
            picture ? [{ name, src: picture }] : [],
          ),
          src,
        ),
      redraw: () => this.requestUpdate("pictures"),
    });
  }

  /** Opens one of a message's pictures, to step between those that have come. */
  private view(pictures: ReadonlyArray<Viewed>, src: string) {
    this.viewed = pictures.filter((each) => !undrawable.has(each.src));
    this.viewer.value?.show(
      this.viewed,
      this.viewed.findIndex((each) => each.src === src),
    );
  }

  /** The app's WebView ignores the viewer's download link, so the app saves it. */
  private readonly onViewerPress = {
    capture: true,
    handleEvent: (event: Event) => {
      const viewed = this.viewed[this.viewer.value?.index ?? 0];

      const download = event
        .composedPath()
        .some(
          (each) => each instanceof Element && each.part.contains("download"),
        );

      if (androidApp === undefined || viewed === undefined || !download) return;

      event.stopPropagation();
      void fetch(viewed.src)
        .then((reply) => reply.blob())
        .then((contents) =>
          save({ name: viewed.name, mime: contents.type }, contents),
        )
        .catch(() => {
          this.problem = `Couldn't save ${viewed.name}.`;
        });
    },
  };

  /**
   * A reply's pictures large, and the rest of any message's files in its strip.
   * Video is in the strip too until Groundwork has a player, which goes here.
   */
  private filesView(message: Message) {
    const large: Array<ReplyPicture> = [];
    const rest: Array<StripFile> = [];

    for (const file of message.files ?? []) {
      const sent = this.sentFile(file);

      // One the browser couldn't draw is its name, to save
      if (
        message.from !== "person" &&
        pictureTypes.has(file.mime) &&
        !undrawable.has(sent.picture ?? "")
      )
        large.push({ ...file, address: sent.picture });
      else rest.push(sent);
    }

    return [
      large.length === 0
        ? nothing
        : replyPictures({
            pictures: large,
            open: (picture) =>
              this.view(
                large.flatMap(({ name, address }) =>
                  address ? [{ name, src: address }] : [],
                ),
                picture.address ?? "",
              ),
            retry: async (picture) => {
              const server = this.server;

              if (server !== undefined)
                await this.pictures.retry(picture.id, () =>
                  stored(server, picture),
                );
            },
            redraw: () => this.requestUpdate("pictures"),
          }),
      rest.length === 0 ? nothing : this.stripView(rest),
    ];
  }

  private sentFile(file: RequestFile): StripFile {
    const server = this.server;

    return {
      name: file.name,
      size: sizeLabel(file.bytes),
      // One that didn't come is its name, to save
      picture: pictureTypes.has(file.mime)
        ? this.pictures.address(file.id, server && (() => stored(server, file)))
        : undefined,
      save: () => void this.download(file),
    };
  }

  private waitingFile(file: Attached): StripFile {
    return {
      name: file.name,
      size: sizeLabel(file.bytes),
      picture: pictureTypes.has(file.mime) ? file.preview : undefined,
      waiting: file.name,
    };
  }

  private messageView(message: Message) {
    const mine = message.from === "person";

    return html`<li
      class="message"
      data-id=${message.id}
      data-from=${message.from}
      data-row=${mine ? "mine" : "reply"}
      data-live=${message.status?.kind ?? nothing}
    >
      ${messageHeader({
        author: mine ? "You" : "Reply",
        at: DateTime.formatIso(message.at),
        time: when.format(DateTime.toEpochMillis(message.at)),
        // A reply that's only files has no words to copy
        copy:
          !mine && message.text === ""
            ? nothing
            : this.copies.button(message.id, message.text),
      })}
      ${
        message.text === ""
          ? nothing
          : mine
            ? html`<p class="text">${message.text}</p>`
            : html`<gw-markdown
                .content=${message.text}
                @click=${this.followReply}
              ></gw-markdown>`
      }
      ${this.filesView(message)} ${messageStatus(message.status)}
    </li>`;
  }

  private emptyView() {
    return emptyView({
      heading: "What can I help with?",
      line: "Say what's wrong or what you'd like, in your own words. Ideas has things to start from.",
    });
  }

  /** The latest reply's suggestions, until something else is on its way. */
  private get replies() {
    const latest = this.messages.at(-1);

    if (
      this.pending.length > 0 ||
      latest === undefined ||
      latest.from === "person"
    )
      return undefined;

    const suggestions = [...new Set(latest.suggestions ?? [])].slice(0, 4);

    return { id: latest.id, suggestions };
  }

  /** What the box's Ideas button says: the count, until it's been opened. */
  private ideasLabel() {
    const replies = this.replies;
    const count = replies?.suggestions.length ?? 0;

    if (count === 0 || replies?.id === this.opened) return "Ideas";

    return count === 1 ? "1 suggestion" : `${count} suggestions`;
  }

  private readonly onIdeas = (event: CustomEvent<{ anchor: Element }>) => {
    const replies = this.replies;

    if (replies !== undefined && replies.suggestions.length > 0) {
      this.opened = replies.id;
      storage.set(openedKey, replies.id);
    }

    void this.ideas.value?.show(
      event.detail.anchor,
      replies?.suggestions ?? [],
    );
  };

  private readonly onIdea = (event: CustomEvent<{ text: string }>) => {
    this.composer.value?.insert(event.detail.text);
  };

  /** A full token's GitHub links open in the app, going to the dashboard from a page of its own; a light token has no sheets, so its stay plain. */
  private readonly followReply = (event: Event) => {
    if (this.full)
      followGithubLink(
        event,
        this.app.value ?? {
          open: (to) => followAddress(new URL(addressOf(to), document.baseURI)),
        },
      );
  };

  private readonly toDashboard = () => {
    followAddress(new URL("./", document.baseURI));
  };

  protected reconnectingView(slot?: "actions") {
    if (this.connection !== "unreachable") return nothing;

    // The sheet shares its heading row with these, so it shows the header's mark
    return this.sheet
      ? reconnecting(slot)
      : html`<span slot=${slot ?? nothing} class="quiet" role="status"
          >Reconnecting</span
        >`;
  }

  /** Start from scratch, with its words where `labels` shows them. */
  protected freshView(labels: "auto" | "hide", slot?: "actions") {
    return html`<gw-button
      slot=${slot ?? nothing}
      ?data-overflow=${slot !== undefined}
      data-fresh
      appearance="plain"
      variant="neutral"
      labels=${labels}
      label="Start from scratch"
      title="Start from scratch"
      icon=${phNotePencil}
      ?disabled=${this.connection !== "connected"}
      @click=${(event: Event) =>
        this.freshPopover?.show(
          event.currentTarget instanceof Element
            ? event.currentTarget
            : undefined,
        )}
      >Start from scratch</gw-button
    >`;
  }

  private barView() {
    return html`<gw-app-bar size="full">
      <h1 slot="brand">
        ${this.full || this.name === "" ? "Just ask" : this.name}
      </h1>
      ${this.reconnectingView("actions")}
      ${
        this.full
          ? html`<gw-button
              slot="actions"
              data-overflow
              data-dashboard
              appearance="plain"
              variant="neutral"
              labels="auto"
              label="Dashboard"
              icon=${phSquaresFour}
              @click=${this.toDashboard}
              >Dashboard</gw-button
            >`
          : nothing
      }
      ${this.freshView("auto", "actions")}
      <gw-theme-picker
        slot="actions"
        data-overflow
        layout="popover"
        no-import
        no-reset
        ${ref(this.bindPicker)}
      ></gw-theme-picker>
      ${
        this.full
          ? nothing
          : html`<gw-button
              slot="actions"
              data-overflow
              data-sign-out
              appearance="plain"
              variant="neutral"
              labels="hide"
              label="Sign out"
              icon=${phSignOut}
              @click=${(event: Event) =>
                this.signOutPopover?.show(
                  event.currentTarget instanceof Element
                    ? event.currentTarget
                    : undefined,
                )}
              >Sign out</gw-button
            >`
      }
    </gw-app-bar>`;
  }

  /** Why nothing can be sent, when this device's token is refused. */
  private blockedBecause() {
    if (this.connection !== "refused") return undefined;

    return this.full
      ? "This device isn't paired any more. Pair it again from the dashboard."
      : "This device isn't paired any more. Sign out, then pair it again.";
  }

  override render() {
    const empty = this.messages.length === 0 && this.pending.length === 0;

    // For a server that sends no statuses, so the page is never silent
    const waiting =
      this.pending.length === 0 &&
      this.messages.at(-1)?.from === "person" &&
      this.messages.every((each) => each.status === undefined);

    // Once it has reached the server, and while it's reconnecting
    const joined =
      this.connection === "connected" || this.connection === "unreachable";

    return html`
      ${this.sheet ? nothing : this.barView()}
      <div
        class="thread"
        tabindex="0"
        role="log"
        aria-label="Your requests and replies"
        @scroll=${this.onScroll}
        ${ref(this.thread)}
      >
        ${
          this.connection === "connecting" && empty
            ? loadingView("Loading")
            : nothing
        }
        <div class="column">
          ${empty && this.connection === "connected" ? this.emptyView() : nothing}
          <ol>
            ${repeat(
              this.messages,
              (message) => message.id,
              (message) => this.messageView(message),
            )}
            ${repeat(
              this.pending,
              (each) => each.key,
              (each) =>
                html`<li
                  class="message"
                  data-from="person"
                  data-row="mine"
                  data-pending
                >
                  <header>
                    <strong>You</strong
                    ><span class="quiet"
                      >${sendingLabel(
                        each.sent,
                        each.files.reduce((sum, file) => sum + file.bytes, 0),
                      )}</span
                    >
                  </header>
                  ${
                    each.text === ""
                      ? nothing
                      : html`<p class="text">${each.text}</p>`
                  }
                  ${
                    each.files.length === 0
                      ? nothing
                      : this.stripView(
                          each.files.map((file) => this.waitingFile(file)),
                        )
                  }
                </li>`,
            )}
          </ol>
          ${
            waiting
              ? html`<p class="quiet" data-waiting>
                  Looking into it. The reply shows here.
                </p>`
              : nothing
          }
        </div>
      </div>
      ${this.copies.status()} ${this.announcer.status()}
      <div class="problem">
        ${
          this.problem === undefined
            ? nothing
            : html`<gw-alert tone="danger" data-problem
                >${this.problem}</gw-alert
              >`
        }
      </div>
      <upkeep-composer
        plain
        scope=${draft}
        prompt=${
          this.full
            ? "Something to fix, add or remember?"
            : "What's wrong, or what would you like?"
        }
        .ideas=${joined ? this.ideasLabel() : undefined}
        .blocked=${this.blockedBecause()}
        @composer-send=${this.onSend}
        @composer-ideas=${this.onIdeas}
        ${ref(this.composer)}
      ></upkeep-composer>
      <upkeep-ideas
        ?own=${this.full}
        @idea=${this.onIdea}
        ${ref(this.ideas)}
      ></upkeep-ideas>
      ${
        this.sheet
          ? nothing
          : html`<upkeep-reload
              message="There's a new version. Reload to get it."
            ></upkeep-reload>`
      }
      <gw-image-viewer
        ${ref(this.viewer)}
        ?data-app=${androidApp !== undefined}
        @click=${this.onViewerPress}
        @close=${(event: Event) => event.stopPropagation()}
      ></gw-image-viewer>
      <gw-popover
        heading="Start from scratch?"
        confirm
        data-fresh-confirm
        ${ref(this.keepFreshPopover)}
        @close=${this.onStartFresh}
      >
        <p>
          Your earlier messages leave this screen, and the next thing you ask
          starts a new conversation.
        </p>
        <gw-button
          slot="actions"
          size="small"
          appearance="accent"
          value="fresh"
          icon=${phNotePencil}
          >Start from scratch</gw-button
        >
      </gw-popover>
      ${
        this.full
          ? nothing
          : html`<gw-popover
              heading="Sign out?"
              confirm
              ${ref(this.keepPopover)}
              @close=${this.onSignOut}
            >
              <p>You'll need to pair this device again to sign back in.</p>
              <gw-button
                slot="actions"
                size="small"
                variant="danger"
                value="sign-out"
                icon=${phSignOut}
                >Sign out</gw-button
              >
            </gw-popover>`
      }
    `;
  }
}

/** Just ask in the dashboard's sheet, whose header holds its Start from scratch. */
export class JustAsk extends Light {
  private readonly actions = new ContextConsumer(this, {
    context: sheetActionsContext,
    subscribe: true,
  });

  protected override readonly sheet = true;

  constructor() {
    super();
    this.full = true;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.toggleAttribute("sheet", true);
  }

  override updated(changed: PropertyValues) {
    super.updated(changed);

    const bar = this.actions.value;

    // It updates once more after the sheet has gone to another area
    if (bar !== undefined && this.isConnected)
      render(html`${this.reconnectingView()}${this.freshView("hide")}`, bar, {
        host: this,
      });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();

    if (this.actions.value !== undefined) render(nothing, this.actions.value);
  }
}

customElements.define("upkeep-light", Light);

customElements.define("upkeep-just-ask", JustAsk);
