/**
 * Wave 4's milestone, every definition validates and runs dry, and a release
 * storm becomes one bump per consumer, over the real server and two real
 * workers talking over real WebSockets, as a local-host suite (`local.ts` says
 * why). The server keeps its store and wiki in a temporary folder, the wiki
 * holding every definition in `spec/automations.md`, and runs on a clock the
 * suite moves, starting at 01:00 in the server's zone so it's overnight, which
 * `bump` waits for. Each worker is the binary's own runtime in a Bun process
 * (`local-worker.ts`): `worker-a` has OpenCode, W2's stand-in served here, and
 * `worker-b` has none.
 *
 * Nothing reaches this machine's own OpenCode, Inbox or GitHub. GitHub is a
 * stand-in here answering GitHub's REST and GraphQL API from real bare
 * repositories on `file://`, which are also the workers' remotes: a
 * repository's tree, files, tags and code search are read from its origin, so
 * what a worker pushes is what the API shows next. Its releases are a list
 * the suite publishes into. Each worker's `gh` prints a stand-in token.
 *
 * Every automation with a schedule is switched off once the definitions are
 * loaded, so the clock's moves fire none of them, and the rest stay as the
 * catalogue sets them. Each trial runs every scenario once, in an order the
 * seed picks:
 *
 * - `definitions`: every definition in `spec/automations.md` loaded, and each
 *   validates through the real Automations service.
 * - `tryIt`: `releases` on a quiet repository and on one with a fresh release,
 *   and `bump` to a tag of `acme/workflows` its consumers are behind, each in
 *   Try it: they settle with every output held, and no origin, cursor or run
 *   moves.
 * - `storm`: a recorded release burst (each release created, published and
 *   released, with redeliveries), in two waves ten minutes apart, goes
 *   through C5's slimmer into `github.ingest`; each released repository gets
 *   one deferred `bump` run, the second wave's release merging into it; once
 *   the burst's half hour has passed each runs, and each consumer gets one
 *   push per released repository it uses, pinned to the burst's newest
 *   release of it.
 *   The push that comes back from GitHub with Upkeep's own `Upkeep-Run`
 *   trailer is refused by the gate as its own echo and queues nothing, while
 *   someone else's push to the same repository queues.
 * - `offers`: `worker-a` offers every step, `model-check` among them, and
 *   `worker-b`, with no OpenCode, every step but `model-check`.
 *
 * Across the trial: no model is called, and nothing asks GitHub to change.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import type { Automation } from "@upkeep/api/automations/Schema";
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Event } from "@upkeep/api/github/Schema";
import { Service as GitHub } from "@upkeep/api/github/Service";
import {
  AutomationId,
  MachineId,
  RepoSlug,
  type RunId,
  WikiPath,
} from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Fired, type Queued, type RunChange } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall } from "@upkeep/api/steps";
import { pushWithTrailer, releasePublished } from "@upkeep/events/fixtures";
import { type Delivery, slim } from "@upkeep/events/slim";
import { FakeOpenCode, register } from "@upkeep/opencode-client/testing";
import { seedToken } from "@upkeep/server/tokens/testing";
import { exec } from "@upkeep/worker/steps/deps/shared";
import {
  Clock,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { HttpServer } from "effect/http";
import { fileURLToPath } from "node:url";
import {
  io,
  movableClock,
  type MovableClock,
  type ServedOpenCode,
  type ServerLayer,
  serveOpenCode,
  serverLayer,
  spawnBun,
  waitFor,
} from "./local.ts";

const scenarios = ["definitions", "tryIt", "storm", "offers"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const machineId = Schema.decodeSync(MachineId);
const automationId = Schema.decodeSync(AutomationId);
const repoSlug = Schema.decodeSync(RepoSlug);
const decodeEvent = Schema.decodeUnknownSync(Event);

const workerA = machineId("worker-a");
const workerB = machineId("worker-b");
const workers = [workerA, workerB] as const;

const secretOf = (machine: MachineId) => `upk_${machine}-secret`;

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** Every step a worker can offer. */
const allSteps = Object.keys(StepCall.cases).toSorted();

/** The repositories whose releases the consumers pin, by the files that pin them. */
const released = {
  "acme/workflows": {
    file: ".github/workflows/check.yml",
    uses: "acme/workflows/.github/workflows/check.yml",
    tags: ["v1.0.0", "v1.1.0", "v1.2.0", "v9.0.0"],
    /** Released long before the suite, so never news. */
    old: "v1.0.0",
  },
  "acme/setup": {
    file: ".github/actions/setup/action.yml",
    uses: "acme/setup/.github/actions/setup",
    tags: ["v2.0.0", "v2.1.0", "v9.0.0"],
    old: "v2.0.0",
  },
} as const;

type Released = keyof typeof released;

/** Sorted, as the server lists them. */
const releasedRepos = [
  "acme/setup",
  "acme/workflows",
] as const satisfies ReadonlyArray<Released>;

/**
 * The burst, in two waves ten minutes apart: the second comes once the
 * first's releases runs have told their releases, so it reaches `bump` as a
 * second `release.found` for a repository whose bump is still gathering.
 */
const waves: ReadonlyArray<
  ReadonlyArray<{ readonly repo: Released; readonly tag: string }>
> = [
  [
    { repo: "acme/workflows", tag: "v1.1.0" },
    { repo: "acme/setup", tag: "v2.1.0" },
  ],
  [{ repo: "acme/workflows", tag: "v1.2.0" }],
];

