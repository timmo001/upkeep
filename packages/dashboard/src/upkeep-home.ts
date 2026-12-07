/**
 * `upkeep-home`: the Home page, where the dashboard opens. Its header says
 * Upkeep's one status, as the bar and `upkeep status` do; under it a tile for
 * each of the other pages says what's waiting there and links to it, with
 * the same counts as the nav's badges, including the proposals waiting for an
 * answer, the sources changed since their last review and the wiki entries
 * still to file; and Catch up follows as a part of it.
 */
import type { Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { plural } from "./entries.ts";
import {
  phBinoculars,
  phBooks,
  phCheckCircle,
  phClockCounterClockwise,
  phFolder,
  phGitPullRequest,
  phLightbulb,
  phPlay,
  phPuzzlePiece,
  phSquaresFour,
  phTag,
  phWarningCircle,
} from "./icons.ts";
import {
  attentionCounts,
  type Badge,
  failuresWaiting,
  jobsHeld,
  releasesDue,
  shepherdWaiting,
  skillsWaiting,
} from "./summary.ts";
import { shared } from "./ui.ts";
import {
  activityHref,
  attention,
  attentionHref,
  jobs,
  jobsHref,
  proposalsHref,
  proposalsPage,
  releasesHref,
  releasesPage,
  repos,
  reposHref,
  runs,
  runsHref,
  shepherdHref,
  shepherdPage,
  skillsHref,
  skillsPage,
  sourcesHref,
  sourcesPage,
  status,
  timeline,
  timelineFilterKey,
  wikiEntries,
  wikiHref,
  wikiPages,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-catch-up.ts";

/** A day, for what happened lately. */
const day = 86_400_000;

/** One tile: its page, and what it says once that page's data is in. */
interface Tile {
  readonly heading: string;
  readonly href: string;
  readonly icon: string;
  readonly result: AsyncResult.AsyncResult<unknown, unknown>;
  readonly line: () => string;
  readonly chips: () => ReadonlyArray<Badge>;
}

/** What one tile reads, or why it can't yet. */
const read = <A>(
  result: AsyncResult.AsyncResult<A, unknown>,
  then: (value: A) => string,
) => (AsyncResult.isSuccess(result) ? then(result.value) : "");

const reads = <A>(
  result: AsyncResult.AsyncResult<A, unknown>,
  then: (value: A) => ReadonlyArray<Badge>,
): ReadonlyArray<Badge> =>
  AsyncResult.isSuccess(result) ? then(result.value) : [];

export class UpkeepHome extends LitElement {
  static override styles = [
    shared,
    css`
      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }
    `,
  ];

  readonly #status = new AtomController(this, () => status, always);

  readonly #attention = new AtomController(this, () => attention, always);

  readonly #shepherd = new AtomController(this, () => shepherdPage, always);

  readonly #skills = new AtomController(this, () => skillsPage, always);

  readonly #proposals = new AtomController(this, () => proposalsPage, always);

  readonly #sources = new AtomController(this, () => sourcesPage, always);

  readonly #wikiPages = new AtomController(this, () => wikiPages, always);

  readonly #wikiEntries = new AtomController(this, () => wikiEntries, always);

  readonly #releases = new AtomController(this, () => releasesPage, always);

  readonly #activity = new AtomController(
    this,
    () => timeline(timelineFilterKey([], [], "")),
    always,
  );

  readonly #repos = new AtomController(this, () => repos, always);

  readonly #runs = new AtomController(this, () => runs(""), always);

  readonly #jobs = new AtomController(this, () => jobs, always);

  /** The header's line: Upkeep's status and the live workers. */
  #statusLine() {
    const result = this.#status.value;

    if (!AsyncResult.isSuccess(result)) return "";

    const { summary, workers } = result.value;

    return `${summary}. ${plural(workers.length, "worker")} live`;
  }

  #tiles(): ReadonlyArray<Tile> {
    const now = Date.now();

    return [
      {
        heading: "Attention",
        href: attentionHref,
        icon: phWarningCircle,
        result: this.#attention.value,
        line: () =>
          read(this.#attention.value, (page) => {
            const { needsYou } = attentionCounts(page);

            return needsYou === 0
              ? "Nothing needs you"
              : `${plural(needsYou, "item")} need you`;
          }),
        chips: () =>
          reads(this.#attention.value, (page) => {
            const counts = attentionCounts(page);

            return [
              {
                count: counts.approve,
                tone: "success",
                label: "ready to approve",
              },
              { count: counts.decide, tone: "warning", label: "to decide" },
              { count: counts.review, tone: "accent", label: "to review" },
              { count: counts.blocked, tone: "danger", label: "blocked" },
            ];
          }),
      },
      {
        heading: "Shepherd",
        href: shepherdHref,
        icon: phGitPullRequest,
        result: this.#shepherd.value,
        line: () =>
          read(
            this.#shepherd.value,
            (shepherd) =>
              `Looking after ${plural(shepherd.prs.length, "pull request")}`,
          ),
        chips: () =>
          reads(this.#shepherd.value, (shepherd) => [
            {
              count: shepherdWaiting(shepherd),
              tone: "accent",
              label: "waiting on you",
            },
          ]),
      },
      {
        heading: "Skills",
        href: skillsHref,
        icon: phPuzzlePiece,
        result: this.#skills.value,
        line: () =>
          read(this.#skills.value, (skills) => {
            const waiting = skillsWaiting(skills);

            return waiting === 0
              ? "No changes waiting"
              : `${plural(waiting, "change")} waiting for approval`;
          }),
        chips: () => [],
      },
      {
        heading: "Proposals",
        href: proposalsHref,
        icon: phLightbulb,
        result: this.#proposals.value,
        line: () =>
          read(this.#proposals.value, (proposals) => {
            const waiting = proposals.filter(
              (proposal) => proposal.state === "waiting",
            ).length;

            return waiting === 0
              ? "Nothing waiting for your answer"
              : `${plural(waiting, "proposal")} waiting for your answer`;
          }),
        chips: () =>
          reads(this.#proposals.value, (proposals) => [
            {
              count: proposals.filter(
                (proposal) =>
                  proposal.state === "building" ||
                  proposal.state === "applying",
              ).length,
              tone: "accent",
              label: "being built",
            },
            {
              count: proposals.filter((proposal) => proposal.state === "later")
                .length,
              tone: "neutral",
              label: "put off",
            },
          ]),
      },
      {
        heading: "Sources",
        href: sourcesHref,
        icon: phBinoculars,
        result: this.#sources.value,
        line: () =>
          read(this.#sources.value, (sources) => {
            const followed = new Set(sources.map((source) => source.source));
            const by = new Set(sources.map((source) => source.repo));

            return `${plural(followed.size, "source")} followed by ${plural(by.size, "repository", "repositories")}`;
          }),
        chips: () =>
          reads(this.#sources.value, (sources) => [
            {
              count: sources.filter((source) => source.pending).length,
              tone: "accent",
              label: "changed, to review",
            },
            {
              count: sources.filter((source) => source.error !== null).length,
              tone: "danger",
              label: "couldn't be read",
            },
          ]),
      },
      {
        heading: "Wiki",
        href: wikiHref,
        icon: phBooks,
        result: this.#wikiPages.value,
        line: () =>
          read(this.#wikiPages.value, (pages) => plural(pages.length, "page")),
        chips: () =>
          reads(this.#wikiEntries.value, (entries) => [
            {
              count: entries.filter(
                (entry) => entry.state === "queued" || entry.state === "filing",
              ).length,
              tone: "accent",
              label: "to file",
            },
            {
              count: entries.filter((entry) => entry.state === "failed").length,
              tone: "danger",
              label: "failed to file",
            },
          ]),
      },
      {
        heading: "Releases",
        href: releasesHref,
        icon: phTag,
        result: this.#releases.value,
        line: () =>
          read(this.#releases.value, (releases) => {
            const due = releasesDue(releases).reduce(
              (total, badge) => total + badge.count,
              0,
            );

            return due === 0
              ? "Nothing due a release"
              : `${plural(due, "repository", "repositories")} due a release`;
          }),
        chips: () => reads(this.#releases.value, releasesDue),
      },
      {
        heading: "Activity",
        href: activityHref,
        icon: phClockCounterClockwise,
        result: this.#activity.value,
        line: () =>
          read(this.#activity.value, (page: Domain.Timeline) => {
            const recent = page.groups.filter(
              (group) => group.lastAt >= now - day,
            ).length;

            // The first page only holds so many; a full one may hold more
            const more =
              recent === page.groups.length && page.next !== null ? "+" : "";

            return recent === 0
              ? "Nothing in the last day"
              : `${recent}${more} in the last day`;
          }),
        chips: () => [],
      },
      {
        heading: "Repositories",
        href: reposHref,
        icon: phFolder,
        result: this.#repos.value,
        line: () =>
          read(
            this.#repos.value,
            (tracked) =>
              `${plural(tracked.length, "repository", "repositories")} tracked`,
          ),
        chips: () => [],
      },
      {
        heading: "Runs",
        href: runsHref,
        icon: phPlay,
        result: this.#runs.value,
        line: () =>
          read(this.#runs.value, (latest) => {
            const running = latest.filter(
              (run) => run.state === "running",
            ).length;

            return running === 0
              ? "Nothing running"
              : `${plural(running, "run")} running now`;
          }),
        chips: () =>
          reads(this.#status.value, (now) => [
            {
              count: failuresWaiting(now),
              tone: "danger",
              label: "failures waiting on you",
            },
          ]),
      },
      {
        heading: "Jobs",
        href: jobsHref,
        icon: phCheckCircle,
        result: this.#jobs.value,
        line: () =>
          read(this.#jobs.value, (list) => {
            const { parked, paused } = jobsHeld(list);

            return parked + paused === 0
              ? "Every job runs on its schedule"
              : [
                  parked === 0 ? "" : `${parked} parked`,
                  paused === 0 ? "" : `${paused} paused`,
                ]
                  .filter((part) => part !== "")
                  .join(", ");
          }),
        chips: () => [],
      },
    ];
  }

  #tile(tile: Tile) {
    if (AsyncResult.isFailure(tile.result)) {
      return html`<gw-card
        title-link
        heading=${tile.heading}
        href=${tile.href}
        icon=${tile.icon}
        description="Couldn't load"
      ></gw-card>`;
    }

    if (!AsyncResult.isSuccess(tile.result)) {
      return html`<gw-card
        heading=${tile.heading}
        icon=${tile.icon}
        loading
        lines="1"
      ></gw-card>`;
    }

    const chips = tile.chips().filter((chip) => chip.count > 0);

    return html`<gw-card
      title-link
      heading=${tile.heading}
      href=${tile.href}
      icon=${tile.icon}
      description=${tile.line()}
    >
      ${
        chips.length === 0
          ? nothing
          : html`<div class="chips">
              ${chips.map(
                (chip) =>
                  html`<gw-chip size="small" tone=${chip.tone}
                    >${chip.count} ${chip.label}</gw-chip
                  >`,
              )}
            </div>`
      }
    </gw-card>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Home"
        icon=${phSquaresFour}
        description=${this.#statusLine()}
      ></gw-page-header>
      <gw-grid max="4"
        >${this.#tiles().map((tile) => this.#tile(tile))}</gw-grid
      >
      <upkeep-catch-up embedded></upkeep-catch-up>
    </gw-stack>`;
  }
}

customElements.define("upkeep-home", UpkeepHome);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-home": UpkeepHome;
  }
}
