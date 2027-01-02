/**
 * Fills the rest of a coordinator's brief: what Coordinators can't read for
 * itself because Sessions, the Wiki, Machines and GitHub are built above it.
 * The layer registers this with `CoordinatorHooks` when it builds. It reads
 * the coordinator's state page and the user's decisions from the wiki, its workers
 * from Sessions, the pull requests from GitHub's cache and the work's links,
 * and asks one worker for the repository scan, inside a budget: a scan that
 * is late or can't be had leaves that part of the brief marked unavailable and
 * never fails or holds the brief. It also fills in every coordinator's status
 * rows (`status-tiles.ts`): each is read by itself, probes and releases are
 * cached, and one that can't be had leaves the rest.
 */
import * as Github from "@upkeep/api/github/Service";
import type {
  Brief,
  Coordinator,
  Installed,
  Tile,
} from "@upkeep/api/coordinators/Schema";
import { remitRepos } from "@upkeep/api/coordinators/repos";
import type { Scanned } from "@upkeep/api/channel";
import { MachineId, type RepoSlug, WikiPath } from "@upkeep/api/ids";
import { modelsFor } from "@upkeep/api/infra/models";
import * as Infra from "@upkeep/api/infra/Service";
import * as Machines from "@upkeep/api/machines/Service";
import * as Runs from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import { buildOf } from "@upkeep/api/swap";
import { frontMatterEnd, linesOf } from "@upkeep/api/wiki/sections";
import * as Wiki from "@upkeep/api/wiki/Service";
import type { Work } from "@upkeep/api/work/Schema";
import {
  Cache,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { UserGitHub } from "../github/UserGitHub.ts";
import { RunningVersion } from "../host/guard.ts";
import { Channel } from "../machines/Channel.ts";
import { CoordinatorHooks, type BriefAsk, noMore } from "./Hooks.ts";
import { Probes } from "./Probes.ts";
import {
  buildRow,
  ciRow,
  modelRow,
  runningRow,
  sessionRow,
  versionRow,
} from "./status-tiles.ts";

/** How long the scan may take, in all, before the brief goes without it. */
export const scanBudget = "5 seconds";

/** Without a checkpoint, commits go back this far. */
const lookBack = { days: 7 } as const;

/** The most repositories scanned: the ones with open work first. */
const scanMost = 30;

/** How long GitHub may take to name a release before the row goes without it. */
const releaseBudget = "5 seconds";

const Release = Schema.Struct({ tag_name: Schema.NonEmptyString });

const rowsOf = (row: Tile | undefined): ReadonlyArray<Tile> =>
  row === undefined ? [] : [row];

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
    const infra = yield* Infra.Service;
    const runs = yield* Runs.Service;
    const user = yield* UserGitHub;
    const probes = yield* Probes;

    const quietly = <A>(label: string, fallback: A) =>
      Effect.catchCause((cause): Effect.Effect<A> =>
        Effect.logWarning(`The ${label} failed`, cause).pipe(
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

    /** A repository's latest release, and when it was read. */
    const releases = yield* Cache.makeWith(
      (repo: RepoSlug) =>
        Effect.gen(function* () {
          const at = yield* DateTime.now;

          const version = yield* user
            .use((client) =>
              client.rest(
                { method: "GET", endpoint: `repos/${repo}/releases/latest` },
                Release,
              ),
            )
            .pipe(
              Effect.map((release) => release.tag_name),
              Effect.timeout(releaseBudget),
              Effect.option,
            );

          return { at, version: Option.getOrUndefined(version) };
        }),
      {
        capacity: 64,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value.version !== undefined
            ? "1 hour"
            : "5 minutes",
      },
    );

    /** The latest release, read again once the webhooks say there's a newer one. */
    const latestOf = Effect.fnUntraced(function* (repo: RepoSlug) {
      const kept = yield* Cache.get(releases, repo);

      const since = yield* github.events({
        repo,
        event: "release",
        since: kept.at,
        limit: 1,
      });

      if (since.length === 0) return kept.version;

      yield* Cache.invalidate(releases, repo);

      return (yield* Cache.get(releases, repo)).version;
    });

    const installations = yield* Cache.makeWith(
      (what: Installed) => probes.installed(what),
      {
        capacity: 64,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && Option.isSome(exit.value)
            ? "5 minutes"
            : "1 minute",
      },
    );

    /** The coordinator's own session as it is, or was last; none when it has never had one. */
    const sessionOf = (coordinator: Coordinator) =>
      coordinator.session === undefined
        ? Effect.succeed(undefined)
        : sessions
            .get({ session: coordinator.session })
            .pipe(
              Effect.catchTag("SessionNotFound", () =>
                Effect.succeed(undefined),
              ),
            );

    const versionRows = Effect.fnUntraced(function* (
      coordinator: Coordinator,
      now: DateTime.Utc,
    ) {
      const { installed, mainRepo = coordinator.remit.repos[0] } =
        coordinator.remit;

      // Upkeep's own build; each machine's is on its card in Settings
      if (installed?._tag === "UpkeepMachines")
        return [buildRow(yield* RunningVersion, now)];

      const found =
        installed === undefined
          ? undefined
          : Option.getOrUndefined(yield* Cache.get(installations, installed));

      // A Home Assistant update entity names its own latest release
      const latest =
        mainRepo === undefined || installed?._tag === "HaUpdate"
          ? undefined
          : yield* latestOf(mainRepo);

      return rowsOf(
        versionRow({
          installs: installed !== undefined,
          installed: found,
          latest,
          now,
        }),
      );
    });

    const statusRows = (
      coordinator: Coordinator,
      marked: ReadonlyArray<Tile>,
    ) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const { mainRepo = coordinator.remit.repos[0] } = coordinator.remit;

        // Each row is read by itself, so one that fails leaves the others
        const rows = yield* Effect.all(
          [
            sessionOf(coordinator).pipe(
              Effect.map((session) => [
                sessionRow(session, now, coordinator.asleepAt),
              ]),
              quietly("session row", []),
            ),
            Effect.gen(function* () {
              return rowsOf(
                modelRow({
                  session: yield* sessionOf(coordinator),
                  models: modelsFor(yield* infra.profiles(), "coordinator", {
                    coordinator: coordinator.id,
                  }),
                  cooled: yield* hooks.cooled,
                  now,
                }),
              );
            }).pipe(quietly("model row", [])),
            versionRows(coordinator, now).pipe(quietly("version row", [])),
            mainRepo === undefined
              ? Effect.succeed([])
              : github
                  .events({
                    repo: mainRepo,
                    event: "workflow_run",
                    limit: 500,
                  })
                  .pipe(
                    Effect.map((events) => rowsOf(ciRow(events, now))),
                    quietly("CI row", []),
                  ),
            Effect.gen(function* () {
              const live = yield* sessions.list({
                coordinator: coordinator.id,
                states: liveStates,
              });

              const active = yield* runs.list({
                states: ["leased", "running"],
              });

              return [
                runningRow({
                  workers: live.filter(
                    (session) => session.role !== "coordinator",
                  ),
                  runs: active.filter(
                    (run) => run.coordinator === coordinator.id,
                  ).length,
                  marked,
                  now,
                }),
              ];
            }).pipe(quietly("running row", [])),
          ],
          { concurrency: "unbounded" },
        );

        return rows.flat();
      });

    yield* hooks.registerTiles(statusRows);
    yield* hooks.registerMachines(machines.list());

    yield* hooks.registerBrief((ask) =>
      Effect.all(
        {
          pages: pages(ask.coordinator).pipe(
            quietly("brief's wiki pages", { decisions: [], wiki: [] }),
          ),
          workers: workers(ask.coordinator).pipe(
            quietly("brief's workers", []),
          ),
          repositories: repositories(ask).pipe(
            quietly("brief's repository scan", { repos: [], otherRepos: [] }),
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