const waveGap = 10 * minute;

const burst = waves.flat();

/** A released repository's newest release in the burst, which its consumers must land. */
const newestOf = (repo: Released) =>
  burst.filter((each) => each.repo === repo).at(-1)?.tag ?? "";

/** Who pins which released repository, each at its old release. */
const consumers = {
  "acme/app-one": ["acme/workflows"],
  "acme/app-two": ["acme/workflows", "acme/setup"],
  "acme/app-three": ["acme/setup"],
} as const satisfies Record<string, ReadonlyArray<Released>>;

/** A repository with no releases at all. */
const quiet = "acme/quiet";

/** A repository with a fresh release nobody announced, which only Try it reads. */
const fresh = "acme/tools";

const tracked = [
  ...releasedRepos,
  ...Object.keys(consumers),
  quiet,
  fresh,
].toSorted();

/** The tag no storm releases, that Try it bumps to. */
const tryTag = "v9.0.0";

/** The placeholders X1 fills per machine, with this suite's stand-ins. */
const filled = (text: string) =>
  text
    .replaceAll("<machine>", workerB)
    .replaceAll("<packages-repo>", "acme/packages")
    .replaceAll("<publish-workflow>", "Publish packages");

interface Definition {
  readonly id: string;
  readonly text: string;
}

const catalogue = await io(
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(
      fileURLToPath(new URL("../../spec/automations.md", import.meta.url)),
    ),
  ),
);

const definitions: ReadonlyArray<Definition> = [
  ...catalogue.matchAll(/```markdown\n([\s\S]*?)\n```/g),
]
  .map((match) => `${filled(match[1] ?? "")}\n`)
  .map((text) => ({ id: /^id: (.+)$/m.exec(text)?.[1] ?? "", text }));

const isScheduled = (automation: Automation) =>
  automation.definition.triggers.some((trigger) =>
    Predicate.isTagged(trigger, "Schedule"),
  );

interface Release {
  readonly tag: string;
  readonly publishedAt: number;
}

/** GitHub's API over the bare origins, and the releases the suite publishes. */
interface Hub {
  readonly origins: string;
  /** Each repository's releases, newest first. */
  readonly releases: Map<string, Array<Release>>;
  /** Every request that would change something on GitHub. */
  readonly writes: Array<string>;
  server: ReturnType<typeof Bun.serve> | undefined;
}

type Reply =
  | {
      readonly op: "definitions";
      readonly count: number;
      readonly unique: number;
      readonly loaded: number;
      readonly invalid: ReadonlyArray<string>;
      readonly listed: number;
      readonly refused: ReadonlyArray<string>;
    }
  | {
      readonly op: "tryIt";
      readonly decisions: ReadonlyArray<string>;
      readonly results: Readonly<Record<string, string | undefined>>;
      readonly held: ReadonlyArray<boolean>;
      readonly originsMoved: ReadonlyArray<string>;
      readonly statesMoved: boolean;
      readonly newRuns: ReadonlyArray<string>;
    }
  | {
      readonly op: "storm";
      readonly accepted: number;
      readonly duplicates: number;
      readonly expectedAccepted: number;
      readonly expectedDuplicates: number;
      /** The open `bump` runs once the burst settled, by released repository. */
      readonly deferred: ReadonlyArray<{
        readonly repo: string;
        readonly state: string;
        /** How many later firings merged into it. */
        readonly merged: number;
        /** The release it bumps its repository to. */
        readonly package: string;
        readonly version: string;
      }>;
      readonly results: ReadonlyArray<string | undefined>;
      /** Each consumer's new commits, by the run each names. */
      readonly pushes: Readonly<Record<string, ReadonlyArray<string>>>;
      /** Whether each consumer's pins moved to the burst's newest releases. */
      readonly pinned: Readonly<Record<string, boolean>>;
      readonly bumpRuns: Readonly<Record<string, string>>;
      readonly echoMadeBy: string | undefined;
      readonly echoQueued: ReadonlyArray<string>;
      readonly echoRefusals: number;
      readonly otherQueued: ReadonlyArray<string>;
    }
  | {
      readonly op: "offers";
      readonly a: ReadonlyArray<string>;
      readonly b: ReadonlyArray<string>;
      readonly aRunners: number;
      readonly bRunners: number;
    };

interface App {
  readonly folder: string;
  readonly base: string;
  readonly clock: MovableClock;
  readonly server: ManagedRuntime.ManagedRuntime<
    Layer.Success<ServerLayer>,
    Layer.Error<ServerLayer>
  >;
  /** Where the workers' processes live; closing it stops them. */
  readonly processes: Scope.Closeable;
  readonly hub: Hub;
  readonly opencode: ServedOpenCode;
  readonly changes: Array<RunChange>;
  readonly reloaded: { readonly loaded: number; readonly invalid: number };
  /** The latest scenario's reply, which `check` judges. */
  last: Reply | undefined;
}

interface Snap {
  readonly last: Reply | undefined;
  readonly prompts: number;
  readonly sessions: number;
  readonly writes: ReadonlyArray<string>;
}

/** Runs `effect` against the server, on the server's clock. */
const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>,
) =>
  app.server.runPromise(
    effect.pipe(Effect.provideService(Clock.Clock, app.clock.clock)),
  );

