/**
 * `upkeep-chat`: the chat with the general agent, where the app opens. The
 * conversation takes most of the room with the box to write in under it:
 * Enter sends, Shift+Enter starts a new line, and Stop shows while the agent
 * works. Replies are drawn as markdown as they arrive, and the view keeps to
 * the newest unless you scrolled up. Tasks the agent names open in a sheet
 * over the chat, and Inbox threads in the published Inbox, so neither leaves
 * it. On a wide screen the open tasks sit in a column beside it; on a
 * narrower one they're a button away.
 */
import { fillWindow } from "@timmo001/groundwork-ui/fill.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { Domain, type Api } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  phArrowSquareOut,
  phCaretDown,
  phChatCircle,
  phPaperPlaneRight,
  phProhibit,
  phRobot,
} from "./icons.ts";
import { sessionLink } from "./sessions.ts";
import { empty, shared, time, view, written } from "./ui.ts";
import {
  agents,
  chat,
  type ChatView,
  sendChat,
  stopChat,
  taskHref,
  tasks,
  tasksHref,
} from "./upkeep.ts";
import { inboxFor, taskBadge } from "./upkeep-tasks.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "./upkeep-tasks.ts";

/** A task's ID, a ULID, as the agent prints it. */
const ulid = "[0-9A-HJKMNP-TV-Z]{26}";

/** An Inbox thread's ID, as the agent prints it. */
const thread = `msg_${ulid}`;

/** A whole inline code span holding one ID, or a bare ID in text. */
const codeId = new RegExp(`^\`((?:tasks/)?${ulid}|${thread})\`$`);

const bareId = new RegExp(
  `(?<![\\w/=#\\[(.-])((?:tasks/)?${ulid}|${thread})(?![\\w/-])`,
  "g",
);

/** Where an ID mentioned in a reply leads, if anywhere. */
type Linker = (id: string) => string | undefined;

/**
 * A reply's markdown with the tasks and Inbox threads it names as links,
 * leaving code blocks, and code spans holding anything else, as they are.
 */
export const linkMentions = (text: string, link: Linker) => {
  let fenced = false;

  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;

        return line;
      }

      if (fenced) return line;

      return line
        .split(/(`[^`]*`)/)
        .map((piece) => {
          const code = codeId.exec(piece)?.[1];

          if (code !== undefined) {
            const href = link(code);

            return href === undefined ? piece : `[${piece}](${href})`;
          }

          if (piece.startsWith("`")) return piece;

          return piece.replace(bareId, (match: string) => {
            const href = link(match);

            return href === undefined ? match : `[${match}](${href})`;
          });
        })
        .join("");
    })
    .join("\n");
};

/** The task ID a link in a reply leads to, if it leads to one. */
const taskOfLink = (anchor: HTMLAnchorElement) => {
  const base = new URL(document.baseURI);

  if (
    anchor.origin !== base.origin ||
    !anchor.pathname.startsWith(base.pathname)
  )
    return undefined;

  const match = new RegExp(`^tasks/(${ulid})$`).exec(
    anchor.pathname.slice(base.pathname.length),
  );

  return match?.[1];
};

/** How near the bottom counts as reading the newest, in pixels. */
const nearBottom = 48;

/** Where the message being typed is kept in the browser until it's sent. */
const draftKey = "upkeep.chat.draft";

