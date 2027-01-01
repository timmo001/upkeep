/**
 * `GET /api/marks` and `GET /api/marks/icons` for the dashboard, the CLI and
 * workers. The list has an `ETag` and answers 304 to it, as logos rarely
 * change and a page asks each time it loads. No token is a 401, another scope
 * a 401.
 */
import { markIconsPath, marksPath } from "@upkeep/api/marks";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { search } from "./icons.ts";
import { Marks } from "./Marks.ts";

const guarded = <E, R>(
  answer: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    const refused = yield* authorize(
      request.headers,
      "dashboard",
      "cli",
      "worker",
    ).pipe(
      Effect.as(undefined),
      Effect.catchTag("Unauthorized", (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: error.message },
            { status: 401 },
          ),
        ),
      ),
    );

    return refused ?? (yield* answer(request));
  });

const list = HttpRouter.add(
  "GET",
  marksPath,
  guarded((request) =>
    Effect.gen(function* () {
      const marks = yield* Marks;
      const body = JSON.stringify(yield* marks.list);
      const etag = `"${Bun.hash(body).toString(36)}"`;
      const headers = { etag, "cache-control": "private, no-cache" };

      const held = (request.headers["if-none-match"] ?? "")
        .split(",")
        .map((each) => each.trim().replace(/^W\//, ""));

      return held.includes(etag)
        ? HttpServerResponse.empty({ status: 304, headers })
        : HttpServerResponse.text(body, {
            contentType: "application/json",
            headers,
          });
    }),
  ),
);

const icons = HttpRouter.add(
  "GET",
  markIconsPath,
  guarded((request) =>
    HttpServerResponse.json(
      search(
        new URL(request.url, "http://upkeep").searchParams.get("text") ?? "",
      ),
    ),
  ),
);

export const routes = Layer.mergeAll(list, icons);
