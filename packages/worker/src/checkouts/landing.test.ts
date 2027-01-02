/**
 * Landing a patch over real git: each commit lands with its message, author
 * and date, whatever the message holds that `git am` would read as its end or
 * as a header.
 */
import { afterAll, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Result, type Scope } from "effect";
import {
  withoutRunTrailers,
  withoutRunTrailersOf,
} from "../steps/review-settle/validation.ts";
import * as Git from "./Git.ts";
import { applyPatch } from "./landing.ts";
import { removeRoot, tempRoot } from "./testing.ts";

const root = tempRoot();

afterAll(() => removeRoot(root));

const who = {
  GIT_AUTHOR_NAME: "Ann Ünder",
  GIT_AUTHOR_EMAIL: "ann@example.test",
  GIT_COMMITTER_NAME: "Com",
  GIT_COMMITTER_EMAIL: "com@example.test",
};

const run = <A, E>(
  effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const git = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  const { run } = yield* Git.make;

  return yield* run(args, {
    cwd,
    env: who,
    ...(stdin !== undefined && { stdin }),
  });
});

interface Case {
  readonly messages: ReadonlyArray<string>;
  /** What the changed file gets with each commit. */
  readonly line?: string;
  /** Config of the repository the patch is made in, and of the one it lands in. */
  readonly from?: readonly [string, string];
  readonly onto?: readonly [string, string];
  /** An empty commit after each one. */
  readonly empty?: boolean;
  /** The branch has a commit of its own by now. */
  readonly moved?: boolean;
}

/** A repository with `messages` committed on it, its clone to land them in, and their patch. */
const made = Effect.fnUntraced(function* (name: string, options: Case) {
  const fs = yield* FileSystem.FileSystem;
  const a = `${root}/${name}-a`;
  const b = `${root}/${name}-b`;

  const configure = Effect.fnUntraced(function* (
    repo: string,
    extra?: readonly [string, string],
  ) {
    yield* git(repo, ["config", "user.name", "Com"]);
    yield* git(repo, ["config", "user.email", "com@example.test"]);
    yield* git(repo, ["config", "commit.gpgsign", "false"]);

    if (extra !== undefined) yield* git(repo, ["config", ...extra]);
  });

  const add = Effect.fnUntraced(function* (
    repo: string,
    file: string,
    line: string,
    message: string,
  ) {
    yield* fs.writeFileString(`${repo}/${file}`, line, { flag: "a" });
    yield* git(repo, ["add", file]);
    yield* git(
      repo,
      ["commit", "--quiet", "--cleanup=verbatim", "-F", "-"],
      message,
    );
  });

  yield* git(root, ["init", "--quiet", "-b", "main", a]);
  yield* configure(a, options.from);
  yield* add(a, "f", "one\n", "base\n");
  yield* git(root, ["clone", "--quiet", a, b]);
  yield* configure(b, options.onto);

  if (options.moved === true) yield* add(b, "g", "moved\n", "moved\n");

  const base = (yield* git(a, ["rev-parse", "HEAD"])).trim();

  for (const [i, message] of options.messages.entries()) {
    yield* add(a, "f", options.line ?? `${i}\n`, message);

    if (options.empty === true)
      yield* git(a, [
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Nothing in it",
      ]);
  }

  const shas = (yield* git(a, ["rev-list", "--reverse", `${base}..HEAD`]))
    .trim()
    .split("\n");

  return {
    a,
    b,
    base,
    start: (yield* git(b, ["rev-parse", "HEAD"])).trim(),
    patch: yield* git(a, [
      "format-patch",
      "--stdout",
      "--binary",
      `${base}..HEAD`,
    ]),
    commits: yield* Effect.forEach(
      shas,
      Effect.fnUntraced(function* (sha) {
        const message = (yield* git(a, [
          "log",
          "-1",
          "--format=%B",
          sha,
        ])).slice(0, -1);

        return { sha, subject: message.split("\n", 1)[0] ?? "", message };
      }),
    ),
  };
});

/** Each commit's author, date and message, and its files when both branches started the same. */
const history = (repo: string, base: string, files: boolean) =>
  git(repo, [
    "log",
    "--reverse",
    "--date=raw",
    "-z",
    `--format=%an <%ae> %ad%n${files ? "%T" : ""}%n%B`,
    `${base}..HEAD`,
  ]).pipe(Effect.map((out) => out.split("\0")));

const apply = Effect.fnUntraced(function* (
  tree: string,
  patch: string,
  commits: Parameters<typeof applyPatch>[4],
) {
  return yield* applyPatch(yield* Git.make, { path: tree }, patch, {}, commits);
});

const quoted = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-one\n+x\n";

