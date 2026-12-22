/**
 * Stand-ins for the `releases` step's `released` mode in its Tear model: a
 * GitHub API held in memory (REST and a batched GraphQL query, served to the
 * real `@timmo001/effect-gh` client as an `HttpClient`), over the real
 * runtime services on the server's real layers over `:memory:` (Runs, Log,
 * Held, Coordinators, Automations and Infra), the worker's real step state,
 * run log and tracked repositories, on a test clock.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { RepoSlug } from "@upkeep/api/ids";
import {
  isBound,
  StepCall,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { AutomationId, CoordinatorId, MachineId, RunId } from "@upkeep/api/ids";
import {
  definitionOf,
  Fixture,
  layer as runsLayer,
  type Options,
} from "@upkeep/server/runs/testing";
import { Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { claimedRun } from "../../runtime/fixtures.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import type { Current } from "../../runtime/Steps.ts";
import { layer as trackedLayer } from "../../runtime/Tracked.ts";

export const automation = "releases-watch";

/** The repositories the model follows, each with its own releases. */
export const repoNames = ["acme/widgets", "acme/gadgets"] as const;

export const decodeRepo = Schema.decodeUnknownSync(RepoSlug);

export interface Rel {
  readonly tag: string;
  readonly prerelease: boolean;
  /** Epoch milliseconds. */
  readonly publishedAt: number;
}

export interface FakeRepo {
  fork: boolean;
  archived: boolean;
  /** Newest first. */
  releases: Array<Rel>;
}

export interface Fake {
  readonly repos: Map<string, FakeRepo>;
  readonly counters: {
    requests: number;
    graphql: number;
    /** Requests still allowed before GitHub rate limits, or none to never. */
    budget: number | null;
    /** Whether GraphQL answers an error, so the step reads over REST. */
    graphqlDown: boolean;
  };
  readonly client: HttpClient.HttpClient;
}

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: Schema.Json,
  headers?: Record<string, string>,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    ),
  );

const decoder = new TextDecoder();

const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? decoder.decode(request.body.body)
    : "{}";

const GraphqlBody = Schema.Struct({ query: Schema.String });

const iso = (ms: number) => new Date(ms).toISOString();

export const newFake = (): Fake => {
  const repos = new Map<string, FakeRepo>(
    repoNames.map((name) => [
      name,
      { fork: false, archived: false, releases: [] },
    ]),
  );

  const counters: Fake["counters"] = {
    requests: 0,
    graphql: 0,
    budget: null,
    graphqlDown: false,
  };

  const client = HttpClient.make((request, url) => {
    counters.requests += 1;

    if (counters.budget !== null) {
      if (counters.budget <= 0)
        return json(
          request,
          403,
          { message: "API rate limit exceeded" },
          { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "2000000000" },
        );

      counters.budget -= 1;
    }

    const path = decodeURIComponent(url.pathname);

    if (path === "/graphql") {
      counters.graphql += 1;

      if (counters.graphqlDown)
        return json(request, 502, { message: "Bad Gateway" });

      const { query } = Schema.decodeUnknownSync(
        Schema.fromJsonString(GraphqlBody),
      )(textOf(request));

      const data: Record<string, Schema.Json> = {};

      for (const match of query.matchAll(
        /(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g,
      )) {
        const [, alias = "", owner = "", name = ""] = match;
        const repo = repos.get(`${owner}/${name}`);

        data[alias] =
          repo === undefined
            ? null
            : {
                isFork: repo.fork,
                isArchived: repo.archived,
                latestRelease: (() => {
                  const latest = repo.releases.find((each) => !each.prerelease);

                  return latest === undefined
                    ? null
                    : {
                        tagName: latest.tag,
                        isDraft: false,
                        isPrerelease: false,
                        publishedAt: iso(latest.publishedAt),
                      };
                })(),
                releases: {
                  nodes: repo.releases.slice(0, 10).map((each) => ({
                    tagName: each.tag,
                    isDraft: false,
                    isPrerelease: each.prerelease,
                    publishedAt: iso(each.publishedAt),
                  })),
                },
              };
      }

      return json(request, 200, { data });
    }

    const match = /^\/repos\/([^/]+\/[^/]+)(?:\/(.+))?$/.exec(path);
    const repo = match?.[1] === undefined ? undefined : repos.get(match[1]);

    if (repo === undefined) return json(request, 404, { message: "Not Found" });

    const rest = match?.[2];

    if (rest === undefined)
      return json(request, 200, { fork: repo.fork, archived: repo.archived });

    if (rest === "releases")
      return json(
        request,
        200,
        repo.releases.slice(0, 10).map((each) => ({
          tag_name: each.tag,
          draft: false,
          prerelease: each.prerelease,
          published_at: iso(each.publishedAt),
        })),
      );

    return json(request, 404, { message: "Not Found" });
  });

  return { repos, counters, client };
};

const clientOf = (fake: Fake) =>
  Effect.gen(function* () {
    return yield* GitHub;
  }).pipe(
    Effect.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

const access = (fake: Fake) =>
  Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const client = yield* clientOf(fake);

      return GitHubAccess.of({
        client: () => Effect.succeed(client),
        asUser: () => Effect.succeed(client),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  );

/** The automation and the repositories the step reads, set up before any test body runs. */
const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const infra = yield* Infra;

    yield* fixture.put(definitionOf({ id: automation }));

    const settings = yield* infra.settings();

    yield* infra.setSettings(
      Object.assign({}, settings, {
        repos: repoNames.map((name) => decodeRepo(name)),
      }),
    );
  }),
);

/** The step's real services over the stand-in GitHub, on a test clock set before they build. */
export const layer = (fake: Fake, options: Options = {}) =>
  Layer.mergeAll(access(fake), stepStateLayer, trackedLayer, setup).pipe(
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(runsLayer(options)),
    Layer.provideMerge(BunServices.layer),
  );

export const run = (): Current => {
  const claimed = claimedRun({
    id: "run_1",
    automation,
    steps: [StepCall.cases.releases.make({ mode: "released" })],
    leaseUntil: 0,
  });

  return {
    run: claimed,
    step: "releases",
    index: 0,
    automation: claimed.automation,
    coordinator: claimed.coordinator,
    machine: Schema.decodeUnknownSync(MachineId)("worker-a"),
    fired: claimed.fired,
    bindings: claimed.bindings,
    hold: claimed.hold,
    previous: [],
  };
};

export const input = (): StepInput<"releases"> => {
  const call = StepCall.cases.releases.make({ mode: "released" });

  if (!isBound(call) || !Predicate.isTagged(call, "releases"))
    throw new Error("The releases step's input didn't bind");

  return call;
};

export const context = (hold: boolean): StepContext => ({
  run: Schema.decodeUnknownSync(RunId)("run_1"),
  automation: Schema.decodeUnknownSync(AutomationId)(automation),
  coordinator: Schema.decodeUnknownSync(CoordinatorId)("upkeep"),
  machine: Schema.decodeUnknownSync(MachineId)("worker-a"),
  bindings: {},
  hold,
});
