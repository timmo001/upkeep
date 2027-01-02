/**
 * The card for a pull request an agent handed in, or for its own
 * `gh.pr_create` or `gh.pr_edit` waiting on a permission, `<upkeep-pull
 * held=id>`, inside the Review sheet: what Approve or Allow would open or
 * change, shown whole, the boxes that are the user's, comments to send back,
 * and once it's answered what was done. It reads and answers the item itself,
 * so it stays after the answer.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  approveLine,
  changed,
  saidOf,
  seenOf,
  tick,
} from "@upkeep/api/held/pull";
import type {
  Held,
  PullCard,
  PullNote,
  ReviewDetail,
} from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { HeldId } from "@upkeep/api/ids";
import type { Whoami } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { DateTime, Effect, Predicate, Schedule, Struct } from "effect";
import { html, nothing, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { type LineComment, type LineSpot, spotKey } from "../diff/comments.ts";
import { UpkeepDiff } from "../diff/index.ts";
import { sizeLabel } from "../chat/attachments.ts";
import { explainedFiles } from "../review/code.ts";
import { unified, wholePage } from "../review/diff.ts";
import { checkedOf, Sheet, valueOf } from "../search/sheet.ts";
import { movingContext } from "../shell/moves.ts";
import { named, namedStyles } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import type { Remote } from "../shell/remote.ts";
import { pullStyles } from "./styles.ts";
import {
  alsoOf,
  blocksOf,
  callAnswers,
  endedLine,
  filled,
  githubText,
  hiddenLine,
  piecesOf,
  plainOf,
  referencesOf,
  stepsOf,
  unpictured,
} from "./view.ts";

interface Read {
  readonly item: Held;
  readonly detail: ReviewDetail | null;
  /** The card this one asks again for, and how many of its boxes were ticked. */
  readonly first?: { readonly card: PullCard; readonly ticked: number };
}

const timeOf = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

const dayOf = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleDateString([], {
    day: "numeric",
    month: "long",
  });

const textKey = (line: number) => `text:${line}`;

// One array for a diff nobody explained, so it isn't split again each draw
const unexplained: ReturnType<typeof explainedFiles> = [];

/** An agent's words drawn as they are, with anything unseen in them marked. */
const shown = (text: string) =>
  piecesOf(text).map((piece) =>
    piece.kind === "text"
      ? piece.text
      : html`<span class="mark"
          >${piece.kind === "unseen" ? piece.code : `blank: ${piece.name}`}</span
        >`,
  );

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const short = (sha: string) => sha.slice(0, 7);

const baseName = (path: string) => path.split("/").at(-1) ?? path;

const counts = (file: {
  readonly added?: number;
  readonly removed?: number;
}) =>
  file.added === undefined && file.removed === undefined
    ? "Not shown"
    : `+${file.added ?? 0} −${file.removed ?? 0}`;

export class Pull extends Sheet {
  static override readonly properties = {
    held: {},
    read: { state: true },
    me: { state: true },
    names: { state: true },
    view: { state: true },
    ticked: { state: true },
    notes: { state: true },
    hint: { state: true },
    at: { state: true },
    busy: { state: true },
    failure: { state: true },
  };

  static override readonly styles = [pullStyles, namedStyles];

  declare held: HeldId;
  declare private read: Read | "loading" | "failed";
  declare private me: Whoami | undefined;
  declare private names: ReadonlyMap<string, string>;
  declare private view: string;
  declare private ticked: ReadonlySet<number>;
  /** By where they are; an empty one is a field just opened. */
  declare private notes: ReadonlyMap<string, PullNote>;
  declare private hint: boolean;
  /** The line of the text the arrows are on. */
  declare private at: number;
  declare private busy: boolean;
  /** The answer on its way. */
  private pressed: string | undefined;
  declare private failure: string | undefined;

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  constructor() {
    super();
    this.read = "loading";
    this.names = new Map();
    this.view = "drawn";
    this.ticked = new Set();
    this.notes = new Map();
    this.hint = false;
    this.at = 0;
    this.busy = false;

    // On a phone the answers' footer would cover the comment being typed
    const uncover = (event: Event) => {
      const field = event.composedPath()[0];

      if (!(field instanceof HTMLTextAreaElement)) return;

      // Next frame: a new line comment isn't laid out as it takes focus
      requestAnimationFrame(() => {
        const footer = this.renderRoot.querySelector("footer");

        if (
          footer !== null &&
          field.getBoundingClientRect().bottom >
            footer.getBoundingClientRect().top
        )
          field.scrollIntoView({ block: "center" });
      });
    };

    this.addEventListener("focusin", uncover);
    this.addEventListener("input", uncover);
  }

  /** Whether something typed would be lost by closing. */
  get unsent() {
    return this.typed().length > 0;
  }

