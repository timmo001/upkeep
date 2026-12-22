/**
 * The page a light token gets, `<upkeep-light>`: their name, Start from
 * scratch, the theme and sign out, their thread, a row of things to say and a
 * box to ask for something. It draws nothing else of the dashboard, and the
 * server would refuse anything else it asked. A reply arrives on the thread's
 * stream, which reconnects by itself; starting from scratch ends it, so every
 * page of this token reads the thread again.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import { type Share, shareText } from "@timmo001/groundwork-pwa";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import * as InfraService from "@upkeep/api/infra/Service";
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
  Stream,
} from "effect";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import {
  type Composer,
  type ComposerSend,
  readDraft,
  writeDraft,
} from "../chat/composer.ts";
import { phNotePencil, phSignOut } from "../icons.ts";
import { serverUrl, transportOf } from "../shell/contexts.ts";
import "../shell/reload.ts";
import { type Remote, remote, storedToken, tokenKey } from "../shell/remote.ts";
import { takePendingShares } from "../shell/share.ts";
import { signOut } from "../shell/sign-out.ts";
import { bindTheme } from "../shell/theme.ts";

/** What the composer's draft is kept under. */
const draft = "light";

/** Things worth asking, to show how: each goes into the box to send or change. */
const examples = [
  "Kestrel is down",
  "Why wasn't I detected leaving the house?",
  "Why was the parcel on the drive missed?",
  "Home Assistant isn't working",
];

const when = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

type Connection = "connecting" | "connected" | "unreachable" | "refused";

/** Words on their way, until the server has them. */
interface Pending {
  readonly key: number;
  readonly text: string;
}

