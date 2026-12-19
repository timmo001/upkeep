/**
 * Property tests of which repositories `catch-up` counts as already seen his
 * pull requests in: the first time, those of his pull requests in the window,
 * all to be saved; once seeded, only what was saved, and nothing more to save.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { type Activity, knownRepos } from "./dabble.ts";

const repos = ["a/one", "A/One", "b/two", "c/three"] as const;

const activity = gen.array(
  gen
    .tuple(
      gen.constantFrom(...repos),
      gen.constantFrom("pull", "review", "comment"),
    )
    .map(([repo, kind]): Activity => ({ repo, kind })),
  { maxLength: 8 },
);

propTest(
  "the first time, his pull requests' repositories are known and all to be saved, each once",
  property(activity, (seen) => {
    const { known, seed } = knownRepos({
      saved: [],
      seeded: false,
      activity: seen,
    });

    const pulls = new Set(
      seen.flatMap((each) =>
        each.kind === "pull" ? [each.repo.toLowerCase()] : [],
      ),
    );

    expect(known).toEqual(pulls);
    expect(new Set(seed)).toEqual(pulls);
    expect(seed).toHaveLength(pulls.size);
  }),
);

propTest(
  "once seeded, only what was saved is known, and nothing more is saved, however much he did",
  property(
    activity,
    gen.array(gen.constantFrom("a/one", "d/four"), { maxLength: 3 }),
    (seen, saved) => {
      const { known, seed } = knownRepos({
        saved,
        seeded: true,
        activity: seen,
      });

      expect(known).toEqual(new Set(saved));
      expect(seed).toEqual([]);
    },
  ),
);

propTest(
  "saved repositories mean it was seeded, even without the marker an earlier version never wrote",
  property(activity, (seen) => {
    const { known, seed } = knownRepos({
      saved: ["d/four"],
      seeded: false,
      activity: seen,
    });

    expect(known).toEqual(new Set(["d/four"]));
    expect(seed).toEqual([]);
  }),
);
