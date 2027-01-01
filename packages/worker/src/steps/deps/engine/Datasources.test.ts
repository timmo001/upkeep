/**
 * Which GitHub releases' notes an update takes in, that one run's lookups are
 * shared, what a registry's recorded response gives, and how a GitHub failure
 * reads. Registries are answered through Effect's `HttpClient` from recorded
 * bodies.
 */
import { layerHttpClient } from "@timmo001/effect-gh";
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { tagLinks } from "../apply.ts";
import { Datasources, notesBetween } from "./Datasources.ts";
import { updatesFor } from "./Planner.ts";
import type { Dependency, Release } from "./Policy.ts";
import { toPolicy } from "./Renovate.ts";

const clients = (http: HttpClient.HttpClient) =>
  Datasources.layer.pipe(
    Layer.provide(
      layerHttpClient({ token: Redacted.make("unused") }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            BunServices.layer,
          ),
        ),
      ),
    ),
  );

test("one run shares what it looked up", async () => {
  let fetched = 0;

  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      fetched += 1;

      return HttpClientResponse.fromWeb(request, new Response("1.0.0\n1.1.0"));
    }),
  );

  const dependency: Dependency = {
    manager: "regex",
    file: "versions.txt",
    depName: "thing",
    packageName: "thing",
    datasource: "custom.things",
    depType: "dependencies",
    currentValue: "1.0.0",
  };

  const custom = {
    things: {
      registryUrlTemplate: "https://example.test/{{packageName}}",
      format: "plain",
      transformTemplates: [],
    },
  };

  const run = Datasources.use((datasources) =>
    Effect.all([
      datasources.lookup(dependency, custom),
      datasources.lookup(dependency, custom),
    ]),
  ).pipe(Effect.provide(clients(http)));

  const [first, second] = await Effect.runPromise(run);

  expect(first?.releases.map((release) => release.version)).toEqual([
    "1.0.0",
    "1.1.0",
  ]);
  expect(second).toEqual(first);
  expect(fetched).toBe(1);
});

test("a submodule that follows release tags moves only to a release of a later day than its commit", async () => {
  const pinned = "a".repeat(40);

  const http = HttpClient.make((request) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify(
            request.url.includes("/commits/")
              ? {
                  sha: pinned,
                  commit: { committer: { date: "2026-10-12T09:00:00Z" } },
                }
              : [
                  "20261230.0",
                  "20261230.1",
                  "20261012.0",
                  "20261001.0",
                  "nightly",
                ].map((name) => ({ name, commit: { sha: `sha-${name}` } })),
          ),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    ),
  );

  const dependency: Dependency = {
    manager: "git-submodules",
    file: ".gitmodules",
    depName: "vendor/frontend",
    packageName: "https://github.com/acme/frontend.git",
    datasource: "github-tags",
    depType: "submodule",
    currentValue: "HEAD",
    currentDigest: pinned,
  };

  const found = await Effect.runPromise(
    Datasources.use((datasources) => datasources.lookup(dependency)).pipe(
      Effect.provide(clients(http)),
    ),
  );

  const policy = toPolicy(
    {
      "git-submodules": { enabled: true },
      packageRules: [
        {
          matchManagers: ["git-submodules"],
          versioning: "regex:^(?<patch>\\d{8})\\.(?<build>\\d+)$",
        },
      ],
    },
    "renovate.json",
    [],
  );

  const updates = updatesFor(policy, dependency, found, 0).updates;

  expect(
    updates.map((update) => [update.from, update.to, update.digest]),
  ).toEqual([["20261012.0", "20261230.1", "sha-20261230.1"]]);
  // The link starts from the pinned commit, as `20261012.0` may be no tag
  expect(updates.map((update) => tagLinks(update).compare)).toEqual([
    `https://github.com/acme/frontend/compare/${pinned}...20261230.1`,
  ]);
});

