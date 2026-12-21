/**
 * The right column's routes (`@upkeep/api/sidebar` has their paths and
 * shapes), plain HTTP beside the RPC group, so nothing here is in the
 * protocol. A dashboard, CLI or worker token is needed for each: none is a 401, and
 * another scope a 401 too. No coordinator named is a 400, an unknown one a 404
 * and GitHub being unreachable a 502; each says why as `{ error }`.
 */
import {
  CatchUp,
  catchUpPath,
  CommitList,
  commitsPath,
} from "@upkeep/api/sidebar";
import { CoordinatorId } from "@upkeep/api/ids";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { Sidebar } from "./Sidebar.ts";

interface Failure {
  readonly _tag: string;
  readonly message: string;
}

const statusOf = (tag: string) => {
  switch (tag) {
    case "Unauthorized":
      return 401;
    case "CoordinatorNotFound":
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

/** A route: authorised first, and the coordinator named in `?coordinator=`. */
const route = <E extends Failure, R>(
  method: "GET" | "PUT",
  path: `/${string}`,
  handle: (
    coordinator: CoordinatorId,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      yield* authorize(request.headers, "dashboard", "cli", "worker");

      const named = new URL(request.url, "http://upkeep").searchParams.get(
        "coordinator",
      );

      const coordinator = Option.flatMap(
        Option.fromNullishOr(named),
        decodeCoordinator,
      );

      if (Option.isNone(coordinator))
        return HttpServerResponse.jsonUnsafe(
          { error: "Say which coordinator with ?coordinator=" },
          { status: 400 },
        );

      return yield* handle(coordinator.value);
    }).pipe(Effect.catch((error: Failure) => Effect.succeed(refused(error)))),
  );

const commits = route("GET", commitsPath, (coordinator) =>
  Effect.gen(function* () {
    const sidebar = yield* Sidebar;

    return yield* json(CommitList, yield* sidebar.commits({ coordinator }));
  }),
);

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

export const routes = Layer.mergeAll(commits, seen, caughtUp);
