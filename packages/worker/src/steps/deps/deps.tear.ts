/**
 * A Tear model of the `deps` step: its real `check` and `act` over a bare git
 * origin on `file://`, Checks' and Held's real `layerSql` over `:memory:`,
 * W3's real `CheckRunner` and an npm registry in memory. Seeded, one at a
 * time: a package releases a version that passes the project's check or one
 * that fails it, someone else pushes to the default branch, the next push
 * finds the branch moved, `act` runs held, and `check` and `act` run again.
 *
 * It checks that a release whose check fails never reaches the origin; that
 * nothing reaches the origin under `hold`; that checks never run at the base
 * the worktree started from but at a commit of the step's own; that an `act`
 * pushes at most once; and that after a clean `act`, one made on what `check`
 * saw with no release since, a second `check` finds exactly what the `act`
 * kept for an agent.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real files, outside the step under test */
import { rmSync } from "node:fs";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Held } from "@upkeep/api/held/Service";
import type { Finding } from "@upkeep/api/steps";
import { Effect, Exit, ManagedRuntime, Random, Result, Schema } from "effect";
import {
  originOf,
  outsidePush,
  sh,
  tempRoot,
  tipOn,
} from "../../checkouts/testing.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";
import {
  badPatch,
  context,
  current,
  input,
  newHttp,
  newRecording,
  newRegistry,
  packages,
  repo,
  seed,
  stepLayer,
  type Counters,
  type Pushes,
  type Recording,
} from "./testing.ts";

type Act =
  | { op: "check" }
  | { op: "act"; hold: boolean }
  | { op: "release"; name: string; bad: boolean }
  | { op: "outside" }
  | { op: "race" };

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("check"),
    findings: Schema.Number,
    failed: Schema.Boolean,
    landed: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("act"),
    hold: Schema.Boolean,
    outcome: Schema.String,
    kept: Schema.Number,
    landed: Schema.Number,
    moved: Schema.Boolean,
    clean: Schema.Boolean,
    recheck: Schema.NullOr(Schema.Number),
    atBase: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("outside") }),
]);

const decodeReply = Schema.decodeUnknownSync(Reply);

type Reply = typeof Reply.Type;

interface Seen {
  held: number;
  rechecked: number;
  pushed: number;
  kept: number;
}

interface Snap {
  readonly originBad: boolean;
  readonly pending: number;
  readonly heldOpen: number;
  readonly releases: number;
}

const newRuntime = (
  root: string,
  registry: Map<string, Array<string>>,
  recording: Recording,
  pushes: Pushes,
) => {
  const counters: Counters = { requests: 0, refused: new Set(), writes: [] };

  return ManagedRuntime.make(
    stepLayer(root, newHttp(registry, counters), recording, pushes),
  );
};

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly root: string;
  readonly registry: Map<string, Array<string>>;
  readonly pushes: Pushes;
  readonly recording: Recording;
  readonly seed: string;
  readonly calls: { n: number };
  /** Releases made so far, to number the next. */
  releases: number;
  /** What the last `check` found and `act` has yet to apply. */
  pending: ReadonlyArray<Finding> | null;
  /** A release or someone else's push since the last `check`. */
  dirty: boolean;
}

const manifest = (root: string) =>
  sh(root, ["--git-dir", originOf(root, repo), "show", "main:package.json"]);

const depsHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const root = tempRoot();
    const registry = newRegistry();
    const recording = newRecording();
    const pushes: Pushes = { landed: 0, asked: 0, races: {}, root };

    seed(root);

    return {
      runtime: newRuntime(root, registry, recording, pushes),
      root,
      registry,
      pushes,
      recording,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      releases: 0,
      pending: null,
      dirty: false,
    };
  },
  act: async (app, a): Promise<Reply> => {
    const run = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<App["runtime"]> | CurrentRun
      >,
      hold: boolean,
    ) =>
      app.runtime.runPromiseExit(
        effect.pipe(
          Effect.provideService(CurrentRun, current(hold)),
          Random.withSeed(`${app.seed}:${app.calls.n++}`),
        ),
      );

    const check = () =>
      run(Effect.result(step.check(input(), context(false))), false);

    switch (a.op) {
      case "check": {
        const before = app.pushes.landed;
        const exit = await check();

        if (!Exit.isSuccess(exit)) throw new Error("check died");

        if (Result.isSuccess(exit.value)) {
          app.pending = exit.value.success;
          app.dirty = false;
        }

        return {
          op: "check",
          findings: Result.isSuccess(exit.value)
            ? exit.value.success.length
            : 0,
          failed: Result.isFailure(exit.value),
          landed: app.pushes.landed - before,
        };
      }

      case "act": {
        const findings = app.pending ?? [];
        const before = app.pushes.landed;
        const tip = tipOn(app.root, repo, "main");
        const seen = app.recording.checked.length;
        const clean = !a.hold && !app.dirty && app.pending !== null;

        const exit = await run(
          Effect.result(step.act(findings, input(), context(a.hold))),
          a.hold,
        );

        if (!Exit.isSuccess(exit)) throw new Error("act died");

        const result = exit.value;

        const outcome = Result.isSuccess(result)
          ? result.success.outcome
          : "threw";

        const kept = Result.isSuccess(result)
          ? result.success.findings.length
          : 0;

        let recheck: number | null = null;

        if (clean && outcome !== "failed" && outcome !== "threw") {
          app.pending = null;

          const again = await check();

          if (!Exit.isSuccess(again)) throw new Error("recheck died");

          recheck = Result.isSuccess(again.value)
            ? again.value.success.length
            : -1;
        }

        return {
          op: "act",
          hold: a.hold,
          outcome,
          kept,
          landed: app.pushes.landed - before,
          moved: tipOn(app.root, repo, "main") !== tip,
          clean,
          recheck,
          atBase: app.recording.checked.slice(seen).includes(tip ?? ""),
        };
      }

      case "release": {
        app.releases += 1;
        app.dirty = true;

        const version = `1.${app.releases}.${a.bad ? badPatch : 0}`;

        app.registry.set(a.name, [
          ...(app.registry.get(a.name) ?? []),
          version,
        ]);

        return { op: "outside" };
      }

      case "outside":
        app.dirty = true;

        outsidePush(
          app.root,
          repo,
          "main",
          `note-${app.calls.n++}.txt`,
          "note\n",
          "Add a note",
        );

        return { op: "outside" };

      case "race":
        app.pushes.races[repo] = 1;

        return { op: "outside" };
    }
  },
  observe: async (app): Promise<Snap> => {
    const held = await app.runtime.runPromiseExit(
      Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
    );

    return {
      originBad: manifest(app.root).includes(`.${badPatch}"`),
      pending: app.pending?.length ?? 0,
      heldOpen: Exit.isSuccess(held) ? held.value.length : -1,
      releases: app.releases,
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, Seen, { deps: typeof depsHost }>({
  id: "deps-step",
  maxSteps: 8,
  hosts: { deps: depsHost },
  state: () => ({ held: 0, rechecked: 0, pushed: 0, kept: 0 }),
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.deps;

    const releases = packages.flatMap((name): Array<Choice<Act>> => [
      choice<Act>({ op: "release", name, bad: false }, 2),
      choice<Act>({ op: "release", name, bad: true }),
    ]);

    const pending: Array<Choice<Act>> =
      (snap?.pending ?? 0) > 0
        ? [
            choice<Act>({ op: "act", hold: false }, 5),
            choice<Act>({ op: "act", hold: true }, 2),
          ]
        : [];

    return [
      choice<Act>({ op: "check" }, 4),
      choice<Act>({ op: "outside" }),
      choice<Act>({ op: "race" }),
      ...releases,
      ...pending,
    ];
  },
  act(w, a) {
    w.hosts.deps.send(a);
  },
  reply(w, _sent, rawReply) {
    const reply = decodeReply(rawReply);

    if (reply.op === "check") {
      expect(reply.landed, "a-check-never-pushes").toEqual(0);
      assert(!reply.failed, "a-check-finds-the-repository", "check failed");

      return;
    }

    if (reply.op !== "act") return;

    assert(reply.landed <= 1, "one-push-per-act", String(reply.landed));
    expect(reply.atBase, "checks-never-run-at-the-base").toEqual(false);

    if (reply.hold) {
      w.state.held += 1;
      expect(reply.landed, "hold-pushes-nothing").toEqual(0);
      expect(reply.moved, "hold-leaves-the-origin-alone").toEqual(false);
      assert(reply.outcome !== "failed", "hold-never-fails", reply.outcome);
    }

    if (reply.landed > 0) w.state.pushed += 1;

    if (reply.kept > 0) w.state.kept += 1;

    if (reply.clean) {
      assert(
        reply.outcome === "done" ||
          reply.outcome === "nothing" ||
          reply.outcome === "held",
        "a-clean-act-succeeds",
        reply.outcome,
      );

      expect(reply.recheck, "a-second-check-finds-what-was-kept").toEqual(
        reply.kept,
      );
      w.state.rechecked += 1;
    }
  },
  check(w) {
    const snap = w.snapshots.deps;

    assert(
      !snap.originBad,
      "a-release-failing-its-checks-never-reaches-the-origin",
      "the origin has a version the project's check rejects",
    );
    assert(snap.heldOpen <= 1, "one-held-item-per-run", String(snap.heldOpen));

    if (w.state.held > 0) w.collect("held");

    if (w.state.pushed > 0) w.collect("pushed");

    if (w.state.kept > 0) w.collect("kept-for-an-agent");

    if (w.state.rechecked > 0) w.collect("clean-act-rechecked");
  },
  cover: { held: 1, pushed: 5, "kept-for-an-agent": 1 },
});