  private typed() {
    return [...this.notes.values()].filter((note) => note.text.trim() !== "");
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
      Effect.flatMap(Coordinators.Service, (coordinators) =>
        coordinators.list(),
      ).pipe(
        Effect.tap((list) =>
          Effect.sync(() => {
            this.names = new Map(list.map((each) => [each.id, each.name]));
          }),
        ),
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

  /** The item as it is now; its detail again only while something in it can still move, or when `fresh`. */
  private load(fresh = false) {
    return Effect.gen({ self: this }, function* () {
      const held = yield* HeldService.Service;
      const item = yield* held.get({ held: this.held });

      const last =
        this.read === "loading" || this.read === "failed"
          ? undefined
          : this.read;

      const settled =
        !fresh &&
        last !== undefined &&
        last.item.state === item.state &&
        (item.state === "open" ||
          item.answer?.choice !== "approve" ||
          last.detail?.pull?.outcome !== undefined);

      if (settled) {
        this.read = { ...last, item };

        return;
      }

      const detail = yield* held.detail({ held: this.held });
      const replaces = detail?.pull?.replaces;
      let first = last?.first;

      if (first === undefined && replaces !== undefined) {
        const card = (yield* held.detail({ held: replaces }))?.pull;
        const answer = (yield* held.get({ held: replaces })).answer;

        if (card !== undefined)
          first = { card, ticked: answer?.ticked?.length ?? 0 };
      }

      this.read = { item, detail, ...(first !== undefined && { first }) };
    }).pipe(
      Effect.tapCause(() =>
        Effect.sync(() => {
          if (this.read === "loading") this.read = "failed";
        }),
      ),
    );
  }

  private answer(
    card: PullCard,
    choice: "approve" | "revise-resume" | "allow-once" | "deny",
  ) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy) return;

    this.busy = true;
    this.pressed = choice;
    this.failure = undefined;

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({
          held: this.held,
          from: "dashboard",
          choice,
          ...(choice === "approve" || choice === "allow-once"
            ? { seen: seenOf(card) }
            : { notes: this.typed() }),
          ...(choice === "approve" && {
            ticked: card.boxes
              .map((box) => box.line)
              .filter((line) => this.ticked.has(line)),
          }),
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            this.notes = new Map();
          }),
        ),
        Effect.andThen(this.load()),
        Effect.catch((error) =>
          Effect.sync(() => {
            this.failure =
              "message" in error && Predicate.isString(error.message)
                ? error.message
                : "It couldn't be answered. It may have been answered already.";
          }).pipe(Effect.andThen(this.load(true)), Effect.ignore),
        ),
        Effect.ensuring(Effect.sync(() => (this.busy = false))),
      ),
    );
  }

  // Comments

  /** Opens a comment's field, and drops any other left empty. */
  private comment(key: string, note: Omit<PullNote, "text">) {
    const notes = new Map(
      [...this.notes].filter(([, each]) => each.text !== ""),
    );

    if (!notes.has(key)) notes.set(key, { ...note, text: "" });

    this.notes = notes;
    this.hint = false;
  }

  private typeNote(key: string, note: PullNote) {
    this.notes = new Map(this.notes).set(key, note);
  }

  private commentText(line: number) {
    const key = textKey(line);

    this.comment(key, { line });
    void this.updateComplete.then(() => {
      const field = this.renderRoot.querySelector(
        `textarea[data-key="${key}"]`,
      );

      if (field instanceof HTMLTextAreaElement) field.focus();
    });
  }

  private commentLine(spot: LineSpot, diff: EventTarget | null) {
    this.comment(spotKey(spot), spot);

    if (diff instanceof UpkeepDiff)
      void this.updateComplete.then(async () => {
        await diff.updateComplete;
        diff.focusComment(spot);
      });
  }

  /** The fields under the text's lines from `from` up to `to`. */
  private fields(from: number, to: number) {
    return [...this.notes].flatMap(([key, note]) =>
      note.path !== undefined || note.line < from || note.line >= to
        ? []
        : [
            keyed(
              key,
              html`<textarea
                rows="2"
                data-key=${key}
                aria-label="Comment on line ${note.line} of the text"
                placeholder="Comment on this"
                .value=${note.text}
                @input=${(event: Event) => {
                  if (event.target instanceof HTMLTextAreaElement)
                    this.typeNote(
                      key,
                      Struct.assign(note, { text: event.target.value }),
                    );
                }}
              ></textarea>`,
            ),
          ],
    );
  }

  /** The text's pieces or lines are one tab stop, moved between with the arrows. */
  private readonly onTextKey = (event: KeyboardEvent) => {
    const row = event.target;

    if (!(row instanceof HTMLElement) || row.dataset.line === undefined) return;

    const rows = [
      ...this.renderRoot.querySelectorAll("[data-text-rows] [data-line]"),
    ].flatMap((each) => (each instanceof HTMLElement ? [each] : []));

    const at = rows.indexOf(row);

    const to = {
      ArrowDown: rows[at + 1],
      ArrowUp: rows[at - 1],
      Home: rows[0],
      End: rows.at(-1),
    }[event.key];

    if (to !== undefined) {
      this.at = Number(to.dataset.line);
      to.focus();
    } else if (
      (event.key === "Enter" || event.key === " ") &&
      row.tagName !== "BUTTON"
    )
      this.commentText(Number(row.dataset.line));
    else if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    event.preventDefault();
    event.stopPropagation();
  };

  // The parts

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
      <a href="/?sheet=settings&section=access">Open Settings</a>
    </gw-alert>`;
  }

  private top(
    item: Held,
    detail: ReviewDetail,
    card: PullCard,
    title: string,
    facts: TemplateResult,
  ) {
    const machine = this.moving.value?.machines.find(
      (each) => each.id === detail.machine,
    )?.name;

    return html`<header>
      <p class="meta">
        <gw-chip size="xs">Pull request</gw-chip>
        ${
          card.why === undefined
            ? nothing
            : html`<gw-chip size="xs" tone="warning">Asked again</gw-chip>`
        }
        <span
          >${named(
            markFor(
              this.marks.value,
              item.coordinator,
              this.names.get(item.coordinator) ?? item.coordinator,
            ),
            this.names.get(item.coordinator) ?? item.coordinator,
          )}</span
        >
        ${machine === undefined ? nothing : html`<span>${machine}</span>`}
      </p>
      <h2 tabindex="-1" data-heading>${title}</h2>
      <p class="facts">${facts}</p>
    </header>`;
  }

  private repoNamed(repo: string) {
    return named(markFor(this.marks.value, repo, repo), repo);
  }

  private headFacts(card: PullCard) {
    return html`<span
        ><strong>${this.repoNamed(card.repo)}</strong> into
        <code>${card.base}</code></span
      >${
        // An edit's head isn't known when GitHub couldn't be read
        card.branch === ""
          ? nothing
          : html`<span>from <code>${card.headRepo}:${card.branch}</code></span>`
      }${
        card.commit === undefined
          ? nothing
          : html`<span>commit <code>${short(card.commit)}</code></span>`
      }${
        // An agent's edit doesn't say whether it's a draft
        card.call !== undefined && card.number !== undefined
          ? nothing
          : html`<span>${card.draft ? "Draft" : "Not a draft"}</span>`
      }`;
  }

  /** The labels, people and files an agent's own call sends with it: the files by name, size and alt text. */
  private also(card: PullCard) {
    const { call } = card;

    if (call === undefined) return nothing;

    const lists = alsoOf(call);
    const files = call.attachments ?? [];

    return lists.length === 0 && files.length === 0
      ? nothing
      : html`<section data-also>
          <h3>Also in this call</h3>
          <ul>
            ${lists.map(
              ({ name, values }) =>
                html`<li>
                  ${name}:
                  ${values.map(
                    (value, index) =>
                      html`${index === 0 ? "" : ", "}<code
                          >${shown(value)}</code
                        >`,
                  )}
                </li>`,
            )}
            ${files.map(
              (file) =>
                html`<li data-attachment>
                  Attaches <code>${shown(baseName(file.path))}</code>,
                  ${sizeLabel(file.size)},
                  ${
                    file.alt === undefined || file.alt === ""
                      ? "no alt text"
                      : html`alt text “${shown(file.alt)}”`
                  }
                </li>`,
            )}
          </ul>
          ${
            files.length === 0 || call.uploadRepository === undefined
              ? nothing
              : html`<p class="muted">
                  Files are uploaded to ${call.uploadRepository}.
                </p>`
          }
        </section>`;
  }

  private explained(detail: ReviewDetail) {
    const said = saidOf(detail);

    return said === undefined
      ? nothing
      : html`<section data-explained>
          <h3>What the agent says it does</h3>
          <gw-markdown .content=${said}></gw-markdown>
        </section>`;
  }

  private drawn(card: PullCard, open: boolean, whole: boolean) {
    const references = referencesOf(card.body);

    const markdown = (text: string) =>
      githubText(
        unpictured(
          references === "" ? text : `${text}\n\n${references}`,
          card.call?.attachments ?? [],
        ),
        card.repo,
        card.blanks,
      );

    const blocks = blocksOf(card.body, card.boxes);
    const first = blocks.find((block) => block.kind === "text")?.line;

    return blocks.map((block, index) => {
      const next = blocks[index + 1]?.line ?? Number.POSITIVE_INFINITY;

      if (block.kind === "box") {
        const on = this.ticked.has(block.line);

        return html`<div class="yours" data-box=${block.line}>
            ${this.box(block.line, block.label, markdown(block.label), !open || !whole)}
            <span class="tag">${on ? "Ticked by you" : "Yours to tick"}</span>
          </div>
          ${this.fields(block.line, next)}`;
      }

      return html`<div
          class="piece"
          style="margin-inline-start: calc(${block.indent} * var(--gw-space-4))"
          data-line=${block.line}
          tabindex=${open ? (block.line === (this.at || first) ? "0" : "-1") : nothing}
          title=${open ? "Press to comment" : nothing}
          @click=${(event: Event) => {
            const onLink = event
              .composedPath()
              .some((each) => each instanceof HTMLAnchorElement);

            if (open && !onLink) this.commentText(block.line);
          }}
        >
          <gw-markdown .content=${markdown(block.text)}></gw-markdown>
        </div>
        ${this.fields(block.line, next)}`;
    });
  }

  private source(card: PullCard, open: boolean) {
    const ticked = tick(card.body, [...this.ticked]);

    const line = (text: string) =>
      piecesOf(text).map((piece) =>
        piece.kind === "text"
          ? piece.text
          : html`<span class="mark"
              >${piece.kind === "unseen" ? piece.code : `blank: ${piece.name}`}</span
            >`,
      );

    return html`<div class="source">
      ${ticked.split("\n").map((text, index) => {
        const number = index + 1;

        return html`<button
            class="line"
            type="button"
            data-line=${number}
            tabindex=${number === (this.at || 1) ? "0" : "-1"}
            aria-label="Comment on line ${number}: ${text}"
            ?disabled=${!open}
            @click=${() => this.commentText(number)}
          >
            <span class="no">${number}</span
            ><span class="code">${line(text)}</span>
          </button>
          ${this.fields(number, number + 1)}`;
      })}
    </div>`;
  }

  /** One of the user's boxes beside its text; pressing either ticks it. */
  private box(
    line: number,
    label: string,
    markdown: string,
    disabled: boolean,
  ) {
    return html`<div
      class="check"
      @click=${(event: Event) => {
        const onControl = event
          .composedPath()
          .some(
            (each) =>
              each instanceof HTMLAnchorElement || each instanceof GwCheckbox,
          );

        if (!disabled && !onControl) this.tickBox(line, !this.ticked.has(line));
      }}
    >
      <gw-checkbox
        label=${plainOf(label)}
        label-hidden
        ?checked=${this.ticked.has(line)}
        ?disabled=${disabled}
        @change=${(event: Event) => this.tickBox(line, checkedOf(event))}
      ></gw-checkbox>
      <gw-markdown .content=${markdown}></gw-markdown>
    </div>`;
  }

  private tickBox(line: number, on: boolean) {
    const ticked = new Set(this.ticked);

    if (on) ticked.add(line);
    else ticked.delete(line);

    this.ticked = ticked;
  }

  /** `whole` is the text as part of the card, its title above and its boxes there to tick. */
  private text(card: PullCard, open: boolean, whole = true) {
    const title = shown(card.title);

    return html`<section id="text" data-text>
      <div class="head">
        <h3>Text</h3>
        <gw-segmented
          label="How to show the text"
          .options=${[
            { value: "drawn", label: "As GitHub shows it" },
            { value: "source", label: "Source" },
          ]}
          .value=${this.view}
          @change=${(event: Event) => {
            this.at = 0;
            this.view = valueOf(event);
          }}
        ></gw-segmented>
      </div>
      <p class="muted" data-hidden>${hiddenLine(card)}</p>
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
      <div class="paper" data-text-rows @keydown=${this.onTextKey}>
        ${whole ? html`<p class="title">${title}</p>` : nothing}
        ${this.view === "source" ? this.source(card, open) : this.drawn(card, open, whole)}
      </div>
    </section>`;
  }

  private diff(patch: string, open: boolean, detail?: ReviewDetail) {
    const comments: ReadonlyArray<LineComment> = [
      ...this.notes.values(),
    ].flatMap(({ path, side, line, text }) =>
      path === undefined || side === undefined
        ? []
        : [{ path, side, line, text }],
    );

    return html`<upkeep-diff
      .patch=${patch}
      .explained=${detail === undefined ? unexplained : explainedFiles(detail)}
      ?commentable=${open}
      .comments=${comments}
      @line-pressed=${(event: CustomEvent<LineSpot>) =>
        this.commentLine(event.detail, event.currentTarget)}
      @comment-typed=${(event: CustomEvent<LineComment>) =>
        this.typeNote(spotKey(event.detail), event.detail)}
    ></upkeep-diff>`;
  }

  private changes(detail: ReviewDetail, card: PullCard, open: boolean) {
    const patch = detail.diff ?? "";

    // An agent's own call can go without its diff, and says why
    if (patch === "" && card.noDiff === undefined) return nothing;

    const commits = detail.commits ?? [];
    const files = card.files ?? [];

    return html`<section id="changes" data-changes>
      <h3>
        ${card.replaces === undefined ? "Changes" : "The agent's change"}
        ${
          commits.length === 0 && files.length === 0
            ? nothing
            : html`<small
                >${plural(commits.length, "commit")},
                ${plural(files.length, "file")}.${open && patch !== "" ? " Press a line to comment." : ""}</small
              >`
        }
      </h3>
      ${
        commits.length < 2
          ? nothing
          : html`<ul>
              ${commits.map(
                (commit) =>
                  html`<li>
                    <code>${short(commit.sha)}</code> ${commit.subject}
                  </li>`,
              )}
            </ul>`
      }
      ${
        patch === ""
          ? html`<p class="muted" data-no-diff>${card.noDiff}</p>`
          : this.diff(patch, open, detail)
      }
    </section>`;
  }

  // Where the parts are

  private jump(id: string) {
    this.renderRoot.querySelector(`#${id}`)?.scrollIntoView({ block: "start" });
  }

  private reveal(path: string) {
    const diff = this.renderRoot.querySelector("#changes upkeep-diff");

    this.jump("changes");

    if (diff instanceof UpkeepDiff) diff.reveal(path);
  }

  private nextBox() {
    this.view = "drawn";
    void this.updateComplete.then(() => {
      const next = [...this.renderRoot.querySelectorAll("[data-box]")]
        .flatMap((box) => (box instanceof HTMLElement ? [box] : []))
        .find((box) => !this.ticked.has(Number(box.dataset.box)));

      next?.scrollIntoView({ block: "center" });

      const input = next?.querySelector("gw-checkbox input");

      if (input instanceof HTMLElement) input.focus();
    });
  }

  private parted(card: PullCard, first: Read["first"], page: TemplateResult) {
    const files = card.files ?? [];
    const others = card.others?.commits.length ?? 0;

    const textRow = {
      name: "Pull request text",
      sub:
        first !== undefined
          ? first.card.body === card.body && first.card.title === card.title
            ? "unchanged"
            : "changed"
          : // Nothing to tick on an agent's own call
            card.call === undefined
            ? `${this.ticked.size} of your ${plural(card.boxes.length, "box", "boxes")} ticked`
            : "As it's sent",
      go: () => this.jump("text"),
    };

    const fileRows = files.map((file) => ({
      name: baseName(file.path),
      sub: counts(file),
      go: () => this.reveal(file.path),
    }));

    const rows =
      card.replaces === undefined
        ? [textRow, ...fileRows]
        : [
            {
              name: "Since your approval",
              sub: `${plural(others, "commit")} that ${others === 1 ? "isn't" : "aren't"} the agent's`,
              go: () => this.jump("since"),
            },
            ...fileRows,
            textRow,
          ];

    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);

    return html`<div class="split">
      <nav class="rows" aria-label="Parts of this pull request">
        ${rows.map(
          (row) =>
            html`<button type="button" @click=${row.go}>
              <span>${row.name}</span><small>${row.sub}</small>
            </button>`,
        )}
      </nav>
      <div class="page">
        <p class="jumps">
          <button type="button" @click=${() => this.jump("text")}>Text</button>
          ${
            card.boxes.length === 0
              ? nothing
              : html`<button type="button" @click=${() => this.nextBox()}>
                  Your ${plural(card.boxes.length, "box", "boxes")}
                </button>`
          }
          ${
            files.length === 0 && card.call !== undefined
              ? card.noDiff === undefined
                ? nothing
                : html`<button
                    type="button"
                    @click=${() => this.jump("changes")}
                  >
                    Changes
                  </button>`
              : html`<button type="button" @click=${() => this.jump("changes")}>
                  ${plural(files.length, "file")} +${added} −${removed}
                </button>`
          }
        </p>
        ${page}
      </div>
    </div>`;
  }

  private askedAgain(card: PullCard, first: Read["first"]) {
    if (card.why === undefined) return nothing;

    const was = first?.card;

    return html`<gw-alert tone="warning" data-why>
        <strong
          >${card.number === undefined ? "Not opened." : "Not changed."}${
            was?.steps?.pushed === undefined ? " Nothing was pushed." : ""
          }</strong
        ><br />${card.why}
        ${
          card.replaces === undefined
            ? nothing
            : html`<a href="/?sheet=review&held=${card.replaces}"
                >The first card</a
              >`
        }
      </gw-alert>
      ${
        card.others === undefined && was === undefined
          ? nothing
          : html`<section id="since" data-others>
              <h3>Since the first card</h3>
              <ul>
                ${card.others?.commits.map(
                  (commit) =>
                    html`<li>
                      <code>${short(commit.sha)}</code> “${commit.subject}” (on
                      the branch)
                    </li>`,
                )}
                ${
                  was?.commit === undefined ||
                  card.commit === undefined ||
                  was.commit === card.commit
                    ? nothing
                    : html`<li>
                        The agent's commit is now
                        <code>${short(card.commit)}</code> (was
                        <code>${short(was.commit)}</code>)
                      </li>`
                }
                ${
                  was === undefined
                    ? nothing
                    : html`<li>
                        Text, title and base:
                        ${
                          was.body === card.body &&
                          was.title === card.title &&
                          was.base === card.base
                            ? "unchanged"
                            : "changed"
                        }
                      </li>`
                }
              </ul>
              ${card.others?.diff === undefined ? nothing : this.diff(card.others.diff, false)}
            </section>`
      }`;
  }

  // An edit of an open pull request

  private edit(detail: ReviewDetail, card: PullCard, open: boolean) {
    const before = card.before ?? card;
    const sameWords = before.body === card.body;

    const noWords =
      sameWords && before.title === card.title && before.base === card.base;

    // An agent's own call may change no words: labels or files alone
    const boxesOnly = noWords && card.call === undefined;

    const lines = card.body.split("\n");
    const after = tick(card.body, [...this.ticked]);
    const boxes = plural(card.boxes.length, "box", "boxes");
    const references = referencesOf(card.body);

    return html`${this.explained(detail)}
      <section data-headline>
        <h3>
          ${
            boxesOnly
              ? this.ticked.size === 0
                ? `Only ${boxes} can change. No words change.`
                : `Ticks ${this.ticked.size} of your ${boxes}. No words change.`
              : noWords
                ? "No words change."
                : `Changes the ${[
                    ...(before.title === card.title ? [] : ["title"]),
                    ...(sameWords ? [] : ["text"]),
                    ...(before.base === card.base ? [] : ["base branch"]),
                  ].join(" and ")}.`
          }
        </h3>
        ${
          !sameWords
            ? nothing
            : card.call === undefined
              ? html`<p>
                  The other
                  ${lines.length - (this.ticked.size || card.boxes.length)}
                  lines of the text stay exactly as they are.
                </p>`
              : html`<p>The text stays exactly as it is.</p>`
        }
        ${
          before.title === card.title
            ? nothing
            : html`<p>
                Title before: ${shown(before.title)}<br />After:
                ${shown(card.title)}
              </p>`
        }
        ${
          before.base === card.base
            ? nothing
            : html`<p>
                Base before: <code>${before.base}</code><br />After:
                <code>${card.base}</code>
              </p>`
        }
        ${
          card.boxes.length === 0
            ? nothing
            : html`<ul class="ticks">
                ${card.boxes.map((box) => {
                  const on = this.ticked.has(box.line);

                  return html`<li class=${on ? "on" : ""} data-box=${box.line}>
                    <span class="was" aria-label="Now: empty">☐</span>
                    <span aria-hidden="true">→</span>
                    ${this.box(
                      box.line,
                      box.label,
                      githubText(
                        `${box.label}\n\n${references}`,
                        card.repo,
                        card.blanks,
                      ),
                      !open,
                    )}
                    <span class="muted">line ${box.line}</span>
                  </li>`;
                })}
              </ul>`
        }
      </section>
      ${this.also(card)}
      ${
        before.body === after
          ? nothing
          : html`<section data-before>
              <h3>
                Before and after
                <small
                  >${boxesOnly ? "the source, around each box" : "the source"}</small
                >
              </h3>
              <upkeep-diff
                .patch=${unified("text.md", wholePage(before.body, after)).patch}
              ></upkeep-diff>
            </section>`
      }
      <details>
        <summary>The whole text after, as GitHub shows it</summary>
        ${this.text(card, open, false)}
      </details>`;
  }

  // The answers

  private failed() {
    return this.failure === undefined
      ? nothing
      : html`<p class="failed" role="alert" data-failed>${this.failure}</p>`;
  }

  /** An agent's own call: Allow it as it stands, or send it back, which with no comment is a plain no. */
  private callFooter(card: PullCard) {
    const comments = this.typed().length;
    const answers = callAnswers(comments, this.me?.approves === true);

    return html`<footer>
      ${
        comments === 0
          ? nothing
          : html`<p class="count" role="status">
              ${plural(comments, "comment")} to send. Allow is off while there
              are any, as it wouldn't send them.
            </p>`
      }
      ${this.failed()}
      <div class="bar">
        <p data-line-approve>${approveLine(card)}.</p>
        <div class="buttons">
          <gw-button
            appearance=${comments > 0 ? "accent" : "outlined"}
            variant=${comments > 0 ? "brand" : "danger"}
            data-answer="deny"
            ?loading=${this.busy && this.pressed === "deny"}
            ?disabled=${answers.backOff || (this.busy && this.pressed !== "deny")}
            @click=${() => this.answer(card, "deny")}
            >${answers.back}</gw-button
          >
          <gw-button
            appearance="accent"
            variant="brand"
            data-answer="allow-once"
            ?loading=${this.busy && this.pressed === "allow-once"}
            ?disabled=${answers.allowOff || (this.busy && this.pressed !== "allow-once")}
            @click=${() => this.answer(card, "allow-once")}
            >Allow once</gw-button
          >
        </div>
      </div>
    </footer>`;
  }

  private footer(card: PullCard, first: Read["first"]) {
    if (card.call !== undefined) return this.callFooter(card);

    const edit = card.number !== undefined;
    const boxes = card.boxes.length;
    const empty = boxes - this.ticked.size;
    const comments = this.typed().length;

    const unchanged =
      card.before !== undefined && changed(card.before, card).length === 0;

    const nothingTicked = edit && this.ticked.size === 0 && unchanged;

    return html`<footer>
      ${
        edit || boxes === 0
          ? nothing
          : html`<div class="boxes">
              <span
                ><strong>${this.ticked.size} of ${boxes}</strong>
                ${first === undefined ? "of your boxes ticked." : "ticked."}
                ${
                  first !== undefined
                    ? `Boxes start empty again, as what's being opened changed. Last time you ticked ${first.ticked}.`
                    : empty > 0
                      ? "Empty ones stay empty in the pull request."
                      : ""
                }</span
              >
              ${
                empty === 0
                  ? nothing
                  : html`<gw-button
                      size="s"
                      appearance="outlined"
                      variant="neutral"
                      @click=${() => this.nextBox()}
                      >Next box</gw-button
                    >`
              }
            </div>`
      }
      ${
        comments === 0
          ? this.hint
            ? html`<p class="count" role="status">
                Press a line of the text or the diff to comment, then send.
              </p>`
            : nothing
          : html`<p class="count" role="status">
              ${plural(comments, "comment")} to send. Approve is off while there
              are any, as it wouldn't send them.
            </p>`
      }
      ${this.failed()}
      <div class="bar">
        <p data-line-approve>Approve: ${approveLine(card)}.</p>
        <div class="buttons">
          <gw-button
            appearance=${comments > 0 ? "accent" : "outlined"}
            variant=${comments > 0 ? "brand" : "neutral"}
            data-answer="revise-resume"
            ?disabled=${this.busy}
            @click=${() => {
              if (comments === 0) this.hint = true;
              else this.answer(card, "revise-resume");
            }}
            >Send feedback${comments > 0 ? ` (${comments})` : ""}</gw-button
          >
          <gw-button
            appearance="accent"
            variant="brand"
            data-answer="approve"
            ?loading=${this.busy}
            ?disabled=${comments > 0 || nothingTicked || this.me?.approves !== true}
            @click=${() => this.answer(card, "approve")}
            >${
              nothingTicked
                ? "Tick a box to approve"
                : edit || empty === 0
                  ? "Approve"
                  : html`Approve, ${empty}
                      <span class="word">${empty === 1 ? "box" : "boxes"}</span>
                      empty`
            }</gw-button
          >
        </div>
      </div>
    </footer>`;
  }

  // Once it's answered

  /** An agent's own call, once it's answered or the agent stops asking: how it ended, over what it showed. */
  private ended(item: Held, detail: ReviewDetail, card: PullCard) {
    return html`${this.top(item, detail, card, card.title, this.headFacts(card))}
      <gw-alert tone="info" data-closed
        >${endedLine(item, (at) => `${timeOf(at)} on ${dayOf(at)}`)}</gw-alert
      >
      <div class="page">
        ${
          card.number === undefined
            ? html`${this.also(card)} ${this.text(card, false)}
              ${this.changes(detail, card, false)}`
            : this.edit(detail, card, false)
        }
      </div>`;
  }

  private answered(item: Held, detail: ReviewDetail, card: PullCard) {
    if (card.call !== undefined) return this.ended(item, detail, card);

    const answer = item.answer;
    const edit = card.number !== undefined;

    if (answer?.choice !== "approve")
      return html`${this.top(item, detail, card, card.title, this.headFacts(card))}
        <gw-alert tone="info" data-closed>
          ${
            answer?.choice === "revise-resume"
              ? "Your feedback was sent to the agent. Nothing was pushed or changed."
              : "This card is closed. Nothing was pushed or changed."
          }
        </gw-alert>
        ${this.text(card, false)} ${this.changes(detail, card, false)}`;

    const outcome = card.outcome;
    const from = answer.device === undefined ? "" : `, from ${answer.device}`;
    const boxes = card.boxes.length;
    const ticked = answer.ticked?.length ?? 0;

    const said = new Map<string, TemplateResult | string>([
      [
        "pushed",
        html`Pushed <code>${short(card.commit ?? "")}</code> to
          <code>${card.headRepo}:${card.branch}</code>${
            card.from === undefined ? " (new branch)" : ""
          }`,
      ],
      [
        "opened",
        edit
          ? "Changed the pull request"
          : `Opened it into ${card.base}, ${card.draft ? "as a draft" : "not as a draft"}${
              boxes === 0
                ? ""
                : `, with ${ticked === boxes ? `all ${boxes}` : `${ticked} of ${boxes}`} of your boxes ticked`
            }`,
      ],
      ["shepherd", "Handed it to Shepherd"],
      [
        "told",
        `Told ${this.names.get(item.coordinator) ?? item.coordinator} the number`,
      ],
    ]);

    return html`${this.top(
        item,
        detail,
        card,
        card.title,
        html`<span
          ><strong>${this.repoNamed(card.repo)}</strong> into
          <code>${card.base}</code></span
        >`,
      )}
      ${
        outcome === undefined
          ? html`<gw-alert tone="info" data-working
              >You approved it at ${timeOf(answer.at)} on the
              dashboard${from}.</gw-alert
            >`
          : Predicate.isTagged(outcome, "Done")
            ? html`<gw-alert tone="success" data-done>
                <strong
                  >${edit ? "Changed" : "Opened"}
                  <a href=${outcome.url} target="_blank" rel="noreferrer"
                    >${card.repo}#${outcome.number}</a
                  >
                  at ${timeOf(outcome.at)} on ${dayOf(outcome.at)}.</strong
                ><br />You approved it on the dashboard${from}.
                ${outcome.note ?? ""}
              </gw-alert>`
            : html`<gw-alert tone="warning" data-again>
                ${outcome.why}
                <a href="/?sheet=review&held=${outcome.held}"
                  >See the new card</a
                >
              </gw-alert>`
      }
      <section data-after aria-live="polite">
        <h3>Done in your name</h3>
        <ul>
          ${stepsOf(card).map(
            (step) =>
              html`<li data-step=${step.id}>
                ${step.at === undefined ? "Not yet: " : ""}${said.get(step.id)}
              </li>`,
          )}
        </ul>
      </section>
      <details>
        <summary>The text as it was sent</summary>
        ${this.text(
          Struct.assign(card, {
            body: tick(card.body, answer.ticked ?? []),
            boxes: [],
          }),
          false,
        )}
      </details>
      ${this.changes(detail, card, false)}
      ${
        outcome?._tag === "Done"
          ? html`<footer>
              <div class="buttons">
                ${
                  detail.threadUrl === undefined
                    ? nothing
                    : html`<gw-button
                        appearance="outlined"
                        variant="neutral"
                        href=${detail.threadUrl}
                        data-thread
                        >Open the thread</gw-button
                      >`
                }
                <gw-button
                  appearance="accent"
                  variant="brand"
                  href=${outcome.url}
                  >Open on GitHub</gw-button
                >
              </div>
            </footer>`
          : nothing
      }`;
  }

  override render() {
    const read = this.read;

    if (read === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
        aria-label="Loading the item"
      ></gw-skeleton-lines>`;

    const card = read === "failed" ? undefined : read.detail?.pull;

    if (read === "failed" || read.detail === null || card === undefined)
      return html`<gw-empty-state heading="Nothing waiting here" data-gone
        >This item has been answered, or it's gone. Decisions lists what is
        waiting.</gw-empty-state
      >`;

    const { item, detail, first } = read;

    if (item.state !== "open") return this.answered(item, detail, card);

    if (card.number !== undefined)
      return html`${this.signIn()}
        ${this.top(
          item,
          detail,
          card,
          `Edit ${card.repo}#${card.number}`,
          html`<span>${card.title}</span>${
              card.before?.title === card.title &&
              card.before.base === card.base
                ? html`<span>Title and base stay as they are</span>`
                : nothing
            }`,
        )}
        ${this.askedAgain(card, first)}
        <div class="page">${this.edit(detail, card, true)}</div>
        ${this.footer(card, first)}`;

    return html`${this.signIn()}
    ${this.top(item, detail, card, `Open a pull request: ${card.title}`, this.headFacts(card))}
    ${this.parted(
      card,
      first,
      html`${
        card.why === undefined
          ? html`${this.explained(detail)} ${this.also(card)}
            ${this.text(card, true)} ${this.changes(detail, card, true)}`
          : html`${this.askedAgain(card, first)}
            ${this.changes(detail, card, true)} ${this.explained(detail)}
            ${this.text(card, true)}`
      }`,
    )}
    ${this.footer(card, first)}`;
  }
}

if (customElements.get("upkeep-pull") === undefined)
  customElements.define("upkeep-pull", Pull);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-pull": Pull;
  }
}
