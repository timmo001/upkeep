/**
 * `upkeep-home`: the Home page, at `home`, for what needs doing at a glance;
 * the app opens on the chat. Its header says
 * Upkeep's one status, as the bar and `upkeep status` do, with Change to ask
 * for a change; under it the other pages are tiles in sections: what needs
 * you, the repositories, what's going on, and what's known from outside
 * sources. Each tile is a link to its page
 * with the page's icon and description from the command menu, and badges for
 * where it stands, with the same counts as the nav's badges, or one saying
 * there's nothing when there isn't. What's going on opens with the runs going
 * now, with how many wait in the queue last, apart from those waiting for a
 * machine that's offline; and Catch up follows as a part of it.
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
  phRobot,
  phRocketLaunch,
  phSquaresFour,
} from "./icons.ts";
import { pageDescription } from "./search.ts";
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
import { downWorkers, waitsOffline, workerFor } from "./machines.ts";
import {
  activityHref,
  agents,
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
  runsHref,
  runsIn,
  runsPage,
  shepherdHref,
  tasks,
  tasksHref,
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
import "./upkeep-change.ts";
import "./upkeep-runs.ts";

/** A day, for what happened lately. */
const day = 86_400_000;

/** The Runs page narrowed to the runs going now. */
const runningHref = `${runsHref}?state=running`;

/** The Runs page narrowed to the runs waiting for a machine that's offline. */
const offlineHref = `${runsHref}?offline`;

/** The sections the tiles sit in, in the order they show. */
const sections = [
  { id: "you", heading: "Needs you" },
  { id: "repos", heading: "Repositories" },
  { id: "going", heading: "Going on" },
  { id: "known", heading: "Knowledge" },
] as const;

type Section = (typeof sections)[number]["id"];

/** A tile's badge: a count, marked when a full page may hold more. */
interface Chip extends Badge {
  readonly more?: boolean;
}

/** One tile: its page, and what its badges say once its data is in. */
interface Tile {
  readonly section: Section;
  readonly heading: string;
  readonly href: string;
  readonly icon: string;
  readonly result: AsyncResult.AsyncResult<unknown, unknown>;
  readonly chips: () => ReadonlyArray<Chip>;
  /** The badge it shows when none of its counts has anything. */
  readonly empty: string;
}

