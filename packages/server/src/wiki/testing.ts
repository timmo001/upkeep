/**
 * Test helpers for the Wiki, shared by its tests and Tear model: its real
 * `layerSql` over S1's `:memory:` store with the real Log, Held, Work,
 * Coordinators, Automations and Infra, a real git checkout of a temporary
 * repository whose remote is a bare one beside it, and a test clock set
 * before any layer starts its timers. Sessions isn't merged yet, so its
 * `wake` is a stand-in that records what it was asked; every other Sessions
 * operation dies.
 */
import { BunServices } from "@effect/platform-bun";
import * as Runs from "@upkeep/api/runs/Service";
import type { UpkeepEvent } from "@upkeep/api/runs/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import type { Wake } from "@upkeep/api/sessions/Schema";
import { Context, Effect, FileSystem, Layer, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as AutomationsSql from "../automations/Sql.ts";
import { layer as automationHooks } from "../automations/Hooks.ts";
import * as CoordinatorsSql from "../coordinators/Sql.ts";
import { layer as coordinatorHooks } from "../coordinators/Hooks.ts";
import * as HeldSql from "../held/Sql.ts";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import { layerSql as infraSql } from "../settings/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Secrets from "../tokens/Secrets.ts";
import * as WorkSql from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";

/** When the test clock starts. */
export const start = Date.parse("2026-12-18T12:00:00.000Z");

/** Every `wake` Sessions was asked for, in order. */
export class Woken extends Context.Service<
  Woken,
  Ref.Ref<ReadonlyArray<Wake>>
>()("@upkeep/server/wiki/testing/Woken") {}

const unused = Effect.die("Sessions isn't merged: only wake is stood in for");

const sessionsStandIn = Layer.effect(
  Sessions.Service,
  Effect.gen(function* () {
    const woken = yield* Woken;

    return Sessions.Service.of({
      start: () => unused,
      get: () => unused,
      list: () => unused,
      ownerOf: () => unused,
      subagentModels: () => unused,
      link: () => unused,
      wake: (wake) => Ref.update(woken, (all) => [...all, wake]),
      compact: () => unused,
      fresh: () => unused,
      end: () => unused,
      interrupt: () => unused,
      rename: () => unused,
      focus: () => unused,
      models: () => unused,
      setModel: () => unused,
      observe: () => unused,
      failed: () => unused,
      scriptStuck: () => unused,
      nudgeFailed: () => unused,
      leftOvers: () => unused,
      stopLeft: () => unused,
      recordMedia: () => unused,
      transcript: () => unused,
      message: () => unused,
      follow: () => Stream.die("unused"),
      say: () => unused,
      catalog: () => unused,
      command: () => unused,
      search: () => unused,
      changes: () => Stream.die("unused"),
    });
  }),
).pipe(
  Layer.provideMerge(Layer.effect(Woken, Ref.make<ReadonlyArray<Wake>>([]))),
);

/** Every Upkeep event Runs was asked to fire, in order. */
export class Emitted extends Context.Service<
  Emitted,
  Ref.Ref<ReadonlyArray<UpkeepEvent>>
>()("@upkeep/server/wiki/testing/Emitted") {}

const runsStandIn = Layer.effect(
  Runs.Service,
  Effect.gen(function* () {
    const emitted = yield* Emitted;

    return Runs.Service.of({
      queue: () => unused,
      get: () => unused,
      list: () => unused,
      cancel: () => unused,
      claim: () => unused,
      heartbeat: () => unused,
      progress: () => unused,
      finish: () => unused,
      release: () => unused,
      park: () => unused,
      unpark: () => unused,
      parks: () => unused,
      emit: (event) =>
        Ref.update(emitted, (all) => [...all, event]).pipe(Effect.as([])),
      workTime: () => unused,
      changes: () => Stream.die("unused"),
    });
  }),
).pipe(
  Layer.provideMerge(
    Layer.effect(Emitted, Ref.make<ReadonlyArray<UpkeepEvent>>([])),
  ),
);

/** The wiki's temporary repositories: its remote, the checkout the Wiki writes, and a second clone to push from. */
export class Repos extends Context.Service<
  Repos,
  {
    readonly remote: string;
    readonly checkout: string;
    readonly elsewhere: string;
  }
>()("@upkeep/server/wiki/testing/Repos") {}

/** Runs `git` as a test user and returns its output. */
export const git = (args: ReadonlyArray<string>, cwd: string | undefined) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* spawner.string(
      ChildProcess.make(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
        { cwd, stdin: "ignore" },
      ),
    );
  });

