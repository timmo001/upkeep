/**
 * The Pull requests sheet's routes (`@upkeep/api/pull-requests` has their
 * paths and shapes), plain HTTP beside the RPC group, so nothing here is in
 * the protocol. A dashboard, CLI or worker token is needed for each: none is a 401,
 * another scope a 401. A body that doesn't read is a 400, an item that isn't
 * on the sheet a 404, an action GitHub won't take a 409 and GitHub being
 * unreachable a 502; each says why as `{ error }`.
 */
import {
  ActionResult,
  changesPath,
  CommentRequest,
  commentPath,
  detailPath,
  HideRequest,
  hidePath,
  MarkReadRequest,
  markReadPath,
  MergeRequest,
  mergePath,
  OpenList,
  openPath,
  PullRequestChange,
  PullRequestDetailState,
  PullRequestList,
  PullRequestSettings,
  pullRequestsPath,
  refreshPath,
  ReviewRequest,
  reviewPath,
  settingsPath,
  PullRequestItem,
} from "@upkeep/api/pull-requests";
import { Effect, Layer, Schedule, Schema, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { PullRequests } from "./PullRequests.ts";

interface Failure {
  readonly _tag: string;
  readonly message: string;
}

const statusOf = (tag: string) => {
  switch (tag) {
    case "Unauthorized":
      return 401;
    case "NotKept":
    case "NotReadable":
      return 404;
    case "ActionRefused":
      return 409;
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

/** A route: authorised first, and every failure its own status. */
const route = <E extends Failure, R>(
  method: "GET" | "POST" | "PUT",
  path: `/${string}`,
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      yield* authorize(request.headers, "dashboard", "cli", "worker");

      return yield* handle(request);
    }).pipe(Effect.catch((error: Failure) => Effect.succeed(refused(error)))),
  );

const queryOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URL(request.url, "http://upkeep").searchParams;

const json = <
  S extends Schema.Constraint & { readonly EncodingServices: never },
>(
  schema: S,
  value: S["Type"],
) => HttpServerResponse.schemaJson(schema)(value);

const list = route("GET", pullRequestsPath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    return yield* json(PullRequestList, yield* sheet.list);
  }),
);

const open = route("GET", openPath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    return yield* json(OpenList, yield* sheet.open);
  }),
);

const refresh = route("POST", refreshPath, (request) =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    return yield* json(
      PullRequestList,
      yield* sheet.refresh({ force: queryOf(request).get("force") === "1" }),
    );
  }),
);

const detail = route("GET", detailPath, (request) =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;
    const query = queryOf(request);
    const url = query.get("url");

    if (url === null || url === "")
      return HttpServerResponse.jsonUnsafe(
        { error: "Say which item with ?url=" },
        { status: 400 },
      );

    return yield* json(
      PullRequestDetailState,
      yield* sheet.detail({ url, fresh: query.get("fresh") === "1" }),
    );
  }),
);

const hide = route("POST", hidePath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;
    const input = yield* HttpServerRequest.schemaBodyJson(HideRequest);

    return yield* json(
      Schema.NullOr(PullRequestItem),
      yield* sheet.hide(input),
    );
  }),
);

const action = <
  S extends Schema.Constraint & { readonly DecodingServices: never },
>(
  path: `/${string}`,
  request: S,
  run: (
    sheet: PullRequests["Service"],
    input: S["Type"],
  ) => Effect.Effect<ActionResult, Failure>,
) =>
  route("POST", path, () =>
    Effect.gen(function* () {
      const sheet = yield* PullRequests;
      const input = yield* HttpServerRequest.schemaBodyJson(request);

      return yield* json(ActionResult, yield* run(sheet, input));
    }),
  );

const review = action(reviewPath, ReviewRequest, (sheet, input) =>
  sheet.review(input),
);

const merge = action(mergePath, MergeRequest, (sheet, input) =>
  sheet.merge(input),
);

const comment = action(commentPath, CommentRequest, (sheet, input) =>
  sheet.comment(input),
);

const markRead = action(markReadPath, MarkReadRequest, (sheet, input) =>
  sheet.markRead(input),
);

const getSettings = route("GET", settingsPath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    return yield* json(PullRequestSettings, yield* sheet.settings);
  }),
);

const putSettings = route("PUT", settingsPath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    const input = yield* HttpServerRequest.schemaBodyJson(PullRequestSettings);

    return yield* json(PullRequestSettings, yield* sheet.setSettings(input));
  }),
);

const encoder = new TextEncoder();

const encodeChange = Schema.encodeSync(PullRequestChange);

/** The change feed as server-sent events, with a comment every 25 seconds so a quiet one stays open. */
const changes = route("GET", changesPath, () =>
  Effect.gen(function* () {
    const sheet = yield* PullRequests;

    const events = sheet.changes.pipe(
      Stream.map(
        (change) =>
          `event: change\ndata: ${JSON.stringify(encodeChange(change))}\n\n`,
      ),
    );

    const beats = Stream.fromSchedule(Schedule.spaced("25 seconds")).pipe(
      Stream.map(() => ": keep-alive\n\n"),
    );

    return HttpServerResponse.stream(
      Stream.make(": open\n\n").pipe(
        Stream.concat(Stream.merge(events, beats)),
        Stream.map((text) => encoder.encode(text)),
      ),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache", "x-accel-buffering": "no" },
      },
    );
  }),
);

export const routes = Layer.mergeAll(
  list,
  open,
  refresh,
  detail,
  hide,
  review,
  merge,
  comment,
  markRead,
  getSettings,
  putSettings,
  changes,
);
