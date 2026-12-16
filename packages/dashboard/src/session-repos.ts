/**
 * The Repo choice in Sessions & subagents: "All", then one option per
 * repository with sessions in the list. Sessions are grouped by the GitHub
 * repository their project is a checkout of, as their machine reads it, so
 * worktrees, Upkeep's agent folders and caches of one repository are one
 * option; a project that isn't one is an option of its own. Each is named as
 * Upkeep names its tracked repositories, or keeps its folder's name, with its
 * slug and machines, and how many sessions it has, busy while any is running,
 * and "+" when a machine it's on had more than one list holds. The one chosen
 * stays while it's chosen, even with none left.
 */
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api, Domain } from "@upkeep/api";
import { capitalise } from "./ui.ts";

/** The Repo choice that shows every repository's sessions. */
export const allRepos = "";

/** The Repo option a session goes under, or null for one in no project. */
export const repoGroupOf = (session: Api.ChatSessionSummary): string | null =>
  session.repo !== null
    ? `repo:${session.repo.toLowerCase()}`
    : session.projectID === null
      ? null
      : `project:${session.projectID}`;

interface RepoGroup {
  readonly value: string;
  readonly repo: string | null;
  readonly folders: Set<string>;
  readonly directory: string | null;
  readonly sessions: Array<Api.ChatSessionSummary>;
}

/** The count a chip shows: "+" after it when a machine had more than it listed. */
const countOf = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  capped: ReadonlySet<string>,
) =>
  `${sessions.length}${sessions.some((each) => capped.has(each.machine)) ? "+" : ""}`;

const machinesOf = (sessions: ReadonlyArray<Api.ChatSessionSummary>) =>
  [...new Set(sessions.map((session) => session.machine))]
    .toSorted((a, b) => a.localeCompare(b))
    .map(capitalise)
    .join(", ");

export const buildRepoOptions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  machines: ReadonlyArray<Api.ChatMachineState>,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
  kept: OptionItem | null,
): ReadonlyArray<OptionItem> => {
  const capped = new Set(
    machines.flatMap((each) => (each.capped ? [each.machine] : [])),
  );

  const groups = new Map<string, RepoGroup>();

  for (const session of sessions) {
    const value = repoGroupOf(session);

    if (value === null) continue;

    const group = groups.get(value) ?? {
      value,
      repo: session.repo,
      folders: new Set<string>(),
      directory: session.directory,
      sessions: [],
    };

    if (session.project !== null) group.folders.add(session.project);

    group.sessions.push(session);
    groups.set(value, group);
  }

  const named = new Map(
    tracked.map((each) => [each.repo.toLowerCase(), each] as const),
  );

  const repos = [...groups.values()].map((group): OptionItem => {
    const repo =
      group.repo === null ? undefined : named.get(group.repo.toLowerCase());

    const folder =
      group.repo?.split("/").at(-1) ?? [...group.folders][0] ?? group.value;

    const machinesText = machinesOf(group.sessions);

    return {
      value: group.value,
      label: repo?.name ?? repo?.title ?? folder,
      description: [group.repo ?? group.directory ?? "", machinesText]
        .filter((part) => part !== "")
        .join(" · "),
      keywords: [
        ...[...group.folders].toSorted((a, b) => a.localeCompare(b)),
        ...(group.repo === null ? [] : [group.repo]),
      ],
      chip: countOf(group.sessions, capped),
      chipBusy: group.sessions.some((session) => session.working),
    };
  });

  const carried =
    kept === null ||
    kept.value === allRepos ||
    repos.some((each) => each.value === kept.value)
      ? []
      : [{ ...kept, chip: "0", chipBusy: false }];

  const machinesText = machinesOf(sessions);

  return [
    {
      value: allRepos,
      label: "All",
      description:
        machinesText === "" ? "Every repo" : `Every repo · ${machinesText}`,
      chip: countOf(sessions, capped),
      chipBusy: sessions.some((session) => session.working),
    },
    ...[...repos, ...carried].toSorted((a, b) =>
      a.label.localeCompare(b.label),
    ),
  ];
};

const repoOptionsCache = new WeakMap<
  ReadonlyArray<Api.ChatSessionSummary>,
  {
    readonly machines: ReadonlyArray<Api.ChatMachineState>;
    readonly tracked: ReadonlyArray<Domain.TrackedRepo>;
    readonly kept: OptionItem | null;
    readonly options: ReadonlyArray<OptionItem>;
  }
>();

/** The Repo options, rebuilt only when the sessions, machines, tracked repositories or the one kept change. */
export const memoRepoOptions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  machines: ReadonlyArray<Api.ChatMachineState>,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
  kept: OptionItem | null,
): ReadonlyArray<OptionItem> => {
  const cached = repoOptionsCache.get(sessions);

  if (
    cached !== undefined &&
    cached.machines === machines &&
    cached.tracked === tracked &&
    cached.kept === kept
  )
    return cached.options;

  const options = buildRepoOptions(sessions, machines, tracked, kept);

  repoOptionsCache.set(sessions, { machines, tracked, kept, options });

  return options;
};

const repoSessionsCache = new WeakMap<
  ReadonlyArray<Api.ChatSessionSummary>,
  Map<string, ReadonlyArray<Api.ChatSessionSummary>>
>();

/** The sessions under one Repo option, or all of them for "All", worked out once per list. */
export const memoRepoSessions = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  chosen: string,
): ReadonlyArray<Api.ChatSessionSummary> => {
  if (chosen === allRepos) return sessions;

  const byChoice = repoSessionsCache.get(sessions) ?? new Map();
  const cached = byChoice.get(chosen);

  if (cached !== undefined) return cached;

  const picked = sessions.filter((each) => repoGroupOf(each) === chosen);

  byChoice.set(chosen, picked);
  repoSessionsCache.set(sessions, byChoice);

  return picked;
};
