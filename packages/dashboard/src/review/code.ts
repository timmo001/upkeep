/**
 * What a code or skill review's sheet draws from the change `held.detail`
 * keeps: why it didn't land when it was held again, the facts about it, the
 * builder's summary and the reviewer's notes (the summary, above the diff),
 * the files as the rows of its list, and the diff of all of them, which the
 * list takes you to a file of. A rebase's change (`detail.rebase`) is only what
 * differs: the commits it picked up and a count of the replayed ones that came
 * out as they were, and its "files" are the range-diff of each commit that
 * changed, was added or dropped. The
 * sheet owns where these go and which file is picked; this is what goes there.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import type { Held, ReviewDetail, ReviewRebase } from "@upkeep/api/held/Schema";
import { type FileChange, filesOf } from "@upkeep/api/held/patch";
import type { RepoSlug } from "@upkeep/api/ids";
import { html, nothing } from "lit";
import "../diff/index.ts";
import type { ExplainedFile } from "../diff/notes.ts";
import type { Link } from "../decisions/view.ts";
import type { Names } from "../sessions/moves.ts";
import { isPlainClick } from "../shell/plain-click.ts";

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

/** A commit of the change's repository as a link: a plain press follows it in the app, any other opens it on GitHub. */
const commitLink = (
  repo: RepoSlug,
  sha: string,
  follow: (link: Link) => void,
) =>
  html`<a
    class="commit-link"
    href=${`https://github.com/${repo}/commit/${sha}`}
    target="_blank"
    rel="noopener"
    data-commit-link=${sha}
    @click=${(event: MouseEvent) => {
      if (!isPlainClick(event)) return;

      event.preventDefault();
      follow({ label: "Commit", place: { kind: "commit", repo, sha } });
    }}
    ><code>${short(sha)}</code></a
  >`;

/** A rebase's facts: how many of the parent's commits it caught up with (the newest are named, folded away), what became of the ones it replayed, and the ones it left out. */
const rebaseFacts = (
  repo: RepoSlug,
  rebase: ReviewRebase,
  follow: (link: Link) => void,
) => {
  const counts = [
    `${rebase.unchanged} replayed unchanged`,
    ...(rebase.changed.length > 0 ? [`${rebase.changed.length} changed`] : []),
    ...(rebase.added.length > 0 ? [`${rebase.added.length} added`] : []),
  ];

  const picked = rebase.pickedCount ?? rebase.picked.length;
  const upstream = rebase.droppedUpstream ?? 0;
  const regenerate = rebase.droppedRegenerate ?? 0;

  return html`<dt>Caught up</dt>
    <dd data-caught-up>
      <details>
        <summary data-picked-count>
          Caught up with ${picked} ${picked === 1 ? "commit" : "commits"} from
          ${rebase.parent}
        </summary>
        <ul class="commits" data-commits data-picked>
          ${rebase.picked.map(
            (commit) =>
              html`<li>
                ${commitLink(repo, commit.sha, follow)} ${commit.subject}
              </li>`,
          )}
        </ul>
        ${
          picked > rebase.picked.length
            ? html`<p class="muted">
                The newest ${rebase.picked.length} are named.
              </p>`
            : nothing
        }
      </details>
    </dd>
    <dt>Replayed</dt>
    <dd data-replayed>${counts.join(" · ")}</dd>
    ${
      upstream + regenerate + rebase.dropped.length === 0
        ? nothing
        : html`<dt>Left out</dt>
            <dd data-dropped>
              <ul class="commits">
                ${
                  upstream === 0
                    ? nothing
                    : html`<li data-dropped-upstream>
                        ${upstream} already upstream with the same patch
                      </li>`
                }
                ${
                  regenerate === 0
                    ? nothing
                    : html`<li data-dropped-regenerate>
                        ${regenerate} of the bot's regenerate commits, which the
                        parent rebuilds
                      </li>`
                }
                ${rebase.dropped.map(
                  (commit) =>
                    html`<li data-dropped-other>
                      <code>${short(commit.sha)}</code> ${commit.subject}
                      (dropped, and nothing says why)
                    </li>`,
                )}
              </ul>
            </dd>`
    }`;
};

/** The coordinator and repository as the sheet draws them, with their marks. */
interface Who {
  readonly coordinator: unknown;
  readonly repo: unknown;
}

/** Who made the change and where it lands, for the facts at the top. */
const facts = (
  item: Held,
  detail: ReviewDetail,
  who: Who,
  follow: (link: Link) => void,
  names: Names,
) =>
  html`<gw-facts data-facts>
    <dt>Repository</dt>
    <dd>${who.repo}</dd>
    <dt>Lands on</dt>
    <dd>
      <code>${detail.branch}</code>,
      ${
        detail.rebase === undefined
          ? html`on top of ${commitLink(detail.repo, detail.base, follow)}`
          : html`rebased onto
              <code>${detail.rebase.parent}</code>
              (${commitLink(detail.repo, detail.rebase.from, follow)} to
              ${commitLink(detail.repo, detail.rebase.to, follow)})`
      }
    </dd>
    ${
      detail.rebase === undefined
        ? html`<dt>Commits</dt>
            <dd>
              <ul class="commits" data-commits>
                ${detail.commits.map(
                  (commit) =>
                    html`<li>
                      <code>${short(commit.sha)}</code> ${commit.subject}
                    </li>`,
                )}
              </ul>
            </dd>`
        : rebaseFacts(detail.repo, detail.rebase, follow)
    }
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
      ${who.coordinator}${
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

/** No semantic diffs, one array, so a review without them doesn't draw its files again on every render. */
const unread: ReadonlyArray<never> = [];

/** No explanation, one array, for the same reason. */
const unexplained: ReadonlyArray<never> = [];

/** What the list of files above the diff is headed with: a rebase's are the commits it changed, so one that changed nothing says so. */
export const filesHeading = (detail: ReviewDetail, count: number) => {
  if (detail.rebase === undefined)
    return `${count} ${count === 1 ? "file" : "files"} changed`;

  return count === 0
    ? "No replayed commit changed"
    : `${count} ${count === 1 ? "commit" : "commits"} changed`;
};

/** What the diff is drawn from: the one the line notes count, for a change that comes explained. */
const shownOf = (detail: ReviewDetail) =>
  detail.explained === undefined ? detail.patch : (detail.diff ?? detail.patch);

/** An explained change's files and their notes, split once per change. */
const explainedOf = new WeakMap<ReviewDetail, ReadonlyArray<ExplainedFile>>();

export const explainedFiles = (detail: ReviewDetail) => {
  if (detail.explained === undefined || detail.diff === undefined)
    return unexplained;

  const known = explainedOf.get(detail);

  if (known !== undefined) return known;

  const files = detail.explained.chapters.flatMap((chapter) => chapter.files);

  explainedOf.set(detail, files);

  return files;
};

/** The change's diff, every file in a fold of its own, with the Semantic / Plain switch above, Semantic when the worker saved sem-jiff's read of it. */
export const changeDiff = (detail: ReviewDetail) =>
  html`<upkeep-diff
    data-diff
    controls
    copy
    .patch=${shownOf(detail)}
    .semantic=${detail.semantic ?? unread}
    .explained=${explainedFiles(detail)}
  ></upkeep-diff>`;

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

  const files = filesOf(shownOf(detail));

  drawn.set(detail, files);

  return files;
};

/** What the reviewer said of the change, when it did. */
const notes = (detail: ReviewDetail) =>
  detail.reviewNotes === undefined
    ? nothing
    : html`<gw-alert tone="info" data-review-notes
        ><gw-markdown .content=${detail.reviewNotes}></gw-markdown
      ></gw-alert>`;

/** What is said about the change above its diff: why it didn't land, the facts, what was said about it, and what was kept. */
export const changeSummary = (
  item: Held,
  detail: ReviewDetail,
  who: Who,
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
    ${
      detail.heldBecause === undefined
        ? nothing
        : html`<gw-alert tone="warning" data-held-because
            >${detail.heldBecause}</gw-alert
          >`
    }
    ${detail.heldBecause === undefined ? nothing : notes(detail)}
    ${facts(item, detail, who, follow, names)}
    <gw-markdown .content=${detail.agentSummary ?? item.summary}></gw-markdown>
    ${detail.heldBecause === undefined ? notes(detail) : nothing}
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
