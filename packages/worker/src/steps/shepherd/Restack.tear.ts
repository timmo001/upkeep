/**
 * A Tear model of Shepherd's restack over real `git` in a temporary
 * directory, with a bare origin on `file://` holding `main` and a three layer
 * stack (`l1` on `main`, `l2` on `l1`, `l3` on `l2`): seeded actions of
 * commits landing on the trunk, someone else committing on a layer, a trunk
 * commit that conflicts with a layer, and the restack itself (mirror,
 * worktree, local branches, restack bottom first, judge, atomic leased push)
 * with someone pushing a layer between its reading and its push.
 *
 * In a concurrent round, what others push lands first, then restacks run one
 * at a time: they share a mirror, and the push they race is the one
 * `race` sets up. Restack is plain git, so there is no `gh stack` for it to
 * miss.
 *
 * It checks that each layer keeps exactly its own patch after a restack, and
 * the judge finds nothing the rebase changed; that the push lands every
 * branch or none; that a branch pushed meanwhile is never overwritten, and a
 * push that would move it is refused; and that nothing anyone else committed
 * is lost from the origin.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real git and files, outside the code under test */
import { cpSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { RunId } from "@upkeep/api/ids";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Path,
  Predicate,
  Random,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Checkouts, Whose } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import {
  layer,
  layerApp,
  originOf,
  outsidePush,
  removeRoot,
  repoSlug,
  seedOrigin,
  sh,
  start,
  tempRoot,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import * as Restack from "./Restack.ts";

const repoName = "acme/stack";

const layers = ["l1", "l2", "l3"] as const;

type Race = 0 | 1 | 2 | 3;

type Act =
  | { op: "trunk"; conflict: boolean }
  | { op: "layer"; n: 1 | 2 | 3 }
  | { op: "restack"; race: Race };

const Reply = Schema.Struct({
  op: Schema.String,
  result: Schema.String,
  judged: Schema.optionalKey(Schema.Number),
  ownPatch: Schema.optionalKey(Schema.Boolean),
  atomic: Schema.optionalKey(Schema.Boolean),
  inStep: Schema.optionalKey(Schema.Boolean),
  racerKept: Schema.optionalKey(Schema.Boolean),
  racedOnMoving: Schema.optionalKey(Schema.Boolean),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

const decodeRun = Schema.decodeUnknownSync(RunId);

interface Snap {
  readonly conflicting: boolean;
  readonly branches: ReadonlyArray<string>;
  readonly lost: number;
  readonly ownIntact: boolean;
  readonly credited: number;
}

interface Written {
  readonly file: string;
  readonly content: string;
}

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly root: string;
  readonly seed: string;
  readonly calls: { n: number };
  readonly counter: { n: number };
  /** What others committed, by the layer it went on; 0 is the trunk. */
  readonly written: Map<number, Array<Written>>;
}

const makeRuntime = (root: string) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      layer(root, { now: start, auth: layerApp }),
      BunServices.layer,
    ),
  );