const cases = Object.entries({
  "a rule": { messages: ["Subject\n\nBefore.\n\n---\n\nAfter.\n"] },
  "an Index line": { messages: ["Subject\n\nIndex: f\n\nAfter.\n"] },
  "a body From": {
    messages: ["Subject\n\nFrom: Some <some@example.test>\n\nBody.\n"],
  },
  "a body Subject": { messages: ["Subject\n\nSubject: Another\n\nBody.\n"] },
  "a body Date": {
    messages: ["Subject\n\nDate: Mon, 1 Jan 2001 00:00:00 +0000\n\nBody.\n"],
  },
  "a tag": { messages: ["[api] Subject\n\nBody.\n"] },
  "a Re": { messages: ["Re: Subject\n\nBody.\n"] },
  "a subject over two lines": {
    messages: ["Subject one\nsubject two\n\nBody.\n"],
  },
  "a quoted diff": { messages: [`Subject\n\n${quoted}\nAfter.\n`] },
  "a mail line": {
    messages: [
      `Subject\n\nFrom ${"0".repeat(40)} Mon Sep 17 00:00:00 2001\n\nBody.\n`,
    ],
  },
  "spaces at the ends of the message's lines": {
    messages: ["Subject  \n\nBefore. \n\n---\t\nAfter.\n"],
  },
  "several commits": {
    messages: ["[a] One\n\n---\n\nEnd.\n", `Two\n\n${quoted}`, "Three\n"],
  },
  "an author git writes in the mail's text": {
    messages: ["Subject\n\nFrom: Me <me@example.test>\n"],
    from: ["format.from", "Other <other@example.test>"],
  },
  "whitespace refused where it lands": {
    messages: ["Subject\n\nBody.\n"],
    line: "two \n",
    onto: ["apply.whitespace", "error"],
  },
  "an empty commit": { messages: ["Subject\n\nBody.\n"], empty: true },
  "a branch that has moved on": {
    messages: ["[a] Subject\n\n---\n\nEnd.\n"],
    moved: true,
  },
} satisfies Record<string, Case>);

test.each(cases)("lands %s as it was", (name, each: Case) =>
  run(
    Effect.gen(function* () {
      const { a, b, base, start, patch, commits } = yield* made(
        name.replaceAll(/\W/g, "-"),
        each,
      );

      const files = each.moved !== true;

      expect((yield* apply(b, patch, commits)).exitCode).toBe(0);
      expect(yield* history(b, start, files)).toEqual(
        yield* history(a, base, files),
      );
      expect(yield* git(b, ["status", "--porcelain"])).toBe("");
    }),
  ),
);

test("without a commit's message the patch lands as git am reads it", () =>
  run(
    Effect.gen(function* () {
      const { b, start, patch, commits } = yield* made("unknown", {
        messages: ["Kept\n\n---\n\nEnd.\n", "[a] Two\n\n---\n\nEnd.\n"],
      });

      const applied = yield* apply(
        b,
        patch,
        commits.map(({ sha, subject, message }, i) =>
          i === 0 ? { sha, subject, message } : { sha, subject },
        ),
      );

      expect(applied.exitCode).toBe(0);
      expect(
        yield* git(b, ["log", "--reverse", "--format=%B", `${start}..`]),
      ).toBe("Kept\n\nTwo\n\n");
    }),
  ));

test("a run trailer on the message's last line comes off", () =>
  run(
    Effect.gen(function* () {
      const { b, patch, commits } = yield* made("trailer", {
        messages: ["Subject\n\n---\n\nUpkeep-Run: run-one"],
      });

      const applied = yield* apply(
        b,
        withoutRunTrailers(patch),
        withoutRunTrailersOf(commits),
      );

      expect(applied.exitCode).toBe(0);
      expect(yield* git(b, ["log", "-1", "--format=%B"])).toBe(
        "Subject\n\n---\n\n",
      );
    }),
  ));

test("a patch that doesn't apply names the commit by its subject", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const { b, patch, commits } = yield* made("conflict", {
        messages: ["[a] Subject\n\nBody.\n"],
      });

      yield* fs.writeFileString(`${b}/f`, "other\n");
      yield* git(b, ["commit", "--quiet", "-am", "other"]);

      const start = yield* git(b, ["rev-parse", "HEAD"]);
      const applied = yield* apply(b, patch, commits);

      expect(applied.exitCode).not.toBe(0);
      expect(`${applied.stdout}${applied.stderr}`).toContain(
        "Patch failed at 0001 [a] Subject",
      );
      expect(yield* git(b, ["rev-parse", "HEAD"])).toBe(start);
    }),
  ));

test("fails when a mail in the patch has no commit to name it", () =>
  run(
    Effect.gen(function* () {
      const { b, patch, commits } = yield* made("unlisted", {
        messages: ["One\n", "Two\n"],
      });

      const applied = yield* apply(b, patch, commits.slice(0, 1)).pipe(
        Effect.result,
      );

      expect(Result.isFailure(applied) && applied.failure._tag).toBe(
        "MessagesLost",
      );
    }),
  ));
