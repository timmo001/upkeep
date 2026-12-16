/**
 * The quick search's index: every page, repository, job, Attention item,
 * Shepherd pull request, release comparison, skill, note and recent run as a
 * command menu option, plus a few safe actions, each weighted by its kind,
 * the page you're on and its state. Groundwork's ranking does the rest, as
 * https://groundwork.timmo.dev/components/overlays/#ranking sets out, with a
 * chip for each kind to narrow it. Pure, so a test can build it without a
 * page; `upkeep-search` feeds it the atoms.
 */
import type { CommandChip } from "@timmo001/groundwork-ui/gw-command-menu.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { Catalogue, Domain, type Reports } from "@upkeep/api";
import { Match } from "effect";
import {
  activityHref,
  attentionHref,
  attentionItemHref,
  chatHref,
  jobHref,
  jobsHref,
  releaseHref,
  releasesHref,
  reportHref,
  reportsHref,
  repoHref,
  reposHref,
  runHref,
  runsHref,
  shepherdHref,
  proposalsHref,
  shepherdPrHref,
  skillsHref,
  sourcesHref,
  wikiHref,
  wikiPageHref,
} from "./hrefs.ts";
import {
  phArrowClockwise,
  phArrowSquareOut,
  phBell,
  phBinoculars,
  phBooks,
  phBriefcase,
  phChatCircle,
  phClockCounterClockwise,
  phFileText,
  phFolder,
  phGitMerge,
  phGitPullRequest,
  phLightbulb,
  phNotePencil,
  phPalette,
  phPause,
  phPlay,
  phPlayCircle,
  phPuzzlePiece,
  phRocketLaunch,
  phSquaresFour,
  phWarningCircle,
} from "./icons.ts";
import type { Route } from "./upkeep.ts";

/** What the index is built from: the atoms' values, as far as each has loaded. */
export interface SearchData {
  readonly jobs: ReadonlyArray<Domain.JobStatus>;
  readonly repos: ReadonlyArray<Domain.TrackedRepo>;
  readonly attention: ReadonlyArray<Domain.AttentionItem>;
  readonly shepherd: ReadonlyArray<Domain.ShepherdPr>;
  readonly releases: ReadonlyArray<Domain.ReleaseEntry>;
  readonly skills: ReadonlyArray<Domain.SkillsSnapshot>;
  readonly notes: ReadonlyArray<Domain.Note>;
  /** Proposals waiting for your answer. */
  readonly proposals?: ReadonlyArray<Domain.Proposal>;
  /** Configured Upkeep reports. */
  readonly reports?: ReadonlyArray<Reports.ReportOverview>;
  /** The wiki's pages. */
  readonly wiki?: ReadonlyArray<Domain.WikiPage>;
  readonly runs: ReadonlyArray<Domain.Run>;
  /** Each page's counts in words, such as "3 need you", by its href. */
  readonly counts: Readonly<Record<string, string>>;
  /** The themes the picker offers, for the theme actions. */
  readonly themes: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
}

/** The kinds of thing it finds, each a group, in the order they show. */
type Kind =
  | "pages"
  | "repos"
  | "jobs"
  | "attention"
  | "shepherd"
  | "releases"
  | "skills"
  | "proposals"
  | "reports"
  | "wiki"
  | "notes"
  | "runs"
  | "actions";

const groups: Record<Kind, string> = {
  pages: "Pages",
  repos: "Repositories",
  jobs: "Jobs",
  attention: "Attention",
  shepherd: "Shepherd",
  releases: "Releases",
  skills: "Skills",
  proposals: "Proposals",
  reports: "Reports",
  wiki: "Wiki",
  notes: "Notes",
  runs: "Runs",
  actions: "Actions",
};

const groupOrder: ReadonlyArray<Kind> = [
  "pages",
  "repos",
  "jobs",
  "attention",
  "shepherd",
  "releases",
  "skills",
  "proposals",
  "reports",
  "wiki",
  "notes",
  "runs",
  "actions",
];

/** The icon each kind's chip shows, the one its page or items use. */
const kindIcon: Record<Kind, string> = {
  pages: phSquaresFour,
  repos: phFolder,
  jobs: phBriefcase,
  attention: phBell,
  shepherd: phGitMerge,
  releases: phRocketLaunch,
  skills: phPuzzlePiece,
  proposals: phLightbulb,
  reports: phFileText,
  wiki: phBooks,
  notes: phNotePencil,
  runs: phPlayCircle,
  actions: phPlay,
};

