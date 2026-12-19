/**
 * Routing, a pure module: which coordinator a subject belongs to. It takes
 * everything it needs as values, so routing is deterministic and
 * property-tested.
 *
 * The first match wins, in this order: open work on the subject, a named
 * coordinator, the exact repository, a repository path entry (System
 * Bridge's Core integration, ranked above owner globs), the longest owner
 * glob, the machine, the topic, and otherwise General. Ties within a rank go
 * to the earlier coordinator in `builtInCoordinators` order, then by id, so
 * the answer never depends on the order of `coordinators`.
 */
import {
  builtInCoordinators,
  CoordinatorId,
  type RepoSlug,
  type WorkId,
} from "../ids.ts";
import type { Coordinator, Routed, RouteRule, RouteSubject } from "./Schema.ts";

export interface RouteInput {
  readonly subject: RouteSubject;
  /** Active coordinators only. */
  readonly coordinators: ReadonlyArray<Coordinator>;
  /** Open work on the subject's repository, or the subject's own work. */
  readonly openWork: ReadonlyArray<{
    readonly work: WorkId;
    readonly coordinator: CoordinatorId;
    readonly repos: ReadonlyArray<RepoSlug>;
  }>;
}

export type Route = (input: RouteInput) => Routed;

const general = CoordinatorId.make("general");

const position = (id: CoordinatorId) => {
  const index = builtInCoordinators.findIndex((built) => built === id);

  return index === -1 ? builtInCoordinators.length : index;
};

const byOrder = (a: Coordinator, b: Coordinator) =>
  position(a.id) - position(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const literalCount = (glob: string) => glob.replaceAll("*", "").length;

/** `*` matches any run of characters except `/`; everything else is literal, and case is ignored. */
export const globMatches = (glob: string, text: string) =>
  new RegExp(
    `^${glob
      .split("*")
      .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`))
      .join("[^/]*")}$`,
    "i",
  ).test(text);

const underPath = (subjectPath: string, entry: string) =>
  subjectPath === entry || subjectPath.startsWith(`${entry}/`);

/** The first coordinator, in order, whose best score is highest. */
const best = (
  coordinators: ReadonlyArray<Coordinator>,
  score: (coordinator: Coordinator) => number | undefined,
) => {
  let winner: Coordinator | undefined;
  let top = -Infinity;

  for (const coordinator of coordinators) {
    const value = score(coordinator);

    if (value !== undefined && value > top) {
      winner = coordinator;
      top = value;
    }
  }

  return winner;
};

const routed = (coordinator: CoordinatorId, by: RouteRule): Routed => ({
  coordinator,
  by,
});

export const route: Route = ({ subject, coordinators, openWork }) => {
  const ordered = coordinators.toSorted(byOrder);

  const own = subject.work
    ? openWork.find((item) => item.work === subject.work)
    : undefined;

  if (own) return routed(own.coordinator, "open-work");

  const named = subject.coordinator
    ? ordered.find((coordinator) => coordinator.id === subject.coordinator)
    : undefined;

  if (named) return routed(named.id, "named");

  const { repo, path, machine, topic } = subject;

  if (repo !== undefined) {
    const exact = ordered.find((coordinator) =>
      coordinator.remit.repos.some((entry) => sameText(entry, repo)),
    );

    if (exact) return routed(exact.id, "repo");

    if (path !== undefined) {
      const byPath = best(ordered, (coordinator) => {
        const lengths = coordinator.remit.paths
          .filter(
            (entry) =>
              sameText(entry.repo, repo) && underPath(path, entry.path),
          )
          .map((entry) => entry.path.length);

        return lengths.length === 0 ? undefined : Math.max(...lengths);
      });

      if (byPath) return routed(byPath.id, "repo-path");
    }

    const byGlob = best(ordered, (coordinator) => {
      const counts = coordinator.remit.ownerGlobs
        .filter((glob) => globMatches(glob, repo))
        .map(literalCount);

      return counts.length === 0 ? undefined : Math.max(...counts);
    });

    if (byGlob) return routed(byGlob.id, "owner-glob");
  }

  if (machine !== undefined) {
    const byMachine = ordered.find((coordinator) =>
      coordinator.remit.machines.includes(machine),
    );

    if (byMachine) return routed(byMachine.id, "machine");
  }

  if (topic !== undefined) {
    const byTopic = ordered.filter((coordinator) =>
      coordinator.remit.topics.some((entry) => sameText(entry, topic)),
    );

    if (byTopic.length === 1 && byTopic[0]) {
      return routed(byTopic[0].id, "topic");
    }
  }

  return routed(general, "general");
};
