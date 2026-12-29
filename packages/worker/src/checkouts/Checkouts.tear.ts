/**
 * A Tear model of Checkouts over real `git` in a temporary directory, with
 * two bare origins on `file://`: seeded, overlapping opens and closes of
 * worktrees on one repository, outside pushes moving branches, commits by the
 * service and plain ones by an agent, pushes and leased pushes of two
 * branches, an agent's own merges of the base, keeping and releasing, sweeps
 * that move the clock, and interrupted clones and fetches.
 *
 * In a concurrent round, outside pushes land first, then each worktree's own
 * actions run in order beside the others', then pushes of two branches run
 * one at a time (they touch two worktrees), then sweeps run alone: a worktree
 * has one owner, and a sweep races nothing, so a replay sees the same thing.
 * Each call runs under a `Random` seeded by the trial and the call's turn, on
 * a test clock set before the service builds.
 *
 * It checks that no two open worktrees share a path; that a push never
 * overwrites a commit it didn't read (no commit once on an origin is ever
 * lost); that every commit reaching an origin through the service carries its
 * run's trailer, and none is one of the base's written again; that an open or still-kept worktree is on disk and in
 * `git worktree list`, and a closed, unkept one is in neither; and that an
 * interrupted clone or fetch leaves the mirror usable.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real git and files, outside the service under test */
