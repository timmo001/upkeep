/** Shepherd's rules for joining pull requests and their settings, against an in-memory store. */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { Store } from "./Store";

const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );

test("a pushed branch joins its pull request once it opens, keeping the latest session", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pending = yield* shepherd.add({
        repo: "someone/app",
        branch: "fix-thing",
        session: "ses_one",
        export: "{}",
      });

      expect(pending.state).toBe("pending");
      expect(pending.number).toBeNull();

      const joined = yield* shepherd.add({
        repo: "someone/app",
        number: 12,
        branch: "fix-thing",
        session: "ses_two",
        export: '{"latest":true}',
      });

      expect(joined.id).toBe(pending.id);
      expect(joined.state).toBe("watching");
      expect(joined.number).toBe(12);
      expect(joined.session).toBe("ses_two");
      expect((yield* shepherd.page()).prs).toHaveLength(1);

      expect(yield* shepherd.session(joined.id)).toEqual(
        Option.some({ repo: "someone/app", export: '{"latest":true}' }),
      );

      yield* shepherd.remove(joined.id);

      expect((yield* shepherd.page()).prs).toHaveLength(0);
    }),
  ));

test("settings start by owner, a pick overrides that, and a pull request's own wins", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { shepherd } = store;

      yield* store.recordTimeline("me", []);
      yield* store.track("org/tracked", []);

      const settingOf = (repo: string, number: number) =>
        shepherd
          .add({ repo, number, branch: `b${number}` })
          .pipe(Effect.map((pr) => pr.setting));

      expect(yield* settingOf("home-assistant/core", 1)).toBe("standard");
      expect(yield* settingOf("Me/project", 2)).toBe("light");
      expect(yield* settingOf("org/tracked", 3)).toBe("light");
      expect(yield* settingOf("else/where", 4)).toBe("strict");

      yield* shepherd.setRepo("me/project", "hands-off");

      expect(yield* settingOf("Me/project", 2)).toBe("hands-off");

      const pr = yield* shepherd.add({
        repo: "me/project",
        number: 2,
        branch: "b2",
      });

      expect((yield* shepherd.level(pr.id, "strict")).setting).toBe("strict");
      expect((yield* shepherd.level(pr.id, null)).setting).toBe("hands-off");

      const repo = yield* shepherd.setRepo("me/project", null);

      expect(repo).toEqual({
        repo: "me/project",
        setting: "light",
        chosen: false,
      });
    }),
  ));

test("someone else's pull request starts at Strict and waits until you pick", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      yield* shepherd.setRepo("home-assistant/frontend", "light");

      const theirs = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(theirs.setting).toBe("strict");
      expect(theirs.confirm).toBe(true);

      // A later push doesn't ask again
      const again = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(again.confirm).toBe(true);

      const picked = yield* shepherd.level(theirs.id, "standard");

      expect(picked.confirm).toBe(false);
      expect(picked.setting).toBe("standard");

      const pushedAgain = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(pushedAgain.confirm).toBe(false);
    }),
  ));
