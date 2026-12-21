/**
 * The catch-up as a property: it counts only the commits newer than the point
 * the user caught up to, the live and not-live ones among them, each piece of
 * work once however many rows the log wrote for it, and the work done apart
 * from the work that only moved; work made since is new, not moved.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, WorkId } from "@upkeep/api/ids";
import { catchUpOf } from "./catch-up.ts";

const work = ["w1", "w2", "w3", "w4"].map((id) => WorkId.make(id));

propTest(
  "commits count only those after the point, and work once each, done apart from moved",
  property(
    gen.record({
      since: gen.int({ min: 0, max: 100 }),
      commits: gen.array(
        gen.record({
          at: gen.int({ min: 0, max: 200 }),
          standing: gen.constantFrom("pushed", "not-live", "live"),
        }),
        { maxLength: 30 },
      ),
      touched: gen.array(gen.constantFrom(...work), { maxLength: 12 }),
      done: gen.array(gen.constantFrom(...work), { maxLength: 4 }),
      created: gen.array(gen.constantFrom(...work), { maxLength: 4 }),
      answered: gen.int({ min: 0, max: 9 }),
    }),
    (given) => {
      const found = catchUpOf({
        coordinator: CoordinatorId.make("upkeep"),
        since: given.since,
        seen: true,
        commits: given.commits,
        touched: given.touched,
        done: new Set(given.done),
        created: new Set(given.created),
        answered: given.answered,
      });

      const landed = given.commits.filter((commit) => commit.at > given.since);
      const distinct = new Set(given.touched);

      expect(found.commits).toBe(landed.length);
      expect(found.live + found.notLive).toBeLessThanOrEqual(found.commits);
      expect(found.live).toBe(
        landed.filter((commit) => commit.standing === "live").length,
      );
      expect(found.notLive).toBe(
        landed.filter((commit) => commit.standing === "not-live").length,
      );
      expect(found.finished).toBe(
        [...distinct].filter((id) => given.done.includes(id)).length,
      );
      expect(found.moved).toBe(
        [...distinct].filter(
          (id) => !given.done.includes(id) && !given.created.includes(id),
        ).length,
      );
      expect(found.finished + found.moved).toBeLessThanOrEqual(distinct.size);
      expect(found.answered).toBe(given.answered);
    },
  ),
);