/** `git` in `cwd` as a test author who never signs: its exit code and output. */
const git = (cwd: string, args: ReadonlyArray<string>) =>
  io(
    exec(cwd, "git", [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ]),
  );

/** `git` that must succeed, for its output. */
const must = async (cwd: string, args: ReadonlyArray<string>) => {
  const out = await git(cwd, args);

  if (out.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${out.exitCode}: ${out.stderr}`,
    );

  return out.stdout.trim();
};

const originOf = (hub: Hub, repo: string) => `${hub.origins}/${repo}.git`;

const exists = (path: string) =>
  io(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
    ),
  );

const json = (body: Schema.Json, status = 200) =>
  Response.json(body, { status });

const notFound = () => json({ message: "Not Found" }, 404);

const GraphqlBody = Schema.Struct({ query: Schema.String });

const decodeGraphql = Schema.decodeUnknownSync(
  Schema.fromJsonString(GraphqlBody),
);

const iso = (ms: number) => new Date(ms).toISOString();

const releaseNode = (release: Release) => ({
  tagName: release.tag,
  isDraft: false,
  isPrerelease: false,
  publishedAt: iso(release.publishedAt),
});

/** The batched releases query the `releases` step sends, one aliased repository each. */
const graphql = async (hub: Hub, text: string) => {
  const { query } = decodeGraphql(text);
  const data: Record<string, Schema.Json> = {};

  for (const [, alias = "", owner = "", name = ""] of query.matchAll(
    /(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g,
  )) {
    const repo = `${owner}/${name}`;
    const list = hub.releases.get(repo) ?? [];
    const [latest] = list;

    data[alias] = (await exists(originOf(hub, repo)))
      ? {
          isFork: false,
          isArchived: false,
          latestRelease: latest === undefined ? null : releaseNode(latest),
          releases: { nodes: list.slice(0, 10).map(releaseNode) },
        }
      : null;
  }

  return json({ data });
};

/** Code search over the origins of the query's owner: every file at HEAD holding its text. */
const searchCode = async (hub: Hub, q: string) => {
  const words = q.split(" ").filter((word) => word !== "");
  const text = words.find((word) => !/^[a-z]+:/.test(word)) ?? "";
  const owner = words.find((word) => word.startsWith("user:"))?.slice(5);
  const filename = words.find((word) => word.startsWith("filename:"))?.slice(9);
  const items: Array<Schema.Json> = [];

  for (const repo of tracked) {
    if (owner !== undefined && !repo.startsWith(`${owner}/`)) continue;

    const found = await git(originOf(hub, repo), [
      "grep",
      "-l",
      "-F",
      "-e",
      text,
      "HEAD",
    ]);

    for (const line of found.stdout.split("\n")) {
      const path = line.replace(/^HEAD:/, "");

      if (path === "") continue;

      if (filename !== undefined && path.split("/").at(-1) !== filename)
        continue;

      items.push({
        name: path.split("/").at(-1) ?? path,
        path,
        sha: "",
        html_url: `https://github.com/${repo}/blob/HEAD/${path}`,
        repository: { full_name: repo },
      });
    }
  }

  return json({ total_count: items.length, incomplete_results: false, items });
};

/** One repository's REST endpoints, read from its origin. */
const repository = async (hub: Hub, repo: string, rest: string, url: URL) => {
  const origin = originOf(hub, repo);

  if (!(await exists(origin))) return notFound();

  if (rest === "")
    return json({
      full_name: repo,
      name: repo.split("/")[1] ?? repo,
      default_branch: "main",
      archived: false,
      fork: false,
      private: false,
    });

  const list = hub.releases.get(repo) ?? [];

  if (rest === "releases")
    return json(
      list.slice(0, 10).map((release) => ({
        tag_name: release.tag,
        draft: false,
        prerelease: false,
        published_at: iso(release.publishedAt),
      })),
    );

  const [kind = "", ...parts] = rest.split("/");
  const tail = parts.join("/");

  if (kind === "releases" && parts[0] === "tags") {
    const release = list.find((each) => each.tag === parts.slice(1).join("/"));

    return release === undefined
      ? notFound()
      : json({ tag_name: release.tag, body: `What changed in ${release.tag}` });
  }

  if (kind === "commits") {
    const found = await git(origin, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${tail}^{commit}`,
    ]);

    return found.exitCode === 0
      ? json({ sha: found.stdout.trim() })
      : json({ message: `No commit found for SHA: ${tail}` }, 422);
  }

  if (kind === "git" && parts[0] === "trees") {
    const listed = await git(origin, [
      "ls-tree",
      "-r",
      "--full-tree",
      parts.slice(1).join("/"),
    ]);

    if (listed.exitCode !== 0) return notFound();

    const tree = listed.stdout.split("\n").flatMap((line) => {
      const [meta = "", path = ""] = line.split("\t");
      const [mode = "", type = "", sha = ""] = meta.split(" ");

      return path === "" ? [] : [{ path, mode, type, sha }];
    });

    return json({ sha: "", truncated: false, tree });
  }

  if (kind === "contents") {
    const shown = await git(origin, [
      "show",
      `${url.searchParams.get("ref") ?? "HEAD"}:${tail}`,
    ]);

    return shown.exitCode === 0
      ? new Response(shown.stdout, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      : notFound();
  }

  return notFound();
};

const serveGitHub = (hub: Hub) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (incoming) => {
      const url = new URL(incoming.url);
      const path = decodeURIComponent(url.pathname);

      if (incoming.method === "POST" && path === "/graphql")
        return graphql(hub, await incoming.text());

      if (incoming.method !== "GET") {
        hub.writes.push(`${incoming.method} ${path}`);

        return notFound();
      }

      if (path === "/search/code")
        return searchCode(hub, url.searchParams.get("q") ?? "");

      const match = /^\/repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path);

      return match === null
        ? notFound()
        : repository(hub, match[1] ?? "", match[2] ?? "", url);
    },
  });

/** A released repository: a commit and a tag for each of its releases, its pinned file changing each time. */
const makeReleased = async (hub: Hub, work: string, repo: Released) => {
  const { file, tags } = released[repo];
  const dir = `${work}/${repo}`;
  const shas: Record<string, string> = {};

  await must(hub.origins, [
    "init",
    "--bare",
    "--quiet",
    "--initial-branch=main",
    `${repo}.git`,
  ]);
  await must(work, ["clone", "--quiet", originOf(hub, repo), dir]);

  for (const tag of tags) {
    await io(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs
          .makeDirectory(`${dir}/${file.split("/").slice(0, -1).join("/")}`, {
            recursive: true,
          })
          .pipe(
            Effect.andThen(
              fs.writeFileString(
                `${dir}/${file}`,
                `# ${repo} ${tag}\nname: Shared\n`,
              ),
            ),
          ),
      ),
    );
    await must(dir, ["add", "-A"]);
    await must(dir, ["commit", "--quiet", "-m", `Release ${tag}`]);
    await must(dir, ["tag", tag]);
    shas[tag] = await must(dir, ["rev-parse", "HEAD"]);
  }

  await must(dir, ["push", "--quiet", "--tags", "origin", "HEAD:main"]);

  return shas;
};

