/**
 * Release 17's reviews that land, over the real server and two real workers
 * talking over real WebSockets, as a local-host suite (`local.ts` says why),
 * with the `review-settle` automation from the catalogue loaded. Every
 * repository is a bare origin on `file://` (the workers' own `.gitconfig`
 * sends GitHub's URLs there), and each item held for review carries a real
 * `git format-patch` of a change made in a clone, as `AgentRun` holds one.
 * Answering the item through the server's `held.answer` is the dashboard's
 * press: Runs queues the settle run, a worker lands, revises or drops it.
 * Nothing reaches this machine's own OpenCode, Inbox or GitHub; each
 * worker's OpenCode is W2's stand-in, which a resumed or fresh builder is
 * prompted through.
 *
 * Each trial runs every scenario once, in an order the seed picks:
 *
 * - `approve`: Approve & push lands a four-file change, two of them with names
 *   git quotes in a patch (a non-ASCII byte, a quote), which are the files the
 *   sheet names (`filesOf`); its builder's run
 *   trailer replaced by the settle run's, on the origin's main, validated by
 *   the item's command in a checkout of the branch; the Log names the commit
 *   and no worktree is left behind.
 * - `moved`: main moves under the push (the validation command lands someone
 *   else's commit on the origin, once), so the push is rejected, applied
 *   again on the new tip after the backoff, and lands on top of it.
 * - `invalid`: a failing validation lands nothing and holds the review
 *   again with the command's output as the error in its change (which the
 *   sheet shows), its summary and choices intact, and Approve no longer the
 *   recommendation.
 * - `unnamed`: a patch holding a file whose name can't be read lands nothing
 *   and is held again saying which, as the sheet would show it in a panel.
 * - `partial`: a change with a binary file is stored partly, so Approve lands
 *   it from the worktree its builder kept, binary file and all.
 * - `changed`: the builder's session goes on in that worktree after he looked,
 *   so Approve lands nothing, and the review is held again saying the change
 *   moved, with the commits it has now.
 * - `rebase`: a kept worktree whose change `git am` refuses (the repository
 *   refuses a trailing space) lands anyway by rebasing its commits over a main
 *   that has moved.
 * - `forcePush`: Approve on a rebased branch (its worktree's tip doesn't hold
 *   the commit the change was made on) applies nothing and pushes the
 *   worktree's tip as it is over the branch with a lease on the tip the
 *   rebase started from; the parent branch is left alone.
 * - `forceMoved`: the same, but the branch moved after the rebase was made:
 *   the lease refuses, nothing is overwritten, and the review is held again
 *   recommending Start fresh.
 * - `merge`: Approve on a change that merged main into its branch, resolving a
 *   conflict, pushes the worktree's tip as it is: main's tip is in the branch,
 *   nothing of it is copied, and the tree is the one he saw.
 * - `mergeMoved`: the same, but the branch moved since: nothing is pushed, and
 *   the review is held again recommending Start fresh.
 * - `mergeRevise`: a builder sent back merges main in: the change held again
 *   says only its worktree can land it, and Approve does.
 * - `mergeFresh`: Request changes, starting fresh, on a change held for its
 *   merge: the new builder's checkout has no copy of main's commits, and its
 *   change, with no merge, may land anywhere again.
 * - `reviseResume`: Request changes with a note, resuming the builder,
 *   prompts the builder's own session once, with the note, and holds what it
 *   revised.
 * - `reviseNothing`: the recommended Request changes with no note on a review
 *   that didn't land prompts the builder once, saying why it came back; the
 *   builder commits nothing, so the settle ends with nothing held again.
 * - `reviseRebase`: Request changes on a held drift rebase, resuming the
 *   builder, holds it again still a rebase onto its parent, to be landed with
 *   a lease, not as the branch's whole change.
 * - `reviseFresh`: Request changes, starting fresh, starts a new builder
 *   on a fresh checkout with the earlier change applied, and a prompt that
 *   carries the note.
 * - `freshAway`: the same for a change whose builder's machine isn't there:
 *   it isn't pinned to it, and any worker starts the fresh builder.
 * - `drop`: Drop removes the kept worktree and lands nothing.
 *
 * Across the trial: no settle run fails, no origin moves but by a landing or
 * the one commit `moved` makes, and no model is called.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { BunServices } from "@effect/platform-bun";
import { Service as Held } from "@upkeep/api/held/Service";
import { filesOf } from "@upkeep/api/held/patch";
import {
  CoordinatorId,
  MachineId,
  RepoSlug,
  type RunId,
  SessionId,
} from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Held as HeldItem, ReviewDetail } from "@upkeep/api/held/Schema";
import { reviewChoices } from "@upkeep/worker/agents/run/AgentRun";
import type { FakeOpenCode } from "@upkeep/opencode-client/testing";
import * as Checkouts from "@upkeep/worker/checkouts/Checkouts";
import { layerAmbient } from "@upkeep/worker/checkouts/GitAuth";
import { DateTime, Effect, FileSystem, Layer, Predicate, Schema } from "effect";
import {
  type App,
  closeApp,
  on,
  openApp,
  workerA,
  workers,
} from "./fixtures/kit.ts";
import { io, waitFor } from "./local.ts";

const scenarios = [
  "approve",
  "moved",
  "invalid",
  "unnamed",
  "partial",
  "changed",
  "rebase",
  "forcePush",
  "forceMoved",
  "merge",
  "mergeMoved",
  "mergeRevise",
  "mergeFresh",
  "reviseResume",
  "reviseNothing",
  "reviseRebase",
  "reviseFresh",
  "freshAway",
  "drop",
] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

/** A prompt the stand-in OpenCode is given. */
interface Prompted {
  readonly session: string;
  readonly text: string;
}

interface State {
  readonly done: Array<Scenario>;
}

const general = Schema.decodeSync(CoordinatorId)("general");
const repoSlug = Schema.decodeSync(RepoSlug);
const sessionId = Schema.decodeSync(SessionId);
const machineId = Schema.decodeSync(MachineId);

const note = "Please also cover the empty case.";

interface Landed {
  readonly head: string;
  readonly subjects: ReadonlyArray<string>;
  readonly trailer: string;
  readonly files: ReadonlyArray<string>;
}

/** What a held-again review says: why, what it shows and what it offers. */
interface Again {
  readonly summary: string;
  readonly error: string | undefined;
  readonly recommendation: string | undefined;
  readonly choices: ReadonlyArray<string>;
  readonly commits: number;
  readonly patch: string;
  readonly hasDetail: boolean;
}

/** A fresh builder's prompt, and whether its checkout had the earlier change applied. */
interface Fresh {
  readonly text: string;
  readonly applied: boolean;
}