export interface Options {
  /** Pages the first commit holds, by file name (`repos/timmo001/upkeep.md`). */
  readonly files?: Readonly<Record<string, string>>;
}

const repos = (options: Options) =>
  Layer.effect(
    Repos,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "upkeep-wiki-" });
      const remote = `${dir}/remote.git`;
      const checkout = `${dir}/checkout`;
      const elsewhere = `${dir}/elsewhere`;

      yield* git(
        ["init", "--bare", "--quiet", "--initial-branch=main", remote],
        undefined,
      );
      yield* git(["clone", "--quiet", remote, checkout], undefined);

      for (const [file, text] of Object.entries(options.files ?? {})) {
        const path = `${checkout}/${file}`;

        yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fs.writeFileString(path, text);
      }

      yield* fs.writeFileString(`${checkout}/README.md`, "# Wiki\n");
      yield* git(["add", "-A"], checkout);
      yield* git(["commit", "--quiet", "-m", "Start"], checkout);
      yield* git(["push", "--quiet", "-u", "origin", "HEAD:main"], checkout);
      yield* git(["config", "user.name", "test"], checkout);
      yield* git(["config", "user.email", "test@example.com"], checkout);
      yield* git(["clone", "--quiet", remote, elsewhere], undefined);

      return Repos.of({ remote, checkout, elsewhere });
    }),
  );

/** The remote refuses every push from now on. */
export const refusePushes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { remote } = yield* Repos;
  const hook = `${remote}/hooks/pre-receive`;

  yield* fs.writeFileString(hook, "#!/bin/sh\necho refused >&2\nexit 1\n");
  yield* fs.chmod(hook, 0o755);
});

/** The remote takes pushes again. */
export const allowPushes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { remote } = yield* Repos;

  yield* fs.remove(`${remote}/hooks/pre-receive`, { force: true });
});

/**
 * The checkout's pre-push hook refuses, like the vault's lint, every push whose pages hold `<bad>`: with hk's noise, then markdownlint's finding for each file (`<page>.md:<line>:<column> error MD033 ...`, relative to the repository's root, which here is the wiki's folder). It looks at every page, as a lint of the whole vault does, or with `"pushed"` only at the pages the push changes, as hk's pre-push does.
 */
export const lintPushes = (scope: "everything" | "pushed" = "everything") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { checkout } = yield* Repos;
    const hook = `${checkout}/.git/hooks/pre-push`;

    yield* fs.writeFileString(
      hook,
      [
        "#!/bin/sh",
        ...(scope === "everything"
          ? [`if found=$(git grep -n '<bad>' HEAD -- '*.md'); then`]
          : [
              `files=$(git diff --name-only '@{u}..HEAD' -- '*.md')`,
              `if [ -n "$files" ] && found=$(git grep -n '<bad>' HEAD -- $files); then`,
            ]),
        `  echo "hk: pre-push markdownlint" >&2`,
        `  echo "$found" | sed -E 's|^HEAD:([^:]+):([0-9]+):.*|\\1:\\2:7 error MD033/no-inline-html Inline HTML [Element: bad]|' >&2`,
        `  echo "Summary: 1 issue in 1 file" >&2`,
        "  exit 1",
        "fi",
        "",
      ].join("\n"),
    );
    yield* fs.chmod(hook, 0o755);
  });