const pinLine = (repo: Released, sha: string, tag: string) =>
  `${released[repo].uses}@${sha} # ${tag}`;

/** A consumer's workflow, pinning each released repository it uses. */
const workflowOf = (
  uses: ReadonlyArray<Released>,
  pin: (repo: Released) => string,
) =>
  [
    "name: CI",
    "on: push",
    "jobs:",
    ...uses.flatMap((repo) =>
      repo === "acme/workflows"
        ? ["  check:", `    uses: ${pin(repo)}`]
        : [
            "  setup:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            `      - uses: ${pin(repo)}`,
          ],
    ),
    "",
  ].join("\n");

/** A repository of one commit with `files`. */
const makeRepo = async (
  hub: Hub,
  work: string,
  repo: string,
  files: Readonly<Record<string, string>>,
) => {
  const dir = `${work}/${repo}`;

  await must(hub.origins, [
    "init",
    "--bare",
    "--quiet",
    "--initial-branch=main",
    `${repo}.git`,
  ]);
  await must(work, ["clone", "--quiet", originOf(hub, repo), dir]);

  for (const [file, text] of Object.entries(files))
    await io(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs
          .makeDirectory(
            `${dir}/${file.split("/").slice(0, -1).join("/") || "."}`,
            {
              recursive: true,
            },
          )
          .pipe(Effect.andThen(fs.writeFileString(`${dir}/${file}`, text))),
      ),
    );

  await must(dir, ["add", "-A"]);
  await must(dir, ["commit", "--quiet", "-m", "Start"]);
  await must(dir, ["push", "--quiet", "origin", "HEAD:main"]);
};

const headOf = (hub: Hub, repo: string) =>
  must(originOf(hub, repo), ["rev-parse", "main"]);

const heads = async (hub: Hub) => {
  const all: Record<string, string> = {};

  for (const repo of tracked) all[repo] = await headOf(hub, repo);

  return all;
};

const startWorker = async (
  app: App,
  machine: MachineId,
  tools: ReadonlyArray<string>,
) => {
  const dir = `${app.folder}/${machine}`;
  const config = `${dir}/worker.json`;
  const script = fileURLToPath(new URL("./local-worker.ts", import.meta.url));

  await io(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.makeDirectory(dir, { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(
            config,
            JSON.stringify({
              tools,
              checkouts: {
                mirrors: `${dir}/git`,
                worktrees: `${dir}/worktrees`,
                remote: `file://${app.hub.origins}/{repo}.git`,
                author: { name: "Upkeep", email: "upkeep@example.com" },
              },
            }),
          ),
        ),
      ),
    ),
  );

  await spawnBun(
    app.processes,
    script,
    [
      app.base,
      machine,
      secretOf(machine),
      config,
      String(process.pid),
      app.hub.server?.url.origin ?? "",
    ],
    {
      PATH: `${app.folder}/bin:${process.env.PATH ?? ""}`,
      HOME: dir,
      XDG_STATE_HOME: `${dir}/state`,
      XDG_CACHE_HOME: `${dir}/cache`,
      XDG_CONFIG_HOME: `${dir}/config`,
      XDG_DATA_HOME: `${dir}/data`,
    },
  );
};

