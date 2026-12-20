/**
 * What a code or skill review's sheet draws from the change `held.detail`
 * keeps: why it didn't land when it was held again, the facts about it, the
 * builder's summary and the reviewer's notes, and one folded panel per file,
 * each drawn only when it opens. The sheet owns where these go; this is what
 * goes there.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import type { Held, ReviewDetail } from "@upkeep/api/held/Schema";
import { type FileChange, filesOf } from "@upkeep/api/held/patch";
import { html, nothing, render } from "lit";
import type { Link } from "../decisions/view.ts";
import { startsOpen } from "./patch.ts";

const short = (sha: string) => sha.slice(0, 8);

/** A fact that is a place to go, as a button that looks like the text it replaces. */
const place = (link: Link, follow: (link: Link) => void, text: string) =>
  html`<gw-button
    size="small"
    appearance="plain"
    variant="brand"
    data-open=${link.place.kind}
    @click=${() => follow(link)}
    ><code>${text}</code></gw-button
  >`;

/** Who made the change and where it lands, for the facts at the top. */
const facts = (
  item: Held,
  detail: ReviewDetail,
  coordinator: string,
  follow: (link: Link) => void,
) =>
  html`<gw-facts data-facts>
    <dt>Repository</dt>
    <dd>${detail.repo}</dd>
    <dt>Lands on</dt>
    <dd>
      <code>${detail.branch}</code>, on top of
      <code>${short(detail.base)}</code>
    </dd>
    <dt>Commits</dt>
    <dd>
      <ul class="commits" data-commits>
        ${detail.commits.map(
          (commit) =>
            html`<li><code>${short(commit.sha)}</code> ${commit.subject}</li>`,
        )}
      </ul>
    </dd>
    ${
      detail.reason === undefined
        ? nothing
        : html`<dt>Why</dt>
            <dd>${detail.reason}</dd>`
    }
    <dt>Before it lands</dt>
    <dd>
      ${
        detail.validateCmd === undefined
          ? html`the repository's own check`
          : html`<code>${detail.validateCmd}</code>`
      }
    </dd>
    <dt>From</dt>
    <dd>
      ${coordinator}${
        detail.machine === undefined
          ? nothing
          : html` · kept on ${detail.machine}`
      }
    </dd>
    ${
      detail.session === undefined
        ? nothing
        : html`<dt>Session</dt>
            <dd>
              ${place(
                {
                  label: "Open chat",
                  place: { kind: "session", session: detail.session },
                },
                follow,
                detail.session,
              )}
            </dd>`
    }
    ${
      item.about.run === undefined
        ? nothing
        : html`<dt>Run</dt>
            <dd>
              ${place(
                {
                  label: "Open run",
                  place: { kind: "run", run: item.about.run },
                },
                follow,
                item.about.run,
              )}
            </dd>`
    }
  </gw-facts>`;

/** The panel of one file: drawn when it opens. */
const filePanel = (
  file: FileChange,
  index: number,
  draw: (target: HTMLElement) => void,
) =>
  html`<li data-file=${file.path}>
    <gw-expansion
      heading=${file.path}
      ?open=${startsOpen(file, index)}
      @toggle=${(event: Event) => {
        // Its toggle event bubbles out to the sheet, which reads it as its own and closes
        event.stopPropagation();
      }}
      .draw=${draw}
    >
      ${
        file.note === undefined
          ? html`<gw-chip slot="actions" size="small" data-counts
              >+${file.added} −${file.removed}</gw-chip
            >`
          : nothing
      }
    </gw-expansion>
  </li>`;

const drawing = (file: FileChange) => (target: HTMLElement) => {
  void import("@timmo001/groundwork-ui/define/gw-code.ts");
  render(
    html`${
      file.warning === undefined
        ? nothing
        : html`<gw-alert tone="warning" data-unreadable
            >${file.warning}</gw-alert
          >`
    }
    ${
      file.note === undefined
        ? html`<gw-code
            diff
            wrap
            storage-key="upkeep.review.wrap"
            label=${`The change to ${file.path}`}
            .content=${file.patch}
          ></gw-code>`
        : html`<p class="muted" data-kept-none>
            Upkeep kept none of this file: ${file.note}. It lands from the kept
            worktree.
          </p>`
    }`,
    target,
  );
};

/** A change's files and the function that draws each, worked out once per change so a redraw of the sheet never draws a panel again. */
interface Drawn {
  readonly files: ReadonlyArray<FileChange>;
  readonly draws: ReadonlyArray<(target: HTMLElement) => void>;
}

const drawn = new WeakMap<ReviewDetail, Drawn>();

/** The change's files, in the order they're listed and navigated. */
export const drawnOf = (detail: ReviewDetail): Drawn => {
  const known = drawn.get(detail);

  if (known !== undefined) return known;

  const files = filesOf(detail.patch);
  const made = { files, draws: files.map(drawing) };

  drawn.set(detail, made);

  return made;
};

/** The change as the sheet shows it: why it didn't land, the facts, what was said about it, and its files. */
export const changeView = (
  item: Held,
  detail: ReviewDetail,
  coordinator: string,
  follow: (link: Link) => void,
) => {
  const { files, draws } = drawnOf(detail);

  return html`${
      detail.error === undefined
        ? nothing
        : html`<gw-alert tone="danger" urgent data-error
            ><span class="error-text">${detail.error}</span></gw-alert
          >`
    }
    ${facts(item, detail, coordinator, follow)}
    <gw-markdown .content=${detail.agentSummary ?? item.summary}></gw-markdown>
    ${
      detail.reviewNotes === undefined
        ? nothing
        : html`<gw-alert tone="info" data-review-notes
            ><gw-markdown .content=${detail.reviewNotes}></gw-markdown
          ></gw-alert>`
    }
    ${
      detail.partial === true
        ? html`<gw-alert tone="warning" data-partial
            >Upkeep kept only part of this change. Approving lands the whole of
            it from the worktree kept on ${detail.machine ?? "its machine"}, not
            from what's shown here.</gw-alert
          >`
        : nothing
    }
    <h4 class="files" data-files-heading>
      ${files.length} ${files.length === 1 ? "file" : "files"} changed
    </h4>
    <ul class="stack files" data-files>
      ${files.map((file, index) => filePanel(file, index, draws[index] ?? drawing(file)))}
    </ul>`;
};
