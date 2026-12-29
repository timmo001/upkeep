/**
 * The GitHub service over SQL: webhook ingress with de-duplication, App
 * tokens, the Attention cache per coordinator, and Shepherd's records.
 *
 * Ingest keeps each event (never whole bodies) with `INSERT OR IGNORE` by
 * delivery, asks `match` which automations the event fires, queues each
 * through Runs' gate, then keeps the open-CI-failure record current,
 * reports a finished workflow run as a Checks run, and marks the
 * repository's coordinator for an Attention refresh. Matching runs before
 * the open-failure update, so the green run that clears a failure still sees
 * it open.
 *
 * Attention changes are published to an in-process `PubSub` once their
 * transaction has committed, in commit order, because writes take one lock
 * and publish before they release it.
 */
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Ran } from "@upkeep/api/checks/Schema";
import { Service as Checks } from "@upkeep/api/checks/Service";
import type { Remit } from "@upkeep/api/coordinators/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { GitHub as GitHubClient, Graphql } from "@timmo001/effect-gh";
import {
  type AddShepherd,
  AttentionChange,
  AttentionItem,
  type AttentionKind,
  type AttentionOf,
  Event,
  type EventFilter,
  type Ingest,
  type Ingested,
  type NewShepherdEvent,
  NotShepherded,
  type RemoveShepherd,
  ShepherdEvent,
  type ShepherdEventsOf,
  type ShepherdFilter,
  ShepherdPr,
  type ShepherdRef,
  ShepherdRefused,
  type TokenRequest,
  type UpdateShepherd,
} from "@upkeep/api/github/Schema";
import { ForkData, forkQuery, forkTarget } from "@upkeep/api/github/fork";
import { Service } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import type { Instant, RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  PubSub,
  Ref,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { AutomationHooks } from "../automations/Hooks.ts";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import { AppTokens } from "./Tokens.ts";
import { match } from "./match.ts";
import { AttentionSearch, type Hit } from "./Search.ts";
import { UserGitHub } from "./UserGitHub.ts";

interface EventRow {
  readonly delivery: string;
  readonly event: string;
  readonly action: string | null;
  readonly repo: string;
  readonly sha: string | null;
  readonly ref: string | null;
  readonly default_branch: number | null;
  readonly number: number | null;
  readonly conclusion: string | null;
  readonly workflow: string | null;
  readonly url: string | null;
  readonly package: string | null;
  readonly version: string | null;
  readonly actor: string;
  readonly bot: number;
  readonly made_by: string | null;
  readonly received_at: string;
}

interface AttentionRow {
  readonly coordinator: string;
  readonly url: string;
  readonly repo: string;
  readonly kind: string;
  readonly number: number | null;
  readonly title: string;
  readonly state: string;
  readonly asks_you: number;
  readonly updated_at: string;
}

interface PrRow {
  readonly repo: string;
  readonly number: number;
  readonly setting: string | null;
  readonly hours: string | null;
  readonly state: string;
  readonly stopped: string | null;
  readonly seen: string | null;
  readonly added_at: string;
  readonly updated_at: string;
}

interface ShepherdEventRow {
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly kind: string;
  readonly text: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly trusted: number | null;
  readonly run: string | null;
  readonly at: string;
}

const decodeEvent = Schema.decodeUnknownSync(Event);
const decodeItem = Schema.decodeUnknownSync(AttentionItem);
const decodePr = Schema.decodeUnknownSync(ShepherdPr);
const decodeShepherdEvent = Schema.decodeUnknownSync(ShepherdEvent);

type Cell = string | number | boolean | null;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const nothing: ReadonlyArray<AttentionItem> = [];

/** Fields with the unset (`null`) ones left out, ready to decode. */
const present = (fields: Readonly<Record<string, Cell>>) =>
  Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null));

const toEvent = (row: EventRow) =>
  decodeEvent(
    present({
      delivery: row.delivery,
      event: row.event,
      action: row.action,
      repo: row.repo,
      sha: row.sha,
      ref: row.ref,
      defaultBranch:
        row.default_branch === null ? null : row.default_branch === 1,
      number: row.number,
      conclusion: row.conclusion,
      workflow: row.workflow,
      url: row.url,
      package: row.package,
      version: row.version,
      actor: row.actor,
      bot: row.bot === 1,
      madeBy: row.made_by,
      receivedAt: row.received_at,
    }),
  );

const toItem = (row: AttentionRow) =>
  decodeItem(
    present({
      coordinator: row.coordinator,
      repo: row.repo,
      kind: row.kind,
      number: row.number,
      title: row.title,
      url: row.url,
      state: row.state,
      asksYou: row.asks_you === 1,
      updatedAt: row.updated_at,
    }),
  );

