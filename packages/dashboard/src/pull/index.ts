/**
 * The card for a pull request an agent handed in, `<upkeep-pull held=id>`,
 * inside the Review sheet: what Approve would open or change, shown whole, the
 * boxes that are the user's, comments to send back, and once it's answered what
 * was done. It reads and answers the item itself, so it stays after the answer.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { approveLine } from "@upkeep/api/held/pull";
import type {
  Held,
  PullNote,
  ReviewDetail,
} from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { HeldId } from "@upkeep/api/ids";
import type { Whoami } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { DateTime, Effect, Schedule } from "effect";
import { css, html, nothing } from "lit";
import "../diff/index.ts";
import { checkedOf, Sheet, valueOf } from "../search/sheet.ts";
import type { Remote } from "../shell/remote.ts";
import {
  approveLabel,
  blocksOf,
  type Card,
  filled,
  githubText,
  hiddenLine,
  hiddenPlain,
  piecesOf,
  stepsOf,
} from "./view.ts";

interface Read {
  readonly item: Held;
  readonly detail: ReviewDetail | null;
}

/** A comment being written: where it goes. A diff's has a path. */
type Spot = Omit<PullNote, "text">;

const timeOf = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

const whereOf = (spot: Spot) =>
  spot.path === undefined
    ? `Text, line ${spot.line}`
    : `${spot.path}, ${spot.side === "old" ? "removed " : ""}line ${spot.line}`;