const on = <A, E>(
  app: App,
  effect: Effect.Effect<
    A,
    E,
    | Checkouts
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const bare = (app: App) => originOf(app.root, repoName);

const tipsOf = (app: App) =>
  ["main", ...layers].map((branch) => tipOn(app.root, repoName, branch) ?? "");

const contentAt = (app: App, branch: string, file: string) => {
  try {
    return sh(bare(app), ["show", `refs/heads/${branch}:${file}`]);
  } catch {
    return null;
  }
};

const ancestor = (app: App, of: string, low: string) =>
  tryGit(bare(app), ["merge-base", "--is-ancestor", low, of]) === 0;

const own = ["L1", "L2", "L3"] as const;

const ownIntact = (app: App) =>
  layers.every(
    (branch, index) => contentAt(app, branch, `${branch}.txt`) === own[index],
  );

const push = (app: App, n: number, branch: string, conflict = false) => {
  app.counter.n += 1;

  const file = conflict ? "l2.txt" : `o-${n}-${app.counter.n}.txt`;

  const content = conflict
    ? `from the trunk ${app.counter.n}`
    : `${app.counter.n}`;

  const sha = outsidePush(
    app.root,
    repoName,
    branch,
    file,
    content,
    `outside ${app.counter.n}`,
  );

  app.written.set(n, [
    ...(app.written.get(n) ?? []).filter((each) => each.file !== file),
    { file, content },
  ]);

  return sha;
};

/** Each layer's own files, against the layer below, or against the trunk for the bottom one. */
const ownPatch = (app: App) =>
  layers.every((branch, index) => {
    const tip = tipOn(app.root, repoName, branch) ?? "";

    const below =
      index === 0
        ? sh(bare(app), ["merge-base", "refs/heads/main", tip])
        : (tipOn(app.root, repoName, layers[index - 1] ?? "") ?? "");

    const changed = sh(bare(app), ["diff", "--name-only", below, tip])
      .split("\n")
      .filter((line) => line !== "")
      .sort();

    const expected = [
      `${branch}.txt`,
      ...(app.written.get(index + 1) ?? []).map((each) => each.file),
    ].sort();

    return JSON.stringify(changed) === JSON.stringify(expected);
  });

const perform = async (app: App, a: Act): Promise<Reply> => {
  switch (a.op) {
    case "trunk": {
      push(app, 0, "main", a.conflict);

      return { op: a.op, result: "moved" };
    }

    case "layer": {
      push(app, a.n, layers[a.n - 1] ?? "l1");

      return { op: a.op, result: "moved" };
    }

    case "restack": {
      const run = decodeRun("run-stack");
      const trunk = "refs/remotes/origin/main";

      const exit = await on(
        app,
        Effect.scoped(
          Effect.gen(function* () {
            const checkouts = yield* Checkouts;
            const git = yield* Git.make;
            const repo = repoSlug(repoName);

            yield* checkouts.mirror(repo);

            const base = yield* checkouts.worktree({
              repo,
              ref: "l3",
              name: "shepherd-1",
              run,
            });

            const ctx: Restack.Ctx = {
              git,
              cwd: base.path,
              prefix: `upkeep/${run}/`,
            };

            yield* Restack.branchOff(ctx, layers);

            const old = yield* Restack.originTips(ctx, layers);
            const result = yield* Restack.restack(ctx, layers, trunk, old);

            if (Predicate.isTagged(result, "Paused")) {
              yield* Restack.abort(ctx);
              yield* Restack.dropLocal(ctx, layers);

              return { kind: "paused" } as const;
            }

            const judged = result.moved
              ? yield* Restack.judgeStack(ctx, layers, trunk)
              : [];

            const moving: Array<string> = [];

            for (const branch of layers) {
              const local = yield* Restack.tipOf(ctx, branch);
              const origin = yield* Restack.originOf(ctx, branch);

              if (origin !== null && local !== origin) moving.push(branch);
            }

            const racer =
              a.race === 0
                ? undefined
                : push(app, a.race, layers[a.race - 1] ?? "l1");

            const before = tipsOf(app);

            const pushed = yield* Restack.pushLayers(ctx, {
              repo,
              run,
              branches: layers,
              read: old,
              // The hardest case: said to be automatic, every commit here is
              // somebody else's, written again by the rebase
              whose: Whose.Automatic({ since: [...old.values()] }),
            }).pipe(Effect.exit);

            yield* Restack.dropLocal(ctx, layers);

            return {
              kind: "pushed",
              moved: result.moved,
              judged: judged.length,
              moving,
              racer,
              before,
              pushed,
            } as const;
          }),
        ),
      );

      if (!Exit.isSuccess(exit))
        return {
          op: a.op,
          result: `failed:${Option.match(Exit.findErrorOption(exit), {
            onNone: () => "defect",
            onSome: (error) => String(error),
          })}`,
        };

      const done = exit.value;

      if (done.kind === "paused") return { op: a.op, result: "paused" };

      const after = tipsOf(app);
      const racedLayer = a.race === 0 ? undefined : layers[a.race - 1];
      const refused = !Exit.isSuccess(done.pushed);

      const racerKept =
        done.racer === undefined || racedLayer === undefined
          ? undefined
          : ancestor(
              app,
              tipOn(app.root, repoName, racedLayer) ?? "",
              done.racer,
            );

      if (refused)
        return {
          op: a.op,
          result: "rejected",
          judged: done.judged,
          atomic: JSON.stringify(after) === JSON.stringify(done.before),
          ...(racerKept !== undefined && { racerKept }),
          racedOnMoving:
            racedLayer !== undefined && done.moving.includes(racedLayer),
        };

      const shas = new Map(
        done.pushed.value.map((each) => [each.branch, each.sha]),
      );

      const landed = [...shas].every(
        ([branch, sha]) => tipOn(app.root, repoName, branch) === sha,
      );

      const inStep = layers.every((branch, index) => {
        const below =
          index === 0
            ? (tipOn(app.root, repoName, "main") ?? "")
            : (tipOn(app.root, repoName, layers[index - 1] ?? "") ?? "");

        return ancestor(app, tipOn(app.root, repoName, branch) ?? "", below);
      });

      return {
        op: a.op,
        result: done.moved ? "moved" : "unchanged",
        judged: done.judged,
        atomic: landed && done.moving.every((branch) => shas.has(branch)),
        inStep: racedLayer === undefined ? inStep : true,
        ownPatch: racedLayer === undefined ? ownPatch(app) : true,
        ...(racerKept !== undefined && { racerKept }),
        racedOnMoving:
          racedLayer !== undefined && done.moving.includes(racedLayer),
      };
    }
  }
};

/** The origin every trial starts from, built once and copied. */
const template = (() => {
  let made: string | undefined;

  return () => {
    if (made !== undefined) return made;

    made = tempRoot();

    const built = made;

    process.on("exit", () => removeRoot(built));

    seedOrigin(made, repoName);
    outsidePush(made, repoName, "l1", "l1.txt", "L1", "Layer one");
    outsidePush(made, repoName, "l2", "l2.txt", "L2", "Layer two", "l1");
    outsidePush(made, repoName, "l3", "l3.txt", "L3", "Layer three", "l2");

    return made;
  };
})();

const restackHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const root = tempRoot();

    cpSync(`${template()}/origins`, `${root}/origins`, { recursive: true });

    return {
      runtime: makeRuntime(root),
      root,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      counter: { n: 0 },
      written: new Map(),
    };
  },
  act: (app, a) => perform(app, a),
  round: async (app, actions) => {
    const replies: Array<Reply> = [];

    const run = async (index: number) => {
      const action = actions[index];

      if (action !== undefined) replies[index] = await perform(app, action);
    };

    for (const [index, action] of actions.entries())
      if (action.op !== "restack") await run(index);

    for (const [index, action] of actions.entries())
      if (action.op === "restack") await run(index);

    return replies;
  },
  observe: (app): Snap => {
    const lost = [...app.written].flatMap(([n, writes]) =>
      writes.filter(
        (each) =>
          contentAt(
            app,
            n === 0 ? "main" : (layers[n - 1] ?? "l1"),
            each.file,
          ) !== each.content,
      ),
    );

    return {
      conflicting: contentAt(app, "main", "l2.txt") !== null,
      branches: sh(bare(app), [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads",
      ])
        .split("\n")
        .sort(),
      lost: lost.length,
      ownIntact: ownIntact(app),
      credited: sh(bare(app), ["log", "--all", "--format=%B"])
        .split("\n")
        .filter((line) => line.startsWith("Co-authored-by:")).length,
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    removeRoot(app.root);
  },
});