/**
 * The menu's chips, one for each kind in the order the groups show, so the
 * search can be narrowed to one kind. The menu leaves out those with nothing
 * in them.
 */
export const searchChips: ReadonlyArray<CommandChip> = groupOrder.map(
  (kind) => ({ value: kind, label: groups[kind], icon: kindIcon[kind] }),
);

/**
 * How much each kind counts: the places looked for most rank highest, and
 * notes, which are rarely where you mean to go, lowest.
 */
const kindWeight: Record<Kind, number> = {
  pages: 1.3,
  repos: 1.2,
  jobs: 1.1,
  attention: 1,
  shepherd: 1,
  releases: 0.9,
  skills: 0.9,
  proposals: 0.9,
  reports: 0.95,
  wiki: 0.9,
  runs: 0.8,
  notes: 0.7,
  actions: 0.8,
};

/** What the page you're on is about. */
const aboutWeight = 1.6;

/** The kind a list page shows. */
const listWeight = 1.3;

/** Something that needs you: an Attention item, a failed run, a parked job. */
const needsYouWeight = 1.2;

/** A job's actions rank just under the job itself. */
const actionWeight = 0.8;

/** The page, kind and things the route is about. */
interface Context {
  readonly page: string;
  readonly kind?: Kind;
  readonly repo?: string;
  readonly job?: string;
  readonly url?: string;
  readonly pr?: string;
  readonly run?: Domain.Run;
}

/** `owner/name` of a GitHub URL, if it's one. */
const repoOfUrl = (url: string) =>
  /^https:\/\/github\.com\/([^/]+\/[^/]+)/.exec(url)?.[1];

const contextOf = (route: Route, data: SearchData): Context =>
  Match.value(route).pipe(
    Match.tagsExhaustive({
      Chat: (): Context => ({ page: chatHref }),
      Capture: (): Context => ({ page: chatHref }),
      Task: (): Context => ({ page: chatHref }),
      Thread: (): Context => ({ page: chatHref }),
      Activity: (): Context => ({ page: activityHref }),
      Attention: (): Context => ({ page: attentionHref, kind: "attention" }),
      AttentionItem: ({ url }): Context => {
        const repo = repoOfUrl(url);

        return {
          page: attentionHref,
          kind: "attention",
          url,
          ...(repo !== undefined && { repo }),
        };
      },
      Shepherd: (): Context => ({ page: shepherdHref, kind: "shepherd" }),
      ShepherdPr: ({ id }): Context => {
        const pr = data.shepherd.find((entry) => entry.id === id);

        return {
          page: shepherdHref,
          kind: "shepherd",
          pr: id,
          ...(pr !== undefined && { repo: pr.repo }),
        };
      },
      Skills: (): Context => ({ page: skillsHref, kind: "skills" }),
      Sources: (): Context => ({ page: sourcesHref }),
      Proposals: (): Context => ({ page: proposalsHref, kind: "proposals" }),
      Reports: (): Context => ({ page: reportsHref, kind: "reports" }),
      Report: (): Context => ({ page: reportsHref, kind: "reports" }),
      Wiki: (): Context => ({ page: wikiHref, kind: "wiki" }),
      WikiPage: (): Context => ({ page: wikiHref, kind: "wiki" }),
      Releases: (): Context => ({ page: releasesHref, kind: "releases" }),
      Release: ({ repo }): Context => ({
        page: releasesHref,
        kind: "releases",
        repo,
      }),
      Repos: (): Context => ({ page: reposHref, kind: "repos" }),
      Repo: ({ repo }): Context => ({ page: reposHref, kind: "repos", repo }),
      Jobs: (): Context => ({ page: jobsHref, kind: "jobs" }),
      Job: ({ id }): Context => ({ page: jobsHref, kind: "jobs", job: id }),
      Runs: (): Context => ({ page: runsHref, kind: "runs" }),
      Run: ({ id }): Context => {
        const run = data.runs.find((entry) => entry.id === id);

        return {
          page: runsHref,
          kind: "runs",
          ...(run !== undefined && {
            run,
            job: run.job,
            ...(run.repo !== undefined &&
              run.repo !== null && { repo: run.repo }),
          }),
        };
      },
    }),
  );