export class UpkeepChat extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        /* The window's height under the app bar, less main's bottom gap */
        block-size: calc(100dvh - var(--gw-fill-top, 0px) - var(--gw-space-3));
        min-block-size: 20rem;
      }

      .layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-5);
        block-size: 100%;
      }

      .tasks-column {
        display: none;
      }

      .tasks-button {
        display: inline-flex;
      }

      /* Wide enough for the conversation and the tasks side by side */
      @media (min-width: 64rem) {
        .layout {
          grid-template-columns: minmax(0, 1fr) 18rem;
        }

        .tasks-column {
          display: flex;
          flex-direction: column;
          gap: var(--gw-space-2);
          min-block-size: 0;
          overflow-y: auto;
        }

        .tasks-button {
          display: none;
        }
      }

      .conversation {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        min-block-size: 0;
      }

      .head {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
      }

      .head h1 {
        margin: 0;
        font-size: var(--gw-font-size-xl);
      }

      .head .title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .log-frame {
        position: relative;
        flex: 1;
        min-block-size: 0;
      }

      .log {
        block-size: 100%;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .messages {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-4);
        padding-block-end: var(--gw-space-2);
      }

      .message {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        max-inline-size: min(48rem, 100%);
      }

      .message.user {
        align-self: flex-end;
        max-inline-size: min(36rem, 90%);
      }

      .message.user .bubble {
        padding: var(--gw-space-2) var(--gw-space-3);
        background: var(--gw-color-fill-neutral-resting);
        border-radius: var(--gw-radius-panel);
      }

      .message.pending {
        opacity: 0.6;
      }

      .message .when {
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .message.user .when {
        align-self: flex-end;
      }

      .newest {
        position: absolute;
        inset-block-end: var(--gw-space-2);
        inset-inline-start: 50%;
        translate: -50% 0;
      }

      .status {
        display: flex;
        align-items: center;
        gap: var(--gw-space-2);
        min-block-size: 1.5rem;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .composer {
        display: flex;
        align-items: end;
        gap: var(--gw-space-2);
      }

      .composer gw-input {
        flex: 1;
      }

      .task-list {
        display: grid;
        gap: var(--gw-space-2);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .task-list a {
        display: grid;
        gap: var(--gw-space-1);
        padding: var(--gw-space-2) var(--gw-space-3);
        color: inherit;
        text-decoration: none;
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
      }

      .task-list a:hover {
        background: var(--gw-color-fill-neutral-resting);
      }

      .task-list .summary {
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .tasks-column h2 {
        margin: 0;
        font-size: var(--gw-font-size-m);
      }

      gw-sheet.task {
        --gw-sheet-width: min(40rem, 100vw);
      }
    `,
  ];

  readonly #chat = new AtomController(this, () => chat);

  readonly #tasks = new AtomController(this, () => tasks(false), always);

  /** Every task, so a reply only links IDs that are tasks. */
  readonly #allTasks = new AtomController(this, () => tasks(true), always);

  readonly #workers = new AtomController(this, () => agents, always);

  readonly #sending = new AtomController(this, () => sendChat);

  readonly #stopping = new AtomController(this, () => stopChat);

  /**
   * What's typed and not sent yet, kept in the browser as it's typed, so a
   * reload onto a new release or a trip to another page doesn't lose it.
   */
  #draft = localStorage.getItem(draftKey) ?? "";

  #setDraft(text: string) {
    this.#draft = text;

    if (text === "") localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, text);
  }

  /** A message sent but not yet in the chat, and how many of yours were. */
  #pending: { readonly text: string; readonly before: number } | null = null;

  /** Whether the view keeps to the newest message. */
  #pinned = true;

  #log: HTMLElement | undefined;

  #observed: Element | undefined;

  #stopFilling: (() => void) | undefined;

  readonly #grown = new ResizeObserver(() => this.#keepPinned());

  /** The task the sheet shows, opened from a link in a reply. */
  #openTask = "";

  #taskSheet: GwSheet | undefined;

  #tasksSheet: GwSheet | undefined;

  override connectedCallback() {
    super.connectedCallback();
    this.#stopFilling = fillWindow(this);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#stopFilling?.();
    this.#grown.disconnect();
    this.#observed = undefined;
  }

  #keepPinned() {
    if (this.#pinned && this.#log !== undefined)
      this.#log.scrollTop = this.#log.scrollHeight;
  }

  readonly #onScroll = () => {
    const log = this.#log;

    if (log === undefined) return;

    const pinned =
      log.scrollTop + log.clientHeight >= log.scrollHeight - nearBottom;

    if (pinned !== this.#pinned) {
      this.#pinned = pinned;
      this.requestUpdate();
    }
  };

  readonly #bindLog = (element: Element | undefined) => {
    this.#log = element instanceof HTMLElement ? element : undefined;
  };

  #jumpToNewest() {
    this.#pinned = true;
    this.#keepPinned();
    this.requestUpdate();
  }

  /** Where a task or thread ID mentioned in a reply leads. */
  #linker(): Linker {
    const known = new Set(
      AsyncResult.isSuccess(this.#allTasks.value)
        ? this.#allTasks.value.value.map((item) => item.id)
        : [],
    );

    const inbox = inboxFor(
      AsyncResult.isSuccess(this.#workers.value)
        ? this.#workers.value.value
        : [],
      null,
    );

    return (id) => {
      if (id.startsWith("msg_"))
        return inbox === null ? undefined : Domain.inboxThreadUrl(inbox, id);

      const task = id.replace(/^tasks\//, "");

      return id.startsWith("tasks/") || known.has(task)
        ? taskHref(task)
        : undefined;
    };
  }

  /** A task link in a reply opens the task in the sheet, over the chat. */
  readonly #onClick = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;

    const anchor = event
      .composedPath()
      .find((target) => target instanceof HTMLAnchorElement);

    if (anchor === undefined || anchor.closest(".task-list") !== null) return;

    const task = taskOfLink(anchor);

    if (task === undefined) return;

    event.preventDefault();
    this.#openTask = task;
    this.requestUpdate();
    void this.updateComplete.then(() => this.#taskSheet?.show());
  };

  #send() {
    const text = this.#draft.trim();

    if (text === "" || AsyncResult.isWaiting(this.#sending.value)) return;

    const current = this.#chat.value;

    const before = AsyncResult.isSuccess(current)
      ? (current.value.chat?.messages.filter((each) => each.role === "user")
          .length ?? 0)
      : 0;

    this.#pending = { text, before };
    this.#setDraft("");
    this.#pinned = true;
    registry.set(sendChat, text);
    this.requestUpdate();
  }

  readonly #onKeydown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;

    event.preventDefault();
    this.#send();
  };

  override willUpdate() {
    const result = this.#chat.value;
    const pending = this.#pending;

    if (pending === null) return;

    // Sent once the chat has another of yours, or dropped if sending failed
    if (AsyncResult.isFailure(this.#sending.value)) {
      if (this.#draft === "") this.#setDraft(pending.text);
      this.#pending = null;

      return;
    }

    if (
      AsyncResult.isSuccess(result) &&
      (result.value.chat?.messages.filter((each) => each.role === "user")
        .length ?? 0) > pending.before
    )
      this.#pending = null;
  }

  override updated() {
    this.#keepPinned();
  }

  /**
   * Replies grow after they're drawn, as markdown renders, so the view
   * follows the messages' size rather than each update.
   */
  readonly #bindMessages = (element: Element | undefined) => {
    if (element === this.#observed) return;

    this.#grown.disconnect();
    this.#observed = element;

    if (element !== undefined) this.#grown.observe(element);
  };

  #message(message: Api.ChatMessage, link: Linker, extra = "") {
    return html`<article class="message ${message.role}">
      ${
        message.role === "user"
          ? html`<div class="bubble">${written(message.text)}</div>`
          : written(linkMentions(message.text + extra, link))
      }
      <span class="when">${time(message.time)}</span>
    </article>`;
  }

  #messages(state: ChatView) {
    const link = this.#linker();
    const messages = state.chat?.messages ?? [];
    const streaming = state.streaming.map((each) => each.text).join("\n\n");
    const last = messages.at(-1);

    // Text still arriving belongs to the agent's turn under way
    const joinsLast = streaming !== "" && last?.role === "assistant";

    const shown = joinsLast ? messages.slice(0, -1) : messages;

    return html`<div class="messages" ${ref(this.#bindMessages)}>
      ${
        messages.length === 0 && this.#pending === null && streaming === ""
          ? empty(
              phChatCircle,
              "Nothing said yet. Hand the general agent a task in plain words below.",
            )
          : nothing
      }
      ${repeat(
        shown,
        (message) => message.id,
        (message) => this.#message(message, link),
      )}
      ${
        joinsLast && last !== undefined
          ? this.#message(last, link, `\n\n${streaming}`)
          : nothing
      }
      ${
        this.#pending === null
          ? nothing
          : html`<article class="message user pending" aria-busy="true">
              <div class="bubble">${written(this.#pending.text)}</div>
              <span class="when">Sending…</span>
            </article>`
      }
      ${
        streaming !== "" && !joinsLast
          ? html`<article class="message assistant">
              ${written(linkMentions(streaming, link))}
            </article>`
          : nothing
      }
    </div>`;
  }

  #status(state: ChatView) {
    if (!state.working) return html`<div class="status"></div>`;

    return html`<div class="status" role="status">
      <gw-spinner label="Working"></gw-spinner>
      <span
        >${
          state.tool === null ? "Working…" : `Working, using ${state.tool}…`
        }</span
      >
    </div>`;
  }

  #composer(state: ChatView) {
    const sending = AsyncResult.isWaiting(this.#sending.value);

    return html`<div class="composer">
      <gw-input
        label="Message"
        label-hidden
        multiline
        rows="2"
        placeholder="Message the general agent"
        ?disabled=${state.unavailable !== null}
        .value=${
          // Typing doesn't render, so compare with what's in the field:
          // otherwise clearing it after sending looks like no change
          live(this.#draft)
        }
        @input=${(event: Event) => {
          const target = event.currentTarget;

          this.#setDraft(target instanceof GwInput ? target.value : "");
        }}
        @keydown=${this.#onKeydown}
      ></gw-input>
      ${
        state.working
          ? html`<gw-button
              appearance="outlined"
              variant="danger"
              icon=${phProhibit}
              ?loading=${AsyncResult.isWaiting(this.#stopping.value)}
              @click=${() => registry.set(stopChat, undefined)}
              >Stop</gw-button
            >`
          : nothing
      }
      <gw-button
        variant="accent"
        icon=${phPaperPlaneRight}
        ?loading=${sending}
        ?disabled=${state.unavailable !== null}
        @click=${() => this.#send()}
        >Send</gw-button
      >
    </div>`;
  }

  #taskList() {
    return view(this.#tasks.value, (items) =>
      items.length === 0
        ? html`<p class="muted">No open tasks.</p>`
        : html`<ul class="task-list">
            ${items.map(
              (item) =>
                html`<li>
                  <a href=${taskHref(item.id)}>
                    <span>${item.title}</span>
                    ${taskBadge(item.state)}
                    ${
                      item.summary === null
                        ? nothing
                        : html`<span class="summary">${item.summary}</span>`
                    }
                  </a>
                </li>`,
            )}
          </ul>`,
    );
  }

  #render(state: ChatView) {
    const session = state.chat?.session ?? null;
    const sendFailed = this.#sending.value;

    return html`<div class="layout">
        <section class="conversation" @click=${this.#onClick}>
          <div class="head">
            <h1>Chat</h1>
            <span class="title muted"
              >${session === null ? "" : session.title}</span
            >
            ${
              session === null
                ? nothing
                : html`<gw-button
                    size="small"
                    appearance="plain"
                    variant="neutral"
                    labels="hide"
                    icon=${phArrowSquareOut}
                    href=${sessionLink({
                      session: session.id,
                      directory: "",
                      title: session.title,
                    })}
                    title="Opens the agent's session in OpenCode on the machine this browser is on, through Upkeep"
                    >Open in OpenCode</gw-button
                  >`
            }
            <gw-button
              class="tasks-button"
              size="small"
              appearance="plain"
              variant="neutral"
              icon=${phRobot}
              @click=${() => this.#tasksSheet?.toggle()}
              >Tasks</gw-button
            >
          </div>
          ${
            state.unavailable === null
              ? nothing
              : html`<gw-alert tone="warning"
                  >${state.unavailable}. The chat comes back by itself once it's
                  running.</gw-alert
                >`
          }
          <div class="log-frame">
            <div class="log" ${ref(this.#bindLog)} @scroll=${this.#onScroll}>
              ${this.#messages(state)}
            </div>
            ${
              this.#pinned
                ? nothing
                : html`<gw-button
                    class="newest"
                    size="small"
                    appearance="filled"
                    variant="neutral"
                    icon=${phCaretDown}
                    @click=${() => this.#jumpToNewest()}
                    >Newest</gw-button
                  >`
            }
          </div>
          ${
            AsyncResult.isFailure(sendFailed)
              ? view(sendFailed, () => html``)
              : nothing
          }
          ${this.#status(state)} ${this.#composer(state)}
        </section>
        <aside class="tasks-column" aria-label="Open tasks">
          <div class="head">
            <h2 class="title">Open tasks</h2>
            <gw-button
              size="small"
              appearance="plain"
              variant="neutral"
              href=${tasksHref}
              >All</gw-button
            >
          </div>
          ${this.#taskList()}
        </aside>
      </div>
      <gw-sheet
        heading="Open tasks"
        wide-side="end"
        live
        ${ref((element) => {
          this.#tasksSheet = element instanceof GwSheet ? element : undefined;
        })}
      >
        ${this.#taskList()}
      </gw-sheet>
      <gw-sheet
        class="task"
        heading="Task"
        wide-side="end"
        live
        ${ref((element) => {
          this.#taskSheet = element instanceof GwSheet ? element : undefined;
        })}
        @close=${() => {
          this.#openTask = "";
          this.requestUpdate();
        }}
      >
        ${
          this.#openTask === ""
            ? nothing
            : html`<upkeep-task .taskId=${this.#openTask}></upkeep-task>`
        }
      </gw-sheet>`;
  }

  override render() {
    return view(this.#chat.value, (state) => this.#render(state));
  }
}

customElements.define("upkeep-chat", UpkeepChat);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-chat": UpkeepChat;
  }
}