/** The checkout's pre-push hook refuses, like the vault's wiki check, every push whose pages hold `<nofront>`, saying `<page>.md: no frontmatter` for each, with no line and no rule. */
export const wikiCheckPushes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { checkout } = yield* Repos;
  const hook = `${checkout}/.git/hooks/pre-push`;

  yield* fs.writeFileString(
    hook,
    [
      "#!/bin/sh",
      `if found=$(git grep -l '<nofront>' HEAD -- '*.md'); then`,
      `  echo "$found" | sed -E 's|^HEAD:(.*)$|\\1: no frontmatter|' >&2`,
      "  exit 1",
      "fi",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(hook, 0o755);
});

/** Another pull fetches into the checkout from now on: each time the remote-tracking ref moves, FETCH_HEAD gets a second branch to merge. */
export const fetchElsewhereToo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { checkout } = yield* Repos;
  const hook = `${checkout}/.git/hooks/reference-transaction`;

  yield* fs.writeFileString(
    hook,
    [
      "#!/bin/sh",
      `if grep -q refs/remotes/origin/main && [ "$1" = committed ]; then`,
      `  printf '%s\\t\\tbranch other of elsewhere\\n' "$(git rev-parse HEAD)" >> "$(git rev-parse --git-dir)/FETCH_HEAD"`,
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(hook, 0o755);
});

/** Pushes a file to the remote from the second clone, as another author would. */
export const pushElsewhere = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { elsewhere } = yield* Repos;
    const path = `${elsewhere}/${file}`;

    yield* git(["pull", "--quiet", "--rebase"], elsewhere);
    yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), {
      recursive: true,
    });
    yield* fs.writeFileString(path, text);
    yield* git(["add", "-A"], elsewhere);
    yield* git(["commit", "--quiet", "-m", `Change ${file}`], elsewhere);
    yield* git(["push", "--quiet"], elsewhere);
  });

/** The remote's `main` commit, to compare with the checkout's. */
export const remoteHead = Effect.gen(function* () {
  const { remote } = yield* Repos;

  return (yield* git(["rev-parse", "main"], remote)).trim();
});

/** The checkout's own `HEAD`. */
export const checkoutHead = Effect.gen(function* () {
  const { checkout } = yield* Repos;

  return (yield* git(["rev-parse", "HEAD"], checkout)).trim();
});

/** What `git status --porcelain` shows in the checkout: empty when it's clean. */
export const dirty = Effect.gen(function* () {
  const { checkout } = yield* Repos;

  return (yield* git(["status", "--porcelain"], checkout)).trim();
});

/** The full message of the checkout's newest commit. */
export const lastMessage = Effect.gen(function* () {
  const { checkout } = yield* Repos;

  return (yield* git(["log", "-1", "--format=%B"], checkout)).trim();
});

/** How many commits the checkout's `HEAD` has behind it. */
export const commitCount = Effect.gen(function* () {
  const { checkout } = yield* Repos;

  return Number((yield* git(["rev-list", "--count", "HEAD"], checkout)).trim());
});

/** A file in the checkout, or undefined when it isn't there. */
export const read = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { checkout } = yield* Repos;
    const path = `${checkout}/${file}`;

    return (yield* fs.exists(path))
      ? yield* fs.readFileString(path)
      : undefined;
  });

const stack = (wikiDir: string) =>
  layerSql.pipe(
    Layer.provideMerge(runsStandIn),
    Layer.provideMerge(sessionsStandIn),
    Layer.provideMerge(AutomationsSql.layerSql),
    Layer.provideMerge(automationHooks),
    Layer.provideMerge(CoordinatorsSql.layerSql),
    Layer.provideMerge(coordinatorHooks),
    Layer.provideMerge(infraSql),
    Layer.provideMerge(HeldSql.layerSql),
    Layer.provideMerge(WorkSql.layerSql),
    Layer.provideMerge(Secrets.layerRandom),
    Layer.provideMerge(logLayer),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest({ wikiDir })),
  );

/** The service over a fresh temporary repository, remote and checkout, with a test clock that starts at `start`. */
export const layer = (options: Options = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { checkout } = yield* Repos;

      return stack(checkout);
    }),
  ).pipe(
    Layer.provideMerge(repos(options)),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
    Layer.provideMerge(TestClock.layer()),
  );