/** What an option is about, for weighting it by the page you're on. */
interface Subject {
  readonly repo?: string | null | undefined;
  readonly job?: string | undefined;
  readonly url?: string | undefined;
  readonly pr?: string | undefined;
  readonly run?: string | undefined;
}

const contextWeight = (kind: Kind, subject: Subject, context: Context) => {
  const about =
    (subject.repo != null && subject.repo === context.repo) ||
    (subject.job !== undefined && subject.job === context.job) ||
    (subject.url !== undefined && subject.url === context.url) ||
    (subject.pr !== undefined && subject.pr === context.pr) ||
    (subject.run !== undefined && subject.run === context.run?.id);

  if (about) return aboutWeight;

  return kind === context.kind ? listWeight : 1;
};

/** An option as the index builds it, with its kind to order it by. */
interface Entry {
  readonly kind: Kind;
  readonly option: OptionItem;
}

const entry = (
  kind: Kind,
  option: Omit<OptionItem, "group" | "weight">,
  weight: number,
): Entry => ({ kind, option: { ...option, group: groups[kind], weight } });

/** A page of the dashboard, as the search lists it. */
export interface SearchPage {
  readonly href: string;
  readonly label: string;
  readonly icon: string;
  /** What the page is, in a line, for the menu. */
  readonly description: string;
  readonly about: ReadonlyArray<string>;
}

const chatPage: SearchPage = {
  href: chatHref,
  label: "Chat",
  icon: phChatCircle,
  description: "Talk to the general agent, with status, tasks and Inbox",
  about: [
    "chat with the general agent, coordinator, assistant",
    "home, overview, dashboard, tasks, workers, inbox, catch up",
    "start page, send a message, ask, hand over a task, change across repos",
  ],
};

/** What each page is for, in the words you'd search with. */
const pages: ReadonlyArray<SearchPage> = [
  chatPage,
  {
    href: activityHref,
    label: "Activity",
    icon: phClockCounterClockwise,
    description: "What happened lately across your repositories",
    about: [
      "timeline of what happened lately, history",
      "merged, released, pushed, commits, events across repositories",
    ],
  },
  {
    href: attentionHref,
    label: "Attention",
    icon: phBell,
    description: "Pull requests and issues waiting on you",
    about: [
      "pull requests and issues waiting on me, review queue",
      "needs me, approve, decide, blocked, stale, notifications",
      "watched repositories, inbox",
    ],
  },
  {
    href: shepherdHref,
    label: "Shepherd",
    icon: phGitMerge,
    description: "Your pull requests, looked after once they're pushed",
    about: [
      "my pull requests looked after once pushed",
      "CI fixes, failing checks, review comments, conflicts",
      "held fixes waiting for an answer, merge, watched pull requests",
    ],
  },
  {
    href: skillsHref,
    label: "Skills",
    icon: phPuzzlePiece,
    description: "Agent skills in each repository, and changes to them",
    about: [
      "agent skills in each repository",
      "held skill changes to approve, imports, upstream updates",
    ],
  },
  {
    href: proposalsHref,
    label: "Proposals",
    icon: phLightbulb,
    description: "Changes proposed from the sources repositories follow",
    about: [
      "changes proposed from specs, design systems and docs a repository follows",
      "approve, request changes, drop, not now, decisions, standards",
    ],
  },
  {
    href: reportsHref,
    label: "Reports",
    icon: phFileText,
    description: "Structured scanners and agent reports configured in Upkeep",
    about: [
      "reports, migrations, hass removal, scheduled scans, code scanners",
      "add report, run report, agent reports, dashboard reports",
    ],
  },
  {
    href: sourcesHref,
    label: "Sources",
    icon: phBinoculars,
    description: "Specs, design systems and docs your repositories follow",
    about: [
      "outside sources each repository follows in tooling.yml",
      "specs, design systems, docs, feeds, what changed, source reviews",
    ],
  },
  {
    href: wikiHref,
    label: "Wiki",
    icon: phBooks,
    description: "What agents learned from outside sources",
    about: [
      "what agents learned from outside sources, research, knowledge",
      "wiki entries filed, decisions on sources",
    ],
  },
  {
    href: releasesHref,
    label: "Releases",
    icon: phRocketLaunch,
    description: "What changed since each repository's last release",
    about: [
      "what changed since each repository's last release",
      "release comparisons, changelog, next version, publish, tags",
    ],
  },
  {
    href: runsHref,
    label: "Runs",
    icon: phPlayCircle,
    description: "Every job run, how it went and its log",
    about: [
      "job runs, what ran and how it went",
      "failures, logs, heals, retries, history",
    ],
  },
  {
    href: jobsHref,
    label: "Jobs",
    icon: phBriefcase,
    description: "The jobs Upkeep runs, and when",
    about: [
      "the jobs Upkeep runs, catalogue, schedules, cron",
      "parked, paused, run a job now, workers, Upkeep notes",
    ],
  },
  {
    href: reposHref,
    label: "Repos",
    icon: phFolder,
    description: "The repositories Upkeep looks after",
    about: [
      "tracked repositories, watched repositories",
      "consumers, names, notes for agents",
    ],
  },
];

