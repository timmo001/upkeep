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
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as Held } from "@upkeep/api/held/Service";
import { layerSql as checksLayerSql } from "@upkeep/server/checks/Sql";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import { layerSqlWithoutHousekeeping as logLayer } from "@upkeep/server/log/Sql";
import { recording as logRecording } from "@upkeep/server/log/testing";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import type { Park } from "@upkeep/api/runs/Schema";
import {
  isBound,
  StepCall,
  StepFailed,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RunId,
  type RepoSlug,
} from "@upkeep/api/ids";
import {
  Effect,
  Layer,
  ManagedRuntime,
  Predicate,
  Random,
  Redacted,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { TestClock } from "effect/testing";
import { layer as runnerLayer, CheckRunner } from "../../agents/run/Checks.ts";
import {
  Checkouts,
  layer as checkoutsLayer,
  type WouldPush,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import { layerAmbient } from "../../checkouts/GitAuth.ts";
import {
  originOf,
  outsidePush,
  repoSlug,
  seedOrigin,
  sh,
  start,
  tempRoot,
} from "../../checkouts/testing.ts";
import * as Fixtures from "../../runtime/fixtures.ts";
import { githubFailure } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun, type Current } from "../../runtime/Steps.ts";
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

export const released = repoSlug("acme/released");

export const gadgets = repoSlug("acme/gadgets");

export const groundwork = repoSlug("acme/groundwork");

export const bumpInput = (name: string, version: string): StepInput<"bump"> => {
  const call = StepCall.cases.bump.make({
    repo: released,
    package: name,
    version,
  });

  if (!isBound(call) || !Predicate.isTagged(call, "bump"))
    throw new Error("The bump step's input didn't bind");

  return call;
};

export const syncInput = (): StepInput<"sync"> => {
  const call = StepCall.cases.sync.make({ repo: groundwork });

  if (!isBound(call) || !Predicate.isTagged(call, "sync"))
    throw new Error("The sync step's input didn't bind");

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
  /** Pull requests GitHub refuses to comment on. */
  refused: Set<number>;
  /** Every write asked of a pull request, as `METHOD /path`. */
  writes: Array<string>;
}

/** GitHub's repository endpoint and npm's registry, in memory. */
export const newHttp = (
  registry: Registry,
  counters: Counters,
  github: Readonly<Record<string, Schema.Json>> = {},
) =>
  HttpClient.make((request, url) => {
    const answer = github[url.pathname];

    if (answer !== undefined) return json(request, 200, answer);

    if (url.hostname === "pypi.org") {
      const versions = registry.get(url.pathname.split("/")[2] ?? "");

      if (versions === undefined)
        return json(request, 404, { error: "Not found" });

      return json(request, 200, {
        info: { version: sorted(versions).at(-1) ?? null },
        releases: Object.fromEntries(
          versions.map((each) => [
            each,
            [{ upload_time_iso_8601: "2026-01-01T00:00:00.000Z" }],
          ]),
        ),
      });
    }

    if (url.hostname === "registry.npmjs.org") {
      if (url.pathname.includes("/-/"))
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("", { status: 200 }),
          ),
        );

      const name = decodeURIComponent(url.pathname.slice(1));
      const versions = registry.get(name);

      if (versions === undefined)
        return json(request, 404, { error: "Not found" });

      const latest = sorted(versions).at(-1);

      return json(request, 200, {
        versions: Object.fromEntries(
          versions.map((each) => [
            each,
            {
              dist: {
                tarball: `https://registry.npmjs.org/${name}/-/${name}-${each}.tgz`,
              },
            },
          ]),
        ),
        time: Object.fromEntries(
          versions.map((each) => [each, "2026-01-01T00:00:00.000Z"]),
        ),
        "dist-tags": latest === undefined ? {} : { latest },
      });
    }

    if (
      url.pathname.startsWith("/repos/") &&
      url.pathname.split("/").length === 4
    )
      return json(request, 200, {
        archived: false,
        fork: false,
        default_branch: "main",
      });

    if (url.pathname === `/repos/${repo}/dependabot/alerts`)
      return json(request, 200, []);

    const pull =
      /^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/(\d+)(?:\/comments)?$/.exec(
        url.pathname,
      );

    if (pull !== null && request.method !== "GET") {
      counters.writes.push(`${request.method} ${url.pathname}`);

      if (counters.refused.has(Number(pull[1])))
        return json(request, 404, { message: "Not Found" });

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, { status: 204 }),
        ),
      );
    }

    counters.requests += 1;

    return json(request, 404, { message: "Not Found" });
  });

