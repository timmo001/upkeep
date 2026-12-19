/**
 * Tear model of the Work service's branch claims, over its real `layerSql` on
 * S1's `:memory:` store with the real Log, a test clock and a `Random` seeded
 * per call, so a replay makes the same ids. Seeded, overlapping `workOn`,
 * `claimForRun`, `release` and `update` to `done` from a few pieces of work
 * and runs on a few branches.
 *
 * Invariants: a branch has at most one holder (exactly one of work or run); a
 * `workOn` against a branch held by other work fails with `BranchClaimed`,
 * against one held by a run with `ShepherdFixRunning`; a holder repeating its
 * claim succeeds; no claim outlives its work reaching `done`. In a step of
 * one action the outcome is exactly what the claims before it say; in an
 * overlapping step only what holds in every order is asserted, since the
 * actions can land in any order.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import {
  CoordinatorId,
  MachineId,
  RepoSlug,
  RunId,
  WorkId,
} from "@upkeep/api/ids";
import { type BranchClaim } from "@upkeep/api/work/Schema";
import { Service } from "@upkeep/api/work/Service";
import { Effect, Layer, ManagedRuntime, Random } from "effect";
import { TestClock } from "effect/testing";
import { layer } from "./testing.ts";

const repo = RepoSlug.make("o/r");
const machine = MachineId.make("m");
const works = [0, 1, 2] as const;
const runs = ["r0", "r1"] as const;
const branches = ["b0", "b1"] as const;

type Act =
  | { op: "workOn"; work: number; branch: string }
  | { op: "claimForRun"; run: string; branch: string }
  | { op: "release"; branch: string }
  | { op: "done"; work: number };

/** Who holds a branch: a piece of work by its index, or a run. */
interface Holder {
  work?: number;
  run?: string;
}

type Reply =
  | { ok: true; branch: string; holder: Holder }
  | { ok: false; error: "BranchClaimed"; holder: Holder }
  | { ok: false; error: "ShepherdFixRunning"; run: string }
  | { ok: true; done: true }
  | { ok: true; released: true };

interface Claim extends Holder {
  branch: string;
}

interface Snap {
  claims: Claim[];
  done: number[];
}

interface State {
  /** The claims at rest before each step, by step. */
  pre: Record<string, Claim[]>;
  /** How many actions each step sent. */
  sent: Record<string, number>;
  /** Steps in which each piece of work was marked done, and ones it was claimed in. */
  doneStep: Record<string, number>;
  claimStep: Record<string, number[]>;
  /** Work whose claim may legitimately outlive done: claimed in the step it finished. */
  overlapped: number[];
}

interface App {
  runtime: ManagedRuntime.ManagedRuntime<Service, unknown>;
  ids: ReadonlyArray<WorkId>;
  seed: string;
  calls: { n: number };
}

/** Runs one call with a `Random` seeded by the trial and the call's turn, so a replay makes the same ids. */
const on = <A>(app: App, effect: Effect.Effect<A, never, Service>) =>
  app.runtime.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const holderOf = (app: App, claim: BranchClaim) => {
  const holder: Holder = {};

  if (claim.work !== undefined) holder.work = app.ids.indexOf(claim.work);

  if (claim.run !== undefined) holder.run = claim.run;

  return holder;
};

const won = (app: App, claim: BranchClaim): Reply => ({
  ok: true,
  branch: claim.branch,
  holder: holderOf(app, claim),
});

const refused = (app: App, claim: BranchClaim): Reply => ({
  ok: false,
  error: "BranchClaimed",
  holder: holderOf(app, claim),
});

const work = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const runtime = ManagedRuntime.make(
      layer.pipe(Layer.provideMerge(TestClock.layer())),
    );

    const ids = await runtime.runPromise(
      Effect.gen(function* () {
        const service = yield* Service;
        const made: Array<WorkId> = [];

        for (const index of works) {
          const created = yield* service.create({
            kind: "task",
            title: `Work ${index}`,
            stages: [],
            coordinator: CoordinatorId.make("general"),
          });

          made.push(created.id);
        }

        return made;
      }).pipe(Random.withSeed(`${ctx.seed}:open`)),
    );

    return { runtime, ids, seed: ctx.seed.toString(), calls: { n: 0 } };
  },
  act: (app, action) =>
    on(
      app,
      Effect.gen(function* () {
        const service = yield* Service;

        switch (action.op) {
          case "workOn":
            return yield* service
              .workOn({
                work: app.ids[action.work] ?? WorkId.make("missing"),
                repo,
                branch: action.branch,
              })
              .pipe(
                Effect.map((claim) => won(app, claim)),
                Effect.catchTags({
                  BranchClaimed: (error) =>
                    Effect.succeed(refused(app, error.claim)),
                  ShepherdFixRunning: (error): Effect.Effect<Reply> =>
                    Effect.succeed({
                      ok: false,
                      error: "ShepherdFixRunning",
                      run: error.run,
                    }),
                  WorkNotFound: Effect.die,
                }),
              );
          case "claimForRun":
            return yield* service
              .claimForRun({
                repo,
                branch: action.branch,
                run: RunId.make(action.run),
                machine,
              })
              .pipe(
                Effect.map((claim) => won(app, claim)),
                Effect.catchTag("BranchClaimed", (error) =>
                  Effect.succeed(refused(app, error.claim)),
                ),
              );
          case "release":
            yield* service.release({ repo, branch: action.branch });

            return { ok: true, released: true };
          case "done":
            yield* service
              .update({
                work: app.ids[action.work] ?? WorkId.make("missing"),
                patch: { state: "done" },
              })
              .pipe(Effect.orDie);

            return { ok: true, done: true };
        }
      }),
    ),
  observe: (app) =>
    on(
      app,
      Effect.gen(function* () {
        const service = yield* Service;
        const claims = yield* service.claims({});
        const finished = yield* service.list({ states: ["done"] });

        return {
          claims: claims.map((claim) => ({
            branch: claim.branch,
            ...holderOf(app, claim),
          })),
          done: finished
            .map((item) => app.ids.indexOf(item.id))
            .toSorted((a, b) => a - b),
        };
      }),
    ),
  close: (app) => app.runtime.dispose(),
});

