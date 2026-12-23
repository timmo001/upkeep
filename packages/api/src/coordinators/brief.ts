/**
 * Renders a coordinator's brief to the one text its session starts with and
 * gets again after every compaction or fresh session. The server fills
 * `Brief.text` with it, and the session and the plugin both print that, so
 * there is no second renderer to drift. Each section has its own budget
 * instead of one cap on the whole: the state page runs to about 8,000
 * characters and is cut with a pointer to its wiki page; the rest is compact,
 * a list is cut with "and N more", and a line is cut at its own length. The
 * log is never in a brief; only these fields are read.
 */
import { DateTime } from "effect";
import type { Brief, Tile } from "./Schema.ts";

/** Everything of a brief but the text this makes. */
export type Unrendered = Omit<Brief, "text">;

/** What each section may use: characters of text, or lines of a list. */
export const budgets = {
  state: 8000,
  decisions: 3000,
  decision: 500,
  description: 600,
  line: 160,
  message: 600,
  others: 20,
  work: 40,
  workers: 30,
  repos: 12,
  commits: 15,
  pullRequests: 8,
  worktrees: 6,
  othersOnRepos: 20,
  otherRepos: 30,
  messages: 10,
  wiki: 30,
} as const;

/** The state page's path, which the brief names when it cuts the page. */
export const statePathOf = (coordinator: string) =>
  `coordinators/${coordinator}/state`;

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, Math.max(0, most - 1))}…`;

const oneLine = (text: string, most: number = budgets.line) =>
  cut(text.replaceAll(/\s+/g, " ").trim(), most);

const more = (hidden: number) => `- ... and ${hidden} more`;

export const ageOf = (from: DateTime.Utc, now: DateTime.Utc) => {
  const minutes = Math.max(
    0,
    Math.floor(
      (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(from)) / 60_000,
    ),
  );

  if (minutes < 60) return `${minutes}m`;

  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;

  return `${Math.floor(minutes / (24 * 60))}d`;
};

/** `beyond` is how many more there are than `items` lists, already cut by the server. */
const list = (items: ReadonlyArray<string>, keep: number, beyond = 0) => {
  const hidden = Math.max(0, items.length - keep) + beyond;

  return hidden === 0 ? items : [...items.slice(0, keep), more(hidden)];
};

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [`## ${title}`, ...lines, ""];

const remitLine = (label: string, values: ReadonlyArray<string>) =>
  values.length === 0 ? [] : [oneLine(`${label}: ${values.join(", ")}`, 400)];

const stateSection = (brief: Unrendered) => {
  const path = statePathOf(brief.coordinator.id);

  if (brief.state === undefined || brief.state.trim() === "")
    return section("State page", [
      `None saved yet (${path}). Save one at your next checkpoint.`,
    ]);

  const text = brief.state.trim();

  return section("State page", [
    text.length <= budgets.state
      ? text
      : `${text.slice(0, budgets.state)}\n… the rest is on the wiki page ${path}`,
  ]);
};

const decisionsSection = (brief: Unrendered) => {
  const kept: Array<string> = [];
  let used = 0;

  for (const decision of brief.decisions) {
    const line = `- ${oneLine(decision.heading, 120)}: ${cut(decision.text.trim(), budgets.decision)}`;

    if (used + line.length > budgets.decisions) break;

    kept.push(line);
    used += line.length;
  }

  const hidden = brief.decisions.length - kept.length;

  return section(
    "The user's decisions",
    hidden === 0 ? kept : [...kept, more(hidden)],
  );
};

const tileLine = (tile: Tile) =>
  `- ${oneLine(tile.label, 40)}: ${oneLine(tile.value, tile.by === "server" ? budgets.line : 80)} [${tile.state}]${tile.by === "server" ? " (filled by Upkeep)" : tile.kind === "running" ? " (running)" : ""}`;

const statusSection = (brief: Unrendered) => {
  const mine = (brief.status ?? []).filter((tile) => tile.by === "coordinator");

  return section("Status and notes", [
    'These show beside your chat in the dashboard. Upkeep fills Session, Model, Version, CI on main and Running itself. Yours, set with coordinators.status, are rare one-line notes, plus `kind: "running"` for something running that isn\'t a worker; each goes away after its ttl (four hours when left out). No note per piece of work, and never what Upkeep already shows.',
    ...(brief.status ?? []).map(tileLine),
    ...(mine.length === 0 ? ["- none of yours"] : []),
  ]);
};

const workLine = (work: Brief["openWork"][number], now: DateTime.Utc) =>
  `- ${work.id} [${work.stage === undefined ? work.state : `${work.stage}, ${work.state}`}] ${oneLine(work.title)}${work.thread === undefined ? "" : ` (thread ${work.thread})`}, updated ${ageOf(work.updatedAt, now)} ago`;

const workerLine = (worker: Brief["workers"][number]) =>
  `- ${worker.id} ${worker.role} ${worker.state} "${oneLine(worker.title, 80)}"${worker.work === undefined ? "" : ` on ${worker.work}`}: ${oneLine(worker.why)}`;