export default test<
  Act,
  Record<string, never>,
  { restack: typeof restackHost }
>({
  id: "restack",
  maxSteps: 6,
  hosts: { restack: restackHost },
  state: () => ({}),
  choices(w): Array<Choice<Act>> {
    const conflicting = w.snapshots.restack?.conflicting ?? false;

    return [
      choice<Act>({ op: "trunk", conflict: false }, 2),
      ...(conflicting ? [] : [choice<Act>({ op: "trunk", conflict: true })]),
      choice<Act>({ op: "layer", n: 1 }),
      choice<Act>({ op: "layer", n: 2 }),
      choice<Act>({ op: "layer", n: 3 }),
      choice<Act>({ op: "restack", race: 0 }, 2),
      choice<Act>({ op: "restack", race: 1 }),
      choice<Act>({ op: "restack", race: 2 }),
      choice<Act>({ op: "restack", race: 3 }),
    ];
  },
  act(w, a) {
    w.hosts.restack.send(a);
  },
  reply(_w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(
      !raw.result.startsWith("failed"),
      "a-restack-never-fails-unexpectedly",
      `${raw.op}: ${raw.result}`,
    );

    if (raw.op !== "restack") return;

    if (raw.result === "moved" || raw.result === "unchanged") {
      assert(
        raw.ownPatch === true,
        "each-layer-keeps-exactly-its-own-patch",
        raw.result,
      );
      assert(
        raw.inStep === true,
        "a-successful-push-leaves-the-stack-in-step",
        raw.result,
      );
      assert(
        raw.judged === 0,
        "the-judge-finds-nothing-the-rebase-changed",
        `${raw.judged}`,
      );
    }

    if (raw.result !== "paused")
      assert(
        raw.atomic === true,
        "the-push-lands-every-branch-or-none",
        raw.result,
      );

    if (raw.racerKept !== undefined)
      assert(
        raw.racerKept,
        "a-branch-pushed-meanwhile-is-never-overwritten",
        raw.result,
      );

    assert(
      raw.result !== "rejected" || raw.racedOnMoving === true,
      "a-push-is-refused-only-when-a-layer-it-moves-was-pushed-meanwhile",
      raw.result,
    );

    assert(
      raw.result === "rejected" || raw.racedOnMoving !== true,
      "a-push-that-moves-a-layer-pushed-meanwhile-is-refused",
      raw.result,
    );
  },
  check(w) {
    const snap = w.snapshots.restack;

    expect(snap.lost, "nothing-anyone-else-committed-is-lost").toEqual(0);
    expect(
      snap.credited,
      "a-commit-the-user-wrote-never-gains-the-bot",
    ).toEqual(0);
    expect(snap.ownIntact, "every-layer-keeps-its-own-file").toEqual(true);
    expect(snap.branches, "no-branch-appears-or-goes-from-the-origin").toEqual([
      "l1",
      "l2",
      "l3",
      "main",
    ]);
  },
});
