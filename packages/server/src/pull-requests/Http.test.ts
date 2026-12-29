/**
 * The Pull requests sheet's routes, called as web requests over a real Infra
 * and a stand-in sheet: a dashboard or CLI token is let in and none, or
 * another scope's, is a 401 on every route; a body that doesn't read is a 400,
 * an item that isn't kept a 404, an action GitHub won't take a 409 and GitHub
 * being unreachable a 502, each as `{ error }` that never echoes the request;
 * and the change feed is an event stream that opens with a comment line and
 * carries each change as a `change` event. The items are invented.
 */
import { expect, test } from "bun:test";
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { bearer } from "@upkeep/api/protocol";
import {
  changesPath,
  commentPath,
  defaultPullRequestSettings,
  detailPath,
  hidePath,
  markReadPath,
  mergePath,
  openPath,
  PullRequestChange,
  pullRequestsPath,
  refreshPath,
  reviewPath,
  settingsPath,
} from "@upkeep/api/pull-requests";
import { Effect, Layer, Redacted, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { layerMemory } from "../settings/testing.ts";
import { ActionRefused } from "./actions.ts";
import { NotReadable } from "./detail.ts";
import { routes } from "./Http.ts";
import { NotKept, PullRequests } from "./PullRequests.ts";

const refused = "https://github.com/acme/thing/pull/9";
const missing = "https://github.com/acme/thing/pull/10";
const down = "https://github.com/acme/thing/pull/11";

const empty = {
  items: [],
  refreshedAt: null,
  refreshAt: null,
  collecting: false,
  opensOn: "all" as const,
  staleDays: 14,
  login: "someone",
  available: true,
  error: null,
};

const failFor = (url: string) =>
  url === refused
    ? Effect.fail(new ActionRefused({ message: "It isn't ready" }))
    : url === missing
      ? Effect.fail(new NotKept({ url }))
      : url === down
        ? Effect.fail(new GitHubUnavailable({ message: "GitHub is down" }))
        : Effect.succeed({ message: "Done", item: null });

const sheet = Layer.succeed(
  PullRequests,
  PullRequests.of({
    list: Effect.succeed(empty),
    open: Effect.succeed({ items: [] }),
    refresh: () => Effect.succeed(empty),
    detail: ({ url }) => Effect.fail(new NotReadable({ url })),
    hide: ({ url }) =>
      url === missing
        ? Effect.fail(new NotKept({ url }))
        : Effect.succeed(null),
    review: ({ url }) => failFor(url),
    merge: ({ url }) => failFor(url),
    comment: ({ url }) => failFor(url),
    markRead: ({ url }) => failFor(url),
    settings: Effect.succeed(defaultPullRequestSettings),
    setSettings: (input) => Effect.succeed(input),
    changes: Stream.make(PullRequestChange.cases.Collecting.make({})),
  }),
);

const services = Layer.merge(layerMemory, sheet);

/** The routes over a real Infra and the stand-in sheet, called as web requests, with Infra in scope so a test can issue a token. */
const serve = <A, E>(
  use: (
    fetch: (request: Request) => Effect.Effect<Response>,
  ) => Effect.Effect<A, E, Infra.Service>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;

      const context = yield* Layer.buildWithMemoMap(
        services,
        memoMap,
        yield* Effect.scope,
      );

      const app = HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(services),
        ),
        { memoMap, disableLogger: true },
      );

      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      return yield* use((incoming) =>
        Effect.promise(() => app.handler(incoming)),
      ).pipe(Effect.provide(context));
    }),
  );

const request = (
  method: string,
  path: string,
  token: string | undefined,
  body: string | undefined,
) => {
  const headers = new Headers();

  if (token !== undefined) headers.set("authorization", bearer(token));

  if (body === undefined)
    return new Request(`http://upkeep${path}`, { method, headers });

  headers.set("content-type", "application/json");

  return new Request(`http://upkeep${path}`, { method, headers, body });
};

const guarded: ReadonlyArray<
  readonly [method: string, path: string, body: string | undefined]
> = [
  ["GET", pullRequestsPath, undefined],
  ["GET", openPath, undefined],
  ["POST", refreshPath, undefined],
  ["GET", `${detailPath}?url=${refused}`, undefined],
  ["POST", hidePath, JSON.stringify({ url: refused, hide: "forever" })],
  [
    "POST",
    reviewPath,
    JSON.stringify({ url: refused, event: "approve", body: null }),
  ],
  ["POST", mergePath, JSON.stringify({ url: refused, method: "squash" })],
  ["POST", commentPath, JSON.stringify({ url: refused, body: "Hello" })],
  ["POST", markReadPath, JSON.stringify({ url: refused })],
  ["GET", settingsPath, undefined],
  ["PUT", settingsPath, JSON.stringify(defaultPullRequestSettings)],
  ["GET", changesPath, undefined],
];