type Reply =
  | {
      readonly op: "approve";
      readonly result: string | undefined;
      readonly landed: Landed;
      readonly shown: ReadonlyArray<string>;
      readonly log: string;
      readonly commit: string;
      readonly left: number;
    }
  | {
      readonly op: "moved";
      readonly result: string | undefined;
      readonly landed: Landed;
      readonly validations: number;
    }
  | {
      readonly op: "invalid";
      readonly result: string | undefined;
      readonly moved: boolean;
      readonly again: ReadonlyArray<Again>;
      readonly left: number;
    }
  | {
      readonly op: "unnamed";
      readonly result: string | undefined;
      readonly moved: boolean;
      readonly again: ReadonlyArray<Again>;
    }
  | {
      readonly op: "partial";
      readonly result: string | undefined;
      readonly partial: boolean | undefined;
      readonly landed: Landed;
      readonly binary: string;
      readonly kept: boolean;
    }
  | {
      readonly op: "changed";
      readonly result: string | undefined;
      readonly moved: boolean;
      readonly again: ReadonlyArray<Again>;
      readonly kept: boolean;
    }
  | {
      readonly op: "rebase";
      readonly result: string | undefined;
      readonly landed: Landed;
      readonly refused: boolean;
      readonly builderTrailers: string;
      readonly kept: boolean;
    }
  | {
      readonly op: "forcePush";
      readonly result: string | undefined;
      readonly partial: boolean | undefined;
      readonly head: string;
      readonly follow: string;
      readonly subjects: ReadonlyArray<string>;
      readonly parentMoved: boolean;
      readonly log: string;
      readonly kept: boolean;
    }
  | {
      readonly op: "forceMoved";
      readonly result: string | undefined;
      readonly follow: string;
      readonly elsewhere: string;
      readonly again: ReadonlyArray<Again>;
      readonly kept: boolean;
    }
  | {
      readonly op: "merge";
      readonly result: string | undefined;
      readonly head: string;
      readonly follow: string;
      readonly missing: string;
      readonly subjects: ReadonlyArray<string>;
      readonly trees: readonly [seen: string, landed: string];
      readonly kept: boolean;
    }
  | {
      readonly op: "mergeMoved";
      readonly result: string | undefined;
      readonly follow: string;
      readonly elsewhere: string;
      readonly again: ReadonlyArray<Again>;
      readonly kept: boolean;
    }
  | {
      readonly op: "mergeRevise";
      readonly result: string | undefined;
      readonly rebased: boolean | undefined;
      readonly approved: string | undefined;
      readonly head: string;
      readonly follow: string;
      readonly missing: string;
    }
  | {
      readonly op: "mergeFresh";
      readonly result: string | undefined;
      readonly rebased: boolean | undefined;
      readonly commits: ReadonlyArray<string>;
      readonly moved: boolean;
    }
  | {
      readonly op: "reviseResume";
      readonly result: string | undefined;
      readonly prompts: ReadonlyArray<string>;
      readonly moved: boolean;
    }
  | {
      readonly op: "reviseNothing";
      readonly result: string | undefined;
      readonly prompts: ReadonlyArray<string>;
      readonly again: number;
      readonly moved: boolean;
    }
  | {
      readonly op: "reviseRebase";
      readonly result: string | undefined;
      readonly parent: string | undefined;
      readonly rebased: boolean | undefined;
      readonly moved: boolean;
    }
  | {
      readonly op: "reviseFresh" | "freshAway";
      readonly result: string | undefined;
      readonly prompts: ReadonlyArray<Fresh>;
      readonly moved: boolean;
    }
  | {
      readonly op: "drop";
      readonly result: string | undefined;
      readonly kept: boolean;
      readonly moved: boolean;
    };

interface Suite extends App {
  last: Reply | undefined;
  /** The origins whose main the suite itself moved: a landing's, or `moved`'s other commit. */
  readonly expectedMoves: Set<string>;
}

interface Snap {
  readonly last: Reply | undefined;
  readonly failed: ReadonlyArray<string>;
  readonly prompts: number;
}

const origins = (app: App) => `${app.folder}/origins`;

const originOf = (app: App, repo: string) => `${origins(app)}/${repo}.git`;

const flat = (repo: string) => repo.replace("/", "-");

/** `git` in `cwd`, as a test author who never signs; fails loudly. */
const git = async (cwd: string, args: ReadonlyArray<string>) => {
  // A test author's git, outside the layers of the code under test
  // oxlint-disable-next-line timmo-effect/prefer-platform-services
  const run = Bun.spawn(
    [
      "git",
      "-C",
      cwd,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);

  if (code !== 0)
    throw new Error(`git ${args.join(" ")} exited ${code}: ${err}`);

  return out.trim();
};

/** An event of git's `trace2` log, with what tells a refused `git am`. */
const decodeTraced = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.String,
      sid: Schema.String,
      argv: Schema.optionalKey(Schema.Array(Schema.String)),
      code: Schema.optionalKey(Schema.Number),
    }),
  ),
);

/** Where the workers' git traces itself to. */
const traceOf = (app: App) => `${app.folder}/git-trace`;

/** Whether the workers' git ran a `git am --3way` that failed, in `trace`. */
const amRefused = (trace: string) => {
  const events = trace
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => decodeTraced(line));

  const applies = new Set(
    events
      .filter(
        (each) => each.argv?.includes("am") && each.argv.includes("--3way"),
      )
      .map((each) => each.sid),
  );

  return events.some(
    (each) => each.event === "exit" && each.code !== 0 && applies.has(each.sid),
  );
};

const writeBytes = (path: string, bytes: Uint8Array) =>
  io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.makeDirectory(path.split("/").slice(0, -1).join("/"), {
        recursive: true,
      });
      yield* fs.writeFile(path, bytes);
    }),
  );

const write = (path: string, text: string) =>
  writeBytes(path, new TextEncoder().encode(text));

const read = (path: string) =>
  io(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)));

/** A bare origin with a first commit, and the clone the suite makes changes in. */
const makeOrigin = async (app: App, repo: string) => {
  const origin = originOf(app, repo);
  const work = `${app.folder}/work/${flat(repo)}`;

  await git(app.folder, [
    "init",
    "--bare",
    "--quiet",
    "--initial-branch=main",
    origin,
  ]);
  await git(app.folder, ["clone", "--quiet", origin, work]);
  await write(`${work}/README.md`, "# App\n");
  await write(`${work}/notes.txt`, "one\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "--quiet", "-m", "Start"]);
  await git(work, ["push", "--quiet", "origin", "HEAD:main"]);

  return { origin, work };
};

const tip = (app: App, repo: string) =>
  git(originOf(app, repo), ["rev-parse", "main"]);

/** What a landing left on the origin's main: its head, subjects, the head's trailer and its files. */
const landedOn = async (app: App, repo: string): Promise<Landed> => {
  const origin = originOf(app, repo);

  return {
    head: await git(origin, ["rev-parse", "main"]),
    subjects: (await git(origin, ["log", "--format=%s", "main"]))
      .split("\n")
      .filter((line) => line !== ""),
    trailer: await git(origin, [
      "log",
      "-1",
      "--format=%(trailers:key=Upkeep-Run,valueonly)",
      "main",
    ]),
    files: (await git(origin, ["ls-tree", "-r", "-z", "--name-only", "main"]))
      .split("\0")
      .filter((line) => line !== ""),
  };
};

/** The builder's commit, made in `work`: two files, and the run trailer its builder's commits carry. */
const commitChange = async (work: string, files: Record<string, string>) => {
  const base = await git(work, ["rev-parse", "HEAD"]);

  for (const [name, text] of Object.entries(files)) {
    await git(work, ["checkout", "--quiet", base, "--", "."]);
    await write(`${work}/${name}`, text);
  }

  await git(work, ["add", "-A"]);
  await git(work, [
    "commit",
    "--quiet",
    "-m",
    "Add the feature",
    "-m",
    "Upkeep-Run: run_builder",
  ]);

  return base;
};

/** The change as the review item stores it, read from `work`. */
const detailOf = async (
  work: string,
  base: string,
  repo: string,
  more: Partial<ReviewDetail> = {},
): Promise<ReviewDetail> => ({
  repo: repoSlug(repo),
  branch: "main",
  base,
  commits: (
    await git(work, [
      "log",
      "--reverse",
      "--topo-order",
      "--format=%H%x09%s",
      `${base}..HEAD`,
    ])
  )
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\t");

      return { sha, subject };
    }),
  patch: await git(work, [
    "format-patch",
    "--stdout",
    "--binary",
    `${base}..HEAD`,
  ]).then((text) => `${text}\n`),
  reason: "Make the feature",
  agentSummary: "Added the feature",
  ...more,
});

