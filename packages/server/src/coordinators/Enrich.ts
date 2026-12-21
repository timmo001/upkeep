/**
 * Fills the rest of a coordinator's brief: what Coordinators can't read for
 * itself because Sessions, the Wiki, Machines and GitHub are built above it.
 * The layer registers this with `CoordinatorHooks` when it builds. It reads
 * the coordinator's state page and the user's decisions from the wiki, its workers
 * from Sessions, the pull requests from GitHub's cache and the work's links,
 * and asks one worker for the repository scan, inside a budget: a scan that
 * is late or can't be had leaves that part of the brief marked unavailable and
 * never fails or holds the brief. It also registers the tiles Upkeep fills in
 * for its own coordinator's status grid (`upkeep-tiles.ts`).
 */
import * as Github from "@upkeep/api/github/Service";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Brief } from "@upkeep/api/coordinators/Schema";
import { remitRepos } from "@upkeep/api/coordinators/repos";
import type { Scanned } from "@upkeep/api/channel";
import {
  CoordinatorId,
  MachineId,
  type RepoSlug,
  WikiPath,
} from "@upkeep/api/ids";
import * as Machines from "@upkeep/api/machines/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import { upkeepRepo } from "@upkeep/api/sidebar";
import { buildOf } from "@upkeep/api/swap";
import { frontMatterEnd, linesOf } from "@upkeep/api/wiki/sections";
import * as Wiki from "@upkeep/api/wiki/Service";
import type { Work } from "@upkeep/api/work/Schema";
import { DateTime, Effect, Layer, Option, Predicate } from "effect";
import { RunningVersion } from "../host/guard.ts";
import { Channel } from "../machines/Channel.ts";
import { CoordinatorHooks, type BriefAsk, noMore } from "./Hooks.ts";
import { upkeepTiles } from "./upkeep-tiles.ts";

/** How long the scan may take, in all, before the brief goes without it. */
export const scanBudget = "5 seconds";

/** Without a checkpoint, commits go back this far. */
const lookBack = { days: 7 } as const;

/** The most repositories scanned: the ones with open work first. */
const scanMost = 30;

const liveStates = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
] as const;

/** A page's text without its front matter. */
const bodyOf = (markdown: string) => {
  const lines = linesOf(markdown);
  const end = frontMatterEnd(lines);

  return (end < 0 ? markdown : lines.slice(end + 1).join("\n")).trim();
};

/** The coordinator whose status tiles the server fills in: Upkeep's own. */
const upkeepId = CoordinatorId.make("upkeep");