export class Light extends LitElement {
  static override readonly properties = {
    name: { state: true },
    messages: { state: true },
    pending: { state: true },
    connection: { state: true },
    problem: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr) auto auto auto;
      height: 100dvh;
      overflow: hidden;
    }

    h1 {
      margin: 0;
      overflow: hidden;
      font-size: var(--gw-font-size-l, 1.25rem);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .end {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2);
    }

    .thread {
      min-height: 0;
      overflow-y: auto;
      padding-inline: max(var(--gw-space-3, 0.75rem), env(safe-area-inset-left))
        max(var(--gw-space-3, 0.75rem), env(safe-area-inset-right));
    }

    .column {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
      max-inline-size: 60rem;
      margin: 0 auto;
      padding-block: var(--gw-space-3, 0.75rem);
    }

    ol {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .message {
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .message[data-from="person"] {
      max-inline-size: min(100%, 44rem);
      margin-inline-start: auto;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-radius: var(--gw-radius-panel, 0.5rem);
      background: var(--gw-color-fill-accent-quiet, rgb(128 128 255 / 0.15));
    }

    .message header {
      display: flex;
      gap: var(--gw-space-2, 0.5rem);
      align-items: baseline;
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    time,
    .quiet {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .text {
      margin: 0;
      white-space: pre-wrap;
    }

    /* Lines the row up with the box under it */
    .suggestions {
      min-width: 0;
      padding-inline: max(var(--gw-space-3, 0.75rem), env(safe-area-inset-left))
        max(var(--gw-space-3, 0.75rem), env(safe-area-inset-right));
    }

    .suggestions gw-row {
      max-inline-size: 60rem;
      margin-inline: auto;
    }

    h2 {
      margin: 0;
      font-size: var(--gw-font-size-l, 1.25rem);
    }

    .problem {
      box-sizing: border-box;
      inline-size: 100%;
      max-inline-size: 60rem;
      margin-inline: auto;
      padding-inline: var(--gw-space-3, 0.75rem);
    }
  `;

  declare private name: string;
  declare private messages: ReadonlyArray<Message>;
  declare private pending: ReadonlyArray<Pending>;
  declare private connection: Connection;
  declare private problem: string | undefined;

  private remote: Remote | undefined;
  private watching: Fiber.Fiber<void> | undefined;
  private sent = 0;
  /** Whether the thread is scrolled to its end, so a new message keeps it there. */
  private atEnd = true;
  private signOutPopover: GwPopover | undefined;
  private freshPopover: GwPopover | undefined;
  private bound = false;
  private stopShares: (() => void) | undefined;

  private readonly thread = createRef<HTMLDivElement>();
  private readonly composer = createRef<Composer>();

  constructor() {
    super();
    this.name = "";
    this.messages = [];
    this.pending = [];
    this.connection = "connecting";
    this.problem = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();
    document.title = "Ask for help";
    this.stopShares = takePendingShares((share) => this.takeShare(share));

    const token = storedToken(localStorage.getItem(tokenKey));

    if (token === undefined) {
      this.connection = "refused";

      return;
    }

    this.remote = remote(serverUrl(location), token, transportOf(location));
    this.follow(this.remote);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopShares?.();
    this.stopShares = undefined;

    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    void this.remote?.dispose();
    this.watching = undefined;
    this.remote = undefined;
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
      this.messages = yield* requests.list({});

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
    if (this.messages.some((each) => each.id === message.id)) return;

    this.messages = [...this.messages, message].toSorted((a, b) =>
      a.id < b.id ? -1 : 1,
    );
  }

  private readonly onSend = (event: Event) => {
    const connected = this.remote;

    if (!(event instanceof CustomEvent)) return;

    if (connected === undefined) {
      event.preventDefault();

      return;
    }

    const { text }: ComposerSend = event.detail;
    const key = ++this.sent;

    this.pending = [...this.pending, { key, text }];
    this.problem = undefined;
    this.atEnd = true;

    const done = () => {
      this.pending = this.pending.filter((each) => each.key !== key);
    };

    const back = (problem: string) => {
      done();
      this.problem = problem;

      // Their words go back in the box, unless they've started on more
      if (readDraft(draft) === "") writeDraft(draft, text);
    };

    connected.runFork(
      Effect.flatMap(RequestsService.Service, (requests) =>
        requests.send({ text }),
      ).pipe(
        Effect.match({
          onSuccess: (message) => {
            // Sent before a start from scratch, it's not on this screen
            const shown = this.pending.some((each) => each.key === key);

            done();

            if (shown) this.take(message);
          },
          onFailure: (error) => back(error.message),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            back("Couldn't send that. Check you're on the home network."),
          ),
        ),
      ),
    );
  };

  private ask(suggestion: string) {
    writeDraft(draft, suggestion);
    this.composer.value?.focus();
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

    this.remote?.runFork(
      Effect.flatMap(RequestsService.Service, (requests) =>
        requests.fresh(),
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.messages = [];
            this.pending = [];
          }),
        ),
        Effect.catchCause(() => failed),
      ),
    );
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

  override updated(changed: PropertyValues) {
    if (!this.atEnd) return;

    if (!changed.has("messages") && !changed.has("pending")) return;

    const thread = this.thread.value;

    // After the replies' Markdown has drawn, which changes their height
    if (thread !== undefined)
      requestAnimationFrame(() => {
        thread.scrollTop = thread.scrollHeight;
      });
  }

  private messageView(message: Message) {
    const mine = message.from === "person";

    return html`<li class="message" data-from=${message.from}>
      <header>
        <strong>${mine ? "You" : "Reply"}</strong>
        <time datetime=${DateTime.formatIso(message.at)}
          >${when.format(DateTime.toEpochMillis(message.at))}</time
        >
      </header>
      ${
        mine
          ? html`<p class="text">${message.text}</p>`
          : html`<gw-markdown .content=${message.text}></gw-markdown>`
      }
    </li>`;
  }

  private emptyView() {
    return html`<div data-empty>
      <h2>What can I help with?</h2>
      <p class="quiet">
        Say what's wrong or what you'd like, in your own words.
      </p>
    </div>`;
  }

  /** What could be said next: the latest reply's suggestions, then the examples. */
  private suggestionsView() {
    const latest = this.messages.at(-1);

    const suggested =
      this.pending.length === 0 && latest?.from === "general"
        ? (latest.suggestions ?? [])
        : [];

    // A new set starts again from the row's start
    return keyed(
      suggested.join("\n"),
      html`<div class="suggestions" data-suggestions>
        <gw-row scroll role="group" aria-label="Suggestions">
          ${[...new Set([...suggested, ...examples])].map(
            (suggestion) =>
              html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                data-suggestion
                @click=${() => this.ask(suggestion)}
                >${suggestion}</gw-button
              >`,
          )}
        </gw-row>
      </div>`,
    );
  }

  override render() {
    const empty = this.messages.length === 0 && this.pending.length === 0;

    const waiting =
      this.pending.length === 0 && this.messages.at(-1)?.from === "person";

    // Once it has reached the server, and while it's reconnecting
    const joined =
      this.connection === "connected" || this.connection === "unreachable";

    return html`
      <gw-app-bar size="full">
        <h1 slot="brand">${this.name === "" ? "Ask for help" : this.name}</h1>
        <div slot="actions" class="end">
          ${
            this.connection === "unreachable"
              ? html`<span class="quiet" role="status">Reconnecting</span>`
              : nothing
          }
          <gw-button
            data-fresh
            appearance="plain"
            variant="neutral"
            labels="auto"
            label="Start from scratch"
            icon=${phNotePencil}
            ?disabled=${this.connection !== "connected"}
            @click=${(event: Event) =>
              this.freshPopover?.show(
                event.currentTarget instanceof Element
                  ? event.currentTarget
                  : undefined,
              )}
            >Start from scratch</gw-button
          >
          <gw-theme-picker
            layout="popover"
            no-import
            no-reset
            ${ref(this.bindPicker)}
          ></gw-theme-picker>
          <gw-button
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
          >
        </div>
      </gw-app-bar>
      <div
        class="thread"
        tabindex="0"
        role="log"
        aria-label="Your requests and replies"
        @scroll=${this.onScroll}
        ${ref(this.thread)}
      >
        <div class="column">
          ${empty && this.connection === "connected" ? this.emptyView() : nothing}
          ${
            this.connection === "connecting" && empty
              ? html`<gw-spinner label="Loading"></gw-spinner>`
              : nothing
          }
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
                html`<li class="message" data-from="person" data-pending>
                  <header>
                    <strong>You</strong><span class="quiet">Sending</span>
                  </header>
                  <p class="text">${each.text}</p>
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
      <div class="problem">
        ${
          this.problem === undefined
            ? nothing
            : html`<gw-alert tone="danger" data-problem
                >${this.problem}</gw-alert
              >`
        }
      </div>
      ${joined ? this.suggestionsView() : nothing}
      <upkeep-composer
        plain
        scope=${draft}
        prompt="Say what's wrong, such as: Kestrel is down"
        .blocked=${
          this.connection === "refused"
            ? "This device isn't paired any more. Sign out, then pair it again."
            : undefined
        }
        @composer-send=${this.onSend}
        ${ref(this.composer)}
      ></upkeep-composer>
      <upkeep-reload
        message="There's a new version. Reload to get it."
      ></upkeep-reload>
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
      <gw-popover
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
      </gw-popover>
    `;
  }
}

customElements.define("upkeep-light", Light);