const hold = (app: App, repo: string, detail: ReviewDetail) =>
  on(
    app,
    Effect.flatMap(Held, (held) =>
      held.hold({
        kind: "review",
        coordinator: general,
        title: `Review: change to ${repo}`,
        summary: "Added the feature",
        choices: reviewChoices,
        recommendation: "approve",
        about: { repo: repoSlug(repo) },
        detail,
      }),
    ),
  );

const answer = (app: App, item: HeldItem, choiceId: string, text?: string) =>
  on(
    app,
    Effect.flatMap(Held, (held) =>
      held.answer({
        held: item.id,
        choice: choiceId,
        ...(text !== undefined && { text }),
        from: "dashboard",
      }),
    ),
  );

const settleEnds = (app: App) =>
  app.changes.filter(
    (each) =>
      Predicate.isTagged(each, "Ended") && each.automation === "review-settle",
  );

/** Answers the item, and waits for the settle run it queues to end. */
const settled = async (
  app: App,
  item: HeldItem,
  choiceId: string,
  options: { readonly text?: string; readonly within?: number } = {},
) => {
  const before = settleEnds(app).length;

  await answer(app, item, choiceId, options.text);

  const ended = await waitFor(
    "the settle run to end",
    () => {
      const now = settleEnds(app);

      return now.length > before ? now[before] : undefined;
    },
    options.within ?? 60_000,
  );

  return Predicate.isTagged(ended, "Ended") ? ended : undefined;
};

/** The worktrees every worker has left, kept or not. */
const worktreesLeft = (app: App) =>
  io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let found = 0;

      for (const machine of workers) {
        const root = `${app.folder}/${machine}/worktrees`;

        if (!(yield* fs.exists(root))) continue;

        for (const folder of yield* fs.readDirectory(root)) {
          const inside = yield* fs.readDirectory(`${root}/${folder}`);

          found += inside.filter((name) => name.startsWith("upkeep-")).length;
        }
      }

      return found;
    }),
  );

const dirExists = (path: string) =>
  io(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path)));

/** A worktree the builder kept on `machine`, as the worker's own Checkouts keeps one; the folder is the worker's. */
const keptWorktree = (
  app: App,
  machine: typeof workerA,
  repo: string,
  ref = "main",
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const dir = `${app.folder}/${machine}`;

        const checkouts = yield* Checkouts.make({
          mirrors: `${dir}/git`,
          worktrees: `${dir}/worktrees`,
          remote: `file://${origins(app)}/{repo}.git`,
        });

        const tree = yield* checkouts.worktree({
          repo: repoSlug(repo),
          name: "builder",
          ref,
        });

        yield* checkouts.keep(
          tree,
          DateTime.makeUnsafe(Date.now() + 7 * 24 * 60 * 60 * 1000),
        );

        return tree;
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAmbient, BunServices.layer))),
  );

const logOf = (app: App, run: RunId) =>
  on(
    app,
    Effect.flatMap(Log, (log) => log.read({ run, limit: 50 })),
  ).then((page) => page.entries.map((entry) => entry.text).join("\n"));

const open = async (ctx: { readonly seed: bigint }): Promise<Suite> => {
  const app = await openApp(ctx, {
    automations: ["review-settle"],
    repos: [],
  });

  for (const machine of workers) {
    await write(
      `${app.folder}/${machine}/.gitconfig`,
      [
        `[url "file://${origins(app)}/"]`,
        "\tinsteadOf = https://github.com/",
        "[user]",
        "\tname = Worker",
        "\temail = worker@example.com",
        "[commit]",
        "\tgpgsign = false",
        // What `rebase` reads to see `git am` refuse
        "[trace2]",
        `\teventTarget = ${traceOf(app)}`,
        "",
      ].join("\n"),
    );
  }

  await git(app.folder, ["init", "--quiet", `${app.folder}/work`]);

  return Object.assign(app, {
    last: undefined,
    expectedMoves: new Set<string>(),
  });
};

const approve = async (app: Suite): Promise<Reply> => {
  const repo = "acme/approve";
  const kept = await worktreesLeft(app);
  const { work } = await makeOrigin(app, repo);

  const base = await commitChange(work, {
    "src/feature.txt": "feature\n",
    "café.txt": "coffee\n",
    'say "hi".txt': "hi\n",
    "notes.txt": "one\ntwo\n",
  });

  const change = await detailOf(work, base, repo, {
    validateCmd: "grep -q feature src/feature.txt",
  });

  const item = await hold(app, repo, change);

  app.expectedMoves.add(repo);

  const ended = await settled(app, item, "approve");
  const landed = await landedOn(app, repo);

  return {
    op: "approve",
    result: ended?.result,
    landed,
    shown: filesOf(change.patch).map(({ path }) => path),
    log: ended === undefined ? "" : await logOf(app, ended.run),
    commit: landed.head,
    left: (await worktreesLeft(app)) - kept,
  };
};

