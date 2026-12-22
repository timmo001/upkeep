/**
 * The `review` step's `check` against a recording GitHub: a pull request is
 * read for its base and head SHAs (so a deleted base branch can't 404), the
 * compare range is URL-encoded and asks for one item, a `{ from, to }` whose
 * `to` isn't a full SHA is resolved to one for the checkout, and a failure is
 * transient only as `githubFailure` says.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { RepoSlug } from "@upkeep/api/ids";
import {
  isBound,
  StepCall,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import {
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { GitHubAccess, TokenUnavailable } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { check } from "./index.ts";

const repo = Schema.decodeUnknownSync(RepoSlug)("acme/widgets");

const base = "a".repeat(40);
const head = "b".repeat(40);
const resolved = "c".repeat(40);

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

interface Answers {
  readonly pull?: { readonly base: string; readonly head: string };
  /** The repository the pull request's branch is on, the reviewed one by default. */
  readonly from?: string | null;
  readonly commits?: number;
  readonly status?: number;
  readonly tokenFails?: boolean;
}

const run = async (call: StepInput<"review">, answers: Answers = {}) => {
  const urls: Array<string> = [];

  const client = HttpClient.make((request, url) => {
    if (answers.tokenFails === true)
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new TokenUnavailable({ cause: new Error("no login") }),
          }),
        }),
      );

    urls.push(`${url.pathname}${url.search}`);

    if (answers.status !== undefined)
      return json(request, answers.status, { message: "nope" });

    const path = url.pathname;

    if (/\/pulls\/\d+$/.test(path)) {
      const from = answers.from === undefined ? repo : answers.from;

      return json(request, 200, {
        base: { sha: answers.pull?.base ?? base, repo: { full_name: repo } },
        head: {
          sha: answers.pull?.head ?? head,
          repo: from === null ? null : { full_name: from },
        },
      });
    }

    if (/\/commits\/[^/]+$/.test(path))
      return json(request, 200, { sha: resolved });

    if (path === `/repos/${repo}`)
      return json(request, 200, { default_branch: "main" });

    if (path.includes("/compare/"))
      return json(request, 200, {
        total_commits: answers.commits ?? 2,
        merge_base_commit: { sha: base },
      });

    return json(request, 404, { message: "Not Found" });
  });

  const github = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* GitHub;
    }).pipe(
      Effect.provide(
        layerHttpClient({ token: Redacted.make("token") }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provide(BunServices.layer),
        ),
      ),
    ),
  );

  const access = Layer.succeed(
    GitHubAccess,
    GitHubAccess.of({
      client: () => Effect.succeed(github),
      asUser: () => Effect.succeed(github),
      token: () => Effect.succeed(Option.none()),
    }),
  );

  const current = makeCurrent(
    claimedRun({ id: "run_1", leaseUntil: 0 }),
    "agent",
  );

  const context: StepContext = {
    run: current.run.id,
    automation: current.automation,
    coordinator: current.coordinator,
    machine: current.machine,
    bindings: {},
    hold: false,
  };

  const result = await Effect.runPromise(
    check(call, context).pipe(
      Effect.provide(Layer.merge(access, runLogLayer)),
      Effect.provideService(CurrentRun, current),
      Effect.result,
    ),
  );

  return {
    findings: Option.getOrElse(
      Result.getSuccess(result),
      (): ReadonlyArray<Finding> => [],
    ),
    failure: Option.getOrUndefined(Result.getFailure(result)),
    urls,
  };
};

const input = (
  target:
    | { readonly pr: number }
    | { readonly branch: string }
    | { readonly from: string; readonly to: string },
): StepInput<"review"> => {
  const call = StepCall.cases.review.make({ repo, target });

  if (!isBound(call) || !Predicate.isTagged(call, "review"))
    throw new Error("The review call didn't bind");

  return call;
};

test("a pull request is compared by its base and head SHAs, not its base branch name", async () => {
  const { findings, urls } = await run(input({ pr: 7 }));

  expect(urls).toEqual([
    "/repos/acme/widgets/pulls/7",
    `/repos/acme/widgets/compare/${base}...${head}?per_page=1`,
  ]);
  expect(findings).toHaveLength(1);
  expect(findings[0]?.data).toMatchObject({ ref: "refs/pull/7/head" });
});

test("a branch with a slash and a tag with odd characters are encoded in the compare range", async () => {
  const { urls } = await run(input({ from: "release/1.0#rc", to: "feat/x y" }));

  expect(urls[0]).toBe("/repos/acme/widgets/commits/feat%2Fx%20y");
  expect(urls[1]).toBe(
    "/repos/acme/widgets/compare/release%2F1.0%23rc...feat%2Fx%20y?per_page=1",
  );
});

test("a `to` that isn't a full SHA is resolved to one for the checkout, and a full one is left alone", async () => {
  const named = await run(input({ from: "main", to: "v1.2.0" }));

  expect(named.findings[0]?.data).toMatchObject({ ref: resolved });

  const full = await run(input({ from: "main", to: head }));

  expect(full.findings[0]?.data).toMatchObject({ ref: head });
  expect(full.urls.some((url) => url.includes("/commits/"))).toBe(false);
});

test("only the repository's own branch is checked out as its own code", async () => {
  const foreign = async (answers: Answers, call = input({ pr: 7 })) =>
    (await run(call, answers)).findings[0]?.data;

  expect(await foreign({})).toMatchObject({ foreign: false });
  expect(await foreign({ from: "someone/widgets" })).toMatchObject({
    foreign: true,
  });
  expect(await foreign({ from: null })).toMatchObject({ foreign: true });
  expect(await foreign({}, input({ branch: "feature" }))).toMatchObject({
    foreign: false,
  });
  expect(await foreign({}, input({ from: "main", to: head }))).toMatchObject({
    foreign: true,
  });
});

test("an empty range finds nothing", async () => {
  const { findings } = await run(input({ pr: 7 }), { commits: 0 });

  expect(findings).toEqual([]);
});

test("a 404 fails the step for good, a 503 is transient, and a token that can't be read isn't", async () => {
  const missing = await run(input({ pr: 7 }), { status: 404 });

  expect(missing.failure).toBeInstanceOf(StepFailed);
  expect(missing.failure?.transient).toBe(false);

  const down = await run(input({ pr: 7 }), { status: 503 });

  expect(down.failure?.transient).toBe(true);

  const token = await run(input({ pr: 7 }), { tokenFails: true });

  expect(token.failure).toBeInstanceOf(StepFailed);
  expect(token.failure?.transient).toBe(false);
});
