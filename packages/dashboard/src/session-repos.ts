/**
 * The Repo choice in Sessions & subagents: "All", then one option per
 * repository that has sessions or is a known OpenCode project, named as
 * Upkeep names its tracked repositories, with its slug and the machines its
 * sessions are on, and how many sessions it has, busy while any is running.
 * Its value is the OpenCode project ID the sessions list filters by.
 */
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api, Domain } from "@upkeep/api";
import { capitalise } from "./ui.ts";

/** The Repo choice that shows every repository's sessions. */
export const allRepos = "";

interface RepoFolder {
  readonly id: string;
  readonly folder: string;
  readonly directory: string | null;
}

/** The tracked repository a checkout folder is, when only one is named so. */
const trackedFor = (
  folder: string,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
): Domain.TrackedRepo | undefined => {
  const matches = tracked.filter(
    (each) =>
      (each.repo.split("/")[1] ?? "").toLowerCase() === folder.toLowerCase(),
  );

  return matches.length === 1 ? matches[0] : undefined;
};

const describe = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
): Pick<OptionItem, "chip" | "chipBusy"> & {
  readonly machines: string;
} => ({
  chip: String(sessions.length),
  chipBusy: sessions.some((session) => session.working),
  machines: [...new Set(sessions.map((session) => session.machine))]
    .toSorted((a, b) => a.localeCompare(b))
    .map(capitalise)
    .join(", "),
});

export const buildRepoOptions = (
  projects: ReadonlyArray<Api.ChatProject>,
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
): ReadonlyArray<OptionItem> => {
  const folders = new Map<string, RepoFolder>();

  for (const project of projects)
    folders.set(project.id, {
      id: project.id,
      folder: project.name,
      directory: project.directory,
    });

  for (const session of sessions)
    if (
      session.projectID !== null &&
      session.project !== null &&
      !folders.has(session.projectID)
    )
      folders.set(session.projectID, {
        id: session.projectID,
        folder: session.project,
        directory: session.directory,
      });

  const repos = [...folders.values()]
    .map((each): OptionItem => {
      const repo = trackedFor(each.folder, tracked);

      const { machines, ...chip } = describe(
        sessions.filter((session) => session.projectID === each.id),
      );

      return {
        value: each.id,
        label: repo?.name ?? repo?.title ?? each.folder,
        description: [repo?.repo ?? each.directory ?? "", machines]
          .filter((part) => part !== "")
          .join(" · "),
        keywords: [each.folder, ...(repo === undefined ? [] : [repo.repo])],
        ...chip,
      };
    })
    .toSorted((a, b) => a.label.localeCompare(b.label));

  const { machines, ...chip } = describe(sessions);

  return [
    {
      value: allRepos,
      label: "All",
      description: machines === "" ? "Every repo" : `Every repo · ${machines}`,
      ...chip,
    },
    ...repos,
  ];
};

const repoOptionsCache = new WeakMap<
  ReadonlyArray<Api.ChatSessionSummary>,
  {
    readonly projects: ReadonlyArray<Api.ChatProject>;
    readonly tracked: ReadonlyArray<Domain.TrackedRepo>;
    readonly options: ReadonlyArray<OptionItem>;
  }
>();

/** The Repo options, rebuilt only when the sessions, projects or tracked repositories change. */
export const memoRepoOptions = (
  projects: ReadonlyArray<Api.ChatProject>,
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  tracked: ReadonlyArray<Domain.TrackedRepo>,
): ReadonlyArray<OptionItem> => {
  const cached = repoOptionsCache.get(sessions);

  if (
    cached !== undefined &&
    cached.projects === projects &&
    cached.tracked === tracked
  )
    return cached.options;

  const options = buildRepoOptions(projects, sessions, tracked);

  repoOptionsCache.set(sessions, { projects, tracked, options });

  return options;
};
