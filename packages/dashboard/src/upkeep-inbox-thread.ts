/**
 * `upkeep-inbox-thread`: reads one Plannotator Inbox thread inside the
 * dashboard, renders its messages and answerable question cards with
 * Groundwork components, lets you answer questions and reply to the agent in
 * place, and links out to Plannotator for anything the app doesn't cover.
 */
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { type Api, Domain } from "@upkeep/api";
import { Match, Option, Predicate, type Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import {
  phArchive,
  phArrowCounterClockwise,
  phArrowSquareOut,
  phCheck,
  phPaperclip,
  phPaperPlaneRight,
  phWarningCircle,
} from "./icons.ts";
import {
  buildQuestionAnswer,
  decodeThreadModel,
  draftHasAnswer,
  inboxSectionMark,
  initialQuestionDraft,
  latestSeq,
  pairingOrder,
  pickedQuestionsOf,
  replyTargetMessageId,
  stripPlannotatorBlocks,
  threadTitle,
  type InboxMessage,
  type InboxQuestion,
  type InboxThreadDetail,
  type InboxThreadModel,
  type QuestionDraft,
} from "./inbox-thread.ts";
import { externalLink, icon, shared, time } from "./ui.ts";
import { inboxFor } from "./upkeep-tasks.ts";
import {
  agents,
  inboxPairings,
  inboxThread,
  inboxThreadAtomKey,
  markInboxThreadSeen,
  replyInboxMessage,
  resolveInboxThread,
  saveInboxPicks,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "./upkeep-markdown.ts";

type InboxError =
  | Api.InboxPairingNotFound
  | Api.InboxUnavailable
  | Api.InboxRefused
  | Api.Unauthorized;

const draftKey = (messageId: string, questionKey: string) =>
  `${messageId}\0${questionKey}`;

const isNotFound = (error: InboxError): boolean =>
  Predicate.isTagged(error, "InboxRefused") &&
  (error.code === "thread_not_found" || error.code === "http_404");

const errorText = (error: InboxError | undefined, fallback: string): string => {
  if (error === undefined) return fallback;

  return error.message.trim().length > 0 ? error.message : fallback;
};

/**
 * Inner view bound to one resolved pairing so its `inboxThread` atom is always
 * concrete and reactive.
 */
class UpkeepInboxThreadView extends LitElement {
  static override properties = {
    pairing: { attribute: false },
    threadId: { attribute: false },
    externalUrl: { attribute: false },
    canFallback: { attribute: false },
  };

  static override styles = [
    shared,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-4);
        min-block-size: 100%;
      }

      .meta-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        padding-block-end: var(--gw-space-3);
        border-bottom: var(--gw-border-width) solid var(--gw-color-border-quiet);
      }

      .meta-chips,
      .chip-row,
      .footer-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
      }

      .meta-chips {
        gap: var(--gw-space-1-5);
      }

      .messages {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-4);
        flex: 1;
      }

      .message-card {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        padding: var(--gw-space-3);
        border-radius: var(--gw-radius-card);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        background: var(--gw-color-surface-raised);
      }

      .message-card.person {
        background: var(--gw-color-fill-accent-quiet);
        border-color: var(--gw-color-border-accent-quiet);
      }

      .message-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .author {
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
      }

      .extra-note {
        display: flex;
        align-items: center;
        gap: var(--gw-space-1-5);
        margin: 0;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .questions {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
      }

      .question-context {
        margin: 0 0 var(--gw-space-2);
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .question-flags {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1-5);
        margin-block-end: var(--gw-space-2);
      }

      .choices {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
      }

      .choice-btn {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: var(--gw-space-1);
        inline-size: 100%;
        min-block-size: var(--gw-target-min);
        padding: var(--gw-space-2) var(--gw-space-3);
        text-align: start;
        font: inherit;
        color: var(--gw-color-text-primary);
        background: var(--gw-color-surface-default);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        cursor: pointer;
        transition:
          background var(--gw-motion-instant) var(--gw-motion-easing),
          border-color var(--gw-motion-instant) var(--gw-motion-easing);
      }

      .choice-btn:hover {
        background: var(--gw-color-fill-neutral-resting);
        border-color: var(--gw-color-border-default);
      }

      .choice-btn[aria-checked="true"] {
        background: var(--gw-color-fill-accent-quiet);
        border-color: var(--gw-color-border-accent);
      }

      .choice-btn:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset);
      }

      .choice-top {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-1-5);
      }

      .choice-label {
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-strong);
      }

      .choice-desc {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .choice-pros-cons {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-3);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .multi-item {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
        padding: var(--gw-space-2);
        border-radius: var(--gw-radius-control);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        background: var(--gw-color-surface-default);
      }

      .multi-desc {
        margin: 0;
        padding-inline-start: 1.75rem;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .field-wrap {
        margin-block-start: var(--gw-space-2);
      }

      textarea.text-field {
        box-sizing: border-box;
        inline-size: 100%;
        min-block-size: 4.5rem;
        padding: var(--gw-space-2) var(--gw-space-3);
        font-family: var(--gw-font-sans);
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-primary);
        background: var(--gw-color-surface-default);
        border: var(--gw-border-width) solid var(--gw-color-border-default);
        border-radius: var(--gw-radius-control);
        resize: vertical;
      }

      textarea.text-field:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset);
      }

      .recorded-answer {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1-5);
        font-size: var(--gw-font-size-s);
      }

      .composer {
        position: sticky;
        inset-block-end: 0;
        z-index: 2;
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        padding-block: var(--gw-space-3) var(--gw-space-2);
        background: var(--gw-color-surface-default);
        border-top: var(--gw-border-width) solid var(--gw-color-border-quiet);
      }

      .composer-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
      }

      .composer-hint {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }
    `,
  ];

  declare pairing: Api.InboxPairing;

  declare threadId: string;

  declare externalUrl: string | null;

  declare canFallback: boolean;

  constructor() {
    super();
    this.threadId = "";
    this.externalUrl = null;
    this.canFallback = false;
  }

  readonly #thread = new AtomController(
    this,
    () => inboxThread(inboxThreadAtomKey(this.pairing.id, this.threadId)),
    always,
  );

  readonly #reply = new AtomController(this, () => replyInboxMessage);

  readonly #picks = new AtomController(this, () => saveInboxPicks);

  readonly #resolve = new AtomController(this, () => resolveInboxThread);

  #drafts = new Map<string, QuestionDraft>();

  #replyDraft = "";

  #replyInput: HTMLTextAreaElement | undefined;

  #seenKey = "";

  #lastAnnounced = "";

  #pendingClearReply = false;

  #fallbackRequested = "";

  #loadedThreadKey = "";

  override willUpdate(_changed: PropertyValues) {
    const nextThreadKey = `${this.pairing.id}\0${this.threadId}`;

    if (nextThreadKey !== this.#loadedThreadKey) {
      this.#loadedThreadKey = nextThreadKey;
      this.#drafts = new Map();
      this.#replyDraft = "";
      this.#seenKey = "";
      this.#lastAnnounced = "";
      this.#pendingClearReply = false;
      this.#fallbackRequested = "";

      if (this.#replyInput !== undefined) this.#replyInput.value = "";
    }

    const threadResult = this.#thread.value;

    if (
      this.canFallback &&
      AsyncResult.isFailure(threadResult) &&
      !AsyncResult.isWaiting(threadResult)
    ) {
      const err = Option.getOrUndefined(AsyncResult.error(threadResult));
      const fallbackKey = `${this.pairing.id}\0${this.threadId}`;

      if (
        err !== undefined &&
        (isNotFound(err) || Predicate.isTagged(err, "InboxUnavailable")) &&
        this.#fallbackRequested !== fallbackKey
      ) {
        this.#fallbackRequested = fallbackKey;
        this.dispatchEvent(
          new CustomEvent("try-next-pairing", {
            bubbles: true,
            composed: true,
          }),
        );
      }
    }

    if (
      this.#pendingClearReply &&
      AsyncResult.isSuccess(this.#reply.value) &&
      !AsyncResult.isWaiting(this.#reply.value)
    ) {
      this.#pendingClearReply = false;
      this.#replyDraft = "";

      if (this.#replyInput !== undefined) this.#replyInput.value = "";
    }

    const decoded = AsyncResult.isSuccess(threadResult)
      ? decodeThreadModel(threadResult.value)
      : Option.none<InboxThreadModel>();

    if (Option.isSome(decoded)) {
      const model = decoded.value;
      const title = threadTitle(model.thread);
      const announced = `${this.pairing.id}\0${title}\0${this.externalUrl ?? ""}`;

      if (announced !== this.#lastAnnounced) {
        this.#lastAnnounced = announced;
        this.dispatchEvent(
          new CustomEvent("thread-loaded", {
            detail: {
              title,
              externalUrl: this.externalUrl,
              pairingId: this.pairing.id,
            },
            bubbles: true,
            composed: true,
          }),
        );
      }

      if (model.row?.unread === true) {
        const seq = latestSeq(model.thread);
        const key = `${this.pairing.id}\0${model.thread.thread_id}\0${Option.getOrElse(seq, () => -1)}`;

        if (key !== this.#seenKey) {
          this.#seenKey = key;

          const payload = {
            opened: true,
            ...(Option.isSome(seq) && { through_seq: seq.value }),
          } satisfies Schema.JsonObject;

          registry.set(markInboxThreadSeen, {
            pairingId: this.pairing.id,
            threadId: model.thread.thread_id,
            payload,
          });
        }
      }
    }
  }

  #draftOf(messageId: string, question: InboxQuestion): QuestionDraft {
    const key = draftKey(messageId, question.key);
    const existing = this.#drafts.get(key);

    if (existing !== undefined) return existing;

    return initialQuestionDraft(question);
  }

  #updateDraft(
    messageId: string,
    question: InboxQuestion,
    patch: Partial<QuestionDraft>,
  ) {
    const next: QuestionDraft = {
      ...this.#draftOf(messageId, question),
      ...patch,
    };

    const updated = new Map(this.#drafts);
    updated.set(draftKey(messageId, question.key), next);
    this.#drafts = updated;
    this.requestUpdate();
  }

  #isBusy(): boolean {
    return (
      AsyncResult.isWaiting(this.#reply.value) ||
      AsyncResult.isWaiting(this.#picks.value) ||
      AsyncResult.isWaiting(this.#resolve.value)
    );
  }

  #savePick(message: InboxMessage, question: InboxQuestion) {
    const draft = this.#draftOf(message.id, question);

    if (!draftHasAnswer(question, draft)) return;

    registry.set(saveInboxPicks, {
      pairingId: this.pairing.id,
      messageId: question.message_id ?? message.id,
      payload: {
        questions: [
          {
            key: question.key,
            revision: question.revision ?? 0,
            answer: buildQuestionAnswer(question, draft),
          },
        ],
      },
    });
  }

  #sendAnswer(
    thread: InboxThreadDetail,
    message: InboxMessage,
    question: InboxQuestion,
  ) {
    const draft = this.#draftOf(message.id, question);

    if (!draftHasAnswer(question, draft)) return;

    const seq = latestSeq(thread);

    const payload = {
      questions: [
        {
          key: question.key,
          revision: question.revision ?? 0,
          answer: buildQuestionAnswer(question, draft),
        },
      ],
      with_thread: true,
      ...(Option.isSome(seq) && { seen_through_seq: seq.value }),
    } satisfies Schema.JsonObject;

    registry.set(replyInboxMessage, {
      pairingId: this.pairing.id,
      messageId: question.message_id ?? message.id,
      payload,
    });
  }

  #skipQuestion(
    thread: InboxThreadDetail,
    message: InboxMessage,
    question: InboxQuestion,
  ) {
    const seq = latestSeq(thread);

    const payload = {
      skip: [{ key: question.key }],
      with_thread: true,
      ...(Option.isSome(seq) && { seen_through_seq: seq.value }),
    } satisfies Schema.JsonObject;

    registry.set(replyInboxMessage, {
      pairingId: this.pairing.id,
      messageId: question.message_id ?? message.id,
      payload,
    });
  }

  #sendReply(thread: InboxThreadDetail) {
    const words = this.#replyDraft.trim();
    const picked = pickedQuestionsOf(thread);

    if (words.length === 0 && picked.length === 0) return;

    const target = replyTargetMessageId(thread);
    const seq = latestSeq(thread);

    const payload = {
      with_thread: true,
      ...(words.length > 0 && { words }),
      ...(picked.length > 0 && {
        questions: picked.map((each) => ({
          message_id: each.message_id,
          key: each.key,
          revision: each.revision,
        })),
      }),
      ...(Option.isSome(seq) && { seen_through_seq: seq.value }),
    } satisfies Schema.JsonObject;

    this.#pendingClearReply = true;
    registry.set(replyInboxMessage, {
      pairingId: this.pairing.id,
      messageId: target,
      payload,
    });
  }

  #toggleResolved(thread: InboxThreadDetail) {
    const currentlyResolved =
      thread.resolved_at !== null && thread.resolved_at !== undefined;

    registry.set(resolveInboxThread, {
      pairingId: this.pairing.id,
      messageId: thread.thread_id,
      resolved: !currentlyResolved,
    });
  }

  #renderRecordedAnswer(question: InboxQuestion) {
    const answer = question.answer ?? null;

    if (question.state === "superseded") {
      return html`<p class="muted">No longer applies.</p>`;
    }

    if (answer === null) {
      return html`<p class="muted">
        ${
          question.state === "answered_in_reply"
            ? "Answered in reply."
            : "Closed."
        }
      </p>`;
    }

    if (answer.skipped === true) {
      return html`<p class="muted">Skipped.</p>`;
    }

    const selected = answer.selected ?? [];
    const other = answer.other?.trim() ?? "";
    const text = answer.text?.trim() ?? "";
    const note = answer.note?.trim() ?? "";

    return html`<div class="recorded-answer">
      ${
        selected.length > 0
          ? html`<div class="chip-row">
              ${selected.map(
                (label) =>
                  html`<gw-chip tone="success" icon=${phCheck}
                    >${label}</gw-chip
                  >`,
              )}
            </div>`
          : nothing
      }
      ${other.length > 0 ? html`<div><strong>Other:</strong> ${other}</div>` : nothing}
      ${text.length > 0 ? html`<div>${text}</div>` : nothing}
      ${note.length > 0 ? html`<div class="muted">Note: ${note}</div>` : nothing}
    </div>`;
  }

  #renderActionCard(question: InboxQuestion) {
    const result = question.action_result ?? null;
    const whereUrl = question.action?.where_url ?? null;

    return html`<gw-card heading=${question.prompt}>
      ${
        result !== null
          ? html`<gw-chip
              slot="actions"
              size="xs"
              tone=${result.outcome === "done" ? "success" : "neutral"}
              >${result.outcome}</gw-chip
            >`
          : html`<gw-chip slot="actions" size="xs" tone="warning"
              >Action needed</gw-chip
            >`
      }
      ${
        question.context !== null && question.context !== undefined
          ? html`<p class="question-context">${question.context}</p>`
          : nothing
      }
      ${
        whereUrl !== null
          ? html`<p class="extra-note">
              ${externalLink(whereUrl, question.action?.where ?? whereUrl)}
            </p>`
          : nothing
      }
      ${
        result === null && this.externalUrl !== null
          ? html`<p class="extra-note">
              Handle action items in
              ${externalLink(this.externalUrl, "Plannotator Inbox")}.
            </p>`
          : nothing
      }
    </gw-card>`;
  }

  #renderQuestionInput(
    message: InboxMessage,
    question: InboxQuestion,
    draft: QuestionDraft,
  ) {
    const choices = question.choices ?? [];

    return Match.value(question.kind).pipe(
      Match.when(
        "text",
        () =>
          html`<textarea
            class="text-field"
            aria-label=${question.prompt}
            placeholder=${question.suggested_text ?? "Type your answer…"}
            .value=${draft.text}
            @input=${(event: Event) => {
              if (event.currentTarget instanceof HTMLTextAreaElement) {
                this.#updateDraft(message.id, question, {
                  text: event.currentTarget.value,
                });
              }
            }}
          ></textarea>`,
      ),
      Match.when(
        "multi",
        () =>
          html`<div class="choices">
            ${choices.map((choice) => {
              const checked = draft.selected.includes(choice.label);

              return html`<div class="multi-item">
                <div class="chip-row">
                  <gw-checkbox
                    label=${choice.label}
                    .checked=${checked}
                    @change=${(event: Event) => {
                      if (!(event.currentTarget instanceof GwCheckbox)) return;

                      const next = event.currentTarget.checked
                        ? [...new Set([...draft.selected, choice.label])]
                        : draft.selected.filter(
                            (item) => item !== choice.label,
                          );

                      this.#updateDraft(message.id, question, {
                        selected: next,
                      });
                    }}
                  ></gw-checkbox>
                  ${
                    choice.recommended === true
                      ? html`<gw-chip size="xs" tone="accent"
                          >Recommended</gw-chip
                        >`
                      : nothing
                  }
                </div>
                ${
                  choice.description !== null &&
                  choice.description !== undefined
                    ? html`<p class="multi-desc">${choice.description}</p>`
                    : nothing
                }
              </div>`;
            })}
            <div class="field-wrap">
              <gw-input
                label="Other (optional)"
                size="small"
                placeholder="Add another answer…"
                .value=${draft.other}
                @input=${(event: Event) => {
                  if (event.currentTarget instanceof GwInput) {
                    this.#updateDraft(message.id, question, {
                      other: event.currentTarget.value,
                    });
                  }
                }}
              ></gw-input>
            </div>
          </div>`,
      ),
      Match.orElse(
        () =>
          html`<div
            class="choices"
            role="radiogroup"
            aria-label=${question.prompt}
          >
            ${choices.map((choice) => {
              const selected =
                !draft.useOther && draft.selected[0] === choice.label;

              return html`<button
                type="button"
                class="choice-btn"
                role="radio"
                aria-checked=${selected ? "true" : "false"}
                @click=${() =>
                  this.#updateDraft(message.id, question, {
                    selected: [choice.label],
                    useOther: false,
                  })}
              >
                <span class="choice-top">
                  <span class="choice-label">${choice.label}</span>
                  ${
                    choice.recommended === true
                      ? html`<gw-chip size="xs" tone="accent"
                          >Recommended</gw-chip
                        >`
                      : nothing
                  }
                </span>
                ${
                  choice.description !== null &&
                  choice.description !== undefined
                    ? html`<span class="choice-desc"
                        >${choice.description}</span
                      >`
                    : nothing
                }
                ${
                  (choice.pros !== undefined && choice.pros.length > 0) ||
                  (choice.cons !== undefined && choice.cons.length > 0)
                    ? html`<span class="choice-pros-cons">
                        ${
                          choice.pros !== undefined && choice.pros.length > 0
                            ? html`<span>+ ${choice.pros.join("; ")}</span>`
                            : nothing
                        }
                        ${
                          choice.cons !== undefined && choice.cons.length > 0
                            ? html`<span>- ${choice.cons.join("; ")}</span>`
                            : nothing
                        }
                      </span>`
                    : nothing
                }
              </button>`;
            })}
            <button
              type="button"
              class="choice-btn"
              role="radio"
              aria-checked=${draft.useOther ? "true" : "false"}
              @click=${() =>
                this.#updateDraft(message.id, question, {
                  useOther: true,
                })}
            >
              <span class="choice-label">Other</span>
              <span class="choice-desc">Write your own answer</span>
            </button>
            ${
              draft.useOther
                ? html`<div class="field-wrap">
                    <gw-input
                      label="Your answer"
                      size="small"
                      placeholder="Type your answer…"
                      .value=${draft.other}
                      @input=${(event: Event) => {
                        if (event.currentTarget instanceof GwInput) {
                          this.#updateDraft(message.id, question, {
                            other: event.currentTarget.value,
                          });
                        }
                      }}
                    ></gw-input>
                  </div>`
                : nothing
            }
          </div>`,
      ),
    );
  }

  #renderQuestionCard(
    thread: InboxThreadDetail,
    message: InboxMessage,
    question: InboxQuestion,
  ) {
    if (question.kind === "action") {
      return this.#renderActionCard(question);
    }

    const interactive =
      question.state === "open" || question.state === "picked";

    const draft = this.#draftOf(message.id, question);
    const busy = this.#isBusy();
    const canSend = !busy && draftHasAnswer(question, draft);

    const stateChip = Match.value(question.state).pipe(
      Match.when(
        "picked",
        () =>
          html`<gw-chip slot="actions" size="xs" tone="accent"
            >Picked</gw-chip
          >`,
      ),
      Match.when(
        (state) => state === "sent" || state === "answered_in_reply",
        () =>
          html`<gw-chip slot="actions" size="xs" tone="success"
            >Answered</gw-chip
          >`,
      ),
      Match.when(
        "superseded",
        () =>
          html`<gw-chip slot="actions" size="xs" tone="neutral"
            >Superseded</gw-chip
          >`,
      ),
      Match.when(
        "closed",
        () =>
          html`<gw-chip slot="actions" size="xs" tone="neutral"
            >Closed</gw-chip
          >`,
      ),
      Match.orElse(() => nothing),
    );

    const flags = html`${
      (question.stopped !== null && question.stopped !== undefined) ||
      (question.holds_up !== undefined && question.holds_up.length > 0)
        ? html`<div class="question-flags">
            ${
              question.stopped !== null && question.stopped !== undefined
                ? html`<gw-chip size="xs" tone="danger" icon=${phWarningCircle}
                    >Stopped: ${question.stopped}</gw-chip
                  >`
                : nothing
            }
            ${(question.holds_up ?? []).map(
              (item) =>
                html`<gw-chip size="xs" tone="warning"
                  >Holds up: ${item}</gw-chip
                >`,
            )}
          </div>`
        : nothing
    }`;

    if (!interactive) {
      return html`<gw-card heading=${question.prompt}>
        ${stateChip}
        ${
          question.context !== null && question.context !== undefined
            ? html`<p class="question-context">${question.context}</p>`
            : nothing
        }
        ${this.#renderRecordedAnswer(question)}
      </gw-card>`;
    }

    return html`<gw-card heading=${question.prompt}>
      ${stateChip} ${flags}
      ${
        question.context !== null && question.context !== undefined
          ? html`<p class="question-context">${question.context}</p>`
          : nothing
      }
      ${this.#renderQuestionInput(message, question, draft)}
      <div class="field-wrap">
        <gw-input
          label="Note (optional)"
          size="small"
          placeholder="Add context for the agent…"
          .value=${draft.note}
          @input=${(event: Event) => {
            if (event.currentTarget instanceof GwInput) {
              this.#updateDraft(message.id, question, {
                note: event.currentTarget.value,
              });
            }
          }}
        ></gw-input>
      </div>
      <div class="footer-row" slot="footer">
        <gw-button
          size="small"
          ?disabled=${!canSend}
          ?loading=${AsyncResult.isWaiting(this.#reply.value)}
          icon=${phPaperPlaneRight}
          @click=${() => this.#sendAnswer(thread, message, question)}
          >Send answer</gw-button
        >
        <gw-button
          size="small"
          variant="neutral"
          appearance="outlined"
          ?disabled=${!canSend}
          ?loading=${AsyncResult.isWaiting(this.#picks.value)}
          @click=${() => this.#savePick(message, question)}
          >Save pick</gw-button
        >
        <gw-button
          size="small"
          variant="neutral"
          appearance="plain"
          ?disabled=${busy}
          @click=${() => this.#skipQuestion(thread, message, question)}
          >Skip</gw-button
        >
      </div>
    </gw-card>`;
  }

  #renderMessage(thread: InboxThreadDetail, message: InboxMessage) {
    const isPerson = message.author?.kind === "person";

    const authorLabel = isPerson ? "You" : (message.author?.name ?? "Agent");

    const questions = message.questions ?? [];

    const prose =
      questions.length > 0
        ? stripPlannotatorBlocks(message.body)
        : message.body.trim();

    const attachmentCount = message.attachments?.length ?? 0;
    const hasGuide = message.guide !== undefined && message.guide !== null;
    const createdMs = Date.parse(message.created_at) || 0;

    return html`<article class="message-card ${isPerson ? "person" : ""}">
      <header class="message-head">
        <span class="author">${authorLabel}</span>
        ${createdMs > 0 ? time(createdMs) : nothing}
      </header>
      ${
        prose.length > 0
          ? html`<upkeep-markdown .content=${prose}></upkeep-markdown>`
          : nothing
      }
      ${
        attachmentCount > 0 || hasGuide
          ? html`<p class="extra-note">
              ${icon(phPaperclip)}
              <span>
                ${
                  hasGuide
                    ? "Includes a guided review"
                    : `${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`
                }${
                  this.externalUrl === null
                    ? "."
                    : html` ·
                      ${externalLink(this.externalUrl, "Open in Plannotator")}`
                }
              </span>
            </p>`
          : nothing
      }
      ${
        questions.length > 0
          ? html`<div class="questions">
              ${questions.map((question) =>
                this.#renderQuestionCard(thread, message, question),
              )}
            </div>`
          : nothing
      }
    </article>`;
  }

  #writeError(): string | null {
    for (const result of [
      this.#reply.value,
      this.#picks.value,
      this.#resolve.value,
    ]) {
      if (AsyncResult.isFailure(result)) {
        const err = Option.getOrUndefined(AsyncResult.error(result));

        return errorText(err, "Couldn't send that to the Inbox.");
      }
    }

    return null;
  }

  override render() {
    const threadResult = this.#thread.value;

    if (AsyncResult.isInitial(threadResult)) {
      return html`<p class="muted">Loading thread…</p>`;
    }

    if (AsyncResult.isFailure(threadResult)) {
      const err = Option.getOrUndefined(AsyncResult.error(threadResult));
      const missing = err !== undefined && isNotFound(err);

      return html`<gw-empty-state
        heading=${missing ? "Thread not found" : "Couldn't load thread"}
        description=${
          missing
            ? "The Inbox Upkeep is connected to doesn't list this thread, for example because it belongs to a project that Inbox doesn't have."
            : errorText(
                err,
                "The connected Inbox didn't answer for this thread.",
              )
        }
      >
        ${
          this.externalUrl === null
            ? nothing
            : html`<gw-button
                slot="actions"
                href=${this.externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-external
                icon=${phArrowSquareOut}
                >Open in Plannotator</gw-button
              >`
        }
      </gw-empty-state>`;
    }

    const decoded = decodeThreadModel(threadResult.value);

    if (Option.isNone(decoded)) {
      return html`<gw-empty-state
        heading="Couldn't read thread"
        description="The Inbox returned a thread shape this version of Upkeep doesn't recognise."
      >
        ${
          this.externalUrl === null
            ? nothing
            : html`<gw-button
                slot="actions"
                href=${this.externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-external
                icon=${phArrowSquareOut}
                >Open in Plannotator</gw-button
              >`
        }
      </gw-empty-state>`;
    }

    const model = decoded.value;
    const { thread } = model;

    const resolved =
      thread.resolved_at !== null && thread.resolved_at !== undefined;

    const sectionMark =
      model.row?.section === undefined
        ? undefined
        : inboxSectionMark(model.row.section);

    const picked = pickedQuestionsOf(thread);
    const busy = this.#isBusy();
    const writeErr = this.#writeError();

    const canReply =
      !busy && (this.#replyDraft.trim().length > 0 || picked.length > 0);

    return html`
      <div class="meta-bar">
        <div class="meta-chips">
          ${
            thread.project !== null && thread.project !== undefined
              ? html`<gw-chip size="xs">${thread.project.name}</gw-chip>`
              : nothing
          }
          <gw-chip size="xs" tone="neutral">${this.pairing.name}</gw-chip>
          ${
            resolved
              ? html`<gw-chip size="xs" tone="neutral">Archived</gw-chip>`
              : sectionMark === undefined
                ? nothing
                : html`<gw-chip size="xs" tone=${sectionMark.tone}
                    >${sectionMark.label}</gw-chip
                  >`
          }
        </div>
        <gw-button
          size="xs"
          appearance="plain"
          variant="neutral"
          icon=${resolved ? phArrowCounterClockwise : phArchive}
          ?loading=${AsyncResult.isWaiting(this.#resolve.value)}
          @click=${() => this.#toggleResolved(thread)}
          >${resolved ? "Reopen" : "Archive"}</gw-button
        >
      </div>

      ${
        writeErr === null
          ? nothing
          : html`<gw-alert tone="danger">${writeErr}</gw-alert>`
      }

      <div class="messages">
        ${
          thread.messages.length === 0
            ? html`<p class="muted">No messages in this thread yet.</p>`
            : thread.messages.map((message) =>
                this.#renderMessage(thread, message),
              )
        }
      </div>

      <form
        class="composer"
        @submit=${(event: Event) => {
          event.preventDefault();
          this.#sendReply(thread);
        }}
      >
        <textarea
          class="text-field"
          aria-label="Reply to agent"
          placeholder="Message the agent…"
          .value=${this.#replyDraft}
          ${ref((element) => {
            this.#replyInput =
              element instanceof HTMLTextAreaElement ? element : undefined;
          })}
          @input=${(event: Event) => {
            if (event.currentTarget instanceof HTMLTextAreaElement) {
              this.#replyDraft = event.currentTarget.value;
              this.requestUpdate();
            }
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              canReply
            ) {
              event.preventDefault();
              this.#sendReply(thread);
            }
          }}
        ></textarea>
        <div class="composer-actions">
          <span class="composer-hint">
            ${
              picked.length > 0
                ? `${picked.length} picked answer${picked.length === 1 ? "" : "s"} will be sent with this reply`
                : "Ctrl+Enter to send"
            }
          </span>
          <gw-button
            type="submit"
            size="small"
            icon=${phPaperPlaneRight}
            ?disabled=${!canReply}
            ?loading=${AsyncResult.isWaiting(this.#reply.value)}
            >${picked.length > 0 ? "Send reply & answers" : "Send"}</gw-button
          >
        </div>
      </form>
    `;
  }
}

customElements.define("upkeep-inbox-thread-view", UpkeepInboxThreadView);

export class UpkeepInboxThread extends LitElement {
  static override properties = {
    threadId: { attribute: false },
    pairingId: { attribute: false },
    machine: { attribute: false },
  };

  static override styles = [shared];

  declare threadId: string;

  declare pairingId: string;

  declare machine: string | null;

  constructor() {
    super();
    this.threadId = "";
    this.pairingId = "";
    this.machine = null;
  }

  readonly #pairings = new AtomController(this, () => inboxPairings, always);

  readonly #workers = new AtomController(this, () => agents, always);

  #candidateIndex = 0;

  override willUpdate(changed: PropertyValues) {
    if (
      changed.has("threadId") ||
      changed.has("pairingId") ||
      changed.has("machine")
    ) {
      this.#candidateIndex = 0;
    }
  }

  #candidates(): ReadonlyArray<Api.InboxPairing> {
    const pairings = AsyncResult.isSuccess(this.#pairings.value)
      ? this.#pairings.value.value
      : [];

    return pairingOrder(pairings, this.pairingId, this.machine);
  }

  #externalUrl(pairing: Api.InboxPairing | undefined): string | null {
    if (this.threadId === "") return null;

    if (pairing?.window !== null && pairing?.window !== undefined)
      return Domain.inboxThreadUrl(pairing.window, this.threadId);

    const workers = AsyncResult.isSuccess(this.#workers.value)
      ? this.#workers.value.value
      : [];

    const pairings = AsyncResult.isSuccess(this.#pairings.value)
      ? this.#pairings.value.value
      : [];

    const base = inboxFor(workers, this.machine, pairings);

    return base === null ? null : Domain.inboxThreadUrl(base, this.threadId);
  }

  override render() {
    if (this.threadId === "") return nothing;

    const candidates = this.#candidates();
    const pairing = candidates[this.#candidateIndex] ?? candidates[0];
    const externalUrl = this.#externalUrl(pairing);

    if (pairing === undefined) {
      return html`<gw-empty-state
        heading="No Plannotator Inbox connected"
        description="Connect a Plannotator Inbox from the rail to read and answer threads here."
      >
        ${
          externalUrl === null
            ? nothing
            : html`<gw-button
                slot="actions"
                href=${externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-external
                icon=${phArrowSquareOut}
                >Open in Plannotator</gw-button
              >`
        }
      </gw-empty-state>`;
    }

    const canFallback =
      this.pairingId === "" && this.#candidateIndex + 1 < candidates.length;

    return html`<upkeep-inbox-thread-view
      .pairing=${pairing}
      .threadId=${this.threadId}
      .externalUrl=${externalUrl}
      .canFallback=${canFallback}
      @try-next-pairing=${() => {
        if (this.#candidateIndex + 1 < candidates.length) {
          this.#candidateIndex += 1;
          this.requestUpdate();
        }
      }}
    ></upkeep-inbox-thread-view>`;
  }
}

customElements.define("upkeep-inbox-thread", UpkeepInboxThread);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-inbox-thread": UpkeepInboxThread;
  }
}