const holds = (claims: ReadonlyArray<Claim>, branch: string) =>
  claims.find((claim) => claim.branch === branch);

const holderFrom = (claim: Claim) => {
  const holder: Holder = {};

  if (claim.work !== undefined) holder.work = claim.work;

  if (claim.run !== undefined) holder.run = claim.run;

  return holder;
};

export default test<Act, State, { work: typeof work }>({
  id: "work-claims",
  maxSteps: 25,
  concurrency: 3,
  hosts: { work },
  state: () => ({
    pre: {},
    sent: {},
    doneStep: {},
    claimStep: {},
    overlapped: [],
  }),
  choices(w): Choice<Act>[] {
    const done = w.snapshots.work.done;
    const live = works.filter((index) => !done.includes(index));
    const out: Choice<Act>[] = [];

    for (const index of live) {
      for (const branch of branches) {
        out.push(choice<Act>({ op: "workOn", work: index, branch }, 3));
      }
    }

    for (const run of runs) {
      for (const branch of branches) {
        out.push(choice<Act>({ op: "claimForRun", run, branch }, 2));
      }
    }

    for (const branch of branches)
      out.push(choice<Act>({ op: "release", branch }));

    for (const index of live)
      out.push(choice<Act>({ op: "done", work: index }));

    return out;
  },
  act(w, a) {
    const step = String(w.step);

    w.state.pre[step] = w.snapshots.work.claims;
    w.state.sent[step] = (w.state.sent[step] ?? 0) + 1;

    if (a.op === "done") {
      w.state.doneStep[String(a.work)] = w.step;

      if (w.state.claimStep[String(a.work)]?.includes(w.step)) {
        w.state.overlapped.push(a.work);
      }
    }

    if (a.op === "workOn") {
      w.state.claimStep[String(a.work)] = [
        ...(w.state.claimStep[String(a.work)] ?? []),
        w.step,
      ];

      if (w.state.doneStep[String(a.work)] === w.step)
        w.state.overlapped.push(a.work);
    }

    w.hosts.work.send(a);
  },
  reply(w, sent, r: Reply) {
    const a = sent.action;
    const before = w.state.pre[String(sent.step)] ?? [];
    const alone = w.state.sent[String(sent.step)] === 1;

    if (a.op === "workOn") {
      if (r.ok && "holder" in r) {
        assert(
          r.holder.work === a.work,
          "workOn-wins-only-for-itself",
          `got ${JSON.stringify(r.holder)}`,
        );
      } else if (!r.ok && r.error === "BranchClaimed") {
        assert(
          r.holder.work !== undefined && r.holder.work !== a.work,
          "branch-claimed-names-other-work",
          JSON.stringify(r.holder),
        );
      } else if (!r.ok) {
        assert(r.run !== undefined, "fix-running-names-its-run");
      }

      if (alone) {
        const held = holds(before, a.branch);

        if (held?.run !== undefined) {
          expect(r, "workOn-against-a-run").toEqual({
            ok: false,
            error: "ShepherdFixRunning",
            run: held.run,
          });
        } else if (held?.work !== undefined && held.work !== a.work) {
          expect(r, "workOn-against-other-work").toEqual({
            ok: false,
            error: "BranchClaimed",
            holder: { work: held.work },
          });
        } else {
          expect(r, "workOn-free-or-own").toEqual({
            ok: true,
            branch: a.branch,
            holder: { work: a.work },
          });
        }
      }
    }

    if (a.op === "claimForRun") {
      if (r.ok && "holder" in r) {
        assert(
          r.holder.run === a.run,
          "claimForRun-wins-only-for-itself",
          JSON.stringify(r.holder),
        );
      } else if (!r.ok && r.error === "BranchClaimed") {
        assert(
          r.holder.work !== undefined || r.holder.run !== a.run,
          "claimForRun-refused-by-someone-else",
          JSON.stringify(r.holder),
        );
      }

      if (alone) {
        const held = holds(before, a.branch);

        if (held === undefined || held.run === a.run) {
          expect(r, "claimForRun-free-or-own").toEqual({
            ok: true,
            branch: a.branch,
            holder: { run: a.run },
          });
        } else {
          expect(r, "claimForRun-held-by-other").toEqual({
            ok: false,
            error: "BranchClaimed",
            holder: holderFrom(held),
          });
        }
      }
    }
  },
  check(w) {
    const { claims, done } = w.snapshots.work;
    const seen = new Set<string>();

    for (const claim of claims) {
      assert(!seen.has(claim.branch), "one-holder-per-branch", claim.branch);
      seen.add(claim.branch);
      assert(
        (claim.work === undefined) !== (claim.run === undefined),
        "exactly-one-of-work-or-run",
        JSON.stringify(claim),
      );

      if (claim.work !== undefined && done.includes(claim.work)) {
        assert(
          w.state.overlapped.includes(claim.work),
          "no-claim-outlives-done",
          `${claim.branch} is held by finished work ${claim.work}`,
        );
      }
    }
  },
});