test("an npm package's recorded response gives its releases, latest and source", async () => {
  const http = HttpClient.make((request) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            versions: { "1.0.0": {}, "1.1.0": {} },
            time: { "1.0.0": "2026-01-01T00:00:00Z" },
            "dist-tags": { latest: "1.1.0" },
            repository: { url: "git+https://github.com/acme/widget.git" },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    ),
  );

  const found = await Effect.runPromise(
    Datasources.use((datasources) =>
      datasources.lookup({
        manager: "npm",
        file: "package.json",
        depName: "widget",
        packageName: "widget",
        datasource: "npm",
        depType: "dependencies",
        currentValue: "^1.0.0",
      }),
    ).pipe(Effect.provide(clients(http))),
  );

  expect(found.releases.map((release) => release.version)).toEqual([
    "1.0.0",
    "1.1.0",
  ]);
  expect(found.latest).toBe("1.1.0");
  expect(found.sourceUrl).toBe("https://github.com/acme/widget");
});

test("a package manager's integrity reaches its update", async () => {
  const http = HttpClient.make((request) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            versions: {
              "1.0.0": {},
              "1.1.0": { dist: { integrity: "sha512-yv4=" } },
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    ),
  );

  const pnpm: Dependency = {
    manager: "npm",
    file: "package.json",
    depName: "pnpm",
    packageName: "pnpm",
    datasource: "npm",
    depType: "packageManager",
    currentValue: "1.0.0",
  };

  const found = await Effect.runPromise(
    Datasources.use((datasources) => datasources.lookup(pnpm)).pipe(
      Effect.provide(clients(http)),
    ),
  );

  expect(
    updatesFor(toPolicy({}, "renovate.json", []), pnpm, found, 0).updates,
  ).toMatchObject([{ to: "1.1.0", integrity: "sha512-yv4=" }]);
});

test("a rate limited GitHub lookup says it may be retried", async () => {
  const http = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "2000000000",
          },
        }),
      ),
    ),
  );

  const error = await Effect.runPromise(
    Datasources.use((datasources) =>
      datasources.lookup({
        manager: "github-actions",
        file: ".github/workflows/ci.yml",
        depName: "acme/widget",
        packageName: "acme/widget",
        datasource: "github-releases",
        depType: "action",
        currentValue: "v1",
      }),
    ).pipe(Effect.flip, Effect.provide(clients(http))),
  );

  expect(error.message).toContain("GitHub");
  expect(error.transient).toBe(true);
});

const release = (version: string, notes: string): Release => ({
  version,
  notes,
  url: `https://github.com/owner/name/releases/tag/${version}`,
});

test("the notes of each release after the version in use, up to the new one", () => {
  const releases = [
    release("v1.6.0", "Too new"),
    release("v1.5.0", "- Add a colour option"),
    release("v1.4.1", ""),
    release("v1.4.0", "- Removed `foo`"),
    release("v1.3.0", "Already in use"),
  ];

  expect(
    notesBetween("owner/name", releases, "name", "1.3.0", "1.5.0"),
  ).toEqual({
    text: "- Add a colour option\n\n- Removed `foo`",
    url: "https://github.com/owner/name/releases/tag/v1.5.0",
    compare: "https://github.com/owner/name/compare/v1.3.0...v1.5.0",
  });
});

test("a monorepo's releases are matched by the package's name", () => {
  const releases = [
    release("@scope/other@2.1.0", "Breaking: not this one"),
    release("@scope/pkg@2.1.0", "- Fixes"),
  ];

  expect(
    notesBetween("owner/name", releases, "@scope/pkg", "^2.0.0", "2.1.0")?.text,
  ).toBe("- Fixes");
});

test("no release for the new version means the notes couldn't be read", () => {
  expect(
    notesBetween(
      "owner/name",
      [release("v1.4.0", "")],
      "name",
      "1.3.0",
      "1.5.0",
    ),
  ).toBeUndefined();
  expect(
    notesBetween(
      "owner/name",
      [release("v1.5.0", "")],
      "name",
      "1.3.0",
      "1.5.0",
    )?.text,
  ).toBe("");
});