import { cpSync, existsSync, writeFileSync } from "node:fs";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { RunId, type Sha } from "@upkeep/api/ids";
import {
  DateTime,
  Effect,
  Exit,
  Fiber,
  ManagedRuntime,
  Option,
  Predicate,
  Random,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { Checkouts, type Worktree } from "./Checkouts.ts";
import {
  layer,
  listedWorktrees,
  seedOrigin,
  originOf,
  outsidePush,
  removeRoot,
  repoSlug,
  sh,
  start,
  tempRoot,
  tryGit,
} from "./testing.ts";
import { Whose } from "./Checkouts.ts";

const repos = ["acme/one", "acme/two"] as const;
const branches = ["main", "feat", "feat2"] as const;
const targets = ["feat", "feat2", "bump"] as const;

type Repo = 0 | 1;

type Branch = (typeof branches)[number];

type Target = (typeof targets)[number];

type Act =
  | { op: "open"; repo: Repo; ref: Branch }
  | { op: "close"; n: number }
  | { op: "outside"; repo: Repo; branch: Branch }
  | { op: "commit"; n: number }
  | { op: "plain"; n: number }
  | { op: "merge"; n: number }
  | { op: "push"; n: number; branch: Target }
  | { op: "pushMany"; n: number; m: number }
  | { op: "keep"; n: number; hours: 1 | 30 }
  | { op: "release"; n: number }
  | { op: "sweep"; hours: 0 | 7 | 26 }
  | { op: "interrupt"; repo: Repo; ms: 0 | 10 | 40 };

const Reply = Schema.Struct({
  op: Schema.String,
  result: Schema.String,
  landed: Schema.optionalKey(Schema.Boolean),
  usable: Schema.optionalKey(Schema.Boolean),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);
const decodeRun = Schema.decodeUnknownSync(RunId);

interface HandleView {
  readonly n: number;
  readonly repo: Repo;
  readonly state: "opening" | "open" | "closed" | "failed";
  readonly kept: boolean;
  readonly branch: string | null;
  readonly exists: boolean;
  readonly listed: boolean;
  readonly want: "present" | "gone" | "either";
}

interface Snap {
  readonly handles: ReadonlyArray<HandleView>;
  readonly duplicatePaths: number;
  readonly lost: number;
  readonly untrailered: number;
  readonly copied: number;
  readonly brokenMirrors: number;
}

interface State {
  interrupted: number;
}

interface Handle {
  readonly n: number;
  readonly repo: Repo;
  state: HandleView["state"];
  worktree?: Worktree;
  scope?: Scope.Closeable;
  kept: boolean;
  until: number;
  expired: boolean;
  expected?: Sha;
}

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly root: string;
  readonly seed: string;
  readonly calls: { n: number };
  readonly counter: { n: number };
  readonly handles: Array<Handle>;
  readonly outside: Set<string>;
  readonly seen: Set<string>;
  clock: number;
}

const makeRuntime = (root: string) =>
  ManagedRuntime.make(layer(root, { now: start }));

const runOf = (repo: Repo) => decodeRun(`run-${repo}`);

const on = <A, E>(app: App, effect: Effect.Effect<A, E, Checkouts>) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

interface Tagged {
  readonly _tag: string;
  readonly reason?: string;
}

const tagOf = (exit: Exit.Exit<unknown, Tagged>) =>
  Option.match(Exit.findErrorOption(exit), {
    onNone: () => "defect",
    onSome: (error) =>
      error.reason === undefined ? error._tag : `${error._tag}:${error.reason}`,
  });

interface Entry {
  readonly sha: string;
  readonly body: string;
}

const commitsOn = (root: string, repo: Repo): ReadonlyArray<Entry> =>
  sh(originOf(root, repos[repo]), ["log", "--all", "--format=%H%x1f%B%x1e"])
    .split("\x1e")
    .flatMap((record) => {
      const [sha = "", body = ""] = record.trim().split("\x1f");

      return sha === "" ? [] : [{ sha, body }];
    });

const listed = (root: string, repo: Repo) => {
  try {
    return listedWorktrees(root, repoSlug(repos[repo]));
  } catch {
    return [];
  }
};

const landed = (root: string, repo: Repo, branch: string, sha: string) =>
  tryGit(originOf(root, repos[repo]), [
    "merge-base",
    "--is-ancestor",
    sha,
    `refs/heads/${branch}`,
  ]) === 0;

const write = (worktree: Worktree, app: App, prefix: string) => {
  app.counter.n += 1;

  const file = `${prefix}-${app.counter.n}.txt`;

  writeFileSync(`${worktree.path}/${file}`, `${app.counter.n}\n`);

  return app.counter.n;
};

const perform = async (app: App, a: Act): Promise<Reply> => {
  switch (a.op) {
    case "outside": {
      app.counter.n += 1;

      const sha = outsidePush(
        app.root,
        repos[a.repo],
        a.branch,
        `o-${app.counter.n}.txt`,
        `${app.counter.n}\n`,
        `outside ${app.counter.n}`,
      );

      app.outside.add(sha);

      return { op: a.op, result: "moved" };
    }

    case "open": {
      const handle: Handle = {
        n: app.handles.length,
        repo: a.repo,
        state: "opening",
        kept: false,
        until: 0,
        expired: false,
      };

      app.handles.push(handle);

      const scope = Scope.makeUnsafe();

      const exit = await on(
        app,
        Effect.gen(function* () {
          const checkouts = yield* Checkouts;

          return yield* checkouts
            .worktree({
              repo: repoSlug(repos[a.repo]),
              ref: a.ref,
              name: "model",
              run: runOf(a.repo),
            })
            .pipe(Effect.provideService(Scope.Scope, scope));
        }),
      );

      if (!Exit.isSuccess(exit)) {
        handle.state = "failed";

        return { op: a.op, result: tagOf(exit) };
      }

      handle.state = "open";
      handle.worktree = exit.value;
      handle.scope = scope;

      if (exit.value.remoteTip !== undefined)
        handle.expected = exit.value.remoteTip;

      return { op: a.op, result: "opened" };
    }

    case "close": {
      const handle = app.handles[a.n];

      if (handle?.state !== "open" || handle.scope === undefined)
        return { op: a.op, result: "skipped" };

      const exit = await on(app, Scope.close(handle.scope, Exit.void));

      handle.state = "closed";

      return { op: a.op, result: Exit.isSuccess(exit) ? "closed" : "defect" };
    }

    case "commit":
    case "plain": {
      const handle = app.handles[a.n];

      if (handle?.state !== "open" || handle.worktree === undefined)
        return { op: a.op, result: "skipped" };

      const turn = write(handle.worktree, app, a.op);

      if (a.op === "plain") {
        sh(handle.worktree.path, ["add", "-A"]);
        sh(handle.worktree.path, ["commit", "--quiet", "-m", `plain ${turn}`]);

        return { op: a.op, result: "committed" };
      }

      const worktree = handle.worktree;

      const exit = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.commit(worktree, {
            message: `change ${turn}`,
            run: runOf(handle.repo),
          }),
        ),
      );

      return {
        op: a.op,
        result: Exit.isSuccess(exit) ? "committed" : tagOf(exit),
      };
    }

    // An agent merging the base itself, with no trailer
    case "merge": {
      const handle = app.handles[a.n];

      if (handle?.state !== "open" || handle.worktree === undefined)
        return { op: a.op, result: "skipped" };

      app.counter.n += 1;

      sh(handle.worktree.path, [
        "merge",
        "--quiet",
        "--no-ff",
        "-m",
        `merge ${app.counter.n}`,
        "refs/remotes/origin/main",
      ]);

      return { op: a.op, result: "merged" };
    }

    case "push": {
      const handle = app.handles[a.n];

      if (handle?.state !== "open" || handle.worktree === undefined)
        return { op: a.op, result: "skipped" };

      const worktree = handle.worktree;

      const exit = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.push(worktree, {
            whose: Whose.Rewrite(),
            branch: a.branch,
            run: runOf(handle.repo),
            hold: false,
          }),
        ),
      );

      if (!Exit.isSuccess(exit)) return { op: a.op, result: tagOf(exit) };

      if (!Predicate.isTagged(exit.value, "Push"))
        return { op: a.op, result: "would" };

      if (a.branch === worktree.branch) handle.expected = exit.value.sha;

      return {
        op: a.op,
        result: "pushed",
        landed: landed(app.root, handle.repo, a.branch, exit.value.sha),
      };
    }

    case "pushMany": {
      const one = app.handles[a.n];
      const two = app.handles[a.m];

      if (
        one?.state !== "open" ||
        two?.state !== "open" ||
        one.worktree?.branch === undefined ||
        two.worktree?.branch === undefined ||
        one.repo !== two.repo ||
        a.n === a.m ||
        one.worktree.branch === two.worktree.branch
      )
        return { op: a.op, result: "skipped" };

      const moves = [one, two].flatMap((handle) =>
        handle.worktree?.branch === undefined
          ? []
          : [
              {
                worktree: handle.worktree,
                branch: handle.worktree.branch,
                ...(handle.expected !== undefined && {
                  expected: handle.expected,
                }),
              },
            ],
      );

      const exit = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.pushMany(runOf(one.repo), moves, Whose.Rewrite()),
        ),
      );

      if (!Exit.isSuccess(exit)) return { op: a.op, result: tagOf(exit) };

      for (const [index, handle] of [one, two].entries()) {
        const pushed = exit.value[index];

        if (pushed !== undefined) handle.expected = pushed.sha;
      }

      return {
        op: a.op,
        result: "pushed",
        landed: exit.value.every((pushed) =>
          landed(app.root, one.repo, pushed.branch, pushed.sha),
        ),
      };
    }

    case "keep": {
      const handle = app.handles[a.n];

      if (
        handle?.state !== "open" ||
        handle.worktree === undefined ||
        handle.kept
      )
        return { op: a.op, result: "skipped" };

      const worktree = handle.worktree;
      const until = app.clock + a.hours * 3_600_000;

      const exit = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.keep(worktree, DateTime.makeUnsafe(until)),
        ),
      );

      if (!Exit.isSuccess(exit)) return { op: a.op, result: tagOf(exit) };

      handle.kept = true;
      handle.until = until;

      return { op: a.op, result: "kept" };
    }

    case "release": {
      const handle = app.handles[a.n];

      if (handle?.worktree === undefined || !handle.kept)
        return { op: a.op, result: "skipped" };

      const worktree = handle.worktree;

      const exit = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) => checkouts.release(worktree)),
      );

      handle.kept = false;

      return {
        op: a.op,
        result: Exit.isSuccess(exit) ? "released" : tagOf(exit),
      };
    }

    case "sweep": {
      const exit = await on(
        app,
        Effect.gen(function* () {
          yield* TestClock.adjust(`${a.hours} hours`);

          return yield* (yield* Checkouts).sweep();
        }),
      );

      app.clock += a.hours * 3_600_000;

      for (const handle of app.handles)
        if (
          handle.state === "closed" &&
          handle.kept &&
          handle.until < app.clock
        )
          handle.expired = true;

      return { op: a.op, result: Exit.isSuccess(exit) ? "swept" : tagOf(exit) };
    }

    case "interrupt": {
      const fiber = app.runtime.runFork(
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.mirror(repoSlug(repos[a.repo])),
        ),
      );

      await new Promise((resolve) => setTimeout(resolve, a.ms));
      await app.runtime.runPromise(Fiber.interrupt(fiber));

      const again = await on(
        app,
        Effect.flatMap(Checkouts, (checkouts) =>
          checkouts.mirror(repoSlug(repos[a.repo])),
        ),
      );

      const usable =
        Exit.isSuccess(again) &&
        tryGit(again.value, [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/remotes/origin/main",
        ]) === 0;

      return { op: a.op, result: "interrupted", usable };
    }
  }
};

