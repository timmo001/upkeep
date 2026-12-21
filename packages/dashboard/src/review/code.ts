/**
 * What a code or skill review's sheet draws from the change `held.detail`
 * keeps: why it didn't land when it was held again, the facts about it, the
 * builder's summary and the reviewer's notes (the summary, above the diff),
 * the files as the rows of its list, and the diff of the one picked. The
 * sheet owns where these go and which file is picked; this is what goes there.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import type { Held, ReviewDetail } from "@upkeep/api/held/Schema";
import { type FileChange, filesOf } from "@upkeep/api/held/patch";
import { html, nothing } from "lit";
import type { Link } from "../decisions/view.ts";
import type { Names } from "../sessions/moves.ts";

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
  names: Names,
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
          : html` · kept on ${names.get(detail.machine) ?? detail.machine}`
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

/** The diff of one file, or why there is none: drawn only for the one picked. */
export const fileDiff = (file: FileChange) => {
  void import("@timmo001/groundwork-ui/define/gw-code.ts");

  return html`<div class="file" data-diff=${file.path}>
    ${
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
    }
  </div>`;
};

/** The row of one file in the list: its path and what it changes. */
export const fileCounts = (file: FileChange) =>
  file.note === undefined
    ? html`<gw-chip size="small" data-counts
        >+${file.added} −${file.removed}</gw-chip
      >`
    : nothing;

const drawn = new WeakMap<ReviewDetail, ReadonlyArray<FileChange>>();

/** The change's files, in the order they're listed and navigated, split once per change. */
export const filesOfChange = (detail: ReviewDetail) => {
  const known = drawn.get(detail);

  if (known !== undefined) return known;

  const files = filesOf(detail.patch);

  drawn.set(detail, files);

  return files;
};

/** What is said about the change above its diff: why it didn't land, the facts, what was said about it, and what was kept. */
export const changeSummary = (
  item: Held,
  detail: ReviewDetail,
  coordinator: string,
  follow: (link: Link) => void,
  names: Names,
) =>
  html`${
      detail.error === undefined
        ? nothing
        : html`<gw-alert tone="danger" urgent data-error
            ><span class="error-text">${detail.error}</span></gw-alert
          >`
    }
    ${facts(item, detail, coordinator, follow, names)}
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
            it from the worktree kept on
            ${detail.machine === undefined ? "its machine" : (names.get(detail.machine) ?? detail.machine)},
            not from what's shown here.</gw-alert
          >`
        : nothing
    }`;
