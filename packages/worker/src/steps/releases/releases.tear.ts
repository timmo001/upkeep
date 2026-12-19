/**
 * A Tear model of the `releases` step's `released` mode: its real `check` and
 * `act` against a GitHub API held in memory (batched GraphQL and REST) and
 * the real Runs, Log, Held, Coordinators, Automations and Infra on
 * `layerSql` over `:memory:`, with the worker's real step state. Seeded, one
 * at a time: releases appear (stable and prerelease, in either repository),
 * time passes, a run fails part way through its emits, the cursor is lost,
 * GraphQL goes down so the step reads over REST, and GitHub rate limits.
 *
 * Against a small model of what each cursor should be, it checks that a check
 * finds exactly the latest stable release and the newest prerelease newer
 * than the cursor (with none, only those from the last 24 hours, so a lost
 * cursor never emits anything older); that a clean act emits each of them
 * once; that no release is emitted twice unless a run failed part way or its
 * cursor was lost; and that a failure is transient exactly when GitHub rate
 * limited. Releases are a second apart, since the cursor is a timestamp.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Runs } from "@upkeep/api/runs/Service";
import type { Finding } from "@upkeep/api/steps";
import { start } from "@upkeep/server/runs/testing";
import { Effect, Exit, ManagedRuntime, Random, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { actReleased, checkReleased } from "./index.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import {
  context,
  input,
  layer,
  newFake,
  repoNames,
  run,
  type Fake,
} from "./testing.ts";

type Act =
  | { op: "publish"; repo: string; prerelease: boolean; stale: boolean }
  | { op: "advance"; hours: number }
  | { op: "check" }
  | { op: "act"; crash: boolean }
  | { op: "lose"; repo: string }
  | { op: "graphql"; down: boolean }
  | { op: "limit"; limited: boolean };

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("check"),
    keys: Schema.Array(Schema.String),
    failure: Schema.NullOr(Schema.Struct({ transient: Schema.Boolean })),
    limited: Schema.Boolean,
    rest: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("act"),
    ok: Schema.Boolean,
    emitted: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("outside"),
    tag: Schema.String,
    at: Schema.Number,
  }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Rel {
  readonly tag: string;
  readonly prerelease: boolean;
  readonly at: number;
}

interface Seen {
  acted: number;
  crashed: number;
  lost: number;
  rest: number;
  limited: number;
  model: Model;
}

interface Model {
  now: number;
  /** Each repository's releases, newest first. */
  releases: Record<string, Array<Rel>>;
  /** Where each cursor should be, or none. */
  cursor: Record<string, number | undefined>;
  /** What the last check found and act has yet to emit. */
  pending: Array<string> | null;
  emitted: Record<string, number>;
  /** Repositories a release may be emitted twice for: a run failed or the cursor was lost. */
  repeat: Array<string>;
  limited: boolean;
}

interface Snap {
  readonly pending: number;
}

const day = 24 * 60 * 60 * 1000;

const keyOf = (repo: string, tag: string) => `release:${repo}@${tag}`;

/** The latest stable release and the newest prerelease, as the step reads them. */
const picks = (model: Model, repo: string) => {
  const all = model.releases[repo] ?? [];

  return [
    all.find((each) => !each.prerelease),
    all.find((each) => each.prerelease),
  ].flatMap((each) => (each === undefined ? [] : [each]));
};

const fresh = (model: Model, repo: string) =>
  picks(model, repo).filter(
    (each) => each.at > (model.cursor[repo] ?? model.now - day),
  );

const newRuntime = (fake: Fake) => ManagedRuntime.make(layer(fake));

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly fake: Fake;
  readonly seed: string;
  readonly calls: { n: number };
  now: number;
  published: number;
  pending: ReadonlyArray<Finding> | null;
  emitted: Array<string>;
  dieAfter: number | null;
}

const releasesHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const fake = newFake();

    return {
      runtime: newRuntime(fake),
      fake,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      now: start,
      published: 0,
      pending: null,
      emitted: [],
      dieAfter: null,
    };
  },
  act: async (app, a): Promise<Reply> => {
    const exec = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<App["runtime"]> | CurrentRun
      >,
    ) =>
      app.runtime.runPromiseExit(
        effect.pipe(
          Effect.provideService(CurrentRun, run()),
          Random.withSeed(`${app.seed}:${app.calls.n++}`),
        ),
      );

    const advance = async (ms: number) => {
      const exit = await exec(TestClock.adjust(ms));

      if (!Exit.isSuccess(exit)) throw new Error("the clock didn't move");

      app.now += ms;
    };

    switch (a.op) {
      case "publish": {
        await advance(1000);
        app.published += 1;

        const tag = `v${app.published}`;

        const publishedAt = app.now - (a.stale ? 30 * 60 * 60 * 1000 : 0);

        app.fake.repos.get(a.repo)?.releases.unshift({
          tag,
          prerelease: a.prerelease,
          publishedAt,
        });
        app.fake.repos
          .get(a.repo)
          ?.releases.sort((x, y) => y.publishedAt - x.publishedAt);

        return { op: "outside", tag, at: publishedAt };
      }

      case "advance":
        await advance(a.hours * 60 * 60 * 1000);

        return { op: "outside", tag: "", at: app.now };

      case "check": {
        const limited = app.fake.counters.budget !== null;
        const before = app.fake.counters.graphql;
        const down = app.fake.counters.graphqlDown;

        const exit = await exec(
          Effect.result(checkReleased(input(), context(false))),
        );

        if (!Exit.isSuccess(exit)) throw new Error("check died");

        const result = exit.value;

        if (Result.isSuccess(result)) app.pending = result.success;

        return {
          op: "check",
          keys: Result.isSuccess(result)
            ? result.success.map((finding) => finding.key)
            : [],
          failure: Result.isFailure(result)
            ? { transient: result.failure.transient }
            : null,
          limited,
          rest: down && app.fake.counters.graphql > before,
        };
      }

      case "act": {
        app.emitted = [];
        app.dieAfter = a.crash ? 1 : null;

        const wrapped = Effect.gen(function* () {
          const runs = yield* Runs;

          return Runs.of({
            ...runs,
            emit: (event) =>
              Effect.suspend(() => {
                if (app.dieAfter !== null && app.emitted.length >= app.dieAfter)
                  return Effect.die("the run failed part way");

                app.emitted.push(`${event.repo}@${event.version}`);

                return runs.emit(event);
              }),
          });
        });

        const exit = await exec(
          actReleased(app.pending ?? [], context(false)).pipe(
            Effect.provideServiceEffect(Runs, wrapped),
          ),
        );

        if (Exit.isSuccess(exit)) app.pending = null;

        return { op: "act", ok: Exit.isSuccess(exit), emitted: app.emitted };
      }

      case "lose": {
        await exec(
          StepState.use((state) => state.remove(`released:${a.repo}`)),
        );

        return { op: "outside", tag: "", at: app.now };
      }

      case "graphql":
        app.fake.counters.graphqlDown = a.down;

        return { op: "outside", tag: "", at: app.now };

      case "limit":
        app.fake.counters.budget = a.limited ? 0 : null;

        return { op: "outside", tag: "", at: app.now };
    }
  },
  observe: async (app): Promise<Snap> => ({
    pending: app.pending?.length ?? 0,
  }),
  close: (app) => app.runtime.dispose(),
});

