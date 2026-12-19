/**
 * Property tests of which commits `commits-since` keeps: one by a bot, by an
 * ignored actor, with the `Upkeep-Run` trailer, or touching only docs and
 * lockfiles is never kept; with `paths`, a kept commit always touches a
 * matching file; and a first run (no cursor) finds nothing.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Match } from "effect";
import { type Commit, keep, loginOf, Plan, plan } from "./keep.ts";

const sha = "a".repeat(40);

const sources = [
  "src/index.ts",
  "app/main.py",
  "ui/Panel.qml",
  "cmd/main.go",
] as const;

const quiet = [
  "README.md",
  "docs/guide.md",
  "docs/a/b.png",
  "bun.lock",
  "go.sum",
  "mise.lock",
] as const;

const people = ["alice", "bob", "carol"] as const;

const commit = (extra: Partial<Commit> = {}): Commit => ({
  sha,
  subject: "Fix the thing",
  message: "Fix the thing",
  name: "alice",
  email: "alice@example.com",
  files: ["src/index.ts"],
  ...extra,
});

const files = gen.array(gen.constantFrom(...sources, ...quiet), {
  minLength: 1,
  maxLength: 5,
});

propTest(
  "a commit by a bot, by an ignored actor, with the trailer, or touching only docs and lockfiles is never kept",
  property(
    files,
    gen.constantFrom(...people),
    gen.constantFrom("bot", "ignored", "trailer", "quiet"),
    (touched, who, why, cx) => {
      cx.collect(why);

      const options = { ignoreActors: ["bob"] };

      const quietFiles = new Set<string>(quiet);

      const dropped = Match.value(why).pipe(
        Match.when("bot", () =>
          commit({ name: "renovate[bot]", files: touched }),
        ),
        Match.when("ignored", () => commit({ name: "bob", files: touched })),
        Match.when("trailer", () =>
          commit({
            name: who,
            files: touched,
            message: "Update\n\nUpkeep-Run: run_1",
          }),
        ),
        Match.orElse(() =>
          commit({
            name: who === "bob" ? "alice" : who,
            files: touched.filter((file) => quietFiles.has(file)),
          }),
        ),
      );

      expect(keep(dropped, options)).toBe(false);
    },
  ),
);

propTest(
  "an ignored actor is matched by name or by the login in a no-reply email",
  property(gen.int({ min: 1, max: 9999 }), (id) => {
    const byEmail = commit({
      name: "Someone Else",
      email: `${id}+bob@users.noreply.github.com`,
    });

    expect(loginOf(byEmail)).toBe("bob");
    expect(keep(byEmail, { ignoreActors: ["Bob"] })).toBe(false);
    expect(keep(byEmail, { ignoreActors: [] })).toBe(true);
  }),
);

propTest(
  "with paths, a kept commit always touches a matching file",
  property(
    files,
    gen.constantFrom("src/**", "**/*.py", "ui/*.qml", "cmd/**/*.go"),
    (touched, pattern, cx) => {
      const kept = keep(commit({ files: touched }), {
        ignoreActors: [],
        paths: [pattern],
      });

      const touches = touched.some((file) => new Bun.Glob(pattern).match(file));

      cx.collect(kept ? "kept" : "dropped");

      if (kept) expect(touches).toBe(true);
    },
  ),
);

propTest(
  "a person's commit touching source is kept whatever else it touches",
  property(
    files,
    gen.constantFrom(...sources),
    gen.constantFrom(...people),
    (touched, source, who) => {
      expect(
        keep(commit({ name: who, files: [...touched, source] }), {
          ignoreActors: [],
        }),
      ).toBe(true);
    },
  ),
);

propTest(
  "a first run only seeds the cursor, and a head that hasn't moved has nothing",
  property(gen.constantFrom("b", "c", "d"), (digit) => {
    const head = digit.repeat(40);

    expect(plan(undefined, head)._tag).toBe("Seed");
    expect(plan(head, head)._tag).toBe("Quiet");
    expect(plan(sha, head)).toEqual(Plan.Read({ from: sha }));
  }),
);

test("a commit with no files has nothing to read", () => {
  expect(keep(commit({ files: [] }), { ignoreActors: [] })).toBe(false);
});