const repoLines = (repo: Brief["repos"][number], since: string) => {
  const { scan } = repo;

  const scanned =
    scan === undefined
      ? [`scan unavailable: ${oneLine(repo.unavailable ?? "not scanned")}`]
      : [
          `${scan.branch === "" ? "detached HEAD" : scan.branch} on ${scan.machine}: ${scan.dirty} uncommitted, ${scan.unpushed} unpushed, ${scan.worktrees.length} worktrees`,
          ...list(
            scan.worktrees.map(
              (tree) =>
                `- worktree ${oneLine(tree.path, 100)} (${tree.branch})`,
            ),
            budgets.worktrees,
          ),
        ];

  return [
    `### ${repo.repo}`,
    ...scanned,
    ...(repo.versions.length === 0
      ? []
      : [
          `running: ${repo.versions.map((each) => `${each.machine} ${each.version}`).join(", ")}`,
        ]),
    ...(repo.pullRequests.length === 0
      ? []
      : [
          "pull requests:",
          ...list(
            repo.pullRequests.map(
              (pull) =>
                `- #${pull.number}${pull.title === "" ? "" : ` ${oneLine(pull.title, 100)}`} (${pull.state})`,
            ),
            budgets.pullRequests,
          ),
        ]),
    ...(repo.commits.length === 0
      ? []
      : [
          `commits since ${since}:`,
          ...list(
            repo.commits.map(
              (commit) => `- ${commit.sha} ${oneLine(commit.subject, 100)}`,
            ),
            budgets.commits,
          ),
        ]),
    "",
  ];
};

const render = (
  brief: Unrendered,
  messages: Brief["unreadMessages"],
  now: DateTime.Utc,
) => {
  const { coordinator } = brief;

  const since =
    brief.lastCheckpointAt === undefined
      ? "a week ago (no checkpoint yet)"
      : `the last checkpoint (${DateTime.formatIso(brief.lastCheckpointAt)})`;

  return [
    `# ${oneLine(coordinator.name, 80)} (${coordinator.id})`,
    cut(coordinator.description, budgets.description),
    ...remitLine("Repositories", coordinator.remit.repos),
    ...remitLine("Owners", coordinator.remit.ownerGlobs),
    ...remitLine(
      "Paths",
      coordinator.remit.paths.map((entry) => `${entry.repo}/${entry.path}`),
    ),
    ...remitLine("Machines", coordinator.remit.machines),
    ...remitLine("Topics", coordinator.remit.topics),
    ...(brief.workerMachines === undefined
      ? []
      : [
          `Workers go to, in order: ${brief.workerMachines.map((name) => oneLine(name, 60)).join(", ")}`,
        ]),
    "",
    ...stateSection(brief),
    ...statusSection(brief),
    ...decisionsSection(brief),
    ...section(
      "Other coordinators",
      list(
        brief.others.map(
          (other) =>
            `- ${other.id} (${oneLine(other.name, 60)}): ${oneLine(other.description)}`,
        ),
        budgets.others,
      ),
    ),
    ...section(
      "Open work",
      list(
        brief.openWork.map((work) => workLine(work, now)),
        budgets.work,
      ),
    ),
    ...section("Workers", list(brief.workers.map(workerLine), budgets.workers)),
    ...section(
      "Repositories with open work",
      brief.repos
        .slice(0, budgets.repos)
        .flatMap((repo) => repoLines(repo, since))
        .concat(
          brief.repos.length > budgets.repos
            ? [more(brief.repos.length - budgets.repos)]
            : [],
        ),
    ),
    ...section(
      "Other repositories with new commits",
      list(
        brief.otherRepos.map(
          (other) => `- ${other.repo}: ${other.commits} since ${since}`,
        ),
        budgets.otherRepos,
      ),
    ),
    ...section(
      "Others working on your repositories",
      list(
        brief.othersOnRepos.map(
          (entry) => `- ${entry.work} (${entry.coordinator}) on ${entry.repo}`,
        ),
        budgets.othersOnRepos,
      ),
    ),
    ...section("Unread messages", [
      ...(brief.unreadMessages.length > messages.length
        ? [
            `- ... ${brief.unreadMessages.length - messages.length} older not shown: read them with coordinators.messages`,
          ]
        : []),
      ...messages.map(
        (message) =>
          `- ${message.kind} ${message.id} from ${message.from} at ${DateTime.formatIso(message.at)}: ${cut(message.body, budgets.message)}`,
      ),
    ]),
    ...section(
      "Held for the user",
      list(
        brief.held.map(
          (item) =>
            `- ${item.id} (${item.kind}, ${ageOf(item.at, now)}): ${oneLine(item.title)}`,
        ),
        brief.held.length,
        brief.heldMore,
      ),
    ),
    ...section(
      "Wiki pages",
      list(
        brief.wiki.map((path) => `- ${path}`),
        budgets.wiki,
      ),
    ),
    brief.prompt,
  ].join("\n");
};

export const renderBrief = (brief: Unrendered, now: DateTime.Utc): string => {
  const newest = brief.unreadMessages
    .toSorted((a, b) =>
      DateTime.toEpochMillis(a.at) < DateTime.toEpochMillis(b.at) ? -1 : 1,
    )
    .slice(-budgets.messages);

  return render(brief, newest, now);
};
