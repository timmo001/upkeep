/**
 * `GET /api/repositories` for the dashboard, the CLI and workers: the repositories
 * `dot` lists, from `Repositories`. No token is a 401, another scope a 401.
 */
import { repositoriesPath } from "@upkeep/api/repositories";
import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { Repositories } from "./Repositories.ts";

export const route = HttpRouter.add(
  "GET",
  repositoriesPath,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const repositories = yield* Repositories;

    yield* authorize(request.headers, "dashboard", "cli", "worker");

    return yield* HttpServerResponse.json(yield* repositories.list);
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: error.message },
            { status: 401 },
          ),
        ),
    }),
  ),
);