const noData: SearchData = {
  jobs: [],
  repos: [],
  attention: [],
  shepherd: [],
  releases: [],
  skills: [],
  notes: [],
  runs: [],
  counts: {},
  themes: [],
};

/** The nav page the route belongs to, for the jump button and the menu's mark. */
export const currentPage = (route: Route): SearchPage => {
  const href = contextOf(route, noData).page;

  return pages.find((page) => page.href === href) ?? chatPage;
};

/** A run state's name, such as `Handed off`. */
const stateName = (state: string) => {
  const words = state.replaceAll("-", " ");

  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

const sectionName: Record<Domain.AttentionSection, string> = {
  "needs-you": "Needs you",
  approve: "Approve",
  decide: "Decide",
  review: "Review",
  blocked: "Blocked",
  stale: "Going stale",
  waiting: "Waiting",
  backlog: "Backlog",
  watching: "Watching",
  shepherd: "Shepherd",
};

const attentionIcon: Record<Domain.AttentionKind, string> = {
  pull: phGitPullRequest,
  issue: phWarningCircle,
  notification: phBell,
};

const attentionWord: Record<Domain.AttentionKind, string> = {
  pull: "pull request",
  issue: "issue",
  notification: "notification",
};

const ended = (state: Domain.RunState) =>
  state !== "queued" && state !== "running";

const failed = (state: Domain.RunState) =>
  state === "failed" || state === "needs-you";

/** A note's first line, short enough for a label. */
const firstLine = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";

  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

const modes = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "darker", label: "Darker" },
];

/**
 * The menu's options for the page `route` shows: every group in a fixed
 * order, Pages first, with what the page is about first in each group, as
 * the list shows before anything is typed.
 */
