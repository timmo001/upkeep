/**
 * Stand-ins for the `labels` step's tests and Tear model, in place of the
 * worker services around it (W1's log, GitHub access and config, W4's
 * checkouts): a GitHub REST and GraphQL API held in memory, served to the real
 * `@timmo001/effect-gh` client as an `HttpClient`, and a checkout that clones a
 * real local git repository holding a manifest CLI over `file://`. The step's
 * own code, the manifest run through mise and Held's real `layerSql` are not
 * stood in for.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHub, isTransient, layerHttpClient } from "@timmo001/effect-gh";
import type { GitHubError } from "@timmo001/effect-gh";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  RunId,
} from "@upkeep/api/ids";
import {
  isBound,
  StepCall,
  StepFailed,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { LabelsConfig } from "./config.ts";
import { Host } from "./Host.ts";
import type { Entry } from "./Manifest.ts";
import type { Label } from "./plan.ts";

export const repo = Schema.decodeUnknownSync(RepoSlug)("acme/widgets");

export const manifestRepo = Schema.decodeUnknownSync(RepoSlug)(
  "timmo001/groundwork",
);

/** The step's input, bound to `repo` as Runs binds it from a firing. */
export const input = (): StepInput<"labels"> => {
  const call = StepCall.cases.labels.make({ repo });

  if (!isBound(call) || !Predicate.isTagged(call, "labels"))
    throw new Error("The labels step's repo didn't bind");

  return call;
};

export const context = (hold: boolean): StepContext => ({
  run: Schema.decodeUnknownSync(RunId)("run_1"),
  automation: Schema.decodeUnknownSync(AutomationId)("labels"),
  coordinator: Schema.decodeUnknownSync(CoordinatorId)("groundwork"),
  machine: Schema.decodeUnknownSync(MachineId)("station"),
  bindings: { repo },
  hold,
});

/** The manifest the stand-in groundwork prints for `acme/widgets`. */
export const manifest: ReadonlyArray<Entry> = [
  {
    repo,
    labels: [
      {
        name: "Bug",
        color: "d73a4a",
        description: "Something broke",
        aliases: ["bugfix", "bug-fix"],
      },
      {
        name: "Feature",
        color: "a2eeef",
        description: "Something new",
        aliases: ["enhancement"],
      },
      { name: "Docs", color: "0075ca", description: "Words about the thing" },
      {
        name: "Web UI",
        color: "ededed",
        description: "The dashboard",
        aliases: ["web-ui"],
      },
    ],
    keep: ["Hacktoberfest"],
  },
  {
    repo: "acme/other",
    labels: [{ name: "Bug", color: "d73a4a", description: "" }],
    keep: [],
  },
];

/** The labels `acme/widgets` starts with: renames, a create, a delete and one kept. */
export const initial: ReadonlyArray<Label> = [
  { name: "bugfix", color: "d73a4a", description: "Something broke" },
  { name: "enhancement", color: "a2eeef", description: "Something new" },
  { name: "wontfix", color: "ffffff", description: "" },
  { name: "stale", color: "ffffff", description: "" },
  { name: "web-ui", color: "ededed", description: "The dashboard" },
  { name: "Hacktoberfest", color: "ff7518", description: "" },
];

export interface Fake {
  /** The labels on the repository, by lower-cased name as GitHub keys them. */
  readonly labels: Map<string, Label>;
  /** Issues and pull requests carrying each label, by lower-cased name. */
  readonly usage: Map<string, number>;
  readonly counters: {
    /** Requests that changed something. */
    writes: number;
    /** Requests in all. */
    requests: number;
    /** Requests still allowed before GitHub rate limits, or none to never. */
    budget: number | null;
    /** Labels deleted while something still used them. */
    deletedUsed: Array<string>;
  };
  readonly client: HttpClient.HttpClient;
}

const key = (name: string) => name.toLowerCase();

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body?: Schema.Json,
  headers?: Record<string, string>,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    ),
  );

const LabelBody = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  new_name: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});

const GraphqlBody = Schema.Struct({
  variables: Schema.Struct({ label: Schema.String }),
});

const decoder = new TextDecoder();

const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? decoder.decode(request.body.body)
    : "{}";

