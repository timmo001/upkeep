/**
 * A Tear model of the `labels` step: its real `check` and `act` against a
 * GitHub API held in memory and served to the real effect-gh client, a
 * manifest worktree cloned from a local `file://` git repository and read
 * through mise, and Held's real `layerSql` over `:memory:`. Seeded, one at a
 * time: someone else adds, renames or deletes a label, or a label gains or
 * loses issues, between `check` and `act`; GitHub rate limits part way
 * through; `act` runs held.
 *
 * It checks that a used label is never deleted; that nothing on GitHub
 * changes under `hold` or in `check`; that a failure is transient exactly
 * when GitHub rate limited; and that after a clean `act`, one made on what
 * `check` saw and with no rate limit, a second `check` finds nothing.
 * Overlapping actions aren't modelled: deleting a label someone has just
 * used is a race GitHub itself leaves open.
 */
import { BunServices } from "@effect/platform-bun";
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
import { layer as heldLayer } from "@upkeep/server/held/testing";
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Random,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { step } from "./index.ts";
import {
  context,
  hostLayer,
  initial,
  input,
  newFake,
  newRemotes,
  type Fake,
  type Recording,
} from "./testing.ts";

const names = [
  "Bug",
  "bugfix",
  "Docs",
  "stale",
  "wontfix",
  "chore",
  "Hacktoberfest",
  "Feature",
  "Web UI",
  "web-ui",
];

type Act =
  | { op: "check" }
  | { op: "act"; hold: boolean }
  | { op: "add"; name: string }
  | { op: "rename"; from: string; to: string }
  | { op: "delete"; name: string }
  | { op: "use"; name: string; count: number }
  | { op: "limit"; budget: number | null };

const Failure = Schema.NullOr(Schema.Struct({ transient: Schema.Boolean }));

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("check"),
    findings: Schema.Number,
    failure: Failure,
    limited: Schema.Boolean,
    writes: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("act"),
    hold: Schema.Boolean,
    outcome: Schema.String,
    failure: Failure,
    limited: Schema.Boolean,
    clean: Schema.Boolean,
    writes: Schema.Number,
    labelsTokens: Schema.Number,
    recheck: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({ op: Schema.Literal("outside") }),
]);

const decodeReply = Schema.decodeUnknownSync(Reply);

type Reply = typeof Reply.Type;

interface Seen {
  held: number;
  rechecked: number;
  limited: number;
  stale: number;
}

interface Snap {
  readonly labels: ReadonlyArray<{
    readonly name: string;
    readonly used: number;
  }>;
  readonly pending: number;
  readonly deletedUsed: ReadonlyArray<string>;
  readonly heldOpen: number;
  readonly limited: boolean;
}

const start = Date.parse("2026-03-10T12:00:00Z");

/** The step's requirements over the stand-ins and Held's real layer, on a clock set before they build. */
const newRuntime = (fake: Fake, recording: Recording) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      hostLayer(fake, recording),
      heldLayer(),
      BunServices.layer,
    ).pipe(
      Layer.provideMerge(newRemotes()),
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly fake: Fake;
  readonly recording: Recording;
  readonly seed: string;
  readonly calls: { n: number };
  /** What the last `check` found and `act` has yet to apply. */
  pending: ReadonlyArray<Finding> | null;
  /** Someone else changed GitHub since the last `check`. */
  dirty: boolean;
}

const failureOf = (result: Result.Result<unknown, { transient: boolean }>) =>
  Result.isFailure(result) ? { transient: result.failure.transient } : null;

const labelsHeld = (app: App) =>
  app.recording.uses.filter((use) => use === "labels").length;

const labelsHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const fake = newFake(initial);
    const recording: Recording = { lines: [], uses: [] };
    fake.usage.set("stale", 3);

    return {
      runtime: newRuntime(fake, recording),
      fake,
      recording,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      pending: null,
      dirty: false,
    };
  },
  act: async (app, a): Promise<Reply> => {
    const run = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<App["runtime"]>
      >,
    ) =>
      app.runtime.runPromiseExit(
        effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
      );

    const { fake } = app;
    const limited = fake.counters.budget !== null;

    const check = () => run(Effect.result(step.check(input(), context(false))));

    switch (a.op) {
      case "check": {
        const before = fake.counters.writes;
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
          failure: failureOf(exit.value),
          limited,
          writes: fake.counters.writes - before,
        };
      }

      case "act": {
        const findings = app.pending ?? [];
        const writes = fake.counters.writes;
        const tokens = labelsHeld(app);
        const clean = !a.hold && !app.dirty && !limited;

        const exit = await run(
          Effect.result(step.act(findings, input(), context(a.hold))),
        );

        if (!Exit.isSuccess(exit)) throw new Error("act died");

        const result = exit.value;

        const outcome = Result.isSuccess(result)
          ? result.success.outcome
          : "threw";

        if (Result.isSuccess(result) && outcome !== "failed" && !a.hold)
          app.pending = null;

        let recheck: number | null = null;

        if (clean && outcome !== "failed" && outcome !== "threw") {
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
          failure: failureOf(result),
          limited,
          clean,
          writes: fake.counters.writes - writes,
          labelsTokens: labelsHeld(app) - tokens,
          recheck,
        };
      }

      case "add":
        app.dirty = true;

        if (!fake.labels.has(a.name.toLowerCase()))
          fake.labels.set(a.name.toLowerCase(), {
            name: a.name,
            color: "ededed",
            description: "",
          });

        return { op: "outside" };

      case "rename": {
        app.dirty = true;

        const label = fake.labels.get(a.from.toLowerCase());

        if (label !== undefined && !fake.labels.has(a.to.toLowerCase())) {
          fake.labels.delete(a.from.toLowerCase());

          fake.labels.set(a.to.toLowerCase(), {
            name: a.to,
            color: label.color,
            description: label.description,
          });

          const used = fake.usage.get(a.from.toLowerCase());

          if (used !== undefined) {
            fake.usage.delete(a.from.toLowerCase());
            fake.usage.set(a.to.toLowerCase(), used);
          }
        }

        return { op: "outside" };
      }

      case "delete":
        app.dirty = true;
        fake.labels.delete(a.name.toLowerCase());
        fake.usage.delete(a.name.toLowerCase());

        return { op: "outside" };

      case "use":
        app.dirty = true;
        fake.usage.set(a.name.toLowerCase(), a.count);

        return { op: "outside" };

      case "limit":
        fake.counters.budget = a.budget;

        return { op: "outside" };
    }
  },
  observe: async (app): Promise<Snap> => {
    const held = await app.runtime.runPromiseExit(
      Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
    );

    return {
      labels: [...app.fake.labels.values()]
        .map((label) => ({
          name: label.name,
          used: app.fake.usage.get(label.name.toLowerCase()) ?? 0,
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
      pending: app.pending?.length ?? 0,
      deletedUsed: app.fake.counters.deletedUsed,
      heldOpen: Exit.isSuccess(held) ? held.value.length : -1,
      limited: app.fake.counters.budget !== null,
    };
  },
  close: (app) => app.runtime.dispose(),
});

export default test<Act, Seen, { labels: typeof labelsHost }>({
  id: "labels-step",
  maxSteps: 10,
  hosts: { labels: labelsHost },
  state: () => ({ held: 0, rechecked: 0, limited: 0, stale: 0 }),
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.labels;
    const present = snap?.labels ?? [];

    const base: Array<Choice<Act>> = [
      choice<Act>({ op: "check" }, 4),
      choice<Act>({ op: "limit", budget: 2 }),
      choice<Act>({ op: "limit", budget: 6 }),
      choice<Act>({ op: "limit", budget: null }),
      ...names.map((name) => choice<Act>({ op: "add", name })),
    ];

    const pending: Array<Choice<Act>> =
      (snap?.pending ?? 0) > 0
        ? [
            choice<Act>({ op: "act", hold: false }, 4),
            choice<Act>({ op: "act", hold: true }, 2),
          ]
        : [];

    const targeted = present.flatMap((label): Array<Choice<Act>> => [
      choice<Act>({ op: "delete", name: label.name }),
      choice<Act>(
        { op: "use", name: label.name, count: label.used > 0 ? 0 : 2 },
        2,
      ),
      choice<Act>({ op: "rename", from: label.name, to: "chore" }),
      choice<Act>({ op: "rename", from: label.name, to: "Feature" }),
    ]);

    return [...base, ...pending, ...targeted];
  },
  act(w, a) {
    w.hosts.labels.send(a);
  },
  reply(w, _sent, rawReply) {
    const reply = decodeReply(rawReply);

    if (reply.op === "check") {
      expect(reply.writes, "a-check-never-writes").toEqual(0);

      if (reply.failure !== null) {
        w.state.limited += 1;
        assert(reply.limited, "fails-only-under-a-rate-limit", "check failed");
        assert(
          reply.failure.transient,
          "a-rate-limit-is-transient",
          "check failed for good",
        );
      }

      return;
    }

    if (reply.op !== "act") return;

    if (reply.hold) {
      w.state.held += 1;
      expect(reply.writes, "hold-changes-nothing-on-github").toEqual(0);
      expect(reply.labelsTokens, "hold-asks-for-no-write-token").toEqual(0);
      expect(reply.outcome, "hold-holds").toEqual("held");
    }

    if (reply.failure !== null) {
      w.state.limited += 1;
      assert(reply.limited, "fails-only-under-a-rate-limit", "act failed");
      assert(
        reply.failure.transient,
        "a-rate-limit-is-transient",
        "act failed for good",
      );
    }

    if (!reply.clean && reply.outcome === "failed") w.state.stale += 1;

    if (reply.clean) {
      assert(
        reply.outcome === "done" || reply.outcome === "nothing",
        "a-clean-act-succeeds",
        reply.outcome,
      );

      expect(reply.recheck, "a-second-check-finds-nothing").toEqual(0);
      w.state.rechecked += 1;
    }
  },
  check(w) {
    const snap = w.snapshots.labels;

    expect(snap.deletedUsed, "a-used-label-is-never-deleted").toEqual([]);
    assert(snap.heldOpen <= 1, "one-held-item-per-run", String(snap.heldOpen));

    if (w.state.held > 0) w.collect("held");

    if (w.state.rechecked > 0) w.collect("clean-act-rechecked");

    if (w.state.limited > 0) w.collect("rate-limited");

    if (w.state.stale > 0) w.collect("stale-act-failed-for-good");
  },
  cover: { held: 1, "clean-act-rechecked": 5, "rate-limited": 1 },
});