export const searchOptions = (
  data: SearchData,
  route: Route,
): ReadonlyArray<OptionItem> => {
  const context = contextOf(route, data);
  const jobNames = new Map(data.jobs.map((job) => [job.id, job.name]));

  const repoNames = new Map(
    data.repos.map((repo) => [repo.repo, repo.name ?? repo.title ?? repo.repo]),
  );

  const weigh = (kind: Kind, subject: Subject, needsYou = false) =>
    kindWeight[kind] *
    contextWeight(kind, subject, context) *
    (needsYou ? needsYouWeight : 1);

  const entries: Entry[] = [
    ...pages.map((page) =>
      entry(
        "pages",
        {
          value: `go:${page.href}`,
          label: page.label,
          icon: page.icon,
          keywords: page.about,
          // What the page is, then what waits there, as the nav counts it
          description:
            data.counts[page.href] === undefined ||
            data.counts[page.href] === ""
              ? page.description
              : `${page.description} · ${data.counts[page.href]}`,
        },
        kindWeight.pages * (page.href === context.page ? listWeight : 1),
      ),
    ),

    // Opens the Capture sheet over the current page rather than going anywhere
    entry(
      "pages",
      {
        value: "act:capture",
        label: "Capture",
        icon: phNotePencil,
        description:
          "Capture a note, idea or link as a task for the general agent",
        keywords: [
          "capture, note, idea, quick capture, share, research, triage, coordinator",
        ],
      },
      kindWeight.pages,
    ),

    ...data.repos.map((repo) => {
      const name = repoNames.get(repo.repo) ?? repo.repo;

      return entry(
        "repos",
        {
          value: `go:${repoHref(repo.repo)}`,
          label: name,
          icon: phFolder,
          ...(name !== repo.repo && { description: repo.repo }),
          keywords: [
            repo.repo,
            "tracked watched repository, its jobs and notes",
            ...repo.jobs,
          ],
        },
        weigh("repos", { repo: repo.repo }),
      );
    }),

    ...data.jobs.map((job) =>
      entry(
        "jobs",
        {
          value: `go:${jobHref(job.id)}`,
          label: job.name,
          icon: phBriefcase,
          description: job.description,
          keywords: [
            job.id,
            "job, its runs, schedule and settings",
            ...(job.parked === null ? [] : ["parked"]),
            ...(job.paused === null ? [] : ["paused"]),
          ],
        },
        weigh("jobs", { job: job.id }, job.parked !== null),
      ),
    ),

    ...data.attention
      .filter((item) => !item.hidden)
      .map((item) => {
        const page = attentionItemHref(item.url);

        return entry(
          "attention",
          {
            value: page === undefined ? `ext:${item.url}` : `go:${page}`,
            label: item.title,
            icon: attentionIcon[item.kind],
            description: `${item.repo}${item.number === null ? "" : `#${item.number}`} · ${sectionName[item.section]}`,
            keywords: [
              attentionWord[item.kind],
              ...(item.author === null ? [] : [item.author]),
              ...item.labels,
              item.area.name,
              ...(item.note === null ? [] : [item.note.text]),
            ],
          },
          weigh(
            "attention",
            { repo: item.repo, url: item.url },
            item.section === "needs-you",
          ),
        );
      }),

    ...data.shepherd.map((pr) =>
      entry(
        "shepherd",
        {
          value: `go:${shepherdPrHref(pr.id)}`,
          label: pr.title ?? pr.branch,
          icon: phGitMerge,
          description: `${pr.repo}${pr.number === null ? "" : `#${pr.number}`} · ${stateName(pr.state)}`,
          keywords: [
            pr.branch,
            "my pull request Shepherd looks after, CI fixes and reviews",
          ],
        },
        weigh(
          "shepherd",
          { repo: pr.repo, pr: pr.id },
          pr.confirm || pr.state === "stopped",
        ),
      ),
    ),

    ...data.releases.map((release) =>
      entry(
        "releases",
        {
          value: `go:${releaseHref(release.repo)}`,
          label: release.name,
          icon: phRocketLaunch,
          description: [
            release.repo,
            ...(release.nextVersion === null
              ? []
              : [`next ${release.nextVersion}`]),
            ...(release.needsRelease ? ["needs a release"] : []),
          ].join(" · "),
          keywords: ["release comparison, changelog, next version"],
        },
        weigh("releases", { repo: release.repo }, release.needsRelease),
      ),
    ),

    ...data.skills.flatMap((snapshot) =>
      snapshot.skills.map((skill) =>
        entry(
          "skills",
          {
            value: `go:${skillsHref}?q=${encodeURIComponent(skill.name)}`,
            label: skill.name,
            icon: phPuzzlePiece,
            description: skill.description,
            keywords: [snapshot.repo, `${skill.source} agent skill`],
          },
          weigh("skills", { repo: snapshot.repo }),
        ),
      ),
    ),

    ...(data.proposals ?? []).map((proposal) =>
      entry(
        "proposals",
        {
          value: `go:${proposalsHref}?q=${encodeURIComponent(proposal.title)}`,
          label: proposal.title,
          icon: phLightbulb,
          description: `${proposal.repo}${proposal.source === null ? "" : ` · from ${proposal.source}`}`,
          keywords: [
            proposal.repo,
            "proposal waiting for your answer",
            ...(proposal.source === null ? [] : [proposal.source]),
          ],
        },
        weigh("proposals", { repo: proposal.repo }, true),
      ),
    ),

    ...(data.reports ?? []).map((item) =>
      entry(
        "reports",
        {
          value: `go:${reportHref(item.definition.id)}`,
          label: item.definition.title,
          icon: phFileText,
          description:
            item.latest?.headline ??
            item.definition.description ??
            `${item.definition.kind} report`,
          keywords: [
            item.definition.id,
            item.definition.kind,
            "report",
            ...item.definition.repos,
          ],
        },
        weigh("reports", {}),
      ),
    ),

    ...(data.wiki ?? [])
      .filter((page) => page.path !== "index")
      .map((page) =>
        entry(
          "wiki",
          {
            value: `go:${wikiPageHref(page.path)}`,
            label: page.title,
            icon: phBooks,
            description: [page.kind ?? "wiki", page.path].join(" · "),
            keywords: [
              page.path,
              "wiki page, what's known about it",
              ...page.repos,
              ...page.tags,
            ],
          },
          weigh("wiki", {}),
        ),
      ),

    ...data.notes.map((note) =>
      entry(
        "notes",
        {
          value: `go:${Domain.noteScopePath(note.scope)}`,
          label: firstLine(note.text),
          icon: phNotePencil,
          description: `Note for ${Domain.noteScopeName(note.scope)}`,
          keywords: [note.scope, "note for the agents", note.text],
        },
        weigh("notes", { repo: note.scope }),
      ),
    ),

    ...data.runs.map((run) => {
      const job = jobNames.get(run.job) ?? run.job;
      const repo = run.repo ?? null;

      return entry(
        "runs",
        {
          value: `go:${runHref(run.id)}`,
          label:
            repo === null ? job : `${job} · ${repoNames.get(repo) ?? repo}`,
          icon: phPlayCircle,
          description: [
            stateName(run.state),
            ...(run.summary === null ? [] : [firstLine(run.summary)]),
          ].join(" · "),
          keywords: [
            run.id,
            run.job,
            "run, its log and what it did",
            ...(run.error === null ? [] : [run.error]),
            ...(run.worker === null ? [] : [run.worker]),
          ],
        },
        weigh(
          "runs",
          { repo, job: run.job, run: run.id },
          failed(run.state) && Domain.waitsOnYou(run),
        ),
      );
    }),

    ...actions(data, context, weigh),
  ];

  const rank = new Map(groupOrder.map((kind, index) => [kind, index]));

  return entries
    .map((built, index) => ({ ...built, index }))
    .toSorted(
      (a, b) =>
        (rank.get(a.kind) ?? 0) - (rank.get(b.kind) ?? 0) ||
        (b.option.weight ?? 1) - (a.option.weight ?? 1) ||
        a.index - b.index,
    )
    .map(({ option }) => option);
};