const moved = async (app: Suite): Promise<Reply> => {
  const repo = "acme/moved";
  const { origin, work } = await makeOrigin(app, repo);
  const base = await commitChange(work, { "src/feature.txt": "feature\n" });
  const marker = `${app.folder}/moved-marker`;
  const script = `${app.folder}/move.sh`;
  const count = `${app.folder}/moved-count`;

  // Runs in the checkout being landed: the first time, someone else's commit
  // lands on the origin's main underneath it
  await write(
    script,
    [
      "#!/bin/sh",
      `echo x >> ${count}`,
      `if [ ! -e ${marker} ]; then`,
      `  touch ${marker}`,
      `  tmp=$(mktemp -d)`,
      `  git clone -q ${origin} "$tmp/x"`,
      `  cd "$tmp/x"`,
      "  echo other > other.txt",
      "  git add other.txt",
      '  git -c user.name=other -c user.email=other@example.com -c commit.gpgsign=false commit -q -m "Someone else"',
      "  git push -q origin HEAD:main",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
    // Written by the test, run by the worker
  );

  const item = await hold(
    app,
    repo,
    await detailOf(work, base, repo, { validateCmd: `sh ${script}` }),
  );

  app.expectedMoves.add(repo);

  const ended = await settled(app, item, "approve", { within: 120_000 });
  const runs = await read(count);

  return {
    op: "moved",
    result: ended?.result,
    landed: await landedOn(app, repo),
    validations: runs.split("\n").filter((line) => line !== "").length,
  };
};

/** The review held again for `repo`, once it is, with what it says and shows. */
const heldAgain = async (app: Suite, repo: string): Promise<Array<Again>> => {
  const again = await waitFor("the review to be held again", async () => {
    const open = await on(
      app,
      Effect.flatMap(Held, (held) =>
        held.list({ states: ["open"], kinds: ["review"] }),
      ),
    );

    const found = open.filter((each) => each.about.repo === repoSlug(repo));

    return found.length > 0 ? found : undefined;
  });

  return Promise.all(
    again.map(async (each) => {
      const detail = await on(
        app,
        Effect.flatMap(Held, (held) => held.detail({ held: each.id })),
      );

      return {
        summary: each.summary,
        error: detail?.error,
        recommendation: each.recommendation,
        choices: each.choices.map((one) => one.id),
        commits: detail?.commits.length ?? 0,
        patch: detail?.patch ?? "",
        hasDetail: detail !== null,
      };
    }),
  );
};

const invalid = async (app: Suite): Promise<Reply> => {
  const repo = "acme/invalid";
  const kept = await worktreesLeft(app);
  const { work } = await makeOrigin(app, repo);
  const before = await tip(app, repo);
  const base = await commitChange(work, { "src/feature.txt": "feature\n" });

  const item = await hold(
    app,
    repo,
    await detailOf(work, base, repo, {
      validateCmd: "echo 'lint says no'; exit 3",
    }),
  );

  const ended = await settled(app, item, "approve");

  return {
    op: "invalid",
    result: ended?.result,
    moved: (await tip(app, repo)) !== before,
    again: await heldAgain(app, repo),
    left: (await worktreesLeft(app)) - kept,
  };
};

/** A patch holding a file whose name can't be read lands nothing, and is held again saying so. */
const unnamed = async (app: Suite): Promise<Reply> => {
  const repo = "acme/unnamed";
  const { work } = await makeOrigin(app, repo);
  const before = await tip(app, repo);
  const base = await commitChange(work, { "src/feature.txt": "feature\n" });
  const change = await detailOf(work, base, repo);

  const item = await hold(
    app,
    repo,
    Object.assign({}, change, {
      patch: `${change.patch}diff --git "a/\\377.txt" "b/\\377.txt"\nnew file mode 100644\n`,
    }),
  );

  const ended = await settled(app, item, "approve");

  return {
    op: "unnamed",
    result: ended?.result,
    moved: (await tip(app, repo)) !== before,
    again: await heldAgain(app, repo),
  };
};

/** A kept worktree on `worker-a` holding the logo's commit, a binary file, so its patch is stored partly. */
const loggedBuilder = async (app: Suite, repo: string) => {
  const { origin } = await makeOrigin(app, repo);

  // The builder's own worktree, kept on `worker-a`, holds its commit
  const tree = await keptWorktree(app, workerA, repo);

  await write(`${tree.path}/src/note.txt`, "text\n");
  await writeBytes(
    `${tree.path}/logo.bin`,
    new Uint8Array([0, 1, 2, 3, 255, 0, 7, 9]),
  );
  await git(tree.path, ["add", "-A"]);
  await git(tree.path, [
    "commit",
    "--quiet",
    "-m",
    "Add the logo",
    "-m",
    "Upkeep-Run: run_builder",
  ]);

  return { origin, tree };
};

const keptDetail = (
  repo: string,
  tree: Checkouts.Worktree,
  more: Partial<ReviewDetail> = {},
) =>
  detailOf(tree.path, tree.base, repo, {
    worktree: tree.path,
    machine: workerA,
    ...more,
  });

const partial = async (app: Suite): Promise<Reply> => {
  const repo = "acme/partial";
  const { tree } = await loggedBuilder(app, repo);
  const item = await hold(app, repo, await keptDetail(repo, tree));

  const stored = await on(
    app,
    Effect.flatMap(Held, (held) => held.detail({ held: item.id })),
  );

  app.expectedMoves.add(repo);

  const ended = await settled(app, item, "approve");
  const landed = await landedOn(app, repo);

  return {
    op: "partial",
    result: ended?.result,
    partial: stored?.partial,
    landed,
    binary: await git(originOf(app, repo), [
      "cat-file",
      "-s",
      "main:logo.bin",
    ]).catch(() => "none"),
    kept: await dirExists(tree.path),
  };
};

const changed = async (app: Suite): Promise<Reply> => {
  const repo = "acme/changed";
  const { tree } = await loggedBuilder(app, repo);
  const before = await tip(app, repo);
  const item = await hold(app, repo, await keptDetail(repo, tree));

  // The builder's session goes on in its worktree after he looked at the change
  await write(`${tree.path}/src/late.txt`, "late\n");
  await git(tree.path, ["add", "-A"]);
  await git(tree.path, ["commit", "--quiet", "-m", "Something he never saw"]);

  const ended = await settled(app, item, "approve");

  return {
    op: "changed",
    result: ended?.result,
    moved: (await tip(app, repo)) !== before,
    again: await heldAgain(app, repo),
    kept: await dirExists(tree.path),
  };
};

const rebase = async (app: Suite): Promise<Reply> => {
  const repo = "acme/rebase";
  const { origin, tree } = await loggedBuilder(app, repo);

  // The repository refuses a patch adding a trailing space, so `git am` refuses the change; rebasing its commits applies no patch
  await git(tree.path, ["config", "apply.whitespace", "error"]);
  await write(`${tree.path}/src/note.txt`, "text \n");
  await git(tree.path, ["commit", "--quiet", "--all", "--amend", "--no-edit"]);

  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, { validateCmd: "true" }),
  );

  // Someone else lands on main first
  const other = `${app.folder}/work/other-rebase`;

  await git(app.folder, ["clone", "--quiet", origin, other]);
  await write(`${other}/other.txt`, "other\n");
  await git(other, ["add", "-A"]);
  await git(other, ["commit", "--quiet", "-m", "Someone else"]);
  await git(other, ["push", "--quiet", "origin", "HEAD:main"]);

  app.expectedMoves.add(repo);

  const traced = (await read(traceOf(app)).catch(() => "")).length;
  const ended = await settled(app, item, "approve");

  return {
    op: "rebase",
    result: ended?.result,
    landed: await landedOn(app, repo),
    refused: amRefused((await read(traceOf(app))).slice(traced)),
    builderTrailers: await git(origin, [
      "log",
      "--grep=run_builder",
      "--format=%h",
      "main",
    ]),
    kept: await dirExists(tree.path),
  };
};

/**
 * What a drift rebase leaves for review: a branch `follow` that follows main,
 * rebased in a kept worktree on `worker-a` over a main that has moved. Its
 * change is text only, so it is stored whole and nothing but the kept
 * worktree's machine can land it: its settle run is placed there by the
 * worktree, as a real rebase's is.
 */
const rebasedBranch = async (app: Suite, repo: string, resumable = false) => {
  const { origin, work } = await makeOrigin(app, repo);

  await git(work, ["checkout", "--quiet", "-b", "follow"]);
  await write(`${work}/station.txt`, "station\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "--quiet", "-m", "Station commit"]);
  await git(work, ["push", "--quiet", "origin", "HEAD:follow"]);

  // The branch it follows moves on
  await git(work, ["checkout", "--quiet", "main"]);
  await write(`${work}/parent.txt`, "parent\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "--quiet", "-m", "Parent moves"]);
  await git(work, ["push", "--quiet", "origin", "HEAD:main"]);

  const tree = await keptWorktree(app, workerA, repo, "follow");

  await git(tree.path, ["rebase", "--quiet", "refs/remotes/origin/main"]);

  // A builder's session to resume, and the flag a drift rebase's held change carries
  const session = resumable
    ? app.opencode.get(workerA)?.fake.seed({
        title: "Builder",
        directory: tree.path,
        metadata: {},
      })
    : undefined;

  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, {
      branch: "follow",
      ...(resumable && { rebased: true }),
      ...(session !== undefined && { session: sessionId(session.id) }),
      rebase: {
        parent: "main",
        from: await git(origin, ["rev-parse", "main~1"]),
        to: await git(origin, ["rev-parse", "main"]),
        picked: [
          {
            sha: await git(origin, ["rev-parse", "main"]),
            subject: "Parent moves",
          },
        ],
        replayed: 1,
        unchanged: 1,
        changed: [],
        added: [],
        dropped: [],
      },
    }),
  );

  return { origin, tree, item, session };
};

