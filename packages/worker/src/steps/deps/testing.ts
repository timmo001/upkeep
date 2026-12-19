/**
 * Stand-ins for the `deps` step's tests and Tear model, in place of the
 * worker services around it (W1's log, GitHub access and config), with the
 * rest real: Checkouts over bare git origins on `file://`, Held's and Checks'
 * real `layerSql` over `:memory:`, and W3's real `CheckRunner`. An npm
 * registry and GitHub's repository endpoint are answered in memory through
 * Effect's `HttpClient`, and `pnpm` is a script that writes a lockfile from
 * the manifest and the commit count, so a lockfile moves whenever a commit
 * lands and no network is needed.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real files, outside the service under test */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { layerSql as checksLayerSql } from "@upkeep/server/checks/Sql";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import { layerSqlWithoutHousekeeping as logLayer } from "@upkeep/server/log/Sql";
import { recording as logRecording } from "@upkeep/server/log/testing";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import {
  isBound,
  StepCall,
  StepFailed,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { AutomationId, CoordinatorId, MachineId, RunId } from "@upkeep/api/ids";
import { Effect, Layer, Predicate, Redacted, Schema } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { TestClock } from "effect/testing";
import { layer as runnerLayer } from "../../agents/run/Checks.ts";
import {
  Checkouts,
  layer as checkoutsLayer,
  type WouldPush,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import { layerAmbient } from "../../checkouts/GitAuth.ts";
import {
  outsidePush,
  repoSlug,
  seedOrigin,
  start,
} from "../../checkouts/testing.ts";
import * as Fixtures from "../../runtime/fixtures.ts";
import { githubFailure } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import type { Current } from "../../runtime/Steps.ts";
import { Host } from "./Host.ts";

export { start };

export const repo = repoSlug("acme/widgets");

/** The packages the project depends on, each pinned exactly. */
export const packages = ["alpha", "beta", "gamma"] as const;

/** A release whose patch is 99 fails the project's check. */
export const badPatch = 99;

export const checkCommand = `! grep -q '\\.${badPatch}"' package.json`;

export const input = (): StepInput<"deps"> => {
  const call = StepCall.cases.deps.make({ repo });

  if (!isBound(call) || !Predicate.isTagged(call, "deps"))
    throw new Error("The deps step's input didn't bind");

  return call;
};

export const context = (hold: boolean): StepContext => ({
  run: Schema.decodeUnknownSync(RunId)("run_1"),
  automation: Schema.decodeUnknownSync(AutomationId)("deps"),
  coordinator: Schema.decodeUnknownSync(CoordinatorId)("general"),
  machine: Schema.decodeUnknownSync(MachineId)("station"),
  bindings: { repo },
  hold,
});

export const current = (hold: boolean): Current =>
  Fixtures.makeCurrent(
    Fixtures.claimedRun({ id: "run_1", leaseUntil: 0, hold }),
    "deps",
  );

/** The npm registry's releases, oldest first, by package. */
export type Registry = Map<string, Array<string>>;

export const newRegistry = (): Registry =>
  new Map(packages.map((name) => [name, ["1.0.0"]]));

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

const sorted = (versions: ReadonlyArray<string>) =>
  versions.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));

export interface Counters {
  /** Requests GitHub saw that weren't reads of the repository. */
  requests: number;
}

/** GitHub's repository endpoint and npm's registry, in memory. */
export const newHttp = (registry: Registry, counters: Counters) =>
  HttpClient.make((request, url) => {
    if (url.hostname === "registry.npmjs.org") {
      const name = decodeURIComponent(url.pathname.slice(1));
      const versions = registry.get(name);

      if (versions === undefined)
        return json(request, 404, { error: "Not found" });

      const latest = sorted(versions).at(-1);

      return json(request, 200, {
        versions: Object.fromEntries(versions.map((each) => [each, {}])),
        time: Object.fromEntries(
          versions.map((each) => [each, "2026-01-01T00:00:00.000Z"]),
        ),
        "dist-tags": latest === undefined ? {} : { latest },
      });
    }

    if (url.pathname === `/repos/${repo}`)
      return json(request, 200, {
        archived: false,
        fork: false,
        default_branch: "main",
      });

    if (url.pathname === `/repos/${repo}/dependabot/alerts`)
      return json(request, 200, []);

    counters.requests += 1;

    return json(request, 404, { message: "Not Found" });
  });

/** The project's `package.json`, each package pinned exactly. */
export const manifest = (versions: Readonly<Record<string, string>>) =>
  `${JSON.stringify(
    {
      name: "widgets",
      private: true,
      dependencies: Object.fromEntries(
        packages.map((name) => [name, versions[name] ?? "1.0.0"]),
      ),
    },
    null,
    2,
  )}\n`;

/** Renovate is off, so Upkeep owns every group, and lock file maintenance is on. */
export const renovateConfig = `${JSON.stringify({
  enabled: false,
  lockFileMaintenance: { enabled: true },
})}\n`;