/** The safe actions: a job's run, pause and resume, retrying this run, the look, and this page on GitHub. */
const actions = (
  data: SearchData,
  context: Context,
  weigh: (kind: Kind, subject: Subject) => number,
): ReadonlyArray<Entry> => {
  const github =
    context.url ??
    (context.repo === undefined
      ? undefined
      : `https://github.com/${context.repo}`);

  return [
    entry(
      "actions",
      {
        value: "act:issues",
        label: "Launch an issue",
        icon: phWarningCircle,
        description:
          "Pick an open issue across tracked repositories for the general agent",
        keywords: [
          "issues, open issues, pick an issue, launch issue, work on issue, coordinator",
        ],
      },
      kindWeight.actions * (context.page === chatHref ? aboutWeight : 1.2),
    ),
    ...data.jobs.flatMap((job) => {
      const weight = weigh("jobs", { job: job.id }) * actionWeight;

      return [
        // A run of the change job without what to change does nothing; changes
        // are asked for in the chat
        ...(job.id === Catalogue.change.id
          ? []
          : [
              entry(
                "actions",
                {
                  value: `act:run:${job.id}`,
                  label: `Run ${job.name} now`,
                  icon: phPlay,
                  keywords: [job.id, "start, trigger, queue a run"],
                },
                weight,
              ),
            ]),
        job.paused === null
          ? entry(
              "actions",
              {
                value: `act:pause:${job.id}`,
                label: `Pause ${job.name}`,
                icon: phPause,
                keywords: [job.id, "stop, hold, turn off"],
              },
              weight,
            )
          : entry(
              "actions",
              {
                value: `act:resume:${job.id}`,
                label: `Resume ${job.name}`,
                icon: phPlay,
                keywords: [job.id, "carry on, unpause, turn on"],
              },
              weight,
            ),
      ];
    }),

    ...(context.run !== undefined && ended(context.run.state)
      ? [
          entry(
            "actions",
            {
              value: `act:retry:${context.run.id}`,
              label: "Retry this run",
              icon: phArrowClockwise,
              keywords: ["run again, rerun"],
            },
            kindWeight.actions * aboutWeight,
          ),
        ]
      : []),

    ...(github === undefined
      ? []
      : [
          entry(
            "actions",
            {
              value: `ext:${github}`,
              label: "Open on GitHub",
              icon: phArrowSquareOut,
              description: github.replace("https://github.com/", ""),
              keywords: ["this page on GitHub, external link"],
            },
            kindWeight.actions * aboutWeight,
          ),
        ]),

    ...data.themes.map((theme) =>
      entry(
        "actions",
        {
          value: `act:theme:${theme.id}`,
          label: `Theme: ${theme.label}`,
          icon: phPalette,
          keywords: ["change theme, colors, look, appearance"],
        },
        kindWeight.actions,
      ),
    ),

    ...modes.map((mode) =>
      entry(
        "actions",
        {
          value: `act:mode:${mode.id}`,
          label: `Mode: ${mode.label}`,
          icon: phPalette,
          keywords: ["light or dark mode, appearance, look"],
        },
        kindWeight.actions,
      ),
    ),
  ];
};