const forcePush = async (app: Suite): Promise<Reply> => {
  const repo = "acme/force";
  const { origin, tree, item } = await rebasedBranch(app, repo);
  const main = await git(origin, ["rev-parse", "main"]);
  const head = await git(tree.path, ["rev-parse", "HEAD"]);

  const stored = await on(
    app,
    Effect.flatMap(Held, (held) => held.detail({ held: item.id })),
  );

  const ended = await settled(app, item, "approve");

  return {
    op: "forcePush",
    result: ended?.result,
    partial: stored?.partial,
    head,
    follow: await git(origin, ["rev-parse", "follow"]),
    subjects: (await git(origin, ["log", "--format=%s", "follow"]))
      .split("\n")
      .filter((line) => line !== ""),
    parentMoved: (await git(origin, ["rev-parse", "main"])) !== main,
    log: ended === undefined ? "" : await logOf(app, ended.run),
    kept: await dirExists(tree.path),
  };
};

const forceMoved = async (app: Suite): Promise<Reply> => {
  const repo = "acme/forcemoved";
  const { origin, tree, item } = await rebasedBranch(app, repo);
  const other = `${app.folder}/work/other-force`;

  // Someone pushes to the branch after the rebase was made
  await git(app.folder, [
    "clone",
    "--quiet",
    "--branch",
    "follow",
    origin,
    other,
  ]);
  await write(`${other}/other.txt`, "other\n");
  await git(other, ["add", "-A"]);
  await git(other, ["commit", "--quiet", "-m", "Someone else"]);
  await git(other, ["push", "--quiet", "origin", "HEAD:follow"]);

  const elsewhere = await git(origin, ["rev-parse", "follow"]);
  const ended = await settled(app, item, "approve");

  return {
    op: "forceMoved",
    result: ended?.result,
    follow: await git(origin, ["rev-parse", "follow"]),
    elsewhere,
    again: await heldAgain(app, repo),
    kept: await dirExists(tree.path),
  };
};

/**
 * A branch `follow` and main each adding a file, `mainFile` on main, with the
 * builder's worktree kept on `follow`. Main's is `shared.txt` as the branch's
 * is unless said, so that merging main into the branch conflicts.
 */
const diverged = async (app: Suite, repo: string, mainFile = "shared.txt") => {
  const { origin, work } = await makeOrigin(app, repo);

  await git(work, ["checkout", "--quiet", "-b", "follow"]);
  await write(`${work}/shared.txt`, "station\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "--quiet", "-m", "Station commit"]);
  await git(work, ["push", "--quiet", "origin", "HEAD:follow"]);

  await git(work, ["checkout", "--quiet", "main"]);
  await write(`${work}/${mainFile}`, "parent\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "--quiet", "-m", "Parent moves"]);
  await git(work, ["push", "--quiet", "origin", "HEAD:main"]);

  return { origin, tree: await keptWorktree(app, workerA, repo, "follow") };
};

/** Merges main into the branch checked out at `directory`, resolving the conflict, as an agent would. */
const mergeMain = (directory: string) => {
  // Synchronous, as a builder's turn needs it
  // oxlint-disable-next-line timmo-effect/prefer-platform-services
  const made = Bun.spawnSync([
    "sh",
    "-c",
    'cd "$1" && git() { command git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false "$@"; }; git merge --quiet refs/remotes/origin/main >/dev/null 2>&1; printf "both\\n" > shared.txt && git add -A && git commit --quiet -m "Merge main"',
    "sh",
    directory,
  ]);

  if (made.exitCode !== 0)
    throw new Error(`The builder's merge failed: ${made.stderr.toString()}`);
};

/** What main has that the branch on the origin doesn't: nothing once main is in it. */
const missingFromFollow = (origin: string) =>
  git(origin, ["rev-list", "follow..main"]);

const merge = async (app: Suite): Promise<Reply> => {
  const repo = "acme/merge";
  const { origin, tree } = await diverged(app, repo);

  mergeMain(tree.path);

  const head = await git(tree.path, ["rev-parse", "HEAD"]);
  const seen = await git(tree.path, ["rev-parse", "HEAD^{tree}"]);

  // Held with nothing said about rebasing, as one already on the server is
  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, { branch: "follow" }),
  );

  const ended = await settled(app, item, "approve");

  return {
    op: "merge",
    result: ended?.result,
    head,
    follow: await git(origin, ["rev-parse", "follow"]),
    missing: await missingFromFollow(origin),
    subjects: (await git(origin, ["log", "--format=%s", "follow"]))
      .split("\n")
      .filter((line) => line !== "")
      .toSorted(),
    trees: [seen, await git(origin, ["rev-parse", "follow^{tree}"])],
    kept: await dirExists(tree.path),
  };
};

const mergeMoved = async (app: Suite): Promise<Reply> => {
  const repo = "acme/mergemoved";
  const { origin, tree } = await diverged(app, repo);
  const other = `${app.folder}/work/other-merge`;

  mergeMain(tree.path);

  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, { branch: "follow" }),
  );

  await git(app.folder, [
    "clone",
    "--quiet",
    "--branch",
    "follow",
    origin,
    other,
  ]);
  await write(`${other}/other.txt`, "other\n");
  await git(other, ["add", "-A"]);
  await git(other, ["commit", "--quiet", "-m", "Someone else"]);
  await git(other, ["push", "--quiet", "origin", "HEAD:follow"]);

  const elsewhere = await git(origin, ["rev-parse", "follow"]);
  const ended = await settled(app, item, "approve");

  return {
    op: "mergeMoved",
    result: ended?.result,
    follow: await git(origin, ["rev-parse", "follow"]),
    elsewhere,
    again: await heldAgain(app, repo),
    kept: await dirExists(tree.path),
  };
};

/** A builder's kept worktree and its session on `worker-a`, with a held review for them. */
const builder = async (
  app: Suite,
  repo: string,
  more: Partial<ReviewDetail> = {},
) => {
  const { work } = await makeOrigin(app, repo);
  const tree = await keptWorktree(app, workerA, repo);

  await write(`${tree.path}/src/feature.txt`, "feature\n");
  await git(tree.path, ["add", "-A"]);
  await git(tree.path, [
    "commit",
    "--quiet",
    "-m",
    "Add the feature",
    "-m",
    "Upkeep-Run: run_builder",
  ]);

  const fake = app.opencode.get(workerA)?.fake;

  const session = fake?.seed({
    title: "Builder",
    directory: tree.path,
    metadata: {},
  });

  const item = await hold(
    app,
    repo,
    await detailOf(tree.path, tree.base, repo, {
      worktree: tree.path,
      machine: workerA,
      ...(session !== undefined && { session: sessionId(session.id) }),
      ...more,
    }),
  );

  return { item, tree, session, work };
};

/** One outcome block that reads as a builder's change and as a reviewer's pass. */
const outcomeBlock = (summary: string) =>
  `Done.\n\`\`\`outcome\n${JSON.stringify({ summary, result: "changed", verdict: "pass", findings: [] })}\n\`\`\`\n`;

