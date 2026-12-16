/**
 * Properties of landing a wiki run's commit on a branch another run moved:
 * what the commit left out, such as the mise.lock the checks' tools rewrite,
 * is discarded so the rebase goes ahead and none of it lands, and a rebase
 * that stops on something that isn't the agent's to settle says why. The
 * landing runs against a bare repository standing in for GitHub.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { expect } from "bun:test";
import { Effect, FileSystem, Layer, Path } from "effect";
import { run } from "../Command";
import * as RunLog from "../RunLog";
import { land, rebaseStopped } from "./wiki";

const folder = "wiki";

propTest(
  "a stopped rebase is the agent's only when every conflict is a wiki page, and otherwise says why",
  property(
    gen.array(
      gen.constantFrom("wiki/log.md", "wiki/a.md", "mise.lock", "wikis/a.md"),
      { maxLength: 3 },
    ),
    gen.constantFrom(
      "git rebase --quiet FETCH_HEAD exited with 1\nerror: cannot rebase: You have unstaged changes.",
      "git rebase exited with 128",
    ),
    (files, error, cx) => {
      const pages = files.filter((file) => file.startsWith(`${folder}/`));
      const stopped = rebaseStopped(files, folder, error);

      cx.collect(
        files.length === 0
          ? "no conflict"
          : pages.length === files.length
            ? "pages"
            : "other files",
      );

      if (files.length > 0 && pages.length === files.length)
        expect(stopped).toBeNull();
      else if (files.length === 0)
        expect(stopped).toBe(
          `Rebasing the wiki's pages stopped on something other than a conflict: ${error}`,
        );
      else {
        for (const file of files) expect(stopped).toContain(file);
        expect(stopped).not.toContain(error);
      }
    },
  ),
);

const services = Layer.mergeAll(
  Layer.succeed(RunLog.RunLog, RunLog.RunLog.of({ write: () => Effect.void })),
  BunServices.layer,
);

const git = (cwd: string, ...args: Array<string>) =>
  run("git", args, { cwd, trusted: "" }).pipe(Effect.map((out) => out.trim()));

const commit = Effect.fnUntraced(function* (
  cwd: string,
  file: string,
  text: string,
) {
  const path = yield* Path.Path;

  yield* (yield* FileSystem.FileSystem).writeFileString(
    path.join(cwd, file),
    text,
  );
  yield* git(cwd, "add", file);
  yield* git(cwd, "commit", "--quiet", "-m", `Write ${file}`);
});

const clone = Effect.fnUntraced(function* (origin: string, into: string) {
  const path = yield* Path.Path;

  yield* git(path.dirname(into), "clone", "--quiet", origin, into);
  yield* git(into, "config", "user.email", "test@example.com");
  yield* git(into, "config", "user.name", "Test");
});

/** What a run's checks or agent can leave beside its commit. */
const leftOut = gen.record({
  lock: gen.constantFrom("none", "unstaged", "staged"),
  page: gen.bool(),
});

propTest(
  "what the commit left out is discarded before the rebase, so the commit lands without it",
  { timeout: 120_000 },
  property(leftOut, async ({ lock, page }, cx) => {
    cx.collect(`lock ${lock}${page ? ", page" : ""}`);

    const landed = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "wiki-land-",
        });

        const origin = path.join(root, "origin.git");
        const theirs = path.join(root, "theirs");
        const work = path.join(root, "work");

        yield* git(root, "init", "--quiet", "--bare", "-b", "main", origin);
        yield* clone(origin, theirs);
        yield* commit(theirs, "mise.toml", '[tasks.check]\nrun = "true"\n');
        yield* commit(theirs, "mise.lock", "# locked\n");
        yield* fs.makeDirectory(path.join(theirs, folder));
        yield* commit(theirs, `${folder}/a.md`, "# A\n");
        yield* git(theirs, "push", "--quiet", "origin", "HEAD:main");

        // This run's page, and another run's beating it to the branch
        yield* clone(origin, work);
        yield* commit(work, `${folder}/b.md`, "# B\n");
        yield* commit(theirs, `${folder}/c.md`, "# C\n");
        yield* git(theirs, "push", "--quiet", "origin", "HEAD:main");

        if (lock !== "none") {
          yield* fs.writeFileString(
            path.join(work, "mise.lock"),
            "# rewritten by the checks\n",
          );

          if (lock === "staged") yield* git(work, "add", "mise.lock");
        }

        if (page)
          yield* fs.writeFileString(
            path.join(work, folder, "a.md"),
            "# A, half edited\n",
          );

        const head = yield* land(
          "owner/notes",
          { branch: "main", options: { cwd: work, trusted: root } },
          folder,
          "/notes",
          () => Effect.void,
        );

        return {
          head,
          tip: (yield* git(
            work,
            "ls-remote",
            "origin",
            "refs/heads/main",
          )).split("\t")[0],
          pages: (yield* git(
            work,
            "ls-tree",
            "--name-only",
            "HEAD",
            `${folder}/`,
          )).split("\n"),
          lock: yield* git(work, "show", "origin/main:mise.lock"),
          a: yield* git(work, "show", `origin/main:${folder}/a.md`),
          dirty: yield* git(
            work,
            "status",
            "--porcelain",
            "--untracked-files=no",
          ),
        };
      }).pipe(Effect.scoped, Effect.provide(services)),
    );

    expect(landed.tip).toBe(landed.head);
    expect(landed.pages).toEqual([
      `${folder}/a.md`,
      `${folder}/b.md`,
      `${folder}/c.md`,
    ]);
    expect(landed.lock).toBe("# locked");
    expect(landed.a).toBe("# A");
    expect(landed.dirty).toBe("");
  }).withOptions({ maxRuns: 6, suppressHealthChecks: ["TooSlow"] }),
);
