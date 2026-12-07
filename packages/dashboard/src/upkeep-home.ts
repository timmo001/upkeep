/**
 * `upkeep-home`: the Home page, where the dashboard opens. Its header says
 * Upkeep's one status, as the bar and `upkeep status` do; under it the other
 * pages are tiles in sections: what needs you, what's going on, the
 * repositories, and what's known from outside sources. Each tile is a link
 * to its page with that page's icon from the command bar, a line on where it
 * stands and a badge for each count worth seeing, with the same counts as
 * the nav's badges. What's going on opens with the runs going now, with how
 * many wait in the queue last; and Catch up follows as a part of it.
 */
import type { Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { plural } from "./entries.ts";
import {
  phBell,
  phBinoculars,
  phBooks,
  phBriefcase,
  phClockCounterClockwise,
  phFolder,
  phGitMerge,
  phLightbulb,
  phPlayCircle,
  phPuzzlePiece,
  phRocketLaunch,
  phSquaresFour,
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
import { jobName, shared, time } from "./ui.ts";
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
  runHref,
  runsHref,
  runsIn,
  runsPage,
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

/** The Runs page narrowed to the runs going now. */
const runningHref = `${runsHref}?state=running`;

/** The sections the tiles sit in, in the order they show. */
const sections = [
  { id: "you", heading: "Needs you" },
  { id: "going", heading: "Going on" },
  { id: "repos", heading: "Repositories" },
  { id: "known", heading: "Knowledge" },
] as const;

type Section = (typeof sections)[number]["id"];

/** One tile: its page, and what it says once that page's data is in. */
interface Tile {
  readonly section: Section;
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

/** How many of a list are in one of the states. */
const inStates = <S extends string>(
  list: ReadonlyArray<{ readonly state: S }>,
  ...states: ReadonlyArray<S>
) => list.filter((each) => states.includes(each.state)).length;

export class UpkeepHome extends LitElement {
  static override styles = [
    shared,
    css`
      /* A tile's content sits in its middle, so tiles of one row line up
         however much each says */
      .tile::part(card) {
        justify-content: center;
      }

      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .runs {
        display: grid;
        gap: var(--gw-space-2);
        margin: 0;
        padding: 0;
        list-style: none;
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

  // By state, as the latest runs fill up with queued ones and leave a long
  // run behind
  readonly #running = new AtomController(this, () => runsIn("running"), always);

  readonly #queued = new AtomController(this, () => runsIn("queued"), always);

  readonly #jobs = new AtomController(this, () => jobs, always);

  /** The header's line: Upkeep's status and the live workers. */
  #statusLine() {
    const result = this.#status.value;

    if (!AsyncResult.isSuccess(result)) return "";

    const { summary, workers } = result.value;

    return `${summary}. ${plural(workers.length, "worker")} live`;
  }

  /** How many runs wait in the queue, or none until they're known. */
  #queuedCount() {
    return AsyncResult.isSuccess(this.#queued.value)
      ? this.#queued.value.value.length
      : 0;
  }

  #tiles(): ReadonlyArray<Tile> {
    const now = Date.now();

    return [
      {
        section: "you",
        heading: "Attention",
        href: attentionHref,
        icon: phBell,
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
        section: "you",
        heading: "Shepherd",
        href: shepherdHref,
        icon: phGitMerge,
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
            {
              count: inStates(shepherd.prs, "fixing"),
              tone: "info",
              label: "fixing",
            },
            {
              count: inStates(shepherd.prs, "watching"),
              tone: "neutral",
              label: "watching",
            },
            {
              count: inStates(shepherd.prs, "off-hours"),
              tone: "neutral",
              label: "off hours",
            },
            {
              count: inStates(shepherd.prs, "pending"),
              tone: "neutral",
              label: "waiting for a pull request",
            },
          ]),
      },
      {
        section: "you",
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
        chips: () =>
          reads(this.#skills.value, (skills) => [
            {
              count: inStates(skills.changes, "working", "applying"),
              tone: "info",
              label: "being made",
            },
            {
              count: inStates(skills.changes, "stale"),
              tone: "warning",
              label: "stale",
            },
            {
              count: skills.repos.length,
              tone: "neutral",
              label: "repositories with skills",
            },
          ]),
      },
      {
        section: "you",
        heading: "Proposals",
        href: proposalsHref,
        icon: phLightbulb,
        result: this.#proposals.value,
        line: () =>
          read(this.#proposals.value, (proposals) => {
            const waiting = inStates(proposals, "waiting");

            return waiting === 0
              ? "Nothing waiting for your answer"
              : `${plural(waiting, "proposal")} waiting for your answer`;
          }),
        chips: () =>
          reads(this.#proposals.value, (proposals) => [
            {
              count: inStates(proposals, "building", "applying"),
              tone: "info",
              label: "being built",
            },
            {
              count: inStates(proposals, "approved"),
              tone: "success",
              label: "to build yourself",
            },
            {
              count: inStates(proposals, "stale"),
              tone: "warning",
              label: "stale",
            },
            {
              count: inStates(proposals, "later"),
              tone: "neutral",
              label: "put off",
            },
          ]),
      },
      {
        section: "going",
        heading: "Runs",
        href: runsHref,
        icon: phPlayCircle,
        result: this.#status.value,
        line: () =>
          read(this.#status.value, (now) => {
            const failures = failuresWaiting(now);

            return failures === 0
              ? "No failures waiting on you"
              : `${plural(failures, "failure")} waiting on you`;
          }),
        chips: () => [
          ...reads(this.#running.value, (running) => [
            { count: running.length, tone: "info", label: "running" },
          ]),
          {
            count: this.#queuedCount(),
            tone: "neutral",
            label: "queued",
          },
        ],
      },
      {
        section: "going",
        heading: "Jobs",
        href: jobsHref,
        icon: phBriefcase,
        result: this.#jobs.value,
        line: () =>
          read(this.#jobs.value, (list) => {
            const { parked, paused } = jobsHeld(list);

            return parked + paused === 0
              ? `${plural(list.length, "job")}, each on its schedule`
              : plural(list.length, "job");
          }),
        chips: () => [
          ...reads(this.#jobs.value, (list) => {
            const { parked, paused } = jobsHeld(list);

            return [
              { count: parked, tone: "warning", label: "parked" },
              { count: paused, tone: "neutral", label: "paused" },
            ];
          }),
          ...reads(this.#status.value, (now) => [
            {
              count: now.workers.length,
              tone: "success",
              label: now.workers.length === 1 ? "worker live" : "workers live",
            },
          ]),
        ],
      },
      {
        section: "repos",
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
        chips: () =>
          reads(this.#repos.value, (tracked) => [
            {
              count: tracked.filter((repo) => repo.addedAt >= now - 7 * day)
                .length,
              tone: "accent",
              label: "added this week",
            },
          ]),
      },
      {
        section: "repos",
        heading: "Releases",
        href: releasesHref,
        icon: phRocketLaunch,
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
        section: "repos",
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
        chips: () =>
          reads(this.#activity.value, (page: Domain.Timeline) => [
            {
              count: page.groups.filter(
                (group) => group.lastAt >= now - day / 24,
              ).length,
              tone: "accent",
              label: "in the last hour",
            },
          ]),
      },
      {
        section: "known",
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
        section: "known",
        heading: "Wiki",
        href: wikiHref,
        icon: phBooks,
        result: this.#wikiPages.value,
        line: () =>
          read(this.#wikiPages.value, (pages) => plural(pages.length, "page")),
        chips: () =>
          reads(this.#wikiEntries.value, (entries) => [
            {
              count: inStates(entries, "queued", "filing"),
              tone: "accent",
              label: "to file",
            },
            {
              count: inStates(entries, "failed"),
              tone: "danger",
              label: "failed to file",
            },
          ]),
      },
    ];
  }

  #tile(tile: Tile) {
    if (AsyncResult.isFailure(tile.result)) {
      return html`<gw-card
        class="tile"
        heading=${tile.heading}
        href=${tile.href}
        icon=${tile.icon}
        description="Couldn't load"
      ></gw-card>`;
    }

    if (!AsyncResult.isSuccess(tile.result)) {
      return html`<gw-card
        class="tile"
        heading=${tile.heading}
        icon=${tile.icon}
        loading
        lines="1"
      ></gw-card>`;
    }

    const chips = tile.chips().filter((chip) => chip.count > 0);

    // The whole tile is the link to its page
    return html`<gw-card
      class="tile"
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

  /**
   * The runs going now, each linking to its own page, with how many wait in
   * the queue as the last line, linking to the Runs page, which shows them.
   * The heading links to the Runs page narrowed to the running ones.
   */
  #runningCard() {
    const running = this.#running.value;
    const queued = this.#queuedCount();

    if (AsyncResult.isFailure(running)) {
      return html`<gw-card
        title-link
        heading="Running"
        href=${runningHref}
        icon=${phPlayCircle}
        description="Couldn't load"
      ></gw-card>`;
    }

    if (!AsyncResult.isSuccess(running)) {
      return html`<gw-card
        heading="Running"
        icon=${phPlayCircle}
        loading
        lines="2"
      ></gw-card>`;
    }

    const list = running.value;

    // A full page may hold more than it shows
    const waiting =
      queued === 0 ? "" : `${queued}${queued >= runsPage ? "+" : ""}`;

    return html`<gw-card
      title-link
      heading="Running"
      href=${runningHref}
      icon=${phPlayCircle}
      description=${
        list.length === 0
          ? "Nothing running"
          : `${plural(list.length, "run")} running now`
      }
    >
      ${
        list.length === 0 && waiting === ""
          ? nothing
          : html`<ul class="runs">
              ${list.map(
                (run) =>
                  html`<li>
                    <a href=${runHref(run.id)}>${jobName(run.job)}</a>
                    <span class="muted"
                      >${[
                        run.release === null
                          ? run.repo
                          : `${run.release.repo}@${run.release.tag}`,
                        run.worker === null ? null : `on ${run.worker}`,
                      ]
                        .filter((part) => part != null)
                        .join(" ")}${
                        run.startedAt === null
                          ? nothing
                          : html`, started ${time(run.startedAt)}`
                      }</span
                    >
                  </li>`,
              )}
              ${
                waiting === ""
                  ? nothing
                  : html`<li>
                      <a href=${runsHref}>${waiting} queued</a>
                    </li>`
              }
            </ul>`
      }
    </gw-card>`;
  }

  /** A section's heading, then anything before its tiles, then the tiles. */
  #section(
    heading: string,
    tiles: ReadonlyArray<Tile>,
    before: TemplateResult | typeof nothing = nothing,
  ) {
    return html`<gw-stack>
      <gw-page-header heading=${heading} level="2"></gw-page-header>
      ${before}
      <gw-grid max="4">${tiles.map((tile) => this.#tile(tile))}</gw-grid>
    </gw-stack>`;
  }

  override render() {
    const tiles = this.#tiles();

    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Home"
        icon=${phSquaresFour}
        description=${this.#statusLine()}
      ></gw-page-header>
      ${sections.map(({ id, heading }) =>
        this.#section(
          heading,
          tiles.filter((tile) => tile.section === id),
          id === "going" ? this.#runningCard() : nothing,
        ),
      )}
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
