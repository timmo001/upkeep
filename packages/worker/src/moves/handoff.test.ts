/**
 * What a handoff says, as properties: it names both machines, mentions the
 * stopped turn exactly when there was one, tells a Git checkout's commit and
 * what came with it, lists the workers when there are some, and always ends
 * by telling the session to check where it is.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CheckoutPack } from "@upkeep/api/moves/Schema";
import { capitalise, handoffOf } from "./handoff.ts";

const word = gen.stringOf(gen.constantFrom(..."abcxyz".split("")), {
  minLength: 2,
  maxLength: 8,
});

const hex = gen.stringOf(gen.constantFrom(..."0123456789abcdef".split("")), {
  minLength: 40,
  maxLength: 40,
});

const git = (head: string, commits: number, files: number) =>
  CheckoutPack.cases.Git.make({
    directory: "/old/src",
    repo: "acme/site",
    subdirectory: "",
    branch: "main",
    head,
    commits,
    files,
    bundle: "",
    patch: "",
    left: [],
  });

propTest(
  "a handoff names both machines, the stopped turn and the commit it landed at",
  property(
    word,
    word,
    gen.bool(),
    hex,
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: 5 }),
    (from, to, running, head, commits, files) => {
      const text = handoffOf({
        from,
        to,
        running,
        landing: { directory: "/new/src", branch: "main", note: null },
        pack: git(head, commits, files),
        workers: [],
      });

      expect(text).toContain(`from ${capitalise(from)} to ${capitalise(to)}`);
      expect(text.includes("stopping the turn it was in")).toBe(running);
      expect(text).toContain("/new/src, on main");
      expect(text).toContain(`HEAD is ${head.slice(0, 7)}`);
      expect(text.includes("came with it")).toBe(commits > 0 || files > 0);
      expect(text.includes(`${commits} unpushed commit`)).toBe(commits > 0);
      expect(text.includes(`changes to ${files} file`)).toBe(files > 0);
      expect(text.includes("had no unpushed commits")).toBe(
        commits === 0 && files === 0,
      );
      expect(text).not.toContain("workers moved with it");
      expect(text.endsWith("since their paths may have changed.")).toBe(true);
    },
  ),
);

propTest(
  "a session carried on from its copy says its machine went away and what may be missing, not that it moved",
  property(word, word, gen.bool(), (from, to, running) => {
    const text = handoffOf({
      from,
      to,
      running,
      carriedOn: true,
      landing: undefined,
      pack: CheckoutPack.cases.Plain.make({ directory: "/old" }),
      workers: [],
    });

    expect(text).toContain(`${capitalise(from)} went away`);
    expect(text).toContain(`from its last copy on ${capitalise(to)}`);
    expect(text).toContain("Anything done after that copy isn't here");
    expect(text).not.toContain("moved this session");
    expect(text).not.toContain("stopping the turn");
  }),
);

propTest(
  "a handoff lists the workers that moved with the session and where each works",
  property(
    gen.array(word, { minLength: 1, maxLength: 4 }),
    gen.bool(),
    (titles, placed) => {
      const text = handoffOf({
        from: "a",
        to: "b",
        running: false,
        landing: undefined,
        pack: CheckoutPack.cases.Plain.make({ directory: "/old" }),
        workers: titles.map((title, index) => ({
          id: `ses_${index}`,
          title,
          directory: placed ? `/new/${index}` : undefined,
        })),
      });

      expect(text).toContain("Its workers moved with it");

      titles.forEach((title, index) => {
        expect(text).toContain(`${title} (ses_${index})`);
        expect(text.includes(`ses_${index}) in /new/${index}`)).toBe(placed);
      });
    },
  ),
);