/** The project's `package.json`, each package pinned exactly. */
export const manifest = (
  versions: Readonly<Record<string, string>>,
  name = "widgets",
) =>
  `${JSON.stringify(
    {
      name,
      private: true,
      dependencies: Object.fromEntries(
        packages.map((each) => [each, versions[each] ?? "1.0.0"]),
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
export const seed = (root: string, slug: RepoSlug = repo) => {
  seedOrigin(root, slug);

  const add = (file: string, content: string) =>
    outsidePush(root, slug, "main", file, content, `Add ${file}`);

  add("package.json", manifest({}, slug.split("/")[1]));
  add("renovate.json", renovateConfig);
  add("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# seed\n");
};

/** Commits a file, in a directory of its own if it needs one, to `main` of an origin as someone outside Upkeep. */
export const addFile = (
  root: string,
  slug: RepoSlug,
  file: string,
  content: string,
) => {
  const clone = mkdtempSync(`${root}/add-`);

  sh(root, ["clone", "--quiet", originOf(root, slug), clone]);
  mkdirSync(dirname(`${clone}/${file}`), { recursive: true });
  writeFileSync(`${clone}/${file}`, content);
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", `Add ${file}`]);
  sh(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
  rmSync(clone, { recursive: true, force: true });
};

/** Where the `pnpm` stand-in notes each call, as `<directory> <arguments>`. */
const calls = `${tmpdir()}/upkeep-deps-calls.log`;

export const clearCalls = () => rmSync(calls, { force: true });

/** What the `pnpm` stand-in was asked, one `<directory> <arguments>` line each, oldest first. */
export const callsLog = async () => (await Bun.file(calls).text()).split("\n");

/** A `pnpm` on the PATH that notes its call, writes a lockfile from the manifest and the commit count, and does nothing when frozen. A project named `gadgets` can't install. */
const stub = `#!/bin/sh
printf '%s %s\\n' "$PWD" "$*" >> '${calls}'
case " $* " in *" --frozen-lockfile "*) exit 0;; esac
if grep -q '"name": "gadgets"' package.json; then echo "pnpm: gadgets can't install" >&2; exit 1; fi
printf "lockfileVersion: '9.0'\\n# %s %s\\n" "$(sha1sum < package.json | cut -c1-12)" "$(git rev-list --count HEAD)" > pnpm-lock.yaml
`;

const bin = `${tmpdir()}/upkeep-deps-bin`;

mkdirSync(bin, { recursive: true });

writeFileSync(`${bin}/pnpm`, stub);

chmodSync(`${bin}/pnpm`, 0o755);

/** A `uv` that notes its call and writes a lockfile from the projects beside it, or the one `moves.lock` says it ends up with. */
writeFileSync(
  `${bin}/uv`,
  `#!/bin/sh