const open = async (): Promise<App> => {
  const folder = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectory({ prefix: "upkeep-steps-" });

      yield* fs.makeDirectory(`${made}/state`, { recursive: true });
      yield* fs.makeDirectory(`${made}/wiki/automations`, { recursive: true });
      yield* fs.makeDirectory(`${made}/origins/acme`, { recursive: true });
      yield* fs.makeDirectory(`${made}/work`, { recursive: true });
      yield* fs.makeDirectory(`${made}/bin`, { recursive: true });

      yield* fs.writeFileString(
        `${made}/bin/gh`,
        "#!/bin/sh\necho gh-stand-in-token\n",
        { mode: 0o755 },
      );

      for (const { id, text } of definitions)
        yield* fs.writeFileString(`${made}/wiki/automations/${id}.md`, text);

      return made;
    }),
  );

  const now = Date.now();

  const releases = new Map<string, Array<Release>>([
    [fresh, [{ tag: "v3.0.0", publishedAt: now - hour }]],
  ]);

  for (const repo of releasedRepos)
    releases.set(repo, [
      { tag: released[repo].old, publishedAt: now - 30 * day },
    ]);

  const hub: Hub = {
    origins: `${folder}/origins`,
    releases,
    writes: [],
    server: undefined,
  };

  const work = `${folder}/work`;
  const shas = new Map<Released, Record<string, string>>();

  for (const repo of releasedRepos)
    shas.set(repo, await makeReleased(hub, work, repo));

  for (const [repo, uses] of Object.entries(consumers))
    await makeRepo(hub, work, repo, {
      ".github/workflows/ci.yml": workflowOf(uses, (each) =>
        pinLine(
          each,
          shas.get(each)?.[released[each].old] ?? "",
          released[each].old,
        ),
      ),
    });

  await makeRepo(hub, work, quiet, { "README.md": "# Quiet\n" });
  await makeRepo(hub, work, fresh, { "README.md": "# Tools\n" });

  hub.server = serveGitHub(hub);

  // 01:00 in the server's zone, the latest before now: overnight, with hours
  // to go before work time
  const oneAm = Math.floor((now - hour) / day) * day + hour;
  const clock = movableClock(oneAm - now);
  const server = ManagedRuntime.make(serverLayer(folder, clock.clock));

  const base = await server.runPromise(
    HttpServer.addressFormattedWith(Effect.succeed),
  );

  const changes: Array<RunChange> = [];

  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>) =>
    server.runPromise(
      effect.pipe(Effect.provideService(Clock.Clock, clock.clock)),
    );

  server.runFork(
    Effect.flatMap(Runs, (runs) =>
      Stream.runForEach(runs.changes(), (change) =>
        Effect.sync(() => changes.push(change)),
      ),
    ).pipe(Effect.provideService(Clock.Clock, clock.clock)),
  );

  const reloaded = await run(
    Effect.gen(function* () {
      for (const machine of workers)
        yield* seedToken({
          scope: "worker",
          machine,
          secret: secretOf(machine),
        });

      const infra = yield* Infra;
      const settings = yield* infra.settings();

      yield* infra.setSettings(
        Object.assign({}, settings, {
          repos: tracked.map((repo) => repoSlug(repo)),
        }),
      );

      const automations = yield* Automations;
      const loaded = yield* automations.reload();

      for (const automation of yield* automations.list({}))
        if (isScheduled(automation))
          yield* automations.setEnabled({
            automation: automation.definition.id,
            enabled: false,
          });

      return { loaded: loaded.loaded, invalid: loaded.invalid.length };
    }),
  );

  const opencode = serveOpenCode(new FakeOpenCode(workerA));

  register(`${folder}/${workerA}`, opencode.server.url.origin);

  const app: App = {
    folder,
    base,
    clock,
    server,
    processes: Effect.runSync(Scope.make()),
    hub,
    opencode,
    changes,
    reloaded,
    last: undefined,
  };

  await startWorker(app, workerA, ["opencode"]);
  await startWorker(app, workerB, []);

  await waitFor("both workers to connect", async () => {
    const all = await on(
      app,
      Effect.flatMap(Machines, (machines) => machines.list()),
    );

    const connected = all
      .filter((each) => each.connected)
      .map((each) => each.id);

    return workers.every((machine) => connected.includes(machine))
      ? true
      : undefined;
  });

  return app;
};

const changed = (app: App) =>
  app.changes.flatMap((change) =>
    Predicate.isTagged(change, "Changed") ? [change.run] : [],
  );

const endOf = (app: App, run: RunId) =>
  app.changes.find(
    (change) => Predicate.isTagged(change, "Ended") && change.run === run,
  );

const resultOf = (change: RunChange | undefined) =>
  change !== undefined && Predicate.isTagged(change, "Ended")
    ? change.result
    : undefined;

const decisionOf = (queued: Queued) =>
  Predicate.isTagged(queued.decision, "Refused")
    ? `Refused ${queued.decision.reason}`
    : queued.decision._tag;

const ended = (app: App, run: RunId | undefined, what: string) =>
  run === undefined
    ? Promise.resolve(undefined)
    : waitFor(what, () => endOf(app, run), 45_000);

const runIds = (app: App) => new Set(changed(app).map((each) => each.id));

const definitionsScenario = async (app: App): Promise<Reply> => {
  const checked = await on(
    app,
    Effect.gen(function* () {
      const automations = yield* Automations;

      const validated = yield* Effect.forEach(definitions, ({ id, text }) =>
        automations
          .validate({ path: WikiPath.make(`automations/${id}.md`), text })
          .pipe(Effect.result),
      );

      return {
        validated,
        listed: (yield* automations.list({})).length,
      };
    }),
  );

  const ids = checked.validated.flatMap((each) =>
    Result.isSuccess(each) ? [each.success.id] : [],
  );

  return {
    op: "definitions",
    count: ids.length,
    unique: new Set(ids).size,
    loaded: app.reloaded.loaded,
    invalid:
      app.reloaded.invalid === 0 ? [] : [`${app.reloaded.invalid} invalid`],
    listed: checked.listed,
    refused: checked.validated.flatMap((each) =>
      Result.isFailure(each) ? [String(each.failure)] : [],
    ),
  };
};

