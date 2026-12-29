/**
 * The Pull requests sheet over SQL. A collection (`collect.ts`) reads what
 * involves the user, as the user; each item is kept with its fingerprint, when
 * it was first seen and when it last changed, and its section is worked out
 * when it's read, from its signals, its age, Shepherd's records and what the
 * user hid. A collection that wasn't complete keeps what it held and drops
 * nothing. Changes are published to an in-process `PubSub` once committed,
 * in commit order, because writes take one lock and publish before they
 * release it.
 *
 * A collection runs every ten minutes whatever the hour (the sheet is read at
 * the weekend too), and when asked for by hand, at most once a minute.
 */
import type {
  GitHub as Client,
  GitHubError,
  GitHubGraphQLError,
  GitHubHttpError,
} from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { workCoordinator } from "@upkeep/api/coordinators/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as GitHub } from "@upkeep/api/github/Service";
import type { GitHubUnavailable } from "@upkeep/api/github/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import {
  type ActionResult,
  type CommentRequest,
  defaultPullRequestSettings,
  defaultScope,
  type HideRequest,
  type MarkReadRequest,
  type MergeRequest,
  PullRequestChange as Change,
  PullRequestFound,
  type OpenItem,
  type OpenList,
  type PullRequestChange,
  type PullRequestItem,
  type PullRequestList,
  PullRequestSettings,
  refreshEveryMs,
  type ReviewRequest,
  type ShepherdState,
} from "@upkeep/api/pull-requests";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { UserGitHub } from "../github/UserGitHub.ts";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import * as Actions from "./actions.ts";
import { ActionRefused } from "./actions.ts";
import {
  notificationSignals,
  onSite,
  read,
  time,
  type Read,
} from "./classify.ts";
import { collect, currentOf, openOf, teamsOf } from "./collect.ts";
import * as Detail from "./detail.ts";
import { Thread } from "./graphql.ts";
import { finish, type Hiding, itemOf, sorted, type Stored } from "./place.ts";
import { NotKept, PullRequests } from "./PullRequests.ts";

interface ItemRow {
  readonly url: string;
  readonly data: string;
  readonly first_seen: number;
  readonly changed_at: number;
}

interface HiddenRow {
  readonly url: string;
  readonly mode: string;
  readonly fingerprint: string;
}

const sweepEvery = Duration.minutes(10);

/** The collection running now, if one is, and whether another is wanted after it. */
type Done = Deferred.Deferred<void, GitHubUnavailable>;

interface Flight {
  readonly done: Option.Option<Done>;
  readonly again: boolean;
}

const startAfter = Duration.seconds(15);
const keptDetails = 100;

/** How long a read of an item the sheet doesn't keep answers for. */
const outsideDetailMs = 60_000;
const teamsFor = Duration.hours(1);

/** How long a read of everything open in the account answers for. */
const openForMs = 60_000;

const Found = Schema.fromJsonString(PullRequestFound);
const decodeFound = Schema.decodeUnknownSync(Found);
const encodeFound = Schema.encodeSync(Found);

const Settings = Schema.fromJsonString(PullRequestSettings);
const decodeSettings = Schema.decodeUnknownOption(Settings);
const encodeSettings = Schema.encodeSync(Settings);

const Owned = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeOwned = Schema.decodeUnknownOption(Owned);
const encodeOwned = Schema.encodeSync(Owned);

const stored = (row: ItemRow): Stored => ({
  found: decodeFound(row.data),
  firstSeen: row.first_seen,
  changedAt: row.changed_at,
});

const hidingOf = (row: HiddenRow): Hiding => ({
  mode: row.mode === "forever" ? "forever" : "until-changed",
  fingerprint: row.fingerprint,
});

/** GitHub refused the request itself, not the token or the network, so the user is told why. A GraphQL mutation it won't run, such as auto-merge on a repository that doesn't allow it, is an error in the answer. */
const refusal = (
  error: GitHubError | ActionRefused,
): error is ActionRefused | GitHubHttpError | GitHubGraphQLError =>
  Predicate.isTagged(error, "ActionRefused") ||
  Predicate.isTagged(error, "GitHubGraphQLError") ||
  (Predicate.isTagged(error, "GitHubHttpError") &&
    [400, 404, 405, 409, 422].includes(error.status));