const toPr = (row: PrRow) =>
  decodePr(
    present({
      repo: row.repo,
      number: row.number,
      setting: row.setting,
      hours: row.hours,
      state: row.state,
      stopped: row.stopped,
      seen: row.seen === null ? null : JSON.parse(row.seen),
      addedAt: row.added_at,
      updatedAt: row.updated_at,
    }),
  );

const toShepherdEvent = (row: ShepherdEventRow) =>
  decodeShepherdEvent(
    present({
      key: row.key,
      repo: row.repo,
      number: row.number,
      kind: row.kind,
      text: row.text,
      url: row.url,
      author: row.author,
      trusted: row.trusted === null ? null : row.trusted === 1,
      run: row.run,
      at: row.at,
    }),
  );

const sameItem = (a: AttentionItem, b: AttentionItem) =>
  a.title === b.title &&
  a.state === b.state &&
  a.kind === b.kind &&
  a.number === b.number &&
  a.asksYou === b.asksYou &&
  DateTime.toEpochMillis(a.updatedAt) === DateTime.toEpochMillis(b.updatedAt);

/** Failures of a workflow that open a `ci` row; only `success` clears one. */
const failures: ReadonlyArray<string> = [
  "failure",
  "timed_out",
  "startup_failure",
];

/** Events that change what's waiting on him, so the repository's Attention refreshes. */
const marksAttention = (event: string) =>
  event.startsWith("pull_request") ||
  event === "issues" ||
  event === "issue_comment";

const markEvery = Duration.minutes(5);
const refreshEvery = Duration.hours(1);
const retryEvery = Duration.minutes(5);

// GitHub refuses searches made in a burst, so a pass of the sweep refreshes few
const refreshesPerPass = 2;
const keepEvents = Duration.days(30);

/** How far GitHub's clock and seconds may trail a settled item's time, and its activity still count as new. */
const clockSkewMillis = Duration.toMillis(Duration.seconds(60));

const homeAssistantPath = (labels: ReadonlyArray<string>) => {
  for (const label of labels) {
    const found = /^integration:\s*(\S+)$/.exec(label);

    if (found?.[1] !== undefined) return `homeassistant/components/${found[1]}`;
  }

  return undefined;
};

/** The owner of a remit glob such as `home-assistant/*` or `timmo001/ha-*`. */
const ownerOf = (glob: string) => glob.split("/")[0] ?? glob;

/** What an Attention refresh searches, or nothing when a remit names no repository or owner. */
const scopeOf = (remit: Remit) => {
  const repos = [
    ...new Set([...remit.repos, ...remit.paths.map((entry) => entry.repo)]),
  ];

  const owners = [...new Set(remit.ownerGlobs.map(ownerOf))];

  return repos.length === 0 && owners.length === 0
    ? undefined
    : { repos, owners };
};

const kindOf = (hit: Hit): AttentionKind =>
  hit.reviewRequested
    ? "review-request"
    : hit.authored || hit.assigned
      ? hit.isPullRequest
        ? "pull-request"
        : "issue"
      : "mention";