const statesOf = (app: App) =>
  on(
    app,
    Effect.gen(function* () {
      const automations = yield* Automations;
      const all = [];

      for (const automation of ["releases", "bump"])
        all.push(
          ...(yield* automations.states({
            automation: automationId(automation),
          })),
        );

      return JSON.stringify(all);
    }),
  );

const tryItScenario = async (app: App): Promise<Reply> => {
  const before = await heads(app.hub);
  const states = await statesOf(app);
  const known = runIds(app);

  const queued = await on(
    app,
    Effect.gen(function* () {
      const automations = yield* Automations;
      const runs = yield* Runs;

      return [
        yield* automations.tryIt({
          automation: automationId("releases"),
          repo: repoSlug(quiet),
        }),
        yield* automations.tryIt({
          automation: automationId("releases"),
          repo: repoSlug(fresh),
        }),
        yield* runs.queue({
          automation: automationId("bump"),
          fired: Fired.cases.TryIt.make({
            repo: repoSlug("acme/workflows"),
            bindings: { package: "acme/workflows", version: tryTag },
          }),
        }),
      ];
    }),
  );

  const names = ["releases quiet", "releases fresh", "bump"];
  const results: Record<string, string | undefined> = {};

  for (const [index, each] of queued.entries())
    results[names[index] ?? ""] = resultOf(
      await ended(app, each.run?.id, `${names[index] ?? ""} to settle`),
    );

  const after = await heads(app.hub);
  const mine = new Set(queued.flatMap((each) => each.run?.id ?? []));

  return {
    op: "tryIt",
    decisions: queued.map(decisionOf),
    results,
    held: queued.map((each) => each.run?.hold === true),
    originsMoved: tracked.filter((repo) => before[repo] !== after[repo]),
    statesMoved: (await statesOf(app)) !== states,
    newRuns: [...runIds(app)].flatMap((id) =>
      known.has(id) || mine.has(id) ? [] : [String(id)],
    ),
  };
};

const JsonObject = Schema.Record(Schema.String, Schema.Json);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(JsonObject));

/** A field of a recorded body that is itself an object. */
const objectIn = (body: Readonly<Record<string, Schema.Json>>, key: string) =>
  Schema.decodeUnknownSync(JsonObject)(body[key]);

/** A release delivery in the recorded shape, for `repo`'s `tag`. */
const releaseDelivery = (
  repo: string,
  tag: string,
  action: string,
): Delivery => {
  const recorded = decodeBody(releasePublished.body);

  return {
    id: `release-${repo}-${tag}-${action}`,
    event: "release",
    body: JSON.stringify({
      ...recorded,
      action,
      release: {
        ...objectIn(recorded, "release"),
        tag_name: tag,
        html_url: `https://github.com/${repo}/releases/tag/${tag}`,
      },
      repository: {
        ...objectIn(recorded, "repository"),
        name: repo.split("/")[1] ?? repo,
        full_name: repo,
      },
    }),
    receivedAt: Date.now(),
  };
};

/** A push delivery in the recorded shape: `repo`'s main moved to `sha` with `message`. */
const pushDelivery = (
  id: string,
  repo: string,
  sha: string,
  message: string,
): Delivery => {
  const recorded = decodeBody(pushWithTrailer.body);

  return {
    id,
    event: "push",
    body: JSON.stringify({
      ...recorded,
      ref: "refs/heads/main",
      after: sha,
      head_commit: { ...objectIn(recorded, "head_commit"), id: sha, message },
      repository: {
        ...objectIn(recorded, "repository"),
        name: repo.split("/")[1] ?? repo,
        full_name: repo,
      },
    }),
    receivedAt: Date.now(),
  };
};

/** Each delivery through C5's slimmer, as the queue would bring it. */
const slimmed = (deliveries: ReadonlyArray<Delivery>) =>
  deliveries.flatMap((delivery) =>
    Option.match(slim(delivery), {
      onNone: () => [],
      onSome: (each) => [decodeEvent(each)],
    }),
  );

const ingest = (app: App, deliveries: ReadonlyArray<Delivery>) =>
  on(
    app,
    Effect.flatMap(GitHub, (github) =>
      github.ingest({ events: slimmed(deliveries) }),
    ),
  );

const openRuns = (app: App, automation: string) =>
  on(
    app,
    Effect.flatMap(Runs, (runs) =>
      runs.list({ automation: automationId(automation) }),
    ),
  );

const ownPushRefusals = (app: App) =>
  on(
    app,
    Effect.flatMap(Log, (log) => log.read({ kinds: ["run"], limit: 1000 })),
  ).then(
    (page) =>
      page.entries.filter((entry) => entry.text.endsWith(": own push")).length,
  );

/** A commit's run trailer, or none. */
const trailerOf = (message: string) =>
  /^Upkeep-Run:[ \t]*(\S+)[ \t]*$/m.exec(message)?.[1];