export default test<Act, Seen, { releases: typeof releasesHost }>({
  id: "releases-step",
  maxSteps: 16,
  hosts: { releases: releasesHost },
  state: () => ({
    acted: 0,
    crashed: 0,
    lost: 0,
    rest: 0,
    limited: 0,
    model: {
      now: start,
      releases: {},
      cursor: {},
      pending: null,
      emitted: {},
      repeat: [],
      limited: false,
    },
  }),
  choices(w): Array<Choice<Act>> {
    const pending = (w.snapshots.releases?.pending ?? 0) > 0;

    return [
      ...repoNames.flatMap((repo): Array<Choice<Act>> => [
        choice<Act>(
          { op: "publish", repo, prerelease: false, stale: false },
          3,
        ),
        choice<Act>({ op: "publish", repo, prerelease: false, stale: true }),
        choice<Act>({ op: "publish", repo, prerelease: true, stale: false }),
        choice<Act>({ op: "lose", repo }),
      ]),
      choice<Act>({ op: "advance", hours: 1 }),
      choice<Act>({ op: "check" }, 5),
      choice<Act>({ op: "graphql", down: true }),
      choice<Act>({ op: "graphql", down: false }),
      choice<Act>({ op: "limit", limited: true }),
      choice<Act>({ op: "limit", limited: false }, 2),
      ...(pending
        ? [
            choice<Act>({ op: "act", crash: false }, 5),
            choice<Act>({ op: "act", crash: true }, 2),
          ]
        : []),
    ];
  },
  act(w, a) {
    w.hosts.releases.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply);
    const model = w.state.model;
    const action = sent.action;

    if (reply.op === "outside") {
      if (action.op === "publish") {
        model.releases[action.repo] = [
          { tag: reply.tag, prerelease: action.prerelease, at: reply.at },
          ...(model.releases[action.repo] ?? []),
        ].sort((x, y) => y.at - x.at);
        model.now += 1000;
      }

      if (action.op === "advance") model.now = reply.at;

      if (action.op === "limit") model.limited = action.limited;

      if (action.op === "lose") {
        model.cursor[action.repo] = undefined;
        model.repeat.push(action.repo);
        w.state.lost += 1;
      }

      return;
    }

    if (reply.op === "check") {
      if (reply.failure !== null) {
        w.state.limited += 1;
        assert(reply.limited, "fails-only-under-a-rate-limit", "check failed");
        assert(
          reply.failure.transient,
          "a-rate-limit-is-transient",
          "check failed for good",
        );

        return;
      }

      assert(!reply.limited, "a-rate-limited-check-fails", "it succeeded");

      if (reply.rest) w.state.rest += 1;

      const expected = repoNames.flatMap((repo) =>
        fresh(model, repo).map((each) => keyOf(repo, each.tag)),
      );

      expect(
        reply.keys.toSorted(),
        "a-check-finds-the-releases-newer-than-the-cursor",
      ).toEqual(expected.toSorted());

      for (const repo of repoNames)
        if (
          model.cursor[repo] === undefined &&
          fresh(model, repo).length === 0 &&
          picks(model, repo).length > 0
        )
          model.cursor[repo] = Math.max(
            ...picks(model, repo).map((each) => each.at),
          );

      model.pending = [...reply.keys];

      return;
    }

    // act
    const pending = model.pending ?? [];

    if (reply.ok) {
      expect(
        reply.emitted.map((each) => `release:${each}`),
        "a-clean-act-emits-each-once",
      ).toEqual(pending);
      w.state.acted += 1;
    } else {
      w.state.crashed += 1;

      for (const key of pending)
        model.repeat.push(key.slice("release:".length).split("@")[0] ?? "");
    }

    for (const each of reply.emitted) {
      const key = `release:${each}`;

      model.emitted[key] = (model.emitted[key] ?? 0) + 1;

      assert(
        (model.emitted[key] ?? 0) < 2 ||
          model.repeat.includes(each.split("@")[0] ?? ""),
        "no-release-is-emitted-twice-with-its-cursor",
        key,
      );
    }

    if (reply.ok) {
      for (const repo of repoNames) {
        const moved = pending
          .filter((key) => key.startsWith(`release:${repo}@`))
          .flatMap((key) => {
            const tag = key.slice(`release:${repo}@`.length);

            const found = (model.releases[repo] ?? []).find(
              (each) => each.tag === tag,
            );

            return found === undefined ? [] : [found.at];
          });

        if (moved.length > 0) model.cursor[repo] = Math.max(...moved);
      }

      model.pending = null;
    }
  },
  check(w) {
    if (w.state.acted > 0) w.collect("acted");

    if (w.state.crashed > 0) w.collect("crashed-act");

    if (w.state.lost > 0) w.collect("lost-cursor");

    if (w.state.rest > 0) w.collect("rest-fallback");

    if (w.state.limited > 0) w.collect("rate-limited");
  },
  cover: { acted: 5, "crashed-act": 1, "lost-cursor": 1, "rest-fallback": 1 },
});