/** A commit the builder makes in its worktree during its turn, as a revising model would. */
const commitInTurn = (directory: string) => {
  // A test author's git, outside the layers of the code under test, and
  // synchronous so it lands before the turn's answer is written
  // oxlint-disable-next-line timmo-effect/prefer-platform-services
  const made = Bun.spawnSync([
    "sh",
    "-c",
    'printf "empty\\n" > "$1/empty.txt" && git -C "$1" add -A && git -C "$1" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m "Cover the empty case"',
    "sh",
    directory,
  ]);

  if (made.exitCode !== 0)
    throw new Error(`The builder's commit failed: ${made.stderr.toString()}`);
};

/**
 * The stand-in OpenCode answers every prompt at once with an outcome block, as
 * a model that has already finished would. A prompt `revises` picks takes its
 * turn in its worktree first, as a builder that revised its change: a commit,
 * unless `turn` says otherwise.
 */
const answering = (
  fake: FakeOpenCode | undefined,
  summary: string,
  revises: (prompt: Prompted) => boolean = () => false,
  turn = commitInTurn,
) => {
  if (fake === undefined) return () => undefined;

  const push = fake.prompts.push.bind(fake.prompts);

  fake.prompts.push = (...prompted) => {
    for (const each of prompted) {
      const directory = fake.sessions.get(each.session)?.directory;

      if (revises(each) && directory !== undefined) turn(directory);

      fake.write(each.session, "assistant", outcomeBlock(summary));
    }

    return push(...prompted);
  };

  return () => {
    fake.prompts.push = push;
  };
};

const reviseResume = async (app: Suite): Promise<Reply> => {
  const repo = "acme/resume";
  const { item, session } = await builder(app, repo);
  const before = await tip(app, repo);
  const fake = app.opencode.get(workerA)?.fake;

  const stop = answering(
    fake,
    "Covered the empty case",
    (prompt) => prompt.session === session?.id,
  );

  const ended = await settled(app, item, "revise-resume", {
    text: note,
    within: 120_000,
  }).finally(stop);

  return {
    op: "reviseResume",
    result: ended?.result,
    prompts: (fake?.prompts ?? [])
      .filter((prompt) => prompt.session === session?.id)
      .map((prompt) => prompt.text),
    moved: (await tip(app, repo)) !== before,
  };
};

/** Why the review in `reviseNothing` came back, as a failed landing holds it again. */
const didntLand =
  "It didn't land: The change doesn't apply to main any more, even rebased";

const reviseNothing = async (app: Suite): Promise<Reply> => {
  const repo = "acme/nothing";
  const { item, session } = await builder(app, repo, { error: didntLand });
  const before = await tip(app, repo);
  const fake = app.opencode.get(workerA)?.fake;
  const stop = answering(fake, "Nothing to change: it's on main already");

  // The recommended Request changes, pressed with no note
  const ended = await settled(app, item, "revise-resume", {
    within: 120_000,
  }).finally(stop);

  const open = await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.list({ states: ["open"], kinds: ["review"] }),
    ),
  );

  return {
    op: "reviseNothing",
    result: ended?.result,
    prompts: (fake?.prompts ?? [])
      .filter((prompt) => prompt.session === session?.id)
      .map((prompt) => prompt.text),
    again: open.filter((each) => each.about.repo === repoSlug(repo)).length,
    moved: (await tip(app, repo)) !== before,
  };
};

const reviseRebase = async (app: Suite): Promise<Reply> => {
  const repo = "acme/reviserebase";
  const { origin, item, session } = await rebasedBranch(app, repo, true);
  const before = await git(origin, ["rev-parse", "follow"]);

  const stop = answering(
    app.opencode.get(workerA)?.fake,
    "Covered the case",
    (prompt) => prompt.session === session?.id,
  );

  const ended = await settled(app, item, "revise-resume", {
    text: note,
    within: 120_000,
  }).finally(stop);

  const again = await waitFor(
    "the revised rebase to be held again",
    async () => {
      const open = await on(
        app,
        Effect.flatMap(Held, (held) =>
          held.list({ states: ["open"], kinds: ["review"] }),
        ),
      );

      return open.find((each) => each.about.repo === repoSlug(repo));
    },
  );

  const detail = await on(
    app,
    Effect.flatMap(Held, (held) => held.detail({ held: again.id })),
  );

  return {
    op: "reviseRebase",
    result: ended?.result,
    parent: detail?.rebase?.parent,
    rebased: detail?.rebased,
    moved: (await git(origin, ["rev-parse", "follow"])) !== before,
  };
};

/** The stand-in OpenCode of every worker, so a fresh builder is answered on whichever one runs it. */
const answeringEverywhere = (
  app: Suite,
  summary: string,
  revises?: (prompt: Prompted) => boolean,
) => {
  const stops = workers.map((machine) =>
    answering(app.opencode.get(machine)?.fake, summary, revises),
  );

  return () => {
    for (const stop of stops) stop();
  };
};

/** The review held again for `repo`, with its change. */
const revised = async (app: Suite, repo: string) => {
  const item = await waitFor("the revised change to be held", async () => {
    const open = await on(
      app,
      Effect.flatMap(Held, (held) =>
        held.list({ states: ["open"], kinds: ["review"] }),
      ),
    );

    return open.find((each) => each.about.repo === repoSlug(repo));
  });

  const detail = await on(
    app,
    Effect.flatMap(Held, (held) => held.detail({ held: item.id })),
  );

  return { item, detail };
};

const mergeRevise = async (app: Suite): Promise<Reply> => {
  const repo = "acme/mergerevise";
  const { origin, tree } = await diverged(app, repo);

  await write(`${tree.path}/feature.txt`, "feature\n");
  await git(tree.path, ["add", "-A"]);
  await git(tree.path, ["commit", "--quiet", "-m", "Add the feature"]);

  const session = app.opencode.get(workerA)?.fake.seed({
    title: "Builder",
    directory: tree.path,
    metadata: {},
  });

  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, {
      branch: "follow",
      ...(session !== undefined && { session: sessionId(session.id) }),
    }),
  );

  const stop = answering(
    app.opencode.get(workerA)?.fake,
    "Merged main",
    (prompt) => prompt.session === session?.id,
    mergeMain,
  );

  const ended = await settled(app, item, "revise-resume", {
    text: note,
    within: 120_000,
  }).finally(stop);

  const again = await revised(app, repo);
  const head = await git(tree.path, ["rev-parse", "HEAD"]);
  const approved = await settled(app, again.item, "approve");

  return {
    op: "mergeRevise",
    result: ended?.result,
    rebased: again.detail?.rebased,
    approved: approved?.result,
    head,
    follow: await git(origin, ["rev-parse", "follow"]),
    missing: await missingFromFollow(origin),
  };
};

