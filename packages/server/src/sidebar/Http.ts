/**
 * The right column's and the Commits sheet's routes (`@upkeep/api/sidebar` has
 * their paths and shapes), plain HTTP beside the RPC group, so nothing here is
 * in the protocol. A dashboard, CLI or worker token is needed for each: none
 * is a 401, and another scope a 401 too. A query it can't read is a 400, an
 * unknown coordinator or commit a 404 and GitHub being unreachable a 502; each
 * says why as `{ error }`.
 */
import {
  CatchUp,
  catchUpPath,
  CommitCompare,
  commitComparePath,
  CommitDetail,
  commitDetailPath,
  CommitList,
  commitsMost,
  commitsPath,
} from "@upkeep/api/sidebar";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { parseCursor } from "./commits.ts";
import { type CommitsQuery, Sidebar } from "./Sidebar.ts";

interface Failure {
  readonly _tag: string;
  readonly message: string;
}

const statusOf = (tag: string) => {
  switch (tag) {
    case "Unauthorized":
      return 401;
    case "CoordinatorNotFound":
    case "CommitNotFound":
    case "CompareNotFound":
      return 404;
    case "GitHubUnavailable":
      return 502;
    default:
      return 400;
  }
};

const refused = (error: Failure) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: statusOf(error._tag) === 400 ? "Invalid request" : error.message,
    },
    { status: statusOf(error._tag) },
  );

const json = <
  S extends Schema.Constraint & { readonly EncodingServices: never },
>(
  schema: S,
  value: S["Type"],
) => HttpServerResponse.schemaJson(schema)(value);

const decodeCoordinator = Schema.decodeUnknownOption(CoordinatorId);

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

const invalid = (error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status: 400 });

/** The `?repo=` of a query that goes into a GitHub endpoint. */
const repoOf = (query: URLSearchParams) =>
  Option.fromNullishOr(query.get("repo")).pipe(
    Option.flatMap(decodeRepo),
    // A `.` or `..` half would walk out of the endpoint
    Option.filter(
      (slug) => !slug.split("/").some((part) => /^\.+$/.test(part)),
    ),
  );

/** A sha, branch or tag as git allows one to be named, with no `..` to walk out of an endpoint or be read as a range. */
const isRef = (ref: string) =>
  ref.length <= 200 &&
  /^[^\s~^:?*[\\]+$/.test(ref) &&
  !ref.includes("..") &&
  !ref.split("/").some((part) => part === "" || /^\.+$/.test(part));

/** A route: authorised first, then given the query it was asked with. */
const guarded = <E extends Failure, R>(
  method: "GET" | "PUT",
  path: `/${string}`,
  handle: (
    query: URLSearchParams,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      yield* authorize(request.headers, "dashboard", "cli", "worker");

      return yield* handle(new URL(request.url, "http://upkeep").searchParams);
    }).pipe(Effect.catch((error: Failure) => Effect.succeed(refused(error)))),
  );

/** A route that needs a coordinator: the one named in `?coordinator=`. */
const route = <E extends Failure, R>(
  method: "GET" | "PUT",
  path: `/${string}`,
  handle: (
    coordinator: CoordinatorId,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  guarded(method, path, (query) => {
    const coordinator = Option.flatMap(
      Option.fromNullishOr(query.get("coordinator")),
      decodeCoordinator,
    );

    return Option.isNone(coordinator)
      ? Effect.succeed(invalid("Say which coordinator with ?coordinator="))
      : handle(coordinator.value);
  });

/** What `GET commitsPath` was asked for, or why it can't be answered. */
const commitsQueryOf = (
  query: URLSearchParams,
): Result.Result<CommitsQuery, string> => {
  const asked = {
    coordinator: query.get("coordinator"),
    repo: query.get("repo"),
    before: query.get("before"),
    limit: query.get("limit"),
    since: query.get("since"),
  };

  const coordinator =
    asked.coordinator === null
      ? Option.none()
      : decodeCoordinator(asked.coordinator);

  const repo = asked.repo === null ? Option.none() : decodeRepo(asked.repo);

  const before = asked.before === null ? undefined : parseCursor(asked.before);

  const limit = asked.limit === null ? undefined : Number(asked.limit);

  const since = asked.since === null ? undefined : Number(asked.since);

  if (asked.coordinator !== null && Option.isNone(coordinator))
    return Result.fail("Invalid ?coordinator=");

  if (asked.repo !== null && Option.isNone(repo))
    return Result.fail("Invalid ?repo=");

  if (asked.before !== null && before === undefined)
    return Result.fail("Invalid ?before=");

  // The last is the latest time a date can hold
  if (
    since !== undefined &&
    !(Number.isInteger(since) && since >= 0 && since <= 8.64e15)
  )
    return Result.fail("?since= is a time in epoch milliseconds");

  if (
    limit !== undefined &&
    !(Number.isInteger(limit) && limit >= 1 && limit <= commitsMost)
  )
    return Result.fail(`?limit= is a whole number from 1 to ${commitsMost}`);

  return Result.succeed({
    ...(Option.isSome(coordinator) && { coordinator: coordinator.value }),
    ...(Option.isSome(repo) && { repo: repo.value }),
    ...(since !== undefined && { since }),
    ...(before !== undefined && { before }),
    ...(limit !== undefined && { limit }),
  } satisfies CommitsQuery);
};

const commits = guarded("GET", commitsPath, (query) => {
  return Result.match(commitsQueryOf(query), {
    onFailure: (reason) => Effect.succeed(invalid(reason)),
    onSuccess: (asked) =>
      Effect.gen(function* () {
        const sidebar = yield* Sidebar;

        return yield* json(CommitList, yield* sidebar.commits(asked));
      }),
  });
});

const commitDetail = guarded("GET", commitDetailPath, (query) => {
  const repo = repoOf(query);
  const sha = query.get("sha") ?? "";

  if (Option.isNone(repo))
    return Effect.succeed(invalid("Say which repository with ?repo="));

  if (!/^[0-9a-f]{7,40}$/.test(sha))
    return Effect.succeed(invalid("Say which commit with ?sha="));

  return Effect.gen(function* () {
    const sidebar = yield* Sidebar;

    return yield* json(
      CommitDetail,
      yield* sidebar.commit({ repo: repo.value, sha }),
    );
  });
});

const commitCompare = guarded("GET", commitComparePath, (query) => {
  const repo = repoOf(query);
  const base = query.get("base") ?? "";
  const head = query.get("head") ?? "";

  if (Option.isNone(repo))
    return Effect.succeed(invalid("Say which repository with ?repo="));

  if (!isRef(base) || !isRef(head))
    return Effect.succeed(
      invalid("Say what to compare with ?base= and ?head="),
    );

  return Effect.gen(function* () {
    const sidebar = yield* Sidebar;

    return yield* json(
      CommitCompare,
      yield* sidebar.compare({ repo: repo.value, base, head }),
    );
  });
});

const seen = route("GET", catchUpPath, (coordinator) =>
  Effect.gen(function* () {
    const sidebar = yield* Sidebar;

    return yield* json(CatchUp, yield* sidebar.catchUp({ coordinator }));
  }),
);

const caughtUp = route("PUT", catchUpPath, (coordinator) =>
  Effect.gen(function* () {
    const sidebar = yield* Sidebar;

    return yield* json(CatchUp, yield* sidebar.markSeen({ coordinator }));
  }),
);

export const routes = Layer.mergeAll(
  commits,
  commitDetail,
  commitCompare,
  seen,
  caughtUp,
);