const asksYouOf = (hit: Hit) => hit.reviewRequested || hit.assigned;

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log;
    const coordinators = yield* Coordinators;
    const held = yield* Held;
    const checks = yield* Checks;
    const automations = yield* Automations;
    const runs = yield* Runs;
    const calendar = yield* WorkTimeCalendar;
    const tokens = yield* AppTokens;
    const search = yield* AttentionSearch;
    const userGitHub = yield* Effect.serviceOption(UserGitHub);

    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<AttentionChange>(),
      PubSub.shutdown,
    );

    const lock = yield* Semaphore.make(1);
    const refreshLock = yield* Semaphore.make(1);
    const marks = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const pending = yield* Ref.make<ReadonlySet<string>>(new Set());
    const tried = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

    const iso = (at: DateTime.DateTime) => DateTime.formatIso(at);

    const note = (entry: NewEntry) => log.append(entry);

    // Events

    const events = Effect.fn("GitHub.events")(function* (input: EventFilter) {
      const limit = Math.min(500, Math.max(1, input.limit));

      const rows =
        yield* sql<EventRow>`SELECT * FROM github_events WHERE ${sql.and([
          ...(input.repo === undefined ? [] : [sql`repo = ${input.repo}`]),
          ...(input.event === undefined ? [] : [sql`event = ${input.event}`]),
          ...(input.since === undefined
            ? []
            : [sql`received_at >= ${iso(input.since)}`]),
        ])} ORDER BY received_at DESC, rowid DESC LIMIT ${limit}`.pipe(
          Effect.orDie,
        );

      return rows.map(toEvent);
    });

    // Attention

    const attentionRows = (coordinator: string) =>
      sql<AttentionRow>`SELECT * FROM attention_items WHERE coordinator = ${coordinator}
        ORDER BY asks_you DESC, updated_at DESC, url`.pipe(Effect.orDie);

    const attention = Effect.fn("GitHub.attention")(function* (
      input: AttentionOf,
    ) {
      return (yield* attentionRows(input.coordinator)).map(toItem);
    });

    const insertItem = (item: AttentionItem) =>
      sql`INSERT OR REPLACE INTO attention_items
        (coordinator, url, repo, kind, number, title, state, asks_you, updated_at)
        VALUES (${item.coordinator}, ${item.url}, ${item.repo}, ${item.kind},
          ${item.number ?? null}, ${item.title}, ${item.state},
          ${item.asksYou ? 1 : 0}, ${iso(item.updatedAt)})`;

    /** The open `ci` failures a coordinator has for a repository, by workflow title. */
    const openFailures = (repo: string) =>
      sql<{
        readonly title: string;
      }>`SELECT title FROM attention_items WHERE kind = 'ci' AND repo = ${repo}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows.map((row) => row.title)),
      );

    const failingTitle = (workflow: string) => `${workflow} failing`;

    /** Records a workflow run's result as the repository's open `ci` failure, or clears it. */
    const recordRun = Effect.fn("GitHub.recordRun")(function* (event: Event) {
      const workflow = event.workflow ?? "workflow";
      const title = failingTitle(workflow);

      const success = event.conclusion === "success";

      if (!success && !failures.includes(event.conclusion ?? "")) return;

      const coordinator = (yield* coordinators.route({ repo: event.repo }))
        .coordinator;

      const published = yield* lock.withPermit(
        Effect.gen(function* () {
          const removed = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const old = yield* sql<{
                  readonly url: string;
                }>`DELETE FROM attention_items
                  WHERE coordinator = ${coordinator} AND kind = 'ci'
                    AND repo = ${event.repo} AND title = ${title} RETURNING url`;

                if (!success) {
                  const item: AttentionItem = {
                    coordinator,
                    repo: event.repo,
                    kind: "ci",
                    title,
                    url:
                      event.url ?? `https://github.com/${event.repo}/actions`,
                    state: "failure",
                    asksYou: false,
                    updatedAt: event.receivedAt,
                  };

                  yield* insertItem(item);

                  return { old: old.map((row) => row.url), item };
                }

                return { old: old.map((row) => row.url), item: undefined };
              }),
            )
            .pipe(Effect.orDie);

          const out: Array<AttentionChange> = [];

          for (const url of removed.old)
            if (removed.item === undefined || removed.item.url !== url)
              out.push(AttentionChange.cases.Remove.make({ coordinator, url }));

          if (removed.item !== undefined)
            out.push(AttentionChange.cases.Upsert.make({ item: removed.item }));

          for (const change of out) yield* PubSub.publish(changes, change);

          return out;
        }),
      );

      return published;
    });

    const markAttention = Effect.fn("GitHub.markAttention")(function* (
      repo: RepoSlug,
    ) {
      const coordinator = (yield* coordinators.route({ repo })).coordinator;
      const now = (yield* DateTime.now).pipe(DateTime.toEpochMillis);
      const last = (yield* Ref.get(marks)).get(coordinator);

      if (last !== undefined && now - last < Duration.toMillis(markEvery))
        return;

      yield* Ref.update(marks, (all) => new Map(all).set(coordinator, now));
      yield* Ref.update(pending, (all) => new Set(all).add(coordinator));
    });

    // Ingest

    const firedBy = (event: Event) => {
      const fields: Mutable<Parameters<typeof Fired.cases.GitHub.make>[0]> = {
        delivery: event.delivery,
        event: event.event,
        repo: event.repo,
      };

      const branch = event.ref?.replace(/^refs\/heads\//, "");

      if (event.action !== undefined) fields.action = event.action;

      if (event.sha !== undefined) fields.sha = event.sha;

      if (branch !== undefined && branch !== "") fields.branch = branch;

      if (event.number !== undefined && event.event.startsWith("pull_request"))
        fields.pr = event.number;

      if (event.workflow !== undefined && event.workflow !== "")
        fields.workflow = event.workflow;

      if (event.package !== undefined) fields.package = event.package;

      if (event.version !== undefined) fields.version = event.version;

      if (event.actor !== "") fields.actor = event.actor;

      if (event.madeBy !== undefined) fields.madeBy = event.madeBy;

      return Fired.cases.GitHub.make(fields);
    };

    const reportRun = Effect.fn("GitHub.reportRun")(function* (event: Event) {
      if (event.sha === undefined) return;

      const check = yield* checks.start({
        key: `ci:${event.delivery}`,
        repo: event.repo,
        commit: event.sha,
        name: `ci:${event.workflow ?? "workflow"}`,
        kind: "suite",
        speed: "full",
        inputs: event.sha,
        ran: Ran.cases.Ci.make({
          url:
            event.url ?? `https://github.com/${event.repo}/commit/${event.sha}`,
        }),
      });

      yield* checks
        .finish({
          check: check.id,
          passed: event.conclusion === "success",
          summary: event.conclusion ?? "",
        })
        .pipe(Effect.ignore);
    });

    const handle = Effect.fn("GitHub.handle")(function* (event: Event) {
      const definitions = (yield* automations.list({})).map(
        (automation) => automation.definition,
      );

      const open = yield* openFailures(event.repo);

      const ids = match(event, definitions, (_repo, workflow) =>
        workflow === undefined
          ? open.length > 0
          : open.includes(failingTitle(workflow)),
      );

      for (const automation of ids)
        yield* runs
          .queue({ automation, fired: firedBy(event) })
          .pipe(Effect.ignore);

      if (event.event === "workflow_run" && event.action === "completed") {
        if (event.defaultBranch === true) yield* recordRun(event);

        yield* reportRun(event);
      }

      if (marksAttention(event.event)) yield* markAttention(event.repo);
    });

    const ingest = Effect.fn("GitHub.ingest")(function* (input: Ingest) {
      let accepted = 0;
      let duplicates = 0;

      for (const event of input.events) {
        const inserted = yield* sql<{
          readonly delivery: string;
        }>`INSERT INTO github_events (delivery, event, action, repo, sha, ref,
            default_branch, number, conclusion, workflow, url, package, version,
            actor, bot, made_by, received_at)
          VALUES (${event.delivery}, ${event.event}, ${event.action ?? null},
            ${event.repo}, ${event.sha ?? null}, ${event.ref ?? null},
            ${event.defaultBranch === undefined ? null : event.defaultBranch ? 1 : 0},
            ${event.number ?? null}, ${event.conclusion ?? null},
            ${event.workflow ?? null}, ${event.url ?? null},
            ${event.package ?? null}, ${event.version ?? null}, ${event.actor},
            ${event.bot ? 1 : 0}, ${event.madeBy ?? null}, ${iso(event.receivedAt)})
          ON CONFLICT (delivery) DO NOTHING RETURNING delivery`.pipe(
          Effect.orDie,
        );

        if (inserted.length === 0) {
          duplicates += 1;
          continue;
        }

        accepted += 1;

        yield* handle(event);
      }

      return { accepted, duplicates } satisfies Ingested;
    });

    // Tokens

    const token = Effect.fn("GitHub.token")(function* (input: TokenRequest) {
      return yield* tokens.token(input);
    });

    const coAuthor = () => tokens.coAuthor();

    // Attention refresh

    const refresh = Effect.fn("GitHub.refreshAttention")(function* (
      input: AttentionOf,
    ) {
      const remit = yield* coordinators
        .get({ coordinator: input.coordinator })
        .pipe(
          Effect.map((found) => Option.some(found.remit)),
          Effect.catchTag("CoordinatorNotFound", () =>
            Effect.succeed(Option.none()),
          ),
        );

      if (Option.isNone(remit)) return nothing;

      const scope = scopeOf(remit.value);

      if (scope === undefined) return nothing;

      const hits = yield* search.involving(scope);

      const kept: Array<AttentionItem> = [];

      for (const hit of hits) {
        const path = homeAssistantPath(hit.labels);

        const routed = yield* path === undefined
          ? coordinators.route({ repo: hit.repo })
          : coordinators.route({ repo: hit.repo, path });

        if (routed.coordinator !== input.coordinator) continue;

        kept.push({
          repo: hit.repo,
          kind: kindOf(hit),
          number: hit.number,
          title: hit.title,
          url: hit.url,
          state: hit.state,
          asksYou: asksYouOf(hit),
          coordinator: input.coordinator,
          updatedAt: hit.updatedAt,
        });
      }

      const now = yield* DateTime.now;

      const outcome = yield* lock.withPermit(
        Effect.gen(function* () {
          const before = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const old =
                  (yield* sql<AttentionRow>`SELECT * FROM attention_items
                  WHERE coordinator = ${input.coordinator} AND kind != 'ci'`).map(
                    toItem,
                  );

                yield* sql`DELETE FROM attention_items
                  WHERE coordinator = ${input.coordinator} AND kind != 'ci'`;

                for (const item of kept) yield* insertItem(item);

                yield* sql`INSERT INTO attention_refreshed (coordinator, at)
                  VALUES (${input.coordinator}, ${iso(now)})
                  ON CONFLICT (coordinator) DO UPDATE SET at = excluded.at`;

                return old;
              }),
            )
            .pipe(Effect.orDie);

          const had = new Map(before.map((item) => [item.url, item]));
          const has = new Set(kept.map((item) => item.url));

          for (const item of kept) {
            const old = had.get(item.url);

            if (old === undefined || !sameItem(old, item))
              yield* PubSub.publish(
                changes,
                AttentionChange.cases.Upsert.make({ item }),
              );
          }

          for (const old of before)
            if (!has.has(old.url))
              yield* PubSub.publish(
                changes,
                AttentionChange.cases.Remove.make({
                  coordinator: input.coordinator,
                  url: old.url,
                }),
              );

          return { before };
        }),
      );

      // What asks the user is also in Decisions: held once, withdrawn when it
      // stops asking. Once it is answered or withdrawn (dismissed, or no longer
      // asking) it stays settled until GitHub shows activity on it after that
      const asked = yield* held.list({
        kinds: ["asks-you"],
        coordinator: input.coordinator,
        states: ["open", "answered", "withdrawn"],
      });

      const open = asked.filter((item) => item.state === "open");

      // Owners and repositories can change case on GitHub, so a slug matches
      // whatever its case
      const sameRepo = (repo: string, other: string | undefined) =>
        other !== undefined && repo.toLowerCase() === other.toLowerCase();

      const heldFor = (repo: string, number: number | undefined) =>
        open.find(
          (item) =>
            sameRepo(repo, item.about.repo) && item.about.number === number,
        );

      // Items settled before `settledAt` was kept count from when they were answered or held
      const settledAt = (repo: string, number: number) => {
        const times = asked
          .filter(
            (item) =>
              item.state !== "open" &&
              sameRepo(repo, item.about.repo) &&
              item.about.number === number,
          )
          .map((item) =>
            DateTime.toEpochMillis(
              item.settledAt ?? item.answer?.at ?? item.createdAt,
            ),
          );

        return times.length === 0 ? undefined : Math.max(...times);
      };

      // GitHub's updated_at is whole seconds on GitHub's clock, and settledAt
      // is this machine's milliseconds, so activity from just before settling
      // counts as new: coming back once by mistake beats staying buried. This
      // covers an item this refresh withdraws below too, as it's settled the
      // same way
      const asksAgain = (repo: string, number: number, updatedAt: Instant) => {
        const settled = settledAt(repo, number);

        return (
          settled === undefined ||
          DateTime.toEpochMillis(updatedAt) >= settled - clockSkewMillis
        );
      };

      for (const item of kept)
        if (
          item.asksYou &&
          item.number !== undefined &&
          heldFor(item.repo, item.number) === undefined &&
          asksAgain(item.repo, item.number, item.updatedAt)
        )
          yield* held.hold({
            kind: "asks-you",
            coordinator: input.coordinator,
            title: item.title,
            summary:
              item.kind === "review-request"
                ? `Your review is requested on ${item.repo}#${item.number}`
                : `${item.repo}#${item.number} is assigned to you`,
            choices: [],
            about: { repo: item.repo, number: item.number },
          });

      for (const old of outcome.before) {
        if (!old.asksYou || old.number === undefined) continue;

        const still = kept.some(
          (item) =>
            item.asksYou &&
            sameRepo(item.repo, old.repo) &&
            item.number === old.number,
        );

        const waiting = heldFor(old.repo, old.number);

        if (!still && waiting !== undefined)
          yield* held.withdraw({ held: waiting.id }).pipe(Effect.ignore);
      }

      return yield* attention(input);
    });

    const refreshAttention = (input: AttentionOf) =>
      refreshLock.withPermit(refresh(input));

    // Background: refreshes on marks and hourly in work time, and the daily prune

    const sweep = Effect.gen(function* () {
      const status = yield* calendar.status;

      if (!status.workTime) return;

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const marked = yield* Ref.get(pending);

      const refreshed = yield* sql<{
        readonly coordinator: string;
        readonly at: string;
      }>`SELECT coordinator, at FROM attention_refreshed`.pipe(Effect.orDie);

      const lastOf = new Map(
        refreshed.map((row) => [row.coordinator, Date.parse(row.at)]),
      );

      const attempts = yield* Ref.get(tried);

      const due = (yield* coordinators.list())
        .flatMap((each) => {
          if (each.state === "retired" || scopeOf(each.remit) === undefined)
            return [];

          const last = lastOf.get(each.id);

          const stale =
            marked.has(each.id) ||
            last === undefined ||
            now - last >= Duration.toMillis(refreshEvery);

          const attempted = attempts.get(each.id);

          const held =
            attempted !== undefined &&
            now - attempted < Duration.toMillis(retryEvery);

          return stale && !held
            ? [
                {
                  coordinator: each.id,
                  since: Math.max(last ?? 0, attempted ?? 0),
                },
              ]
            : [];
        })
        // The longest waiting first, so busy ones can't starve the rest
        .toSorted((a, b) => a.since - b.since);

      // The others stay due, and keep their marks, for the next pass
      for (const { coordinator } of due.slice(0, refreshesPerPass)) {
        yield* Ref.update(tried, (all) => new Map(all).set(coordinator, now));

        yield* Ref.update(pending, (all) => {
          const rest = new Set(all);

          rest.delete(coordinator);

          return rest;
        });

        const refused = yield* refreshAttention({ coordinator }).pipe(
          Effect.as(false),
          Effect.catchTag("GitHubUnavailable", (error) =>
            note({
              kind: "system",
              text: `GitHub Attention refresh for ${coordinator} failed: ${error.message}`,
              notable: false,
              level: "warn",
              coordinator,
            }).pipe(Effect.as(true)),
          ),
        );

        if (refused) {
          // Its mark was taken before the refresh, so a newer one isn't lost
          if (marked.has(coordinator))
            yield* Ref.update(pending, (all) => new Set(all).add(coordinator));

          break;
        }
      }
    });

    if (yield* search.available)
      yield* Effect.forever(
        Effect.sleep(Duration.minutes(1)).pipe(
          Effect.andThen(
            sweep.pipe(
              Effect.catchCause((cause) =>
                Effect.logError("The GitHub Attention sweep failed", cause),
              ),
            ),
          ),
        ),
      ).pipe(Effect.forkScoped);

    const prune = Effect.gen(function* () {
      const cutoff = DateTime.subtractDuration(yield* DateTime.now, keepEvents);

      yield* sql`DELETE FROM github_events WHERE received_at < ${iso(cutoff)}`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("The GitHub events prune failed", cause),
      ),
    );

    yield* prune.pipe(
      Effect.repeat(Schedule.spaced(Duration.days(1))),
      Effect.forkScoped,
    );

    // Shepherd

    const findPr = (repo: string, number: number) =>
      sql<PrRow>`SELECT * FROM shepherd_prs WHERE repo = ${repo} AND number = ${number}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );

    const hooks = yield* AutomationHooks;

    yield* hooks.registerGitHub({
      shepherdsAnyHours: sql`SELECT 1 FROM shepherd_prs
        WHERE state != 'stopped' AND hours = 'any' LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    });

    const shepherdList = Effect.fn("GitHub.shepherdList")(function* (
      input: ShepherdFilter,
    ) {
      if (input.states?.length === 0) return [];

      const rows = yield* sql<PrRow>`SELECT * FROM shepherd_prs WHERE ${sql.and(
        [
          ...(input.repo === undefined ? [] : [sql`repo = ${input.repo}`]),
          ...(input.states === undefined
            ? []
            : [sql.in("state", input.states)]),
        ],
      )} ORDER BY repo, number`.pipe(Effect.orDie);

      return rows.map(toPr);
    });

    /** Queues every automation that has a Shepherd step for one pull request, so it's read and fixed now rather than at the next sweep. */
    const queueShepherd = (
      repo: RepoSlug,
      number: number,
      by: "cli" | "dashboard",
    ) =>
      Effect.gen(function* () {
        for (const each of yield* automations.list({}))
          if (
            each.definition.steps.some((step) =>
              Predicate.isTagged(step, "shepherd"),
            )
          )
            yield* runs
              .queue({
                automation: each.definition.id,
                fired: Fired.cases.ByHand.make({
                  by,
                  bindings: { repo, pr: number },
                }),
              })
              .pipe(Effect.ignore);
      });

    // Asked as the user, so nothing is taken on that a fix couldn't push to
    const checkFork = Effect.fnUntraced(function* (input: AddShepherd) {
      if (Option.isNone(userGitHub) || !(yield* userGitHub.value.available))
        return;

      const refuse = (reason: string) =>
        new ShepherdRefused({
          repo: input.repo,
          number: input.number,
          reason,
        });

      const [owner = "", name = ""] = input.repo.split("/");
      const pr = `${input.repo}#${input.number}`;

      const data = yield* userGitHub.value
        .use((client) =>
          Graphql.query(
            forkQuery,
            { owner, name, number: input.number },
            ForkData,
          ).pipe(Effect.provideService(GitHubClient, client)),
        )
        .pipe(
          Effect.mapError((error) =>
            refuse(`Couldn't check ${pr} on GitHub: ${error.message}`),
          ),
        );

      const pull = data.repository?.pullRequest;

      if (pull === null || pull === undefined)
        return yield* refuse(`${pr} wasn't found`);

      if (!pull.isCrossRepository) return;

      const target = forkTarget(pull.headRepository, data.viewer.login);

      if (Result.isFailure(target))
        return yield* refuse(`Shepherd can't push to ${pr}: ${target.failure}`);
    });

    const shepherdAdd = Effect.fn("GitHub.shepherdAdd")(function* (
      input: AddShepherd,
    ) {
      // An import keeps what was already looked after; the worker checks before it pushes
      if (input.at === undefined) yield* checkFork(input);

      const now = iso(yield* DateTime.now);
      const at = input.at === undefined ? now : iso(input.at);

      yield* sql`INSERT INTO shepherd_prs
        (repo, number, setting, hours, state, stopped, seen, added_at, updated_at)
        VALUES (${input.repo}, ${input.number}, ${input.setting ?? null},
          ${input.hours ?? null}, 'watching', NULL, NULL, ${at}, ${now})
        ON CONFLICT (repo, number) DO UPDATE SET
          setting = COALESCE(excluded.setting, setting),
          hours = COALESCE(excluded.hours, hours),
          state = 'watching', stopped = NULL, updated_at = excluded.updated_at`.pipe(
        Effect.orDie,
      );

      const row = yield* findPr(input.repo, input.number);

      if (row === undefined)
        return yield* Effect.die(
          `Shepherd's ${input.repo}#${input.number} vanished`,
        );

      // An imported pull request keeps its history and waits for the sweep:
      // it adds nothing to the Log and starts no runs at the switch
      if (input.at !== undefined) return toPr(row);

      const coordinator = (yield* coordinators.route({ repo: input.repo }))
        .coordinator;

      yield* note({
        kind: "work",
        text: `Shepherd is looking after ${input.repo}#${input.number}`,
        notable: true,
        level: "info",
        coordinator,
      });

      yield* queueShepherd(input.repo, input.number, "cli");

      return toPr(row);
    });

    const shepherdUpdate = Effect.fn("GitHub.shepherdUpdate")(function* (
      input: UpdateShepherd,
    ) {
      const now = iso(yield* DateTime.now);

      const updated = yield* sql<PrRow>`UPDATE shepherd_prs SET
        setting = COALESCE(${input.setting ?? null}, setting),
        hours = COALESCE(${input.hours ?? null}, hours),
        state = COALESCE(${input.state ?? null}, state),
        stopped = COALESCE(${input.stopped ?? null}, stopped),
        seen = COALESCE(${input.seen === undefined ? null : JSON.stringify(input.seen)}, seen),
        updated_at = ${now}
        WHERE repo = ${input.repo} AND number = ${input.number}
        RETURNING *`.pipe(Effect.orDie);

      const row = updated[0];

      if (row === undefined)
        return yield* new NotShepherded({
          repo: input.repo,
          number: input.number,
        });

      return toPr(row);
    });

    const shepherdStop = Effect.fn("GitHub.shepherdStop")(function* (
      input: ShepherdRef,
    ) {
      const before = yield* findPr(input.repo, input.number);

      if (before === undefined)
        return yield* new NotShepherded({
          repo: input.repo,
          number: input.number,
        });

      const now = iso(yield* DateTime.now);

      yield* sql`UPDATE shepherd_prs SET state = 'stopped',
        stopped = 'Taken away from Shepherd', updated_at = ${now}
        WHERE repo = ${input.repo} AND number = ${input.number}`.pipe(
        Effect.orDie,
      );

      const row = yield* findPr(input.repo, input.number);

      if (row === undefined)
        return yield* Effect.die(
          `Shepherd's ${input.repo}#${input.number} vanished`,
        );

      const coordinator = (yield* coordinators.route({ repo: input.repo }))
        .coordinator;

      yield* note({
        kind: "work",
        text: `Shepherd stopped looking after ${input.repo}#${input.number}`,
        notable: true,
        level: "info",
        coordinator,
      });

      return toPr(row);
    });

    const shepherdRemove = Effect.fn("GitHub.shepherdRemove")(function* (
      input: RemoveShepherd,
    ) {
      const removed = yield* sql`DELETE FROM shepherd_prs
        WHERE repo = ${input.repo} AND number = ${input.number}
        RETURNING number`.pipe(Effect.orDie);

      if (removed.length === 0) return;

      const coordinator = (yield* coordinators.route({ repo: input.repo }))
        .coordinator;

      yield* note({
        kind: "work",
        text: `Shepherd stopped looking after ${input.repo}#${input.number} because it ${input.ended}`,
        notable: true,
        level: "info",
        coordinator,
      });
    });

    const shepherdEvents = Effect.fn("GitHub.shepherdEvents")(function* (
      input: ShepherdEventsOf,
    ) {
      const limit = Math.min(200, Math.max(1, input.limit));

      const rows = yield* sql<ShepherdEventRow>`SELECT * FROM shepherd_events
        WHERE repo = ${input.repo} AND number = ${input.number}
        ORDER BY at DESC, rowid DESC LIMIT ${limit}`.pipe(Effect.orDie);

      return rows.map(toShepherdEvent);
    });

    const shepherdRecord = Effect.fn("GitHub.shepherdRecord")(function* (
      input: NewShepherdEvent,
    ) {
      if ((yield* findPr(input.repo, input.number)) === undefined)
        return yield* new NotShepherded({
          repo: input.repo,
          number: input.number,
        });

      const now = iso(yield* DateTime.now);
      const at = input.at === undefined ? now : iso(input.at);

      const inserted = yield* sql<{
        readonly key: string;
      }>`INSERT INTO shepherd_events
        (key, repo, number, kind, text, url, author, trusted, run, at)
        VALUES (${input.key}, ${input.repo}, ${input.number}, ${input.kind},
          ${input.text}, ${input.url ?? null}, ${input.author ?? null},
          ${input.trusted === undefined ? null : input.trusted ? 1 : 0},
          ${input.run ?? null}, ${at})
        ON CONFLICT (key) DO NOTHING RETURNING key`.pipe(Effect.orDie);

      const rows = yield* sql<ShepherdEventRow>`SELECT * FROM shepherd_events
        WHERE key = ${input.key}`.pipe(Effect.orDie);

      const row = rows[0];

      if (row === undefined)
        return yield* Effect.die(`Shepherd's event ${input.key} vanished`);

      if (
        inserted.length > 0 &&
        (input.kind === "fixed" ||
          input.kind === "held" ||
          input.kind === "failed")
      ) {
        const coordinator = (yield* coordinators.route({ repo: input.repo }))
          .coordinator;

        yield* note({
          kind: "work",
          text: `Shepherd ${input.kind} on ${input.repo}#${input.number}: ${input.text}`,
          notable: true,
          level: input.kind === "failed" ? "warn" : "info",
          coordinator,
          key: `shepherd:${input.key}`,
        });
      }

      return toShepherdEvent(row);
    });

    // Answering one of Shepherd's held fixes queues it for that pull request
    // now, so the approved fix is pushed, or the note taken, without waiting
    // for the next sweep. Its own loop settles the answer: `review-settle`
    // leaves a fix that names Shepherd as its handler alone.
    const answered = new Set<string>();

    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        Effect.gen(function* () {
          if (
            item.kind !== "review" ||
            item.state !== "answered" ||
            answered.has(item.id)
          )
            return;

          const detail = yield* held
            .detail({ held: item.id })
            .pipe(Effect.catchTag("HeldNotFound", () => Effect.succeed(null)));

          if (detail === null || detail.handler !== "shepherd") return;

          answered.add(item.id);

          const repo = item.about.repo ?? detail.repo;
          const number = item.about.number;

          if (number === undefined) return;

          yield* queueShepherd(repo, number, "dashboard");
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("A Shepherd held fix's follow-up failed", cause),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    return Service.of({
      ingest,
      events,
      token,
      coAuthor,
      attention,
      refreshAttention,
      attentionChanges: (input) =>
        Stream.fromPubSub(changes).pipe(
          Stream.filter(
            (change) =>
              (Predicate.isTagged(change, "Upsert")
                ? change.item.coordinator
                : change.coordinator) === input.coordinator,
          ),
        ),
      shepherdList,
      shepherdAdd,
      shepherdUpdate,
      shepherdStop,
      shepherdRemove,
      shepherdRecord,
      shepherdEvents,
    });
  }),
);