printf '%s uv %s\\n' "$PWD" "$*" >> '${calls}'
if [ -f moves.lock ]; then cp moves.lock uv.lock; exit 0; fi
printf '# %s %s\\n' "$(cat pyproject.toml ../*/pyproject.toml | sha1sum | cut -c1-12)" "$*" > uv.lock
`,
);

chmodSync(`${bin}/uv`, 0o755);

process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

export interface Recording {
  /** The step's run log, `<level> <text>`. */
  readonly lines: Array<string>;
  /** The commit each check was asked to run at, in order. */
  readonly checked: Array<string>;
  /** The parks the server holds. */
  readonly parks: Array<Park>;
  /** The steps' config sections, by key. */
  readonly settings: Record<string, Schema.Json>;
  /** Whether Upkeep's App is installed, so a comment isn't the user's own. */
  appInstalled: boolean;
}

export const newRecording = (): Recording => ({
  lines: [],
  checked: [],
  parks: [],
  appInstalled: true,
  settings: {
    deps: {
      checks: { [repo]: [checkCommand] },
    },
  },
});

const failureOf = (step: string, error: Parameters<typeof githubFailure>[1]) =>
  githubFailure(step, error);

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
        appInstalled: () => Effect.sync(() => recording.appInstalled),
        failure: failureOf,
        section: (key, schema) =>
          Schema.decodeUnknownEffect(schema)(
            recording.settings[key] ?? {},
          ).pipe(
            Effect.mapError(
              (error) =>
                new StepFailed({
                  step: key,
                  message: error.message,
                  transient: false,
                }),
            ),
          ),
        tracked: Effect.succeed([repo]),
        parks: Effect.sync(() => recording.parks),
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));

export interface Pushes {
  /** Pushes that landed on the origin. */
  landed: number;
  /** Pushes asked for, held ones included. */
  asked: number;
  /** How many of the next real pushes to a repository find someone else has pushed first. */
  races: Record<string, number>;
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

            const racing = pushes.races[worktree.repo] ?? 0;

            if (racing > 0 && !pushInput.hold) {
              pushes.races[worktree.repo] = racing - 1;

              yield* Effect.sync(() =>
                outsidePush(
                  pushes.root,
                  worktree.repo,
                  "main",
                  `raced-${pushes.asked}.txt`,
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

/** A `CheckRunner` that notes the commit of every check it's asked to run, then runs it. */
const noting = (recording: Recording) =>
  Layer.effect(
    CheckRunner,
    Effect.gen(function* () {
      const base = yield* CheckRunner;

      return CheckRunner.of({
        run: (checkInput) =>
          Effect.sync(
            () => void recording.checked.push(checkInput.commit),
          ).pipe(Effect.andThen(base.run(checkInput))),
      });
    }),
  );

/** The step's requirements over the stand-ins and the real services, on a clock set before they build. */
export const stepLayer = (
  root: string,
  http: HttpClient.HttpClient,
  recording: Recording,
  pushes: Pushes,
  auth = layerAmbient,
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
  }).pipe(Layer.provide(auth), Layer.provide(BunServices.layer));

  const runner = noting(recording).pipe(
    Layer.provideMerge(
      runnerLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(checks),
        Layer.provideMerge(BunServices.layer),
      ),
    ),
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

/**
 * A world for a test: origins for `slugs` (each a project pinned at 1.0.0),
 * the registry, a recording of what the steps said and did, and a runtime
 * over the real services with the stand-ins in place. `run` provides the
 * run the step is in, held or not.
 */
export const openWorld = (
  slugs: ReadonlyArray<RepoSlug> = [repo],
  /** Extra GitHub answers, by path, for a test that reads through the API. */
  github: Readonly<Record<string, Schema.Json>> = {},
  auth = layerAmbient,
) => {
  const root = tempRoot();
  const registry = newRegistry();
  const counters: Counters = { requests: 0, refused: new Set(), writes: [] };
  const recording = newRecording();
  const pushes: Pushes = { landed: 0, asked: 0, races: {}, root };

  for (const slug of slugs) seed(root, slug);

  const runtime = ManagedRuntime.make(
    stepLayer(
      root,
      newHttp(registry, counters, github),
      recording,
      pushes,
      auth,
    ),
  );

  let sequence = 0;

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ManagedRuntime.ManagedRuntime.Services<typeof runtime> | CurrentRun
    >,
    hold: boolean,
  ) =>
    runtime.runPromise(
      effect.pipe(
        Effect.provideService(CurrentRun, current(hold)),
        Random.withSeed(`deps:${(sequence += 1)}`),
      ),
    );

  return {
    root,
    registry,
    counters,
    pushes,
    recording,
    runtime,
    run,
    held: () =>
      runtime.runPromise(
        Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
      ),
    close: async () => {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
};
