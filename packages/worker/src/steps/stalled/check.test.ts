/**
 * The `stalled-updates` step's `check` over a stand-in GitHub that, as the
 * App's tokens do, answers the workflow runs only to a `ci` token: that it
 * reads them with one, so a failed update is found, and that a refused token
 * fails the step for a heal to see instead of leaving each pull request with a
 * warning that it couldn't be read.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { StepCall, isBound } from "@upkeep/api/steps";
import { Effect, Exit, Layer, Predicate, Redacted, Schema } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { expect, test } from "bun:test";
import { githubFailure } from "../../runtime/GitHub.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { current, context, repo } from "../deps/testing.ts";
import { Host } from "../deps/Host.ts";
import { check } from "./index.ts";

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: Schema.Json,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );

const input = () => {
  const call = StepCall.cases["stalled-updates"].make({ repo });

  if (!isBound(call) || !Predicate.isTagged(call, "stalled-updates"))
    throw new Error("The stalled-updates step's input didn't bind");

  return call;
};

const pull = {
  number: 7,
  title: "Update dependency effect to v4.2.0",
  html_url: `https://github.com/${repo}/pull/7`,
  draft: false,
  mergeable: true,
  user: { login: "renovate[bot]" },
  head: { ref: "deps/effect", sha: "abc", repo: { full_name: repo } },
  base: {
    ref: "main",
    repo: {
      full_name: repo,
      default_branch: "main",
      archived: false,
      fork: false,
    },
  },
};

/** What GitHub answers a token: the workflow runs only when it carries Actions, as the server mints `ci` ones. With `renovate`, the default branch has that `renovate.json`. */
const stand = (actions: boolean, renovate?: Schema.Json) =>
  HttpClient.make((request, url) => {
    if (url.pathname === `/repos/${repo}/git/trees/main`)
      return json(request, 200, {
        tree:
          renovate === undefined
            ? []
            : [{ path: "renovate.json", type: "blob" }],
      });

    if (
      renovate !== undefined &&
      url.pathname === `/repos/${repo}/contents/renovate.json`
    )
      return json(request, 200, renovate);

    if (url.pathname === "/search/issues")
      return json(request, 200, {
        items: url.searchParams.get("q")?.includes("renovate")
          ? [
              {
                number: 7,
                title: pull.title,
                state: "open",
                html_url: pull.html_url,
                comments: 0,
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
                closed_at: null,
                user: { login: "renovate[bot]" },
                labels: [],
                repository_url: `https://api.github.com/repos/${repo}`,
                pull_request: {},
              },
            ]
          : [],
      });

    if (url.pathname === `/repos/${repo}`)
      return json(request, 200, {
        default_branch: "main",
        archived: false,
        fork: false,
      });

    if (url.pathname === `/repos/${repo}/pulls/7`)
      return json(request, 200, pull);

    if (url.pathname === `/repos/${repo}/actions/runs`)
      return actions
        ? json(request, 200, {
            workflow_runs: [
              {
                id: 1,
                head_branch: "deps/effect",
                head_sha: "abc",
                status: "completed",
                conclusion: "failure",
                html_url: `https://github.com/${repo}/actions/runs/1`,
                name: "CI",
                event: "pull_request",
              },
            ],
          })
        : json(request, 403, {
            message: "Resource not accessible by integration",
          });

    return json(request, 404, { message: "Not Found" });
  });

const clientOf = (http: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    return yield* GitHub;
  }).pipe(
    Effect.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

const run = async (ciToken: boolean, renovate?: Schema.Json) => {
  const lines: Array<string> = [];
  const uses: Array<string> = [];

  const line = (level: string) => (text: string) =>
    Effect.sync(() => {
      lines.push(`${level} ${text}`);
    });

  const host = Layer.effect(
    Host,
    Effect.gen(function* () {
      const withoutActions = yield* clientOf(stand(false, renovate));
      const withActions = yield* clientOf(stand(ciToken, renovate));

      return Host.of({
        log: { info: line("info"), warn: line("warn"), error: line("error") },
        github: ({ use }) => {
          uses.push(use);

          return Effect.succeed(use === "ci" ? withActions : withoutActions);
        },
        user: Effect.succeed(withoutActions),
        appInstalled: () => Effect.succeed(false),
        failure: githubFailure,
        section: () => Effect.die("not used by check"),
        tracked: Effect.succeed([repo]),
        parks: Effect.succeed([]),
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));

  const exit = await Effect.runPromiseExit(
    check(input(), context(false)).pipe(
      Effect.provide(host),
      Effect.provideService(CurrentRun, current(false)),
    ),
  );

  return { exit, lines, uses };
};

test("the workflow runs are read with a ci token, and the pull request with a read one", async () => {
  const { exit, uses } = await run(true);

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(uses).toEqual(expect.arrayContaining(["read", "ci"]));

  if (Exit.isSuccess(exit))
    expect(exit.value.map((found) => found.key)).toEqual([`stalled:${repo}:7`]);
});

test("a repository where Renovate runs is left, with one line in the run log", async () => {
  const { exit, lines } = await run(true, {});

  expect(Exit.isSuccess(exit) && exit.value).toEqual([]);
  expect(lines.filter((each) => each.includes(": left, "))).toEqual([
    `info ${repo}: left, Renovate updates it`,
  ]);
});

test("a token GitHub refuses fails the step, not warns for each pull request", async () => {
  const { exit, lines } = await run(false);

  expect(Exit.isFailure(exit)).toBe(true);
  expect(JSON.stringify(exit)).toContain("Resource not accessible");
  expect(lines.filter((each) => each.includes("couldn't be read"))).toEqual([]);
});