/** What a scan of the machine came to: its repositories, or why there is none. */
type Scan =
  | { readonly machine: MachineId; readonly scanned: Scanned }
  | { readonly unavailable: string };

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const hooks = yield* CoordinatorHooks;
    const wiki = yield* Wiki.Service;
    const sessions = yield* Sessions.Service;
    const machines = yield* Machines.Service;
    const github = yield* Github.Service;
    const channel = yield* Channel;

    const quietly = <A>(label: string, fallback: A) =>
      Effect.catchCause((cause): Effect.Effect<A> =>
        Effect.logWarning(`The brief's ${label} failed`, cause).pipe(
          Effect.as(fallback),
        ),
      );

    const pageOf = (path: string) =>
      wiki
        .page({ path: WikiPath.make(path) })
        .pipe(Effect.catchTag("PageNotFound", () => Effect.succeed(undefined)));

    const pages = Effect.fnUntraced(function* (coordinator: Coordinator) {
      const saved = yield* hooks.wikiState(coordinator.id);
      const own = yield* pageOf(`coordinators/${coordinator.id}`);
      const brief = yield* wiki.brief({ coordinator: coordinator.id });

      const text = saved === undefined ? "" : bodyOf(saved);

      return {
        ...(text !== "" && { state: text }),
        decisions: (own?.decisions ?? [])
          .filter((decision) => decision.his)
          .map((decision) => ({
            heading: decision.heading,
            text: decision.text,
          })),
        wiki: brief.pages.map((page) => page.path),
      };
    });

    const workers = Effect.fnUntraced(function* (coordinator: Coordinator) {
      const found = yield* sessions.list({
        coordinator: coordinator.id,
        states: liveStates,
      });

      return found
        .filter((session) => session.role !== "coordinator")
        .map((session): Brief["workers"][number] => ({
          id: session.id,
          title: session.title,
          role: session.role,
          state: session.state,
          why: session.until ?? session.why,
          ...(session.owner.work !== undefined && {
            work: session.owner.work,
          }),
        }));
    });

    /** The machine to scan on, best first: where the coordinator runs, then its remit's, then any. */
    const scanOn = Effect.fnUntraced(function* (coordinator: Coordinator) {
      const all = yield* machines.list();

      const running =
        coordinator.session === undefined
          ? undefined
          : yield* sessions.get({ session: coordinator.session }).pipe(
              Effect.map((session) => session.machine),
              Effect.catchTag("SessionNotFound", () =>
                Effect.succeed(undefined),
              ),
            );

      const candidates = [
        ...(running === undefined ? [] : [running]),
        ...coordinator.remit.machines,
        ...all
          .filter((machine) => machine.placement.herdrHome)
          .map((m) => m.id),
        ...all.filter((machine) => machine.connected).map((m) => m.id),
      ];

      for (const machine of new Set(candidates)) {
        const client = yield* channel.worker(machine);

        if (Option.isSome(client)) return { machine, client: client.value };
      }

      return undefined;
    });

    const scan = Effect.fnUntraced(function* (
      coordinator: Coordinator,
      repos: ReadonlyArray<RepoSlug>,
      since: DateTime.Utc,
    ) {
      const target = yield* scanOn(coordinator);

      if (target === undefined)
        return {
          unavailable: "no worker is connected to scan on",
        } satisfies Scan;

      const builds = [
        ...new Set(
          (yield* machines.list()).flatMap((machine) => {
            const commit = buildOf(machine.version)?.commit;

            return commit === undefined ? [] : [commit];
          }),
        ),
      ];

      const answer = yield* target.client["worker.scanRepos"]({
        repos,
        since,
        builds,
      }).pipe(Effect.timeoutOption(scanBudget), Effect.result);

      if (Predicate.isTagged(answer, "Failure"))
        return {
          unavailable: `the scan failed on ${target.machine}: ${answer.failure.message}`,
        } satisfies Scan;

      if (Option.isNone(answer.success))
        return {
          unavailable: `the scan on ${target.machine} took longer than ${scanBudget}`,
        } satisfies Scan;

      return {
        machine: target.machine,
        scanned: answer.success.value,
      } satisfies Scan;
    });

    /** Pull requests the cache, Shepherd and the work's links know of, by repository. */
    const pullRequests = Effect.fnUntraced(function* (
      coordinator: Coordinator,
      work: ReadonlyArray<Work>,
      repo: RepoSlug,
    ) {
      const seen = new Map<
        number,
        Brief["repos"][number]["pullRequests"][number]
      >();

      for (const item of yield* github.attention({
        coordinator: coordinator.id,
      })) {
        if (
          item.repo === repo &&
          item.number !== undefined &&
          (item.kind === "pull-request" || item.kind === "review-request")
        )
          seen.set(item.number, {
            number: item.number,
            title: item.title,
            state: item.asksYou ? `${item.state}, asks you` : item.state,
          });
      }

      for (const pull of yield* github.shepherdList({ repo })) {
        if (pull.state !== "stopped" && !seen.has(pull.number))
          seen.set(pull.number, {
            number: pull.number,
            title: "",
            state: `Shepherd ${pull.state}`,
          });
      }

      for (const item of work) {
        for (const link of item.links) {
          if (
            Predicate.isTagged(link, "PullRequest") &&
            link.repo === repo &&
            !seen.has(link.number)
          )
            seen.set(link.number, {
              number: link.number,
              title: "",
              state: `linked from ${item.id}`,
            });
        }
      }

      return [...seen.values()].toSorted((a, b) => b.number - a.number);
    });

    const repositories = Effect.fnUntraced(function* (ask: BriefAsk) {
      const open = [...new Set(ask.work.flatMap((item) => item.repos))];

      const others = remitRepos(ask.coordinator).filter(
        (repo) => !open.includes(repo),
      );

      const asked = [...open, ...others].slice(0, scanMost);

      if (asked.length === 0)
        return { repos: [], otherRepos: [] } satisfies Pick<
          Brief,
          "repos" | "otherRepos"
        >;

      const now = yield* DateTime.now;

      const found = yield* scan(
        ask.coordinator,
        asked,
        ask.since ?? DateTime.subtract(now, lookBack),
      );

      const running = yield* machines.list();

      const scanned = "scanned" in found ? found.scanned.repos : [];

      const repos = yield* Effect.forEach(open.slice(0, scanMost), (repo) =>
        Effect.gen(function* () {
          const own = scanned.find((each) => each.repo === repo);

          const reason =
            "unavailable" in found
              ? found.unavailable
              : (own?.unavailable ??
                (own === undefined ? "not scanned" : undefined));

          return {
            repo,
            ...(own?.checkout !== undefined &&
              "machine" in found && {
                scan: { machine: found.machine, ...own.checkout },
              }),
            versions: running.flatMap((machine) => {
              const commit = buildOf(machine.version)?.commit;

              return commit !== undefined && own?.builds.includes(commit)
                ? [{ machine: machine.id, version: machine.version }]
                : [];
            }),
            pullRequests: yield* pullRequests(ask.coordinator, ask.work, repo),
            commits: own?.commits ?? [],
            ...(reason !== undefined && { unavailable: reason }),
          } satisfies Brief["repos"][number];
        }),
      );

      return {
        repos,
        otherRepos: scanned.flatMap((each) =>
          others.includes(each.repo) && each.commits.length > 0
            ? [{ repo: each.repo, commits: each.commits.length }]
            : [],
        ),
      };
    });

    yield* hooks.registerTiles((id) =>
      id !== upkeepId
        ? Effect.succeed([])
        : Effect.gen(function* () {
            return upkeepTiles({
              server: yield* RunningVersion,
              machines: yield* machines.list(),
              events: yield* github.events({ repo: upkeepRepo, limit: 100 }),
              now: yield* DateTime.now,
            });
          }).pipe(quietly("status tiles", [])),
    );

    yield* hooks.registerBrief((ask) =>
      Effect.all(
        {
          pages: pages(ask.coordinator).pipe(
            quietly("wiki pages", { decisions: [], wiki: [] }),
          ),
          workers: workers(ask.coordinator).pipe(quietly("workers", [])),
          repositories: repositories(ask).pipe(
            quietly("repository scan", { repos: [], otherRepos: [] }),
          ),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(
          ({ pages: found, workers: working, repositories: scanned }) => ({
            ...noMore,
            ...found,
            workers: working,
            ...scanned,
          }),
        ),
      ),
    );
  }),
);
