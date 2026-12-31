/**
 * Waiting out an outage. When an agent's session fails to start or ends in an
 * error, the parts of GitHub it uses and OpenCode's registration are probed
 * with a small read each; a part that doesn't answer is down, and the run
 * waits for it (every minute, for up to two hours) rather than failing.
 * Nothing is probed before a step starts, so nothing healthy waits. A spent
 * rate limit is an answer, and a request that never left the machine (no
 * token) says nothing about GitHub.
 */
import {
  Api,
  GitHub,
  GitHubTimeoutError,
  Graphql,
  isRateLimited,
  isTransient,
  type GitHubError,
} from "@timmo001/effect-gh";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { SessionId } from "@upkeep/api/ids";
import { gitEnv } from "../../checkouts/Git.ts";
import { GitHubAccess, tokenFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { OpenCodeAccess, Waiting } from "./OpenCodeAccess.ts";

export const parts = ["git", "rest", "graphql", "pulls"] as const;

export type Part = (typeof parts)[number];

const names: Readonly<Record<Part, string>> = {
  git: "Git",
  rest: "REST API",
  graphql: "GraphQL API",
  pulls: "Pull requests",
};

export const Outage = Schema.TaggedUnion({
  GitHub: { part: Schema.Literals(parts) },
  OpenCode: {},
});

export type Outage = typeof Outage.Type;

export const nameOf = (outage: Outage) =>
  Outage.match(outage, {
    GitHub: ({ part }) => `GitHub's ${names[part]}`,
    OpenCode: () => "OpenCode",
  });

export const checkEvery = Duration.minutes(1);

export const maxWait = Duration.hours(2);

/** A public repository every probe reads, so a probe never depends on what the login can see. */
const checked = "cli/cli";

const timeout = Duration.seconds(30);

/** Whether GitHub gave no answer, as opposed to refusing or limiting a request. */
const unanswered = (error: GitHubError) =>
  !isRateLimited(error) &&
  isTransient(error) &&
  Option.isNone(tokenFailure(error));

const answered = <A, R>(request: Effect.Effect<A, GitHubError, R>) =>
  request.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new GitHubTimeoutError({ timeoutMs: 30_000 })),
    }),
  );

const gitReaches = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(
        "git",
        ["ls-remote", `https://github.com/${checked}`, "HEAD"],
        {
          stdin: "ignore",
          detached: true,
          forceKillAfter: "2 seconds",
          extendEnv: true,
          env: { ...gitEnv(), GIT_TERMINAL_PROMPT: "0" },
        },
      ),
    );

    const [, , exitCode] = yield* Effect.all(
      [
        Stream.runDrain(handle.stdout),
        Stream.runDrain(handle.stderr),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    return Number(exitCode) === 0;
  }),
).pipe(
  Effect.timeoutOrElse({
    duration: timeout,
    orElse: () => Effect.succeed(false),
  }),
  // A git that can't start says nothing about GitHub
  Effect.orElseSucceed(() => true),
);

/** Whether a part of GitHub answers, as the machine's own login. */
export const probe = (
  part: Part,
): Effect.Effect<
  boolean,
  never,
  GitHub | ChildProcessSpawner.ChildProcessSpawner
> => {
  if (part === "git") return gitReaches;

  const request =
    part === "graphql"
      ? answered(
          Graphql.query(
            "query { rateLimit { remaining } }",
            undefined,
            Schema.Unknown,
          ),
        )
      : answered(
          Api.empty({
            endpoint:
              part === "rest"
                ? `repos/${checked}`
                : `repos/${checked}/pulls?per_page=1`,
            method: "GET",
          }),
        );

  return request.pipe(
    Effect.as(true),
    Effect.catch((error) => Effect.succeed(!unanswered(error))),
  );
};

export interface Probes {
  readonly github: (part: Part) => Effect.Effect<boolean>;
  readonly opencode: Effect.Effect<boolean>;
}

export interface Interface {
  /** The first part that doesn't answer, checking them side by side. */
  readonly down: () => Effect.Effect<Option.Option<Outage>>;
  /**
   * Waits out an outage of what an agent run uses, its session when it has
   * one: `up` when nothing was down, `back` once what was is back, `down`
   * when it's still down after two hours.
   */
  readonly waitOut: (
    what: string,
    session?: SessionId,
  ) => Effect.Effect<"up" | "back" | "down", never, CurrentRun>;
}

export class Outages extends Context.Service<Outages, Interface>()(
  "@upkeep/worker/agents/run/Outages",
) {}

export const layerOf = (probes: Probes) =>
  Layer.effect(
    Outages,
    Effect.gen(function* () {
      const runLog = yield* RunLog;

      const alive = (outage: Outage) =>
        Outage.match(outage, {
          OpenCode: () => probes.opencode,
          GitHub: ({ part }) => probes.github(part),
        });

      const down = Effect.fn("Outages.down")(function* () {
        const candidates: ReadonlyArray<Outage> = [
          Outage.cases.OpenCode.make({}),
          ...parts.map((part) => Outage.cases.GitHub.make({ part })),
        ];

        const up = yield* Effect.forEach(candidates, alive, {
          concurrency: "unbounded",
        });

        return Option.fromUndefinedOr(
          candidates.find((_, index) => !up[index]),
        );
      });

      const waitOut = Effect.fn("Outages.waitOut")(function* (
        what: string,
        session?: SessionId,
      ) {
        const { run } = yield* CurrentRun;

        const waiting = Effect.provideService(Waiting, {
          run: run.id,
          session,
        });

        const found = yield* waiting(down());

        if (Option.isNone(found)) return "up" as const;

        const outage = found.value;

        yield* runLog.warn(
          `${what}: ${nameOf(outage)} isn't answering, so waiting up to ${Duration.format(maxWait)} for it`,
        );

        const until =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(maxWait);

        for (;;) {
          const now = yield* Clock.currentTimeMillis;

          if (now >= until) return "down" as const;

          yield* Effect.sleep(
            Duration.min(checkEvery, Duration.millis(until - now)),
          );

          if (yield* waiting(alive(outage))) {
            yield* runLog.info(`${nameOf(outage)} is back`);

            return "back" as const;
          }
        }
      });

      return Outages.of({ down, waitOut });
    }),
  );

/** The real probes: GitHub through the machine's login and OpenCode's registration. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const access = yield* GitHubAccess;
    const opencode = yield* OpenCodeAccess;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const client = yield* access.asUser();

    return layerOf({
      github: (part) =>
        probe(part).pipe(
          Effect.provideService(GitHub, client),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        ),
      opencode: opencode.available(),
    });
  }),
);