test("every route takes a dashboard or CLI token and nothing else", async () => {
  const statuses = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;

        const dashboard = yield* infra.issueToken({
          name: "dash",
          scope: "dashboard",
        });

        const plugin = yield* infra.issueToken({
          name: "plug",
          scope: "plugin",
        });

        const none: Array<number> = [];
        const wrong: Array<number> = [];
        const through: Array<number> = [];

        for (const [method, path, body] of guarded) {
          none.push(
            (yield* fetch(request(method, path, undefined, body))).status,
          );

          wrong.push(
            (yield* fetch(
              request(method, path, Redacted.value(plugin.secret), body),
            )).status,
          );

          // Only the status of the feed is read, so its stream isn't left open
          const response = yield* fetch(
            request(method, path, Redacted.value(dashboard.secret), body),
          );

          through.push(response.status);

          yield* Effect.promise(
            () => response.body?.cancel() ?? Promise.resolve(),
          );
        }

        return { none, wrong, through };
      }),
    ),
  );

  expect(new Set(statuses.none)).toEqual(new Set([401]));
  expect(new Set(statuses.wrong)).toEqual(new Set([401]));

  // Each asked for what it refuses (the item that fails) and so isn't a 200 here
  expect(statuses.through).toEqual([
    200, 200, 200, 404, 200, 409, 409, 409, 409, 200, 200, 200,
  ]);
});

test("a body that doesn't read is a 400 that doesn't repeat it, and each failure has its own status", async () => {
  const outcome = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;

        const token = Redacted.value(
          (yield* infra.issueToken({ name: "cli", scope: "cli" })).secret,
        );

        const call = Effect.fn(function* (
          method: string,
          path: string,
          body: string | undefined,
        ) {
          const response = yield* fetch(request(method, path, token, body));

          return {
            status: response.status,
            body: yield* Effect.promise(() => response.json()),
          };
        });

        return {
          badEvent: yield* call(
            "POST",
            reviewPath,
            JSON.stringify({
              url: refused,
              event: "merge-it-all",
              body: "secret words",
            }),
          ),
          noUrl: yield* call("GET", detailPath, undefined),
          refused: yield* call(
            "POST",
            mergePath,
            JSON.stringify({ url: refused, method: "squash" }),
          ),
          missing: yield* call(
            "POST",
            commentPath,
            JSON.stringify({ url: missing, body: "Hi" }),
          ),
          down: yield* call(
            "POST",
            markReadPath,
            JSON.stringify({ url: down }),
          ),
          hidden: yield* call(
            "POST",
            hidePath,
            JSON.stringify({ url: missing, hide: "forever" }),
          ),
          unreadable: yield* call(
            "GET",
            `${detailPath}?url=${down}`,
            undefined,
          ),
          settings: yield* call(
            "PUT",
            settingsPath,
            JSON.stringify({ ...defaultPullRequestSettings, staleDays: 30 }),
          ),
        };
      }),
    ),
  );

  expect(outcome.badEvent).toEqual({
    status: 400,
    body: { error: "Invalid request" },
  });

  expect(outcome.noUrl.status).toBe(400);
  expect(outcome.refused).toEqual({
    status: 409,
    body: { error: "It isn't ready" },
  });
  expect(outcome.missing.status).toBe(404);
  expect(outcome.down).toEqual({
    status: 502,
    body: { error: "GitHub is down" },
  });
  expect(outcome.hidden.status).toBe(404);
  expect(outcome.unreadable.status).toBe(404);
  expect(outcome.settings.status).toBe(200);
  expect(outcome.settings.body).toMatchObject({ staleDays: 30 });
});

test("the change feed opens with a comment and carries each change as a change event", async () => {
  const text = await Effect.runPromise(
    serve((fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;

        const token = Redacted.value(
          (yield* infra.issueToken({ name: "dash", scope: "dashboard" }))
            .secret,
        );

        const response = yield* fetch(
          request("GET", changesPath, token, undefined),
        );

        return yield* Effect.promise(async () => {
          const reader = response.body?.getReader();
          const decoder = new TextDecoder();

          let read = "";

          while (reader !== undefined && !read.includes("event: change")) {
            const chunk = await reader.read();

            if (chunk.done) break;

            read += decoder.decode(chunk.value);
          }

          await reader?.cancel();

          return {
            type: response.headers.get("content-type"),
            read,
          };
        });
      }),
    ),
  );

  expect(text.type).toBe("text/event-stream");
  expect(text.read.startsWith(": open")).toBe(true);
  expect(text.read).toContain('event: change\ndata: {"_tag":"Collecting"}');
});