export class Pull extends Sheet {
  static override readonly properties = {
    held: {},
    read: { state: true },
    me: { state: true },
    view: { state: true },
    ticked: { state: true },
    notes: { state: true },
    spot: { state: true },
    draft: { state: true },
    feedback: { state: true },
    busy: { state: true },
    failure: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-4);
      min-width: 0;
      overflow-wrap: anywhere;
    }
    header,
    section {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      min-width: 0;
    }
    h3,
    h4,
    p {
      margin: 0;
    }
    .facts,
    .bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2) var(--gw-space-3);
    }
    .bar h4 {
      flex: 1;
    }
    .muted {
      color: var(--gw-color-text-muted);
      font-size: var(--gw-font-size-s);
    }
    .paper {
      border: 1px solid var(--gw-color-border);
      border-radius: var(--gw-radius-m);
      padding: var(--gw-space-3);
    }
    .block {
      display: flex;
      align-items: flex-start;
      gap: var(--gw-space-2);
      min-width: 0;
    }
    .block > :first-child {
      flex: 1;
      min-width: 0;
    }
    .yours {
      border-inline-start: 3px solid var(--gw-color-brand-fill);
      padding-inline-start: var(--gw-space-2);
      margin-block: var(--gw-space-1);
    }
    button.line,
    button.add {
      font: inherit;
      color: inherit;
      background: none;
      border: 0;
      cursor: pointer;
      min-height: var(--gw-target-min);
    }
    button.add {
      min-width: var(--gw-target-min);
      color: var(--gw-color-text-muted);
    }
    button.line {
      display: flex;
      gap: var(--gw-space-2);
      align-items: center;
      width: 100%;
      text-align: start;
      font-family: var(--gw-font-family-mono);
      font-size: var(--gw-font-size-s);
    }
    button.line code {
      white-space: pre-wrap;
    }
    .mark {
      border: 1px solid var(--gw-color-border);
      border-radius: var(--gw-radius-s);
      padding-inline: var(--gw-space-1);
    }
    textarea {
      font: inherit;
      color: inherit;
      background: transparent;
      border: 1px solid var(--gw-color-border);
      border-radius: var(--gw-radius-m);
      padding: var(--gw-space-2);
      min-height: 4lh;
      resize: vertical;
    }
    footer {
      position: sticky;
      bottom: 0;
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      background: var(--gw-color-surface);
      border-top: 1px solid var(--gw-color-border);
      padding-block: var(--gw-space-3);
    }
    footer .answers {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: var(--gw-space-2);
    }
    footer .answers p {
      flex: 1 1 20rem;
    }
  `;

  declare held: HeldId;
  declare private read: Read | "loading" | "failed";
  declare private me: Whoami | undefined;
  declare private view: string;
  declare private ticked: ReadonlySet<number>;
  declare private notes: ReadonlyArray<PullNote>;
  declare private spot: Spot | undefined;
  declare private draft: string;
  declare private feedback: string;
  declare private busy: boolean;
  declare private failure: string | undefined;

  constructor() {
    super();
    this.read = "loading";
    this.view = "drawn";
    this.ticked = new Set();
    this.notes = [];
    this.draft = "";
    this.feedback = "";
    this.busy = false;
  }

  /** Whether something typed would be lost by closing. */
  get unsent() {
    return (
      this.notes.length > 0 ||
      this.draft.trim() !== "" ||
      this.feedback.trim() !== ""
    );
  }

  protected override opened(remote: Remote) {
    this.calls.run(
      remote,
      Effect.flatMap(Infra.Service, (infra) => infra.whoami()).pipe(
        Effect.tap((me) => Effect.sync(() => (this.me = me))),
        Effect.ignore,
      ),
    );
    this.calls.run(
      remote,
      this.load().pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced("3 seconds")),
      ),
    );
  }

  /** The item as it is now; its detail only while something in it can still move. */
  private load() {
    return Effect.gen({ self: this }, function* () {
      const held = yield* HeldService.Service;
      const item = yield* held.get({ held: this.held });
      const last = typeof this.read === "object" ? this.read : undefined;
      const settled =
        last !== undefined &&
        last.item.state === item.state &&
        (item.state === "open" || last.detail?.pull?.outcome !== undefined);
      const detail = settled
        ? last.detail
        : yield* held.detail({ held: this.held });

      this.read = { item, detail };
    }).pipe(
      Effect.tapCause(() =>
        Effect.sync(() => {
          if (this.read === "loading") this.read = "failed";
        }),
      ),
    );
  }

  private answer(choice: "approve" | "revise-resume") {
    const remote = this.remote.value;

    if (remote === undefined || this.busy) return;

    this.busy = true;
    this.failure = undefined;

    const text = this.feedback.trim();

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({
          held: this.held,
          from: "dashboard",
          choice,
          ...(choice === "approve" && {
            ticked: [...this.ticked].sort((a, b) => a - b),
          }),
          ...(choice === "revise-resume" && {
            notes: this.notes,
            ...(text !== "" && { text }),
          }),
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            this.notes = [];
            this.feedback = "";
            this.draft = "";
            this.spot = undefined;
          }),
        ),
        Effect.andThen(this.load()),
        Effect.catch((error) =>
          Effect.sync(() => {
            this.failure =
              "message" in error && typeof error.message === "string"
                ? error.message
                : "It couldn't be answered. It may have been answered already.";
          }),
        ),
        Effect.ensuring(Effect.sync(() => (this.busy = false))),
      ),
    );
  }

  private comment(spot: Spot) {
    this.spot = spot;
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector<HTMLElement>("[data-note]")?.focus(),
    );
  }

  private addNote() {
    const text = this.draft.trim();

    if (this.spot === undefined || text === "") return;

    this.notes = [...this.notes, { ...this.spot, text }];
    this.spot = undefined;
    this.draft = "";
  }

  private signIn() {
    const me = this.me;

    if (me === undefined || me.approves === true) return nothing;

    return html`<gw-alert tone="warning" data-sign-in>
      <strong>This sign-in can't approve a pull request.</strong>
      Upkeep can't tell that you made “${me.name}”, so an agent could have.
      ${
        me.claims === true
          ? "Say which sign-ins are yours, once, in Settings."
          : "In Settings on a sign-in that counts, such as your phone's, press Make this one count."
      }
      This makes a faked approval harder, not impossible.
      <a href="/?sheet=settings">Open Settings</a>
    </gw-alert>`;
  }

  private top(item: Held, card: Card) {
    const edit = card.number !== undefined;

    return html`<header>
      <h3 tabindex="-1" data-heading>${item.title}</h3>
      <p class="facts">
        <span><strong>${card.repo}</strong> into <code>${card.base}</code></span>
        <span>from <code>${card.headRepo}:${card.branch}</code></span>
        ${
          card.commit === undefined
            ? nothing
            : html`<span>commit <code>${card.commit.slice(0, 8)}</code></span>`
        }
        <span>${card.draft ? "A draft" : "Not a draft"}</span>
        ${card.shepherd ? html`<span>Then Shepherd</span>` : nothing}
        ${edit ? html`<span>#${card.number}</span>` : nothing}
      </p>
    </header>`;
  }

  private asked(card: Card) {
    if (card.why === undefined) return nothing;

    return html`<gw-alert tone="warning" data-why>
        <strong>Asked again.</strong> ${card.why}
        ${
          card.replaces === undefined
            ? nothing
            : html`<a href="/?sheet=review&held=${card.replaces}"
                >The card before</a
              >`
        }
      </gw-alert>
      ${
        card.others === undefined
          ? nothing
          : html`<section data-others>
              <h4>Already on the branch</h4>
              <ul>
                ${card.others.commits.map(
                  (commit) =>
                    html`<li>
                      <code>${commit.sha.slice(0, 8)}</code> ${commit.subject}
                    </li>`,
                )}
              </ul>
              ${
                card.others.diff === undefined
                  ? nothing
                  : html`<upkeep-diff .patch=${card.others.diff}></upkeep-diff>`
              }
            </section>`
      }`;
  }

  private compared(card: Card) {
    const before = card.before;

    if (before === undefined) return nothing;

    const rows = [
      ...(before.title === card.title
        ? []
        : [{ name: "Title", was: before.title, now: card.title }]),
      ...(before.base === card.base
        ? []
        : [{ name: "Base branch", was: before.base, now: card.base }]),
    ];
    const now = card.body.split("\n");
    const was = before.body.split("\n");
    const boxes = card.boxes.map((box) => box.label);

    return html`<section data-before>
      <h4>Before and after</h4>
      ${rows.map(
        (row) =>
          html`<p>
            <strong>${row.name}</strong><br />Before: ${row.was}<br />After:
            ${row.now}
          </p>`,
      )}
      ${
        before.body === card.body && boxes.length === 0
          ? nothing
          : html`<details ?open=${before.body !== card.body}>
              <summary>The text before (${was.length} lines, now ${now.length})</summary>
              <pre class="paper">${before.body}</pre>
            </details>`
      }
    </section>`;
  }

  private drawn(card: Card, open: boolean) {
    const blanks = card.blanks ?? [];

    return html`<div class="paper" data-drawn>
      <h3>${card.title}</h3>
      ${blocksOf(card.body, card.boxes).map((block) =>
        block.kind === "box"
          ? html`<div class="block yours" data-box=${block.line}>
              <gw-checkbox
                ?checked=${this.ticked.has(block.line)}
                ?disabled=${!open}
                @change=${(event: Event) => {
                  const ticked = new Set(this.ticked);

                  if (checkedOf(event)) ticked.add(block.line);
                  else ticked.delete(block.line);

                  this.ticked = ticked;
                }}
              >
                <gw-markdown
                  .content=${githubText(block.label, card.repo, blanks)}
                ></gw-markdown>
                <span class="muted">Yours to tick</span>
              </gw-checkbox>
              ${open ? this.adder({ line: block.line }) : nothing}
            </div>`
          : html`<div class="block">
              <gw-markdown
                .content=${githubText(block.text, card.repo, blanks)}
              ></gw-markdown>
              ${open ? this.adder({ line: block.line }) : nothing}
            </div>`,
      )}
    </div>`;
  }

  private adder(spot: Spot) {
    return html`<button
      class="add"
      type="button"
      aria-label="Comment on ${whereOf(spot).toLowerCase()}"
      title="Comment"
      @click=${() => this.comment(spot)}
    >
      +
    </button>`;
  }

  private source(card: Card, open: boolean) {
    const line = (text: string) =>
      piecesOf(text).map((piece) =>
        piece.kind === "text"
          ? piece.text
          : html`<span class="mark"
              >${piece.kind === "unseen" ? piece.code : `blank: ${piece.name}`}</span
            >`,
      );

    return html`<div class="paper" data-source>
      <p class="muted">Title</p>
      <code>${line(card.title)}</code>
      <p class="muted">Text. Press a line to comment on it.</p>
      ${card.body.split("\n").map(
        (text, index) =>
          html`<button
            class="line"
            type="button"
            data-line=${index + 1}
            ?disabled=${!open}
            @click=${() => this.comment({ line: index + 1 })}
          >
            <span class="muted">${index + 1}</span><code>${line(text)}</code>
          </button>`,
      )}
    </div>`;
  }

  private text(card: Card, open: boolean) {
    return html`<section data-text>
      <div class="bar">
        <h4>Text</h4>
        <gw-segmented
          label="How the text is shown"
          .options=${[
            { value: "drawn", label: "As GitHub shows it" },
            { value: "source", label: "Source" },
          ]}
          .value=${this.view}
          @change=${(event: Event) => (this.view = valueOf(event))}
        ></gw-segmented>
      </div>
      <p class=${hiddenPlain(card) ? "muted" : ""} data-hidden>
        ${hiddenLine(card)}
      </p>
      ${(card.blanks ?? []).map(
        (blank) =>
          html`<p class="muted" data-blank=${blank.name}>
            Blank “${blank.name}”:
            ${
              filled(blank) ??
              `the number of the pull request from ${blank.headRepo}:${blank.branch} into ${blank.repo}. It's sent empty and filled in once that one is open.`
            }
          </p>`,
      )}
      ${this.view === "source" ? this.source(card, open) : this.drawn(card, open)}
    </section>`;
  }

  private changes(detail: ReviewDetail, card: Card, open: boolean) {
    if (detail.diff === undefined || detail.diff === "") return nothing;

    const commits = detail.commits ?? [];
    const files = card.files ?? [];

    return html`<section data-changes>
      <h4>Changes</h4>
      <p class="muted">
        ${commits.length} ${commits.length === 1 ? "commit" : "commits"},
        ${files.length} ${files.length === 1 ? "file" : "files"}${
          open ? ". Press a line to comment." : ""
        }
      </p>
      <ul>
        ${commits.map(
          (commit) =>
            html`<li><code>${commit.sha.slice(0, 8)}</code> ${commit.subject}</li>`,
        )}
      </ul>
      <upkeep-diff
        .patch=${detail.diff}
        ?commentable=${open}
        @line-pressed=${(event: CustomEvent<Spot>) => this.comment(event.detail)}
      ></upkeep-diff>
      ${
        open
          ? html`<div class="bar">
              ${files.map(
                (file) =>
                  html`<gw-button
                    appearance="outlined"
                    variant="neutral"
                    @click=${() =>
                      this.comment({ path: file.path, side: "new", line: 1 })}
                    >Comment on ${file.path.split("/").at(-1)}</gw-button
                  >`,
              )}
            </div>`
          : nothing
      }
    </section>`;
  }

  private comments(open: boolean) {
    const spot = this.spot;

    return html`${
      this.notes.length === 0
        ? nothing
        : html`<section data-notes>
            <h4>Your comments</h4>
            ${this.notes.map(
              (note) =>
                html`<div class="block">
                  <p><span class="muted">${whereOf(note)}</span><br />${note.text}</p>
                  <gw-button
                    appearance="outlined"
                    variant="neutral"
                    @click=${() => {
                      this.notes = this.notes.filter((each) => each !== note);
                    }}
                    >Remove</gw-button
                  >
                </div>`,
            )}
          </section>`
    }
    ${
      !open || spot === undefined
        ? nothing
        : html`<section data-composer>
            <label for="note">${whereOf(spot)}</label>
            ${
              spot.path === undefined
                ? nothing
                : html`<gw-input
                    label="Line"
                    type="number"
                    .value=${String(spot.line)}
                    @input=${(event: Event) => {
                      const line = Number(valueOf(event));

                      if (Number.isInteger(line) && line > 0)
                        this.spot = { ...spot, line };
                    }}
                  ></gw-input>`
            }
            <textarea
              id="note"
              data-note
              .value=${this.draft}
              @input=${(event: Event) => {
                if (event.target instanceof HTMLTextAreaElement)
                  this.draft = event.target.value;
              }}
            ></textarea>
            <div class="bar">
              <gw-button
                appearance="filled"
                variant="neutral"
                ?disabled=${this.draft.trim() === ""}
                @click=${() => this.addNote()}
                >Add comment</gw-button
              >
              <gw-button
                appearance="outlined"
                variant="neutral"
                @click=${() => {
                  this.spot = undefined;
                  this.draft = "";
                }}
                >Cancel</gw-button
              >
            </div>
          </section>`
    }`;
  }

  private nextBox() {
    const next = [
      ...this.renderRoot.querySelectorAll<HTMLElement>("[data-box]"),
    ].find((box) => !this.ticked.has(Number(box.dataset.box)));

    next?.scrollIntoView({ block: "center" });
    next?.querySelector<HTMLElement>("gw-checkbox")?.focus();
  }

  private footer(card: Card) {
    const boxes = card.boxes.length;
    const unsent = this.notes.length > 0 || this.draft.trim() !== "";
    const nothingToSay = this.notes.length === 0 && this.feedback.trim() === "";

    return html`<textarea
        aria-label="Feedback on the whole pull request"
        placeholder="Feedback on the whole of it"
        data-feedback
        .value=${this.feedback}
        @input=${(event: Event) => {
          if (event.target instanceof HTMLTextAreaElement)
            this.feedback = event.target.value;
        }}
      ></textarea>
      <footer>
        ${
          boxes === 0
            ? nothing
            : html`<div class="bar">
                <p>
                  <strong>${this.ticked.size} of ${boxes}</strong> of your boxes
                  ticked. Empty ones stay empty.
                </p>
                <gw-button
                  appearance="outlined"
                  variant="neutral"
                  ?disabled=${this.ticked.size === boxes}
                  @click=${() => {
                    this.view = "drawn";
                    void this.updateComplete.then(() => this.nextBox());
                  }}
                  >Next box</gw-button
                >
              </div>`
        }
        ${
          this.failure === undefined
            ? nothing
            : html`<p role="alert" data-failed>${this.failure}</p>`
        }
        <div class="answers">
          <p class="muted" data-line-approve>Approve: ${approveLine(card)}.</p>
          <gw-button
            appearance="outlined"
            variant="neutral"
            data-answer="revise-resume"
            ?disabled=${this.busy || nothingToSay}
            @click=${() => this.answer("revise-resume")}
            >Send feedback</gw-button
          >
          <gw-button
            appearance="accent"
            variant="brand"
            data-answer="approve"
            ?loading=${this.busy}
            ?disabled=${unsent || this.feedback.trim() !== "" || this.me?.approves !== true}
            @click=${() => this.answer("approve")}
            >${approveLabel(boxes, this.ticked.size)}</gw-button
          >
        </div>
      </footer>`;
  }

  /** What became of it: each step, then the number, or why it asks again. */
  private answered(item: Held, card: Card) {
    const outcome = card.outcome;
    const answer = item.answer;

    if (item.state === "open") return nothing;

    if (answer?.choice !== "approve")
      return html`<gw-alert tone="info" data-closed>
        ${
          answer?.choice === "revise-resume"
            ? "Your feedback was sent to the agent. Nothing was pushed or changed."
            : "This card is closed. Nothing was pushed or changed."
        }
      </gw-alert>`;

    const from = answer.device === undefined ? "" : `, from “${answer.device}”`;

    return html`<section data-after aria-live="polite">
      <p class="muted">Approved at ${timeOf(answer.at)}${from}</p>
      <ul>
        ${stepsOf(card).map(
          (step) =>
            html`<li data-step=${step.id}>
              ${step.label}:
              ${step.at === undefined ? "not yet" : `done at ${timeOf(step.at)}`}
            </li>`,
        )}
      </ul>
      ${
        outcome === undefined
          ? nothing
          : outcome._tag === "Done"
            ? html`<gw-alert tone="success" data-done>
                <a href=${outcome.url} target="_blank" rel="noreferrer"
                  >${card.repo}#${outcome.number}</a
                >
                ${card.number === undefined ? "opened" : "changed"} at
                ${timeOf(outcome.at)}${from}. ${outcome.note ?? ""}
              </gw-alert>`
            : html`<gw-alert tone="warning" data-again>
                ${outcome.why}
                <a href="/?sheet=review&held=${outcome.held}">See the new card</a>
              </gw-alert>`
      }
    </section>`;
  }

  override render() {
    const read = this.read;

    if (read === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
        aria-label="Loading the item"
      ></gw-skeleton-lines>`;

    const card: Card | undefined =
      read === "failed" ? undefined : read.detail?.pull;

    if (read === "failed" || read.detail === null || card === undefined)
      return html`<gw-empty-state heading="Nothing waiting here" data-gone
        >This item has been answered, or it's gone. Decisions lists what is
        waiting.</gw-empty-state
      >`;

    const { item, detail } = read;
    const open = item.state === "open";

    return html`${open ? this.signIn() : this.answered(item, card)}
      ${this.top(item, card)} ${this.asked(card)} ${this.compared(card)}
      ${
        detail.agentSummary === undefined
          ? nothing
          : html`<section data-explained>
              <h4>What the agent says it does</h4>
              <gw-markdown .content=${detail.agentSummary}></gw-markdown>
            </section>`
      }
      ${this.text(card, open)} ${this.changes(detail, card, open)}
      ${this.comments(open)} ${open ? this.footer(card) : nothing}`;
  }
}

if (customElements.get("upkeep-pull") === undefined)
  customElements.define("upkeep-pull", Pull);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-pull": Pull;
  }
}