const mirrorsBroken = (app: App) =>
  repos.filter((repo) => {
    const mirror = `${app.root}/mirrors/${repo}.git`;

    return (
      existsSync(mirror) &&
      tryGit(mirror, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/remotes/origin/main",
      ]) !== 0
    );
  }).length;

/** The origins every trial starts from, built once and copied, so a trial doesn't pay for six clones. */
const template = (() => {
  let made: string | undefined;

  return () => {
    if (made !== undefined) return made;

    made = tempRoot();

    const built = made;

    process.on("exit", () => removeRoot(built));

    for (const repo of repos) {
      seedOrigin(made, repo);
      outsidePush(made, repo, "feat", "f.txt", "f", "Feature");
      outsidePush(made, repo, "feat2", "g.txt", "g", "Feature two");
    }

    return made;
  };
})();

const checkoutsHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const root = tempRoot();

    cpSync(`${template()}/origins`, `${root}/origins`, { recursive: true });

    const app: App = {
      runtime: makeRuntime(root),
      root,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      counter: { n: 0 },
      handles: [],
      outside: new Set(),
      seen: new Set(),
      clock: start,
    };

    for (const repo of [0, 1] as const)
      for (const entry of commitsOn(root, repo)) app.outside.add(entry.sha);

    return app;
  },
  act: (app, a) => perform(app, a),
  round: async (app, actions) => {
    const replies: Array<Reply> = [];

    const run = async (index: number) => {
      const action = actions[index];

      if (action !== undefined) replies[index] = await perform(app, action);
    };

    for (const [index, action] of actions.entries())
      if (action.op === "outside") await run(index);

    const owners = new Map<string, Array<number>>();

    for (const [index, action] of actions.entries()) {
      if (
        action.op === "outside" ||
        action.op === "sweep" ||
        action.op === "pushMany"
      )
        continue;

      const key = "n" in action ? `n${action.n}` : `x${index}`;

      owners.set(key, [...(owners.get(key) ?? []), index]);
    }

    await Promise.all(
      [...owners.values()].map(async (indexes) => {
        for (const index of indexes) await run(index);
      }),
    );

    for (const [index, action] of actions.entries())
      if (action.op === "pushMany") await run(index);

    for (const [index, action] of actions.entries())
      if (action.op === "sweep") await run(index);

    return replies;
  },
  observe: (app): Snap => {
    const byRepo = ([0, 1] as const).map((repo) => ({
      listed: listed(app.root, repo),
      commits: commitsOn(app.root, repo),
    }));

    const handles = app.handles.map((handle): HandleView => {
      const path = handle.worktree?.path;

      const want = (): HandleView["want"] => {
        if (handle.state === "open") return "present";

        if (handle.state !== "closed") return "either";

        if (!handle.kept || handle.expired) return "gone";

        return handle.until > app.clock ? "present" : "either";
      };

      return {
        n: handle.n,
        repo: handle.repo,
        state: handle.state,
        kept: handle.kept,
        branch: handle.worktree?.branch ?? null,
        exists: path !== undefined && existsSync(path),
        listed:
          path !== undefined &&
          (byRepo[handle.repo]?.listed ?? []).includes(path),
        want: want(),
      };
    });

    const openPaths = app.handles.flatMap((handle) =>
      handle.state === "open" && handle.worktree !== undefined
        ? [handle.worktree.path]
        : [],
    );

    const everything = byRepo.flatMap((each) => each.commits);
    const present = new Set(everything.map((each) => each.sha));
    const lost = [...app.seen].filter((sha) => !present.has(sha)).length;

    for (const sha of present) app.seen.add(sha);

    const untrailered = byRepo.flatMap((each, repo) =>
      each.commits.filter(
        (entry) =>
          !app.outside.has(entry.sha) &&
          !entry.body.includes(`Upkeep-Run: run-${repo}`),
      ),
    ).length;

    const subject = (entry: Entry) => entry.body.split("\n")[0] ?? "";

    const outside = new Set(
      everything.flatMap((each) =>
        app.outside.has(each.sha) ? [subject(each)] : [],
      ),
    );

    const copied = everything.filter(
      (entry) => !app.outside.has(entry.sha) && outside.has(subject(entry)),
    ).length;

    return {
      handles,
      duplicatePaths: openPaths.length - new Set(openPaths).size,
      lost,
      untrailered,
      copied,
      brokenMirrors: mirrorsBroken(app),
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    removeRoot(app.root);
  },
});