/** Why GitHub refused, in its own words. */
const reasonOf = (
  error: ActionRefused | GitHubHttpError | GitHubGraphQLError,
) =>
  Predicate.isTagged(error, "GitHubGraphQLError")
    ? error.errors.map((entry) => entry.message).join("; ")
    : error.message;

export const layerSql = Layer.effect(
  PullRequests,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const user = yield* UserGitHub;
    const github = yield* GitHub;
    const coordinators = yield* Coordinators;
    const calendar = yield* WorkTimeCalendar;
    const infra = yield* Infra.Service;
    const scope = yield* Effect.scope;

    const changes = yield* PubSub.unbounded<PullRequestChange>();
    const lock = yield* Semaphore.make(1);

    const flight = yield* Ref.make<Flight>({
      done: Option.none(),
      again: false,
    });

    const isCollecting = Ref.get(flight).pipe(
      Effect.map((state) => Option.isSome(state.done)),
    );

    const attempted = yield* Ref.make(0);
    const details = yield* Ref.make(new Map<string, Detail.CachedDetail>());

    const teams = yield* Ref.make<
      { readonly at: number; readonly names: ReadonlySet<string> } | undefined
    >(undefined);

    /** What the last read of the account found, kept for a minute. */
    const account = yield* Ref.make<
      | { readonly at: number; readonly items: ReadonlyArray<OpenItem> }
      | undefined
    >(undefined);

    // Meta

    const getMeta = (key: string) =>
      sql<{
        readonly value: string;
      }>`SELECT value FROM pull_request_meta WHERE key = ${key}`.pipe(
        Effect.orDie,
        Effect.map((rows) => Option.fromNullishOr(rows[0]?.value)),
      );

    const setMeta = (key: string, value: string) =>
      sql`INSERT INTO pull_request_meta (key, value) VALUES (${key}, ${value})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`.pipe(
        Effect.orDie,
        Effect.asVoid,
      );

    const deleteMeta = (key: string) =>
      sql`DELETE FROM pull_request_meta WHERE key = ${key}`.pipe(
        Effect.orDie,
        Effect.asVoid,
      );

    const settings = getMeta("settings").pipe(
      Effect.map((value) =>
        Option.flatMap(value, decodeSettings).pipe(
          Option.getOrElse(() => defaultPullRequestSettings),
        ),
      ),
    );

    const owned = getMeta("owned").pipe(
      Effect.map(
        (value) =>
          new Set(
            Option.flatMap(value, decodeOwned).pipe(
              Option.getOrElse((): ReadonlyArray<string> => []),
            ),
          ),
      ),
    );

    // Reading

    const itemRows = sql<ItemRow>`SELECT * FROM pull_request_items`.pipe(
      Effect.orDie,
    );

    const hiddenRows = sql<HiddenRow>`SELECT * FROM pull_request_hidden`.pipe(
      Effect.orDie,
    );

    /** Shepherd's state for each pull request it looks after, by `repo#number`; stopped ones aren't looked after. */
    const shepherdStates = github
      .shepherdList({})
      .pipe(
        Effect.map(
          (all) =>
            new Map<string, ShepherdState>(
              all.flatMap((pr) =>
                pr.state === "stopped"
                  ? []
                  : [[`${pr.repo}#${pr.number}`, pr.state] as const],
              ),
            ),
        ),
      );

    const placed = (
      rows: ReadonlyArray<ItemRow>,
      hidden: ReadonlyArray<HiddenRow>,
      shepherd: ReadonlyMap<string, ShepherdState>,
      now: number,
      staleDays: number,
    ): ReadonlyArray<PullRequestItem> => {
      const hiding = new Map(hidden.map((row) => [row.url, hidingOf(row)]));

      return rows.map((row) => {
        const kept = stored(row);

        return itemOf(kept, {
          now,
          staleDays,
          shepherd:
            shepherd.get(`${kept.found.repo}#${kept.found.number}`) ?? null,
          hiding: hiding.get(kept.found.url),
        });
      });
    };

    /** Items as the sheet shows them now, all of them or the ones at these pages. */
    const items = Effect.fn("PullRequests.items")(function* (
      only?: ReadonlyArray<string>,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const { staleDays } = yield* settings;

      const rows = (yield* itemRows).filter(
        (row) => only === undefined || only.includes(row.url),
      );

      return sorted(
        placed(rows, yield* hiddenRows, yield* shepherdStates, now, staleDays),
      );
    });

    const itemAt = Effect.fn("PullRequests.itemAt")(function* (url: string) {
      const [item] = yield* items([url]);

      return item ?? null;
    });

    const loginOrNull = user.login.pipe(
      Effect.orElseSucceed((): string | null => null),
    );

    const list = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { staleDays } = yield* settings;
      const refreshed = (yield* getMeta("refreshed")).pipe(Option.map(Number));
      const error = yield* getMeta("error");
      const status = yield* calendar.status;
      const { quietFollowsWorkTime } = yield* infra.settings();

      return {
        items: yield* items(),
        refreshedAt: Option.getOrNull(refreshed),
        refreshAt: Option.match(refreshed, {
          onNone: () => null,
          onSome: (at) => Math.max(at + refreshEveryMs, now),
        }),
        collecting: yield* isCollecting,
        opensOn: defaultScope(quietFollowsWorkTime, status),
        staleDays,
        login: yield* loginOrNull,
        available: yield* user.available,
        error: Option.getOrNull(error),
      } satisfies PullRequestList;
    });

    const open = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let known = yield* Ref.get(account);

      if (known === undefined || now - known.at >= openForMs) {
        const login = yield* user.login;
        const items = yield* user.use((client) => openOf(client, login));

        known = { at: now, items };
        yield* Ref.set(account, known);
      }

      // Hiding and the settings apply as they are now, not as at the read
      const { exclude } = yield* settings;
      const hidden = new Set((yield* hiddenRows).map((row) => row.url));

      return {
        items: known.items.filter(
          (item) => !hidden.has(item.url) && !onSite(item.url, exclude),
        ),
      } satisfies OpenList;
    });

    const publish = (change: PullRequestChange) =>
      PubSub.publish(changes, change);

    // Collecting

    /** Of these repositories, the ones the work coordinator holds. */
    const workReposOf = (repos: Iterable<string>) =>
      Effect.gen(function* () {
        const found = new Set<string>();

        for (const repo of new Set(repos)) {
          const slug = Schema.decodeUnknownOption(RepoSlug)(repo);

          if (Option.isNone(slug)) continue;

          const routed = yield* coordinators.route({ repo: slug.value });

          if (routed.coordinator === workCoordinator) found.add(repo);
        }

        return found;
      });

    const scopeRepos = Effect.gen(function* () {
      const repos = new Set<string>();

      for (const each of yield* coordinators.list()) {
        if (each.state === "retired") continue;

        const found = yield* coordinators
          .get({ coordinator: each.id })
          .pipe(Effect.option);

        if (Option.isNone(found)) continue;

        for (const repo of found.value.remit.repos) repos.add(repo);

        for (const entry of found.value.remit.paths) repos.add(entry.repo);
      }

      return [...repos];
    });

    const teamsNow = (client: Client["Service"], login: string, now: number) =>
      Effect.gen(function* () {
        const known = yield* Ref.get(teams);

        if (known !== undefined && now - known.at < Duration.toMillis(teamsFor))
          return known.names;

        // Without them, only what's asked of the user by name, or a search's word, counts
        const names = yield* teamsOf(client, login).pipe(
          Effect.orElseSucceed(() => new Set<string>()),
        );

        yield* Ref.set(teams, { at: now, names });

        return names;
      });

    const collectNow = Effect.fn("PullRequests.collectNow")(function* () {
      const login = yield* user.login;
      const config = yield* settings;
      const repos = yield* scopeRepos;
      const now = yield* Clock.currentTimeMillis;

      const collected = yield* user.use((client) =>
        collect(client, { login, settings: config, repos, now }),
      );

      yield* Ref.set(teams, undefined);

      const work = yield* workReposOf(
        [...collected.entries.values()].map((entry) => entry.item.repo),
      );

      return yield* lock.withPermit(
        Effect.gen(function* () {
          const before = new Map(
            (yield* itemRows).map((row) => [row.url, stored(row)]),
          );

          const kept = new Map<string, Stored>();

          for (const entry of collected.entries.values()) {
            const found = finish(entry.item, config, collected.owned, work);

            if (found === null) continue;

            const old = before.get(found.url);

            kept.set(found.url, {
              found,
              firstSeen: old?.firstSeen ?? now,
              changedAt:
                old === undefined || old.found.fingerprint !== found.fingerprint
                  ? now
                  : old.changedAt,
            });
          }

          const gone: Array<string> = [];

          for (const url of before.keys())
            if (!kept.has(url)) {
              // What a search that failed would have found isn't known to be gone
              if (collected.complete) gone.push(url);
            }

          // A link's new title or state is sent out too, but isn't a change that
          // brings a hidden item back, so the fingerprint leaves links out
          const shown = (item: Stored | undefined) =>
            item &&
            JSON.stringify([item.found.fingerprint, item.found.links ?? []]);

          const changed = [...kept.values()].flatMap((item) =>
            shown(before.get(item.found.url)) === shown(item)
              ? []
              : [item.found.url],
          );

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                for (const item of kept.values())
                  yield* sql`INSERT OR REPLACE INTO pull_request_items
                    (url, data, first_seen, changed_at)
                    VALUES (${item.found.url}, ${encodeFound(item.found)},
                      ${item.firstSeen}, ${item.changedAt})`;

                for (const url of gone)
                  yield* sql`DELETE FROM pull_request_items WHERE url = ${url}`;
              }),
            )
            .pipe(Effect.orDie);

          yield* setMeta("refreshed", String(now));
          yield* setMeta("owned", encodeOwned([...collected.owned]));

          if (collected.failure === null) yield* deleteMeta("error");
          else yield* setMeta("error", collected.failure);

          if (changed.length > 0)
            for (const item of yield* items(changed))
              yield* publish(Change.cases.Upsert.make({ item }));

          for (const url of gone)
            yield* publish(Change.cases.Remove.make({ url }));

          return collected;
        }),
      );
    });

    const collectWith = Effect.fn("PullRequests.collectWith")(function* () {
      yield* publish(Change.cases.Collecting.make({}));
      yield* Ref.set(attempted, yield* Clock.currentTimeMillis);

      yield* collectNow().pipe(
        Effect.tapError((error) =>
          Effect.gen(function* () {
            yield* setMeta("error", error.message);
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            const refreshed = (yield* getMeta("refreshed")).pipe(
              Option.map(Number),
            );

            const error = yield* getMeta("error");

            yield* publish(
              Change.cases.Collected.make({
                at: Option.getOrElse(refreshed, () => 0),
                error: Option.getOrNull(error),
              }),
            );
          }),
        ),
      );
    });

    /**
     * Runs one collection, and another straight after it when settings were
     * changed while it ran, then ends the flight. Whoever started it can be
     * gone by then: it runs in the service's scope, not in their fiber.
     */
    const flightOf = Effect.fn("PullRequests.flight")(function* (
      done: Deferred.Deferred<void, GitHubUnavailable>,
    ) {
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          let more = true;

          while (more) {
            yield* collectWith();

            more = yield* Ref.modify(flight, (state): [boolean, Flight] =>
              state.again
                ? [true, { done: state.done, again: false }]
                : [false, { done: Option.none(), again: false }],
            );
          }
        }),
      );

      if (Exit.isFailure(exit)) {
        yield* Ref.set(flight, { done: Option.none(), again: false });

        yield* Effect.logWarning(
          `The pull requests collection failed: ${Cause.pretty(exit.cause)}`,
        );
      }

      yield* Deferred.done(done, exit);
    });

    /**
     * Starts a collection, unless one is running, which is joined instead
     * (and run again after it when `again`); none without the user's token.
     * Every caller goes through it, so only one runs at a time.
     */
    const start = (options: { readonly again: boolean }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!(yield* user.available)) return Option.none<Done>();

          const done = yield* Deferred.make<void, GitHubUnavailable>();

          const running = yield* Ref.modify(
            flight,
            (state): [Option.Option<Done>, Flight] =>
              Option.isSome(state.done)
                ? [
                    state.done,
                    { done: state.done, again: state.again || options.again },
                  ]
                : [Option.none(), { done: Option.some(done), again: false }],
          );

          if (Option.isSome(running)) return running;

          yield* Effect.forkIn(restore(flightOf(done)), scope);

          return Option.some(done);
        }),
      );

    const refresh = Effect.fn("PullRequests.refresh")(function* (input: {
      readonly force: boolean;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const refreshed = (yield* getMeta("refreshed")).pipe(Option.map(Number));

      const recent = Option.match(refreshed, {
        onNone: () => false,
        onSome: (at) => now - at < refreshEveryMs,
      });

      if (input.force || !recent) {
        const done = yield* start({ again: false });

        // A client that gives up stops waiting; the collection goes on, and the feed carries its result
        if (Option.isSome(done)) yield* Deferred.await(done.value);
      }

      return yield* list;
    });

    // Sweep: in the background, whatever the hour

    const sweep = Effect.gen(function* () {
      if (!(yield* user.available) || (yield* isCollecting)) return;

      const now = yield* Clock.currentTimeMillis;
      const refreshed = (yield* getMeta("refreshed")).pipe(Option.map(Number));

      const last = Math.max(
        Option.getOrElse(refreshed, () => 0),
        yield* Ref.get(attempted),
      );

      if (now - last < Duration.toMillis(sweepEvery)) return;

      yield* start({ again: false });
    });

    yield* Effect.sleep(startAfter).pipe(
      Effect.andThen(
        Effect.forever(
          sweep.pipe(
            Effect.catchCause((cause) =>
              Effect.logError("The pull requests sweep failed", cause),
            ),
            Effect.andThen(Effect.sleep(Duration.minutes(1))),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    // One item, afresh

    const threadOf = (client: Client["Service"], id: string) =>
      client
        .rest(
          { method: "GET", endpoint: `notifications/threads/${id}` },
          Thread,
        )
        .pipe(Effect.option);

    /**
     * Reads one kept item again from GitHub, after an action or on its own:
     * updated and published when it's still open, removed when it isn't.
     */
    const refreshItem = Effect.fn("PullRequests.refreshItem")(function* (
      url: string,
    ) {
      const rows = (yield* itemRows).filter((row) => row.url === url);
      const row = rows[0];

      if (row === undefined) return null;

      const earlier = stored(row);
      const config = yield* settings;
      const ownedNow = yield* owned;
      const login = yield* user.login;
      const now = yield* Clock.currentTimeMillis;

      const outcome = yield* user.use((client) =>
        Effect.gen(function* () {
          const names = yield* teamsNow(client, login, now);

          const current =
            earlier.found.kind === "notification"
              ? new Map<string, null>()
              : yield* currentOf(client, [url]);

          const node = current.get(url) ?? null;

          const id = earlier.found.notification?.id;

          const thread =
            id === undefined ? Option.none() : yield* threadOf(client, id);

          return { names, node, thread };
        }),
      );

      const notification = Option.match(outcome.thread, {
        onNone: () => earlier.found.notification,
        onSome: (thread) => ({
          id: thread.id,
          reason: thread.reason,
          unread: thread.unread,
          updatedAt: time(thread.updated_at),
        }),
      });

      let entry: Read | null;

      if (earlier.found.kind === "notification") {
        // Its own notification is all it is: once it's read, it's done
        entry =
          notification === null || !notification.unread
            ? null
            : {
                item: {
                  ...earlier.found,
                  notification,
                  signals: notificationSignals(
                    {
                      unread: notification.unread,
                      reason: notification.reason,
                      updated_at: new Date(
                        notification.updatedAt,
                      ).toISOString(),
                    },
                    undefined,
                  ),
                },
                answeredAt: null,
              };
      } else if (outcome.node === null) entry = null;
      else {
        // The node's own review requests and the user's teams say whether it's asked of them now
        const read_ = read(
          outcome.node,
          login,
          false,
          outcome.names,
          config.priorityLabels,
        );

        const extra =
          notification === null
            ? []
            : notificationSignals(
                {
                  unread: notification.unread,
                  reason: notification.reason,
                  updated_at: new Date(notification.updatedAt).toISOString(),
                },
                undefined,
                read_.answeredAt,
              );

        const kinds = new Set(read_.item.signals.map((s) => s.kind));

        entry = {
          ...read_,
          item: {
            ...read_.item,
            notification,
            signals: [
              ...read_.item.signals,
              ...extra.filter(
                (s) => !kinds.has(s.kind) && s.kind !== "review-requested",
              ),
            ],
          },
        };
      }

      const found =
        entry === null
          ? null
          : finish(
              entry.item,
              config,
              ownedNow,
              yield* workReposOf([entry.item.repo]),
            );

      return yield* lock.withPermit(
        Effect.gen(function* () {
          if (found === null) {
            yield* sql`DELETE FROM pull_request_items WHERE url = ${url}`.pipe(
              Effect.orDie,
            );
            yield* publish(Change.cases.Remove.make({ url }));

            return null;
          }

          const changedAt =
            earlier.found.fingerprint === found.fingerprint
              ? earlier.changedAt
              : now;

          yield* sql`UPDATE pull_request_items
            SET data = ${encodeFound(found)}, changed_at = ${changedAt}
            WHERE url = ${url}`.pipe(Effect.orDie);

          const item = yield* itemAt(url);

          if (item !== null) yield* publish(Change.cases.Upsert.make({ item }));

          return item;
        }),
      );
    });

    const keptItem = Effect.fn("PullRequests.kept")(function* (url: string) {
      const rows = (yield* itemRows).filter((row) => row.url === url);
      const row = rows[0];

      if (row === undefined) return yield* new NotKept({ url });

      return stored(row);
    });

    // Detail

    const detail = Effect.fn("PullRequests.detail")(function* (input: {
      readonly url: string;
      readonly fresh: boolean;
    }) {
      const item = (yield* itemRows).find((row) => row.url === input.url);

      // One the sheet doesn't keep has no state to tell a change by, so its
      // read only lasts a little while
      const fingerprint =
        item === undefined ? "" : stored(item).found.fingerprint;

      const at = yield* Clock.currentTimeMillis;

      const cached = (yield* Ref.get(details)).get(input.url);

      if (
        !input.fresh &&
        cached?.fingerprint === fingerprint &&
        (item !== undefined || at - cached.detail.at < outsideDetailMs)
      )
        return { detail: cached.detail, cached: true };

      const read_ = yield* user.use((client) =>
        Detail.readDetail(client, { url: input.url, fingerprint, at }),
      );

      if (read_ === null)
        return yield* new Detail.NotReadable({ url: input.url });

      yield* Ref.update(details, (all) => {
        const next = new Map(all);

        next.delete(input.url);
        next.set(input.url, { fingerprint, detail: read_ });

        for (const key of next.keys()) {
          if (next.size <= keptDetails) break;

          next.delete(key);
        }

        return next;
      });

      return { detail: read_, cached: false };
    });

    // Hiding

    const hide = Effect.fn("PullRequests.hide")(function* (input: HideRequest) {
      const item = yield* keptItem(input.url);
      const now = yield* Clock.currentTimeMillis;

      yield* lock.withPermit(
        Effect.gen(function* () {
          if (input.hide === "shown")
            yield* sql`DELETE FROM pull_request_hidden WHERE url = ${input.url}`.pipe(
              Effect.orDie,
            );
          else
            yield* sql`INSERT INTO pull_request_hidden (url, mode, fingerprint, at)
              VALUES (${input.url}, ${input.hide}, ${item.found.fingerprint}, ${now})
              ON CONFLICT (url) DO UPDATE SET
                mode = excluded.mode, fingerprint = excluded.fingerprint, at = excluded.at`.pipe(
              Effect.orDie,
            );

          const now_ = yield* itemAt(input.url);

          if (now_ !== null)
            yield* publish(Change.cases.Upsert.make({ item: now_ }));
        }),
      );

      return yield* itemAt(input.url);
    });

    // Actions, as the user

    /** Runs a call as the user, with a refusal from GitHub (it can't be approved, merged or commented on) its own failure. */
    const asUser = <A>(
      run: (
        client: Client["Service"],
      ) => Effect.Effect<A, GitHubError | ActionRefused>,
    ) =>
      user
        .use((client) =>
          run(client).pipe(
            Effect.map((value) => ({ ok: true as const, value })),
            Effect.catchIf(refusal, (error) =>
              Effect.succeed({ ok: false as const, message: reasonOf(error) }),
            ),
          ),
        )
        .pipe(
          Effect.flatMap((outcome) =>
            outcome.ok
              ? Effect.succeed(outcome.value)
              : Effect.fail(new ActionRefused({ message: outcome.message })),
          ),
        );

    const pageOf = Effect.fn("PullRequests.pageOf")(function* (url: string) {
      const page = Detail.locate(url);

      if (page === undefined)
        return yield* new ActionRefused({
          message: `${url} isn't a GitHub pull request or issue`,
        });

      return page;
    });

    /** After an action: the item read again, as the result. */
    const done = Effect.fn("PullRequests.done")(function* (
      url: string,
      result: Omit<ActionResult, "item">,
    ) {
      // The action went through; a read that fails after it leaves the item as it was
      const item = yield* refreshItem(url).pipe(
        Effect.catch(() => itemAt(url)),
      );

      return { ...result, item } satisfies ActionResult;
    });

    const pullOf = Effect.fn("PullRequests.pullOf")(function* (url: string) {
      yield* keptItem(url);

      const page = yield* pageOf(url);

      if (page.kind !== "pull")
        return yield* new ActionRefused({
          message: `${url} isn't a pull request`,
        });

      return page;
    });

    const words = {
      approve: "Approved",
      "request-changes": "Asked for changes on",
      comment: "Reviewed",
    } as const;

    const mergedWords = {
      merged: "merged",
      enqueued: "queued it to merge",
      pending: "asked GitHub to merge it, which is still going",
      "auto-merge": "set it to merge once it's ready",
    } as const;

    const review = Effect.fn("PullRequests.review")(function* (
      input: ReviewRequest,
    ) {
      const page = yield* pullOf(input.url);
      const name = `${page.repo}#${page.number}`;

      if (input.event !== "approve" && (input.body ?? "").trim() === "")
        return yield* new ActionRefused({
          message: "Say what you want changed, or what you think",
        });

      yield* asUser((client) =>
        Actions.review(client, {
          repo: page.repo,
          number: page.number,
          event: input.event,
          body: input.body,
        }),
      );

      if (input.event !== "approve" || input.merge === undefined)
        return yield* done(input.url, {
          message: `${words[input.event]} ${name}`,
        });

      // Approved: merge it the way given only if GitHub lets it now, and never turn on auto-merge
      const merged = yield* asUser((client) =>
        Actions.mergeNow(
          client,
          page.repo,
          page.number,
          input.merge ?? "squash",
        ),
      ).pipe(
        Effect.map((outcome) => ({ ok: true as const, outcome })),
        Effect.catchTag("ActionRefused", (error) =>
          Effect.succeed({ ok: false as const, why: error.message }),
        ),
      );

      return yield* done(
        input.url,
        merged.ok
          ? {
              message: `Approved ${name} and ${mergedWords[merged.outcome]}`,
              merged: merged.outcome,
            }
          : {
              message: `Approved ${name}; it couldn't be merged yet: ${merged.why}`,
              notMerged: merged.why,
            },
      );
    });

    const merge = Effect.fn("PullRequests.merge")(function* (
      input: MergeRequest,
    ) {
      const page = yield* pullOf(input.url);
      const name = `${page.repo}#${page.number}`;

      const result = yield* asUser((client) =>
        Actions.merge(client, {
          url: input.url,
          repo: page.repo,
          number: page.number,
          method: input.method,
        }),
      );

      if (result.outcome === "closed")
        return yield* done(input.url, {
          message: `${name} is already ${result.state.toLowerCase()}`,
        });

      return yield* done(input.url, {
        message: `${name}: ${mergedWords[result.outcome]}`,
        merged: result.outcome,
      });
    });

    const comment = Effect.fn("PullRequests.comment")(function* (
      input: CommentRequest,
    ) {
      yield* keptItem(input.url);

      const page = yield* pageOf(input.url);

      yield* asUser((client) =>
        Actions.comment(client, {
          repo: page.repo,
          number: page.number,
          body: input.body,
        }),
      );

      return yield* done(input.url, {
        message: `Commented on ${page.repo}#${page.number}`,
      });
    });

    const markRead = Effect.fn("PullRequests.markRead")(function* (
      input: MarkReadRequest,
    ) {
      const item = yield* keptItem(input.url);
      const thread = item.found.notification?.id;

      if (thread === undefined)
        return yield* new ActionRefused({
          message: "It has no notification to mark read",
        });

      yield* asUser((client) => Actions.markRead(client, thread));

      return yield* done(input.url, { message: "Marked read" });
    });

    const setSettings = Effect.fn("PullRequests.setSettings")(function* (
      input: PullRequestSettings,
    ) {
      yield* setMeta("settings", encodeSettings(input));

      // The sites and labels place what's kept, so it's collected again to place it, after the one running if there is one
      yield* start({ again: true });

      return input;
    });

    return PullRequests.of({
      list,
      open,
      refresh,
      detail,
      hide,
      review,
      merge,
      comment,
      markRead,
      settings,
      setSettings,
      changes: Stream.fromPubSub(changes),
    });
  }),
);