/** The origin: a project pinned at 1.0.0 with a lockfile and Renovate's config. */
export const seed = (root: string) => {
  seedOrigin(root, repo);

  const add = (file: string, content: string) =>
    outsidePush(root, repo, "main", file, content, `Add ${file}`);

  add("package.json", manifest({}));
  add("renovate.json", renovateConfig);
  add("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# seed\n");
};

/** A `pnpm` on the PATH that writes a lockfile from the manifest and the commit count, and does nothing when frozen. */
const stub = `#!/bin/sh
case " $* " in *" --frozen-lockfile "*) exit 0;; esac
printf "lockfileVersion: '9.0'\\n# %s %s\\n" "$(sha1sum < package.json | cut -c1-12)" "$(git rev-list --count HEAD)" > pnpm-lock.yaml
`;

const bin = `${tmpdir()}/upkeep-deps-bin`;

mkdirSync(bin, { recursive: true });

writeFileSync(`${bin}/pnpm`, stub);

chmodSync(`${bin}/pnpm`, 0o755);

process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

export interface Recording {
  /** The step's run log, `<level> <text>`. */
  readonly lines: Array<string>;
}

const failureOf = (step: string, error: Parameters<typeof githubFailure>[1]) =>
  githubFailure(step, error);

/** The settings the step reads: apply here, and check with the project's check. */
const settings = {
  deps: {
    apply: [repo],
    checks: { [repo]: [checkCommand] },
  },
};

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

/** The `Host` over a GitHub client on `http`, with the run log kept in `recording`. */
export const hostLayer = (http: HttpClient.HttpClient, recording: Recording) =>
  Layer.effect(
    Host,
    Effect.gen(function* () {
      const client: GitHub["Service"] = yield* clientOf(http);

      const line = (level: string) => (text: string) =>
        Effect.sync(() => {
          recording.lines.push(`${level} ${text}`);
        });

      return Host.of({
        log: { info: line("info"), warn: line("warn"), error: line("error") },
        github: () => Effect.succeed(client),
        user: Effect.succeed(client),
        failure: failureOf,
        section: (key, schema) =>
          Schema.decodeUnknownEffect(schema)(
            key === "deps" ? settings.deps : {},
          ).pipe(
            Effect.mapError(
              (error) =>
                new StepFailed({
                  step: "deps",
                  message: error.message,
                  transient: false,
                }),
            ),
          ),
        tracked: Effect.succeed([repo]),
        parks: Effect.succeed([]),
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));

export interface Pushes {
  /** Pushes that landed on the origin. */
  landed: number;
  /** Pushes asked for, held ones included. */
  asked: number;
  /** Someone else pushes to the origin just before the next real push. */
  race: boolean;
  /** Where the origins are, for the racing push. */
  root: string;
}

/** Checkouts that counts its pushes and, when told, lets someone else push first. */
const counting = (pushes: Pushes) =>
  Layer.effect(
    Checkouts,
    Effect.gen(function* () {
      const base = yield* Checkouts;

      return Checkouts.of({
        ...base,
        push: (worktree: Worktree, pushInput) =>
          Effect.gen(function* () {
            pushes.asked += 1;

            if (pushes.race && !pushInput.hold) {
              pushes.race = false;

              yield* Effect.sync(() =>
                outsidePush(
                  pushes.root,
                  repo,
                  "main",
                  "raced.txt",
                  `${pushes.asked}\n`,
                  "raced",
                ),
              );
            }

            const result = yield* base.push(worktree, pushInput);

            if (!Predicate.isTagged(result, "WouldPush")) pushes.landed += 1;

            return result satisfies WouldPush | typeof result;
          }),
      });
    }),
  );

/** The step's requirements over the stand-ins and the real services, on a clock set before they build. */
export const stepLayer = (
  root: string,
  http: HttpClient.HttpClient,
  recording: Recording,
  pushes: Pushes,
) => {
  const checks = checksLayerSql.pipe(
    Layer.provide(logRecording([])),
    Layer.provideMerge(logLayer),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest()),
  );

  const checkouts = checkoutsLayer({
    mirrors: `${root}/mirrors`,
    worktrees: `${root}/worktrees`,
    remote: `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  }).pipe(Layer.provide(layerAmbient), Layer.provide(BunServices.layer));

  const runner = runnerLayer.pipe(
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(checks),
    Layer.provideMerge(BunServices.layer),
  );

  return Layer.mergeAll(
    hostLayer(http, recording),
    heldLayer(),
    runner,
    Layer.succeed(HttpClient.HttpClient, http),
    BunServices.layer,
  ).pipe(
    Layer.provideMerge(counting(pushes).pipe(Layer.provideMerge(checkouts))),
    Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
    Layer.provideMerge(TestClock.layer()),
  );
};