const mergeFresh = async (app: Suite): Promise<Reply> => {
  const repo = "acme/mergefresh";
  const { origin, tree } = await diverged(app, repo, "parent.txt");

  // A clean merge, so the stored patch, main's commit, would apply to the branch
  await git(tree.path, [
    "merge",
    "--quiet",
    "--no-edit",
    "refs/remotes/origin/main",
  ]);

  const item = await hold(
    app,
    repo,
    await keptDetail(repo, tree, { branch: "follow", rebased: true }),
  );

  const before = await git(origin, ["rev-parse", "follow"]);

  const stop = answeringEverywhere(app, "Covered it", (prompt) =>
    prompt.text.includes("An earlier builder made one"),
  );

  const ended = await settled(app, item, "revise-fresh", {
    text: note,
    within: 120_000,
  }).finally(stop);

  const again = await revised(app, repo);

  return {
    op: "mergeFresh",
    result: ended?.result,
    rebased: again.detail?.rebased,
    commits: again.detail?.commits.map((each) => each.subject) ?? [],
    moved: (await git(origin, ["rev-parse", "follow"])) !== before,
  };
};

/** The prompts that started fresh builders for `repo`, on any worker, with whether the checkout they were started in has the earlier change. */
const freshPrompts = (app: Suite, repo: string) =>
  Promise.all(
    workers.flatMap((machine) => {
      const fake = app.opencode.get(machine)?.fake;

      return (fake?.prompts ?? [])
        .filter(
          (prompt) =>
            prompt.text.includes(`a change to ${repo},`) &&
            prompt.text.includes("An earlier builder made one"),
        )
        .map(async (prompt): Promise<Fresh> => {
          const directory = fake?.sessions.get(prompt.session)?.directory;

          return {
            text: prompt.text,
            applied:
              directory !== undefined &&
              (await dirExists(`${directory}/src/feature.txt`)),
          };
        });
    }),
  );

const reviseFresh = async (app: Suite): Promise<Reply> => {
  const repo = "acme/fresh";
  const { item } = await builder(app, repo);
  const before = await tip(app, repo);
  const stop = answeringEverywhere(app, "Covered it");

  const ended = await settled(app, item, "revise-fresh", {
    text: note,
    within: 120_000,
  }).finally(stop);

  return {
    op: "reviseFresh",
    result: ended?.result,
    prompts: await freshPrompts(app, repo),
    moved: (await tip(app, repo)) !== before,
  };
};

const freshAway = async (app: Suite): Promise<Reply> => {
  const repo = "acme/away";
  const { work } = await makeOrigin(app, repo);
  const base = await commitChange(work, { "src/feature.txt": "feature\n" });

  // Its builder's machine isn't connected, so a run pinned to it would never be placed
  const item = await hold(
    app,
    repo,
    await detailOf(work, base, repo, { machine: machineId("worker-gone") }),
  );

  const before = await tip(app, repo);
  const stop = answeringEverywhere(app, "Covered it");

  const ended = await settled(app, item, "revise-fresh", {
    text: note,
    within: 120_000,
  }).finally(stop);

  return {
    op: "freshAway",
    result: ended?.result,
    prompts: await freshPrompts(app, repo),
    moved: (await tip(app, repo)) !== before,
  };
};

const drop = async (app: Suite): Promise<Reply> => {
  const repo = "acme/drop";
  const { item, tree } = await builder(app, repo);
  const before = await tip(app, repo);
  const ended = await settled(app, item, "drop");

  return {
    op: "drop",
    result: ended?.result,
    kept: await dirExists(tree.path),
    moved: (await tip(app, repo)) !== before,
  };
};

const scenario: Record<Scenario, (app: Suite) => Promise<Reply>> = {
  approve,
  moved,
  invalid,
  unnamed,
  partial,
  changed,
  rebase,
  forcePush,
  forceMoved,
  merge,
  mergeMoved,
  mergeRevise,
  mergeFresh,
  reviseResume,
  reviseNothing,
  reviseRebase,
  reviseFresh,
  freshAway,
  drop,
};

const system = host<Suite, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe: (app) =>
    Promise.resolve({
      last: app.last,
      failed: settleEnds(app).flatMap((each) =>
        Predicate.isTagged(each, "Ended") && each.result === "failed"
          ? [each.run]
          : [],
      ),
      prompts: [...app.opencode.values()].reduce(
        (total, each) => total + each.fake.sessions.size,
        0,
      ),
    }),
  close: closeApp,
});