const stormScenario = async (app: App): Promise<Reply> => {
  const before = await heads(app.hub);
  let accepted = 0;
  let duplicates = 0;

  for (const [index, wave] of waves.entries()) {
    if (index > 0) app.clock.advance(waveGap);

    const published = Date.now() - 1_000;

    // GitHub lists the wave's releases, newest first, as it publishes them
    for (const { repo, tag } of wave)
      app.hub.releases.set(repo, [
        { tag, publishedAt: published },
        ...(app.hub.releases.get(repo) ?? []),
      ]);

    // Each release created, published and released, and the released one sent again
    const deliveries = [
      ...["created", "published", "released"].flatMap((action) =>
        wave.map(({ repo, tag }) => releaseDelivery(repo, tag, action)),
      ),
      ...wave.map(({ repo, tag }) => releaseDelivery(repo, tag, "released")),
    ];

    const ingested = await ingest(app, deliveries);

    accepted += ingested.accepted;
    duplicates += ingested.duplicates;

    // Every `releases` run the wave queued has ended, so every release it found is told
    await waitFor(
      "the wave's releases runs to end",
      async () =>
        (await openRuns(app, "releases")).length === 0 ? true : undefined,
      45_000,
    );
  }

  const deferred = await openRuns(app, "bump");

  const gathered = {
    op: "storm",
    accepted,
    duplicates,
    expectedAccepted: burst.length * 3,
    expectedDuplicates: burst.length,
    deferred: deferred
      .map((run) => ({
        repo: run.bindings.repo ?? "",
        state: run.state,
        merged: run.merged,
        package: run.bindings.package ?? "",
        version: run.bindings.version ?? "",
      }))
      .toSorted((a, b) => a.repo.localeCompare(b.repo)),
  } as const;

  // A burst that didn't gather into one bump per repository is judged as it stands
  if (deferred.length !== releasedRepos.length)
    return {
      ...gathered,
      results: [],
      pushes: {},
      pinned: {},
      bumpRuns: {},
      echoMadeBy: undefined,
      echoQueued: [],
      echoRefusals: 0,
      otherQueued: [],
    };

  // Past the half hour the first wave's bumps gather for
  app.clock.advance(31 * minute - waveGap * (waves.length - 1));

  const results: Array<string | undefined> = [];

  for (const run of deferred)
    results.push(
      resultOf(
        await ended(app, run.id, `bump of ${run.bindings.repo ?? ""} to end`),
      ),
    );

  const pushes: Record<string, ReadonlyArray<string>> = {};
  const pinned: Record<string, boolean> = {};

  for (const [repo, uses] of Object.entries(consumers)) {
    const origin = originOf(app.hub, repo);

    const log = await must(origin, [
      "log",
      "--format=%B%x1e",
      `${before[repo] ?? ""}..main`,
    ]);

    pushes[repo] = log
      .split("\x1e")
      .map((message) => message.trim())
      .filter((message) => message !== "")
      .map((message) => trailerOf(message) ?? "no trailer");

    const workflow = await must(origin, [
      "show",
      "main:.github/workflows/ci.yml",
    ]);

    pinned[repo] = await Promise.all(
      uses.map(async (each) => {
        const tag = newestOf(each);

        const sha = await must(originOf(app.hub, each), [
          "rev-parse",
          `${tag}^{commit}`,
        ]);

        return workflow.includes(pinLine(each, sha, tag));
      }),
    ).then((all) => all.every(Boolean));
  }

  // The push GitHub sends back for app-one's bump, with Upkeep's own trailer
  const echoRepo = "acme/app-one";
  const echoSha = await headOf(app.hub, echoRepo);

  const echoMessage = await must(originOf(app.hub, echoRepo), [
    "log",
    "-1",
    "--format=%B",
    "main",
  ]);

  const echo = pushDelivery(
    `push-echo-${echoSha}`,
    echoRepo,
    echoSha,
    echoMessage,
  );

  const echoEvent = slimmed([echo])[0];
  const beforeEcho = runIds(app);
  const refusalsBefore = await ownPushRefusals(app);

  await ingest(app, [echo]);

  const echoQueued = [...runIds(app)].filter((id) => !beforeEcho.has(id));
  const echoRefusals = (await ownPushRefusals(app)) - refusalsBefore;

  // Someone else's push to the same repository, which queues
  const beforeOther = runIds(app);

  await ingest(app, [
    pushDelivery(
      `push-other-${echoSha}`,
      echoRepo,
      "0123456789abcdef0123456789abcdef01234567",
      "Fix a typo in the readme",
    ),
  ]);

  const otherQueued = changed(app).flatMap((each) =>
    beforeOther.has(each.id) ? [] : [`${each.automation} ${each.state}`],
  );

  const bumpRuns: Record<string, string> = {};

  for (const run of deferred) bumpRuns[run.bindings.repo ?? ""] = run.id;

  return {
    ...gathered,
    results,
    pushes,
    pinned,
    bumpRuns,
    echoMadeBy: echoEvent?.madeBy,
    echoQueued: echoQueued.map(String),
    echoRefusals,
    otherQueued,
  };
};

const offersScenario = async (app: App): Promise<Reply> => {
  const all = await on(
    app,
    Effect.flatMap(Machines, (machines) => machines.list()),
  );

  const of = (machine: MachineId) => all.find((each) => each.id === machine);

  return {
    op: "offers",
    a: [...(of(workerA)?.capabilities.steps ?? [])].toSorted(),
    b: [...(of(workerB)?.capabilities.steps ?? [])].toSorted(),
    aRunners: of(workerA)?.capabilities.runners.length ?? 0,
    bRunners: of(workerB)?.capabilities.runners.length ?? 0,
  };
};