const githubLink =
  /^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?(?:\/(pull|issues)\/(\d+))?(?:[/?#]\S*)?$/i;

/** The group a pasted link's places show under. */
export const linkGroup = "This link";

/**
 * For a pasted GitHub link, the places it has in Upkeep, pinned above
 * everything: its Attention page when Attention holds it, its Shepherd page
 * when Shepherd looks after it, its repository and release comparison when
 * they're tracked, and GitHub itself last. Anything else gives none.
 */
export const linkOptions = (
  query: string,
  data: {
    readonly attention: ReadonlyArray<
      Pick<Domain.AttentionItem, "url" | "title">
    >;
    readonly shepherd: ReadonlyArray<
      Pick<Domain.ShepherdPr, "id" | "repo" | "number" | "title" | "branch">
    >;
    readonly repos: ReadonlyArray<
      Pick<Domain.TrackedRepo, "repo" | "name" | "title">
    >;
    readonly releases: ReadonlyArray<
      Pick<Domain.ReleaseEntry, "repo" | "name">
    >;
  },
): ReadonlyArray<OptionItem> => {
  const link = query.trim();
  const match = githubLink.exec(link);

  if (match === null) return [];

  const [, owner = "", name = "", kind, number] = match;
  const repo = `${owner}/${name}`.toLowerCase();

  const item =
    kind === undefined || number === undefined
      ? undefined
      : data.attention.find(
          (entry) =>
            entry.url.toLowerCase() ===
            `https://github.com/${repo}/${kind.toLowerCase()}/${number}`,
        );

  const pr =
    kind?.toLowerCase() === "pull" && number !== undefined
      ? data.shepherd.find(
          (entry) =>
            entry.repo.toLowerCase() === repo &&
            entry.number === Number(number),
        )
      : undefined;

  const tracked = data.repos.find((entry) => entry.repo.toLowerCase() === repo);

  const release = data.releases.find(
    (entry) => entry.repo.toLowerCase() === repo,
  );

  const itemPage = item === undefined ? undefined : attentionItemHref(item.url);

  const pinned = (
    option: Omit<OptionItem, "group" | "pinned">,
  ): OptionItem => ({
    ...option,
    group: linkGroup,
    pinned: true,
  });

  return [
    ...(itemPage === undefined
      ? []
      : [
          pinned({
            value: `go:${itemPage}`,
            label: "Open in Attention",
            icon: phBell,
            ...(item !== undefined && { description: item.title }),
          }),
        ]),
    ...(pr === undefined
      ? []
      : [
          pinned({
            value: `go:${shepherdPrHref(pr.id)}`,
            label: "Open in Shepherd",
            icon: phGitMerge,
            description: pr.title ?? pr.branch,
          }),
        ]),
    ...(tracked === undefined
      ? []
      : [
          pinned({
            value: `go:${repoHref(tracked.repo)}`,
            label: `Open ${tracked.name ?? tracked.title ?? tracked.repo}`,
            icon: phFolder,
            description: tracked.repo,
          }),
        ]),
    ...(release === undefined
      ? []
      : [
          pinned({
            value: `go:${releaseHref(release.repo)}`,
            label: `Release comparison for ${release.name}`,
            icon: phRocketLaunch,
            description: release.repo,
          }),
        ]),
    pinned({
      value: `ext:${link}`,
      label: "Open on GitHub",
      icon: phArrowSquareOut,
      description: link.replace(/^https?:\/\/(?:www\.)?github\.com\//i, ""),
    }),
  ];
};