const judge = (reply: Reply) => {
  switch (reply.op) {
    case "approve":
      expect(reply.result, "approve-lands").toEqual("done");
      expect(reply.landed.subjects, "approve-commit-on-main").toEqual([
        "Add the feature",
        "Start",
      ]);
      expect(reply.landed.files.toSorted(), "approve-lands-every-file").toEqual(
        [
          "README.md",
          "café.txt",
          "notes.txt",
          'say "hi".txt',
          "src/feature.txt",
        ].toSorted(),
      );
      expect(
        reply.shown.toSorted(),
        "approve-lands-what-the-sheet-shows",
      ).toEqual(
        ["café.txt", "notes.txt", 'say "hi".txt', "src/feature.txt"].toSorted(),
      );
      assert(
        reply.landed.trailer !== "" &&
          !reply.landed.trailer.includes("run_builder"),
        "approve-stamps-the-settle-run",
        `the head carries ${JSON.stringify(reply.landed.trailer)}`,
      );
      assert(
        reply.log.includes(reply.commit),
        "approve-log-names-the-commit",
        `the Log says ${JSON.stringify(reply.log)}`,
      );
      expect(reply.left, "approve-leaves-no-worktree").toEqual(0);

      return;
    case "moved":
      expect(reply.result, "moved-lands").toEqual("done");
      expect(reply.landed.subjects, "moved-lands-on-top-of-the-move").toEqual([
        "Add the feature",
        "Someone else",
        "Start",
      ]);
      expect(reply.validations, "moved-validates-each-attempt").toEqual(2);

      return;
    case "invalid":
      expect(reply.result, "invalid-holds").toEqual("held");
      assert(!reply.moved, "invalid-lands-nothing", "the origin moved");
      expect(reply.again.length, "invalid-holds-one-review-again").toEqual(1);
      assert(
        reply.again.every(
          (each) =>
            each.summary.includes("lint says no") &&
            each.hasDetail &&
            each.choices.includes("approve") &&
            each.choices.includes("drop"),
        ),
        "invalid-says-why-and-keeps-the-change",
        JSON.stringify(reply.again),
      );
      assert(
        reply.again.every(
          (each) =>
            each.error?.startsWith("It didn't land") === true &&
            each.error.includes("lint says no") &&
            each.recommendation !== "approve",
        ),
        "invalid-error-is-in-the-change-and-approve-isnt-recommended",
        JSON.stringify(reply.again),
      );
      expect(reply.left, "invalid-leaves-no-worktree").toEqual(0);

      return;
    case "unnamed":
      expect(reply.result, "unnamed-holds").toEqual("held");
      assert(!reply.moved, "unnamed-lands-nothing", "the origin moved");
      assert(
        reply.again.length === 1 &&
          reply.again.every(
            (each) =>
              each.error?.startsWith("It didn't land") === true &&
              each.error.includes("can't read the name") &&
              each.error.includes('diff --git "a/\\377.txt"') &&
              each.hasDetail &&
              each.recommendation !== "approve",
          ),
        "unnamed-says-which-file-and-keeps-the-change",
        JSON.stringify(reply.again),
      );

      return;
    case "partial":
      expect(reply.result, "partial-lands").toEqual("done");
      expect(reply.partial, "partial-is-stored-partly").toEqual(true);
      expect(
        reply.landed.files.toSorted(),
        "partial-lands-the-whole-change",
      ).toEqual(["README.md", "logo.bin", "notes.txt", "src/note.txt"]);
      expect(reply.binary, "partial-binary-intact").toEqual("8");
      assert(!reply.kept, "partial-releases-the-kept-worktree", "still there");

      return;
    case "changed":
      expect(reply.result, "changed-holds").toEqual("held");
      assert(!reply.moved, "changed-pushes-nothing", "the origin moved");
      expect(reply.again.length, "changed-holds-one-review-again").toEqual(1);
      assert(
        reply.again.every(
          (each) =>
            each.error?.includes("The change moved since you saw it") ===
              true &&
            each.error.includes("Something he never saw") &&
            each.commits === 2 &&
            each.patch.includes("late.txt") &&
            each.recommendation !== "approve",
        ),
        "changed-says-it-moved-and-shows-the-new-commits",
        JSON.stringify(reply.again),
      );
      assert(reply.kept, "changed-keeps-the-worktree", "it was removed");

      return;
    case "rebase":
      expect(reply.result, "rebase-lands").toEqual("done");
      expect(reply.landed.subjects, "rebase-lands-over-the-move").toEqual([
        "Add the logo",
        "Someone else",
        "Start",
      ]);
      assert(
        reply.refused,
        "rebase-is-the-fallback",
        "git am was never refused, so the commits weren't rebased",
      );
      expect(
        reply.builderTrailers,
        "rebase-drops-the-builders-trailer",
      ).toEqual("");
      assert(
        reply.landed.trailer !== "",
        "rebase-stamps-the-settle-run",
        "no trailer",
      );
      assert(!reply.kept, "rebase-releases-the-kept-worktree", "still there");

      return;
    case "forcePush":
      expect(reply.result, "force-push-lands").toEqual("done");
      expect(reply.partial === true, "force-push-is-text-only").toEqual(false);
      expect(reply.follow, "force-push-lands-the-tip-he-saw").toEqual(
        reply.head,
      );
      expect(reply.subjects, "force-push-rebased-history").toEqual([
        "Station commit",
        "Parent moves",
        "Start",
      ]);
      assert(
        !reply.parentMoved,
        "force-push-leaves-the-parent-alone",
        "main moved",
      );
      assert(
        reply.log.includes(reply.follow),
        "force-push-log-names-the-commit",
        `the Log says ${JSON.stringify(reply.log)}`,
      );
      assert(
        !reply.kept,
        "force-push-releases-the-kept-worktree",
        "still there",
      );

      return;
    case "forceMoved":
      expect(reply.result, "force-moved-holds").toEqual("held");
      expect(reply.follow, "force-moved-never-overwrites").toEqual(
        reply.elsewhere,
      );
      assert(
        reply.again.length === 1 &&
          reply.again.every(
            (each) =>
              each.error?.includes("moved since the change was made") ===
                true && each.recommendation === "revise-fresh",
          ),
        "force-moved-says-why-and-recommends-start-fresh",
        JSON.stringify(reply.again),
      );
      assert(reply.kept, "force-moved-keeps-the-worktree", "it was removed");

      return;
    case "merge":
      expect(reply.result, "merge-lands").toEqual("done");
      expect(reply.follow, "merge-lands-the-tip-he-saw").toEqual(reply.head);
      expect(reply.trees[1], "merge-lands-the-tree-he-saw").toEqual(
        reply.trees[0],
      );
      expect(reply.missing, "merge-has-mains-tip").toEqual("");
      expect(reply.subjects, "merge-copies-nothing").toEqual([
        "Merge main",
        "Parent moves",
        "Start",
        "Station commit",
      ]);
      assert(!reply.kept, "merge-releases-the-kept-worktree", "still there");

      return;
    case "mergeMoved":
      expect(reply.result, "moved-merge-holds").toEqual("held");
      expect(reply.follow, "moved-merge-pushes-nothing").toEqual(
        reply.elsewhere,
      );
      assert(
        reply.again.length === 1 &&
          reply.again.every(
            (each) =>
              each.error?.includes("moved since the change was made") ===
                true && each.recommendation === "revise-fresh",
          ),
        "moved-merge-says-why-and-recommends-start-fresh",
        JSON.stringify(reply.again),
      );
      assert(reply.kept, "moved-merge-keeps-the-worktree", "it was removed");

      return;
    case "mergeRevise":
      expect(reply.result, "revised-merge-is-held-again").toEqual("held");
      expect(reply.rebased, "held-merge-says-only-its-worktree-lands").toEqual(
        true,
      );
      expect(reply.approved, "revised-merge-lands").toEqual("done");
      expect(reply.follow, "revised-merge-lands-its-tip").toEqual(reply.head);
      expect(reply.missing, "revised-merge-has-mains-tip").toEqual("");

      return;
    case "mergeFresh":
      expect(reply.result, "fresh-after-merge-is-held").toEqual("held");
      expect(reply.commits, "fresh-after-merge-copies-nothing").toEqual([
        "Cover the empty case",
      ]);
      expect(reply.rebased, "fresh-without-a-merge-lands-anywhere").toEqual(
        false,
      );
      assert(!reply.moved, "fresh-after-merge-lands-nothing", "it moved");

      return;
    case "reviseResume":
      expect(reply.result, "resume-ends").toEqual("held");
      assert(
        reply.prompts.length === 1 &&
          reply.prompts.every((each) => each.includes(note)),
        "resume-prompts-the-builders-session-once-with-the-note",
        JSON.stringify(reply.prompts),
      );
      assert(!reply.moved, "resume-lands-nothing", "the origin moved");

      return;
    case "reviseNothing":
      expect(reply.result, "nothing-to-change-ends-the-settle").toEqual(
        "nothing",
      );
      assert(
        reply.prompts.length === 1 &&
          reply.prompts.every(
            (each) =>
              each.includes(`Why it came back: ${didntLand}`) &&
              !each.includes("Please revise your change."),
          ),
        "nothing-prompts-once-saying-why-it-came-back",
        JSON.stringify(reply.prompts),
      );
      expect(reply.again, "nothing-holds-no-review-again").toEqual(0);
      assert(!reply.moved, "nothing-lands-nothing", "the origin moved");

      return;
    case "reviseRebase":
      expect(reply.result, "revised-rebase-is-held-again").toEqual("held");
      expect(reply.parent, "revised-rebase-is-still-onto-its-parent").toEqual(
        "main",
      );
      expect(
        reply.rebased,
        "revised-rebase-is-still-pushed-with-a-lease",
      ).toEqual(true);
      assert(!reply.moved, "revised-rebase-lands-nothing", "the origin moved");

      return;
    case "reviseFresh":
    case "freshAway":
      expect(reply.result, `${reply.op}-holds-the-new-change`).toEqual("held");
      expect(reply.prompts.length, `${reply.op}-starts-one-builder`).toEqual(1);
      assert(
        reply.prompts.every(
          (each) =>
            each.applied &&
            each.text.includes("What the user asked for") &&
            each.text.includes(note) &&
            each.text.includes("already in this checkout") &&
            !each.text.includes("diff --git"),
        ),
        `${reply.op}-builder-starts-on-the-applied-change-not-a-pasted-patch`,
        JSON.stringify(reply.prompts),
      );
      assert(!reply.moved, `${reply.op}-lands-nothing`, "the origin moved");

      return;
    case "drop":
      expect(reply.result, "drop-settles").toEqual("done");
      assert(!reply.kept, "drop-removes-the-worktree", "still there");
      assert(!reply.moved, "drop-lands-nothing", "the origin moved");
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "review",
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

    expect(snap.failed, "no-settle-run-fails").toEqual([]);
  },
});