const wrong = new Set(["defect", "GitFailed", "InvalidInput", "ForeignCommit"]);

export default test<Act, State, { checkouts: typeof checkoutsHost }>({
  id: "checkouts",
  maxSteps: 10,
  concurrency: 3,
  hosts: { checkouts: checkoutsHost },
  state: () => ({ interrupted: 0 }),
  choices(w): Array<Choice<Act>> {
    const handles = w.snapshots.checkouts?.handles ?? [];

    const open = handles.filter((handle) => handle.state === "open");

    const fixed: Array<Choice<Act>> = [
      ...([0, 1] as const).flatMap((repo) =>
        branches.map((ref) => choice<Act>({ op: "open", repo, ref }, 2)),
      ),
      ...([0, 1] as const).flatMap((repo) =>
        branches.map((branch) => choice<Act>({ op: "outside", repo, branch })),
      ),
      choice<Act>({ op: "sweep", hours: 0 }),
      choice<Act>({ op: "sweep", hours: 7 }),
      choice<Act>({ op: "sweep", hours: 26 }),
      choice<Act>({ op: "interrupt", repo: 0, ms: 0 }),
      choice<Act>({ op: "interrupt", repo: 1, ms: 10 }),
      choice<Act>({ op: "interrupt", repo: 0, ms: 40 }),
    ];

    const targeted = handles.slice(-6).flatMap((handle): Array<Choice<Act>> => {
      const own: Array<Choice<Act>> = [
        choice<Act>({ op: "close", n: handle.n }),
        choice<Act>({ op: "commit", n: handle.n }, 2),
        choice<Act>({ op: "plain", n: handle.n }, 2),
        choice<Act>({ op: "merge", n: handle.n }, 2),
        ...targets.map((branch) =>
          choice<Act>({ op: "push", n: handle.n, branch }, 2),
        ),
        choice<Act>({ op: "keep", n: handle.n, hours: 1 }),
        choice<Act>({ op: "keep", n: handle.n, hours: 30 }),
        choice<Act>({ op: "release", n: handle.n }),
      ];

      const pairs = open
        .filter(
          (other) =>
            other.n !== handle.n &&
            other.repo === handle.repo &&
            other.branch !== null &&
            handle.branch !== null,
        )
        .map((other) =>
          choice<Act>({ op: "pushMany", n: handle.n, m: other.n }),
        );

      return [...own, ...pairs];
    });

    return [...fixed, ...targeted];
  },
  act(w, a) {
    w.hosts.checkouts.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(
      !wrong.has(raw.result.split(":")[0] ?? ""),
      "no-unexpected-failures",
      `${raw.op} failed as ${raw.result}`,
    );

    if (raw.result === "pushed")
      assert(raw.landed === true, "a-push-that-says-it-landed-did", raw.op);

    if (raw.op === "interrupt") {
      w.state.interrupted += 1;
      assert(raw.usable === true, "an-interrupted-mirror-is-usable", raw.op);
    }
  },
  check(w) {
    const snap = w.snapshots.checkouts;

    expect(snap.duplicatePaths, "no-two-open-worktrees-share-a-path").toEqual(
      0,
    );
    expect(snap.lost, "a-push-never-overwrites-a-commit-it-didnt-read").toEqual(
      0,
    );
    expect(
      snap.untrailered,
      "every-commit-through-the-service-carries-its-runs-trailer",
    ).toEqual(0);
    expect(snap.copied, "a-push-writes-nothing-of-the-base-again").toEqual(0);
    expect(
      snap.brokenMirrors,
      "an-interrupted-clone-or-fetch-leaves-the-mirror-usable",
    ).toEqual(0);

    for (const handle of snap.handles) {
      if (handle.want === "present")
        assert(
          handle.exists && handle.listed,
          "an-open-or-kept-worktree-is-on-disk-and-listed",
          `${handle.n}: ${JSON.stringify(handle)}`,
        );

      if (handle.want === "gone")
        assert(
          !handle.exists && !handle.listed,
          "a-closed-unkept-worktree-is-gone-from-the-list",
          `${handle.n}: ${JSON.stringify(handle)}`,
        );
    }
  },
});