/** A tile's badges from one atom, or none until it's in. */
const reads = <A>(
  result: AsyncResult.AsyncResult<A, unknown>,
  then: (value: A) => ReadonlyArray<Chip>,
): ReadonlyArray<Chip> =>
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
    `,
  ];

  readonly #status = new AtomController(this, () => status, always);

  readonly #tasks = new AtomController(this, () => tasks(false), always);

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

  readonly #workers = new AtomController(this, () => agents, always);

  /** The header's line: Upkeep's status and the live workers. */
  #statusLine() {
    const result = this.#status.value;

    if (!AsyncResult.isSuccess(result)) return "";

    const { summary, workers } = result.value;

    return `${summary}. ${plural(workers.length, "worker")} live`;
  }

  /**
   * The queued runs, split into those waiting their turn and those waiting
   * for a machine that's offline, which only start once it's back, with the
   * machines they wait for. Whether a full page may hold more, too.
   */
  #queuedSplit() {
    const queued = AsyncResult.isSuccess(this.#queued.value)
      ? this.#queued.value.value
      : [];

    const down = downWorkers(
      AsyncResult.isSuccess(this.#workers.value)
        ? this.#workers.value.value
        : [],
    );

    const offline = queued.filter((run) => waitsOffline(run, down));

    return {
      waiting: queued.length - offline.length,
      offline: offline.length,
      machines: [
        ...new Set(offline.flatMap((run) => workerFor(run) ?? [])),
      ].toSorted((a, b) => a.localeCompare(b)),
      more: queued.length >= runsPage,
    };
  }

  #tiles(): ReadonlyArray<Tile> {
    const now = Date.now();
    const queued = this.#queuedSplit();

    return [
      {
        section: "you",
        heading: "Tasks",
        href: tasksHref,
        icon: phRobot,
        result: this.#tasks.value,
        empty: "No open tasks",
        chips: () =>
          reads(this.#tasks.value, (items) => [
            {
              count: items.filter((item) => item.state === "needs-you").length,
              tone: "warning",
              label: "needs you",
            },
            {
              count: items.filter((item) => item.state === "working").length,
              tone: "info",
              label: "working",
            },
          ]),
      },
      {
        section: "you",
        heading: "Attention",
        href: attentionHref,
        icon: phBell,
        result: this.#attention.value,
        empty: "Nothing needs you",
        chips: () =>
          reads(this.#attention.value, (page) => {
            const counts = attentionCounts(page);

            return [
              { count: counts.needsYou, tone: "danger", label: "need you" },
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
        empty: "No pull requests to look after",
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
        empty: "No skill changes",
        chips: () =>
          reads(this.#skills.value, (skills) => [
            {
              count: skillsWaiting(skills),
              tone: "accent",
              label: "waiting for approval",
            },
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
        empty: "Nothing waiting for your answer",
        chips: () =>
          reads(this.#proposals.value, (proposals) => [
            {
              count: inStates(proposals, "waiting"),
              tone: "accent",
              label: "waiting for your answer",
            },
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
        section: "repos",
        heading: "Repositories",
        href: reposHref,
        icon: phFolder,
        result: this.#repos.value,
        empty: "No repositories tracked",
        chips: () =>
          reads(this.#repos.value, (tracked) => [
            { count: tracked.length, tone: "neutral", label: "tracked" },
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
        empty: "Nothing due a release",
        chips: () =>
          reads(this.#releases.value, (releases) =>
            releasesDue(releases).map((badge) => ({
              ...badge,
              label: `due a ${badge.label} release`,
            })),
          ),
      },
      {
        section: "repos",
        heading: "Activity",
        href: activityHref,
        icon: phClockCounterClockwise,
        result: this.#activity.value,
        empty: "Nothing in the last day",
        chips: () =>
          reads(this.#activity.value, (page: Domain.Timeline) => {
            const since = (millis: number) =>
              page.groups.filter((group) => group.lastAt >= now - millis)
                .length;

            // The first page only holds so many; a full one may hold more
            const full = page.next !== null;

            return [
              {
                count: since(day / 24),
                tone: "accent",
                label: "in the last hour",
                more: full && since(day / 24) === page.groups.length,
              },
              {
                count: since(day),
                tone: "neutral",
                label: "in the last day",
                more: full && since(day) === page.groups.length,
              },
            ];
          }),
      },
      {
        section: "going",
        heading: "Runs",
        href: runsHref,
        icon: phPlayCircle,
        result: this.#running.value,
        empty: "Nothing running",
        chips: () => [
          ...reads(this.#status.value, (now) => [
            {
              count: failuresWaiting(now),
              tone: "danger",
              label: "failures waiting on you",
            },
          ]),
          ...reads(this.#running.value, (running) => [
            { count: running.length, tone: "info", label: "running" },
          ]),
          {
            count: queued.waiting,
            tone: "neutral",
            label: "queued",
            more: queued.more,
          },
          {
            count: queued.offline,
            tone: "neutral",
            label: `waiting for ${queued.machines.join(", ")}, offline`,
          },
        ],
      },
      {
        section: "going",
        heading: "Jobs",
        href: jobsHref,
        icon: phBriefcase,
        result: this.#jobs.value,
        empty: "No jobs",
        chips: () => [
          ...reads(this.#jobs.value, (list) => {
            const { parked, paused } = jobsHeld(list);

            return [
              { count: parked, tone: "warning", label: "parked" },
              { count: paused, tone: "neutral", label: "paused" },
              {
                count: list.length - parked - paused,
                tone: "neutral",
                label: "on schedule",
              },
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
        section: "known",
        heading: "Sources",
        href: sourcesHref,
        icon: phBinoculars,
        result: this.#sources.value,
        empty: "No sources followed",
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
            {
              count: new Set(sources.map((source) => source.source)).size,
              tone: "neutral",
              label: "followed",
            },
            {
              count: new Set(sources.map((source) => source.repo)).size,
              tone: "neutral",
              label: "repositories following",
            },
          ]),
      },
      {
        section: "known",
        heading: "Wiki",
        href: wikiHref,
        icon: phBooks,
        result: this.#wikiPages.value,
        empty: "Nothing in the wiki yet",
        chips: () => [
          ...reads(this.#wikiEntries.value, (entries) => [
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
          ...reads(this.#wikiPages.value, (pages) => [
            { count: pages.length, tone: "neutral", label: "pages" },
          ]),
        ],
      },
    ];
  }

  #tile(tile: Tile) {
    const description = pageDescription(tile.href);

    if (AsyncResult.isFailure(tile.result)) {
      return html`<gw-card
        class="tile"
        heading=${tile.heading}
        href=${tile.href}
        icon=${tile.icon}
        description=${description}
      >
        <div class="chips">
          <gw-chip size="small" tone="danger">Couldn't load</gw-chip>
        </div>
      </gw-card>`;
    }

    if (!AsyncResult.isSuccess(tile.result)) {
      return html`<gw-card
        class="tile"
        heading=${tile.heading}
        icon=${tile.icon}
        description=${description}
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
      description=${description}
    >
      <div class="chips">
        ${
          chips.length === 0
            ? html`<gw-chip size="small" tone="neutral">${tile.empty}</gw-chip>`
            : chips.map(
                (chip) =>
                  html`<gw-chip size="small" tone=${chip.tone}
                    >${chip.count}${chip.more === true ? "+" : ""}
                    ${chip.label}</gw-chip
                  >`,
              )
        }
      </div>
    </gw-card>`;
  }

  /**
   * The runs going now, in the Runs page's table, with how many wait in the
   * queue under it, linking to the Runs page, which shows them. The heading
   * links to the Runs page narrowed to the running ones.
   */
  #runningCard() {
    const running = this.#running.value;
    const queued = this.#queuedSplit();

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
      queued.waiting === 0 ? "" : `${queued.waiting}${queued.more ? "+" : ""}`;

    // The Runs page's own table, showing only the running runs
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
        list.length === 0
          ? nothing
          : html`<upkeep-runs state="running"></upkeep-runs>`
      }
      ${
        waiting === ""
          ? nothing
          : html`<a href=${runsHref}>${waiting} queued</a>`
      }
      ${
        queued.offline === 0
          ? nothing
          : html`<a href=${offlineHref}
              >${queued.offline} waiting for ${queued.machines.join(", ")},
              offline</a
            >`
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
      >
        <upkeep-change slot="actions"></upkeep-change>
      </gw-page-header>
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