const scenario: Record<Scenario, (app: App) => Promise<Reply>> = {
  definitions: definitionsScenario,
  tryIt: tryItScenario,
  storm: stormScenario,
  offers: offersScenario,
};

const close = async (app: App) => {
  await Effect.runPromise(Scope.close(app.processes, Exit.void));
  await app.server.dispose();
  await app.opencode.server.stop(true);
  await app.hub.server?.stop(true);

  await io(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(app.folder, { recursive: true }),
    ),
  );
};

const observe = (app: App): Promise<Snap> =>
  Promise.resolve({
    last: app.last,
    prompts: app.opencode.fake.prompts.length,
    sessions: app.opencode.fake.sessions.size,
    writes: [...app.hub.writes],
  });

const system = host<App, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe,
  close,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "definitions": {
      const every = definitions.length;

      expect(reply.loaded, "every-definition-loads").toEqual(every);
      expect(reply.invalid, "no-definition-invalid").toEqual([]);
      expect(reply.listed, "every-definition-listed").toEqual(every);
      expect(reply.refused, "every-definition-validates").toEqual([]);
      expect(reply.count, "validated-every").toEqual(every);
      expect(reply.unique, "ids-unique").toEqual(every);

      return;
    }

    case "tryIt":
      expect(reply.decisions, "try-it-queues").toEqual([
        "Queued",
        "Queued",
        "Queued",
      ]);
      expect(reply.held, "try-it-holds").toEqual([true, true, true]);
      expect(reply.results, "try-it-settles").toEqual({
        "releases quiet": "nothing",
        "releases fresh": "held",
        bump: "held",
      });
      expect(reply.originsMoved, "try-it-pushes-nothing").toEqual([]);
      assert(
        !reply.statesMoved,
        "try-it-moves-no-cursor",
        "a step's state changed",
      );
      expect(reply.newRuns, "try-it-emits-nothing").toEqual([]);

      return;
    case "storm":
      expect(reply.accepted, "storm-accepted").toEqual(reply.expectedAccepted);
      expect(reply.duplicates, "storm-redeliveries-dropped").toEqual(
        reply.expectedDuplicates,
      );
      // A later release of a repository merges into its gathering bump
      expect(
        reply.deferred.map(({ repo, state, merged }) => ({
          repo,
          state,
          merged,
        })),
        "storm-one-deferred-bump-per-released-repo",
      ).toEqual(
        releasedRepos.map((repo) => ({
          repo,
          state: "deferred",
          merged: burst.filter((each) => each.repo === repo).length - 1,
        })),
      );
      // ...and the bump carries the burst's newest release, not its first
      expect(
        reply.deferred.map(({ repo, package: of, version }) => ({
          repo,
          package: of,
          version,
        })),
        "storm-bump-carries-newest-release",
      ).toEqual(
        releasedRepos.map((repo) => ({
          repo,
          package: repo,
          version: newestOf(repo),
        })),
      );
      expect(reply.results, "storm-bumps-done").toEqual(
        releasedRepos.map(() => "done"),
      );

      for (const [repo, uses] of Object.entries(consumers)) {
        expect(
          [...(reply.pushes[repo] ?? [])].toSorted(),
          "one-push-per-consumer-per-released-repo",
        ).toEqual(uses.map((each) => reply.bumpRuns[each] ?? "?").toSorted());
        assert(
          reply.pinned[repo] === true,
          "consumer-pinned-to-newest-release",
          `${repo} isn't pinned to the burst's newest releases`,
        );
      }

      expect(reply.echoMadeBy, "echo-names-its-run").toEqual(
        reply.bumpRuns["acme/workflows"],
      );
      expect(reply.echoQueued, "echo-queues-nothing").toEqual([]);
      assert(
        reply.echoRefusals > 0,
        "echo-refused-as-own-push",
        "the gate didn't refuse the echo as Upkeep's own push",
      );
      assert(
        reply.otherQueued.some((each) => each.startsWith("unreleased ")),
        "someone-elses-push-queues",
        `someone else's push queued ${JSON.stringify(reply.otherQueued)}`,
      );

      return;
    case "offers":
      expect(reply.a, "opencode-worker-offers-every-step").toEqual(allSteps);
      expect(reply.b, "other-worker-offers-all-but-model-check").toEqual(
        allSteps.filter((id) => id !== "model-check"),
      );
      assert(reply.aRunners > 0, "opencode-worker-runs-sessions", "no runner");
      expect(reply.bRunners, "other-worker-runs-no-sessions").toEqual(0);
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "steps",
  maxSteps: scenarios.length,
  hosts: { system },
  state: () => ({ done: [] }),
  choices(w) {
    return scenarios.flatMap((op) =>
      w.state.done.includes(op) ? [] : [choice<Act>({ op })],
    );
  },
  act(w, a) {
    w.state.done.push(a.op);
    w.hosts.system.send(a);
  },
  check(w) {
    const snap = w.snapshots.system;

    if (snap.last !== undefined) judge(snap.last);

    expect(snap.prompts, "no-model-called").toEqual(0);
    expect(snap.sessions, "no-session-started").toEqual(0);
    expect(snap.writes, "nothing-asks-github-to-change").toEqual([]);
  },
});