/** GitHub's REST and GraphQL for one repository's labels, in memory. */
export const newFake = (labels: ReadonlyArray<Label> = []): Fake => {
  const held = new Map(labels.map((label) => [key(label.name), label]));
  const usage = new Map<string, number>();

  const counters: Fake["counters"] = {
    writes: 0,
    requests: 0,
    budget: null,
    deletedUsed: [],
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
      const { variables } = Schema.decodeUnknownSync(
        Schema.fromJsonString(GraphqlBody),
      )(textOf(request));

      const found = held.get(key(variables.label));

      return json(request, 200, {
        data: {
          repository: {
            label:
              found === undefined
                ? null
                : {
                    issues: { totalCount: usage.get(key(found.name)) ?? 0 },
                    pullRequests: { totalCount: 0 },
                  },
          },
        },
      });
    }

    const match = /^\/repos\/[^/]+\/[^/]+\/labels(?:\/(.+))?$/.exec(path);

    if (match === null) return json(request, 404, { message: "Not Found" });

    const name = match[1];

    if (request.method === "GET" && name === undefined)
      return json(request, 200, [...held.values()]);

    const body = Schema.decodeUnknownSync(Schema.fromJsonString(LabelBody))(
      textOf(request),
    );

    if (request.method === "POST" && name === undefined) {
      if (body.name === undefined || held.has(key(body.name)))
        return json(request, 422, { message: "Validation Failed" });

      counters.writes += 1;

      held.set(key(body.name), {
        name: body.name,
        color: body.color ?? "ededed",
        description: body.description ?? "",
      });

      return json(request, 201, {});
    }

    if (name === undefined) return json(request, 404, { message: "Not Found" });

    const existing = held.get(key(name));

    if (existing === undefined)
      return json(request, 404, { message: "Not Found" });

    if (request.method === "PATCH") {
      const renamed = body.new_name ?? existing.name;

      if (key(renamed) !== key(name) && held.has(key(renamed)))
        return json(request, 422, { message: "Validation Failed" });

      counters.writes += 1;
      held.delete(key(name));

      held.set(key(renamed), {
        name: renamed,
        color: body.color ?? existing.color,
        description: body.description ?? existing.description,
      });

      const count = usage.get(key(name));

      if (count !== undefined) {
        usage.delete(key(name));
        usage.set(key(renamed), count);
      }

      return json(request, 200, {});
    }

    if (request.method === "DELETE") {
      counters.writes += 1;

      if ((usage.get(key(name)) ?? 0) > 0) counters.deletedUsed.push(name);

      held.delete(key(name));
      usage.delete(key(name));

      return json(request, 204);
    }

    return json(request, 405, { message: "Method Not Allowed" });
  });

  return { labels: held, usage, counters, client };
};

/** The real effect-gh client over a fake, with the token it would send. */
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

export interface Recording {
  /** The step's run log, `<level> <text>`. */
  readonly lines: Array<string>;
  /** The use of each token the step asked for. */
  readonly uses: Array<"read" | "labels">;
}

const git = Effect.fn("labels.testing.git")(function* (
  args: ReadonlyArray<string>,
  cwd: string | undefined,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* spawner.string(
    ChildProcess.make(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { cwd, stdin: "ignore" },
    ),
  );
});

export interface RemoteOptions {
  /** The manifest the CLI prints, by default `manifest`. */
  readonly entries?: ReadonlyArray<Entry>;
  /** What the CLI prints instead, whatever it is. */
  readonly output?: string;
  /** The CLI writes this to stderr and exits 3. */
  readonly failure?: string;
}

const cli = (output: string, failure: string | undefined) =>
  failure === undefined
    ? `console.log(${JSON.stringify(output)});\n`
    : `console.error(${JSON.stringify(failure)});\nprocess.exit(3);\n`;

/** The folder holding the stand-in groundwork's git repository. */
export class Remotes extends Context.Service<
  Remotes,
  { readonly dir: string }
>()("@upkeep/worker/steps/labels/testing/Remotes") {}

/**
 * A real git repository for `manifestRepo` in a temporary folder, holding the
 * conventions package's `labels --all` CLI, removed when the layer is.
 */
export const newRemotes = (options: RemoteOptions = {}) =>
  Layer.effect(
    Remotes,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "upkeep-labels-",
      });

      const root = `${dir}/${manifestRepo}`;

      const conventions = `${root}/packages/conventions`;

      yield* fs.makeDirectory(`${conventions}/src`, { recursive: true });

      // As groundwork pins its Bun, so the manifest's `mise exec` finds one on
      // a machine with no global default for it, such as a CI runner
      yield* fs.writeFileString(
        `${root}/mise.toml`,
        `[tools]\nbun = "${process.versions.bun}"\n`,
      );

      yield* fs.writeFileString(
        `${conventions}/src/cli.ts`,
        cli(
          options.output ?? JSON.stringify(options.entries ?? manifest),
          options.failure,
        ),
      );

      yield* git(["init", "--quiet"], root);
      yield* git(["add", "-A"], root);
      yield* git(["commit", "--quiet", "-m", "manifest"], root);

      return Remotes.of({ dir });
    }),
  ).pipe(Layer.provide(BunServices.layer));

const failed = (message: string, transient: boolean) =>
  new StepFailed({ step: "labels", message, transient });

const failureOf = (error: GitHubError) =>
  failed(
    Predicate.isTagged(error, "GitHubHttpError")
      ? `GitHub answered ${error.status}: ${error.message}`
      : error._tag,
    isTransient(error),
  );

/** The `Host` over a fake, a real clone of the `Remotes` and the log kept in `recording`. */
export const hostLayer = (fake: Fake, recording: Recording) =>
  Layer.effect(
    Host,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const remotes = yield* Remotes;
      const client = yield* clientOf(fake);

      const line = (level: string) => (text: string) =>
        Effect.sync(() => {
          recording.lines.push(`${level} ${text}`);
        });

      const checkout = (target: {
        readonly repo: RepoSlug;
        readonly name: string;
      }) =>
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({
            prefix: `upkeep-${target.name}-`,
          });

          const path = `${dir}/checkout`;

          // A `.git` file, as a worktree has, which says what mise trusts
          yield* git(
            [
              "clone",
              "--quiet",
              `--separate-git-dir=${dir}/git`,
              `file://${remotes.dir}/${target.repo}`,
              path,
            ],
            undefined,
          );

          return { path };
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
          Effect.mapError((error) => failed(error.message, false)),
        );

      return Host.of({
        log: {
          info: line("info"),
          warn: line("warn"),
          error: line("error"),
        },
        github: ({ use }) =>
          Effect.sync(() => {
            recording.uses.push(use);

            return client;
          }),
        failure: failureOf,
        config: Effect.succeed(Schema.decodeUnknownSync(LabelsConfig)({})),
        checkout,
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));
