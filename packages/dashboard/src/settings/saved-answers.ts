/**
 * `<upkeep-saved-answers>`, in Settings: the lasting answers to permission
 * requests the user has given, each with Remove. It reads for itself, so it's
 * right after one is saved, used or removed anywhere.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { measureLayout } from "@timmo001/groundwork-ui/motion.ts";
import type { StandingAnswer } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import { DateTime, Effect, Schedule } from "effect";
import { css, html, nothing, type PropertyValues } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { spans } from "../permission/details.ts";
import { Sheet } from "../search/sheet.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import type { Remote } from "../shell/remote.ts";

/** What the page asks before doing it, in the dialog Revoke uses. */
export type Confirm = (
  event: Event,
  asking: {
    readonly heading: string;
    readonly text: string;
    readonly label: string;
    readonly run: () => void;
  },
) => void;

const when = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleString([], {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

const reaches = { repos: 0, owner: 1, everywhere: 2 } as const;

const names = new Intl.ListFormat("en-GB");

/** What an answer is listed under: its repositories, its owner or everywhere. */
const under = (answer: StandingAnswer) => {
  if (answer.machine !== undefined)
    return `In ${answer.folder} on ${answer.machine}`;

  if (answer.session !== undefined) return "Until its agent ends";

  if (answer.work !== undefined) return "Until its work is done";

  if (answer.reach === "everywhere") return "Everywhere";

  return answer.reach === "owner"
    ? `All ${answer.owner} repositories`
    : names.format(answer.repos ?? []);
};

/** By repository, then those for an owner, then everywhere. */
const grouped = (answers: ReadonlyArray<StandingAnswer>) =>
  Map.groupBy(
    answers.toSorted(
      (one, other) =>
        reaches[one.reach] - reaches[other.reach] ||
        under(one).localeCompare(under(other)) ||
        one.label.localeCompare(other.label),
    ),
    under,
  );

export class SavedAnswers extends Sheet {
  static override readonly properties = {
    confirm: { attribute: false },
    answers: { state: true },
    removing: { state: true },
    failed: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      min-width: 0;
      overflow-wrap: anywhere;
    }
    p {
      margin: 0;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
    }
    h3 {
      margin: var(--gw-space-2) 0 0;
      font-size: var(--gw-font-size-s);
    }
    li {
      display: flex;
      align-items: flex-start;
      /* Remove's hit area reaches past its look, short of "Show it whole" */
      gap: var(--gw-space-3);
    }
    .what {
      flex: 1;
      min-width: 0;
    }
    gw-expansion {
      display: block;
      margin-block-start: var(--gw-space-2);
    }
    code {
      font-family: var(--gw-font-mono, monospace);
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }
    .failed {
      color: var(--gw-color-danger);
    }
  `;

  declare confirm: Confirm | undefined;
  declare private answers: ReadonlyArray<StandingAnswer> | undefined;
  declare private removing: string | undefined;
  declare private failed: boolean | undefined;
  private slide: (() => void) | undefined;

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });

  protected override opened(remote: Remote) {
    this.calls.run(
      remote,
      this.load().pipe(
        // A failed call is a defect here, which mustn't end the repeats
        Effect.ignoreCause,
        Effect.repeat(Schedule.spaced("10 seconds")),
      ),
    );
  }

  private load() {
    return Effect.gen({ self: this }, function* () {
      const held = yield* HeldService.Service;

      this.answers = yield* held.standing();
    });
  }

  private drop(answer: StandingAnswer) {
    const remote = this.remote.value;

    if (remote === undefined || this.removing !== undefined) return;

    this.removing = answer.id;
    this.failed = false;
    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.removeStanding({ standing: answer.id }),
      ).pipe(
        Effect.andThen(this.load()),
        // The server's own words say nothing the user can act on
        Effect.catchCause(() => Effect.sync(() => (this.failed = true))),
        Effect.ensuring(Effect.sync(() => (this.removing = undefined))),
      ),
    );
  }

  private row(answer: StandingAnswer) {
    // An exact answer's label says only a long one's start
    const cut =
      answer.shown !== undefined &&
      !answer.label
        .replaceAll("`", "")
        .includes(answer.shown.replaceAll("`", ""));

    return html`<li data-standing=${answer.id}>
      <div class="what">
        <p>${spans(answer.label)}</p>
        ${
          answer.detail === undefined
            ? nothing
            : html`<p class="muted" data-detail>${spans(answer.detail)}</p>`
        }
        <p class="muted">
          Given ${when(answer.at)},
          ${answer.used === undefined ? "not used yet" : `last used ${when(answer.used)}`}
        </p>
        ${
          cut
            ? html`<gw-expansion heading="Show it whole">
                <pre><code>${answer.shown}</code></pre>
              </gw-expansion>`
            : nothing
        }
      </div>
      <gw-button
        size="xs"
        appearance="outlined"
        variant="danger"
        data-remove
        ?loading=${this.removing === answer.id}
        ?disabled=${this.removing !== undefined && this.removing !== answer.id}
        @click=${(event: Event) =>
          this.confirm?.(event, {
            heading: "Remove this saved answer?",
            text: "Agents will ask again.",
            label: "Remove",
            run: () => this.drop(answer),
          })}
        >Remove</gw-button
      >
    </li>`;
  }

  override willUpdate(changed: PropertyValues) {
    const list = this.renderRoot.querySelector("ul");

    // The rest slide to close the gap an answer leaves, or to make room for one
    if (list !== null && changed.has("answers"))
      this.slide = measureLayout(list);
  }

  override updated() {
    this.slide?.();
    this.slide = undefined;
  }

  /** A group's heading, with a mark only when it names exactly one repository. */
  private headed(heading: string, answers: ReadonlyArray<StandingAnswer>) {
    const repos = answers[0]?.repos;

    return repos?.length === 1 && repos[0] === heading
      ? withMark(markFor(this.marks.value, heading, heading), heading)
      : heading;
  }

  override render() {
    if (this.answers === undefined)
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
      ></gw-skeleton-lines>`;

    const groups = [...grouped(this.answers)];

    return html`${
        this.failed
          ? html`<p class="failed" role="alert">
              Couldn't remove this answer. Try again.
            </p>`
          : nothing
      }
      <ul>
        ${repeat(
          groups,
          ([heading]) => heading,
          ([heading, answers]) =>
            // One group needs no heading: its labels say what it covers
            html`${
              groups.length > 1
                ? html`<li role="presentation">
                    <h3>${this.headed(heading, answers)}</h3>
                  </li>`
                : nothing
            }
            ${repeat(
              answers,
              (answer) => answer.id,
              (answer) => this.row(answer),
            )}`,
        )}
      </ul>
      ${
        this.answers.length === 0
          ? html`<p class="muted" data-none>
              None yet. An “Always allow” or “Allow … until” answer to a
              permission request is saved here.
            </p>`
          : nothing
      }`;
  }
}

if (customElements.get("upkeep-saved-answers") === undefined)
  customElements.define("upkeep-saved-answers", SavedAnswers);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-saved-answers": SavedAnswers;
  }
}
