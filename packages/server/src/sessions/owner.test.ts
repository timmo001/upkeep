/**
 * The owner chain as properties over generated session trees and requests:
 * a session under a parent always has the root's coordinator, a run's
 * session always has the run's, nothing that names no parent, work, run or
 * coordinator is anything but General flagged, and no other coordinator, such
 * as the newest, ever decides an owner.
 */
import { expect } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, RunId, SessionId, WorkId } from "@upkeep/api/ids";
import type { Owner, Role } from "@upkeep/api/sessions/Schema";
import { Result } from "effect";
import { chooseOwner, general } from "./owner.ts";

const coordinators = ["upkeep", "dotfiles", "home", "newest"].map((id) =>
  CoordinatorId.make(id),
);

const coordinator = gen.constantFrom(...coordinators);

const work = gen.constantFrom(
  ...["w1", "w2", "w3"].map((id) => WorkId.make(id)),
);

const run = gen.constantFrom(...["r1", "r2"].map((id) => RunId.make(id)));

const role = gen.constantFrom<Role>("coordinator", "builder", "researcher");

const optional = <A>(value: Gen<A>) => gen.option(value, { nil: undefined });

const success = (
  chosen: ReturnType<typeof chooseOwner>,
  message: string,
): Owner => {
  if (Result.isFailure(chosen)) throw new Error(message);

  return chosen.success;
};

propTest(
  "a session started under a parent has the root's coordinator, however deep the tree",
  property(
    coordinator,
    optional(work),
    gen.array(optional(work), { minLength: 1, maxLength: 6 }),
    (root, rootWork, below) => {
      let owner: Owner = {
        coordinator: root,
        ...(rootWork !== undefined && { work: rootWork }),
      };

      below.forEach((given, depth) => {
        const parent = SessionId.make(`s${depth}`);

        const chosen = chooseOwner(
          {
            role: "builder",
            parent,
            ...(given !== undefined && { work: given }),
          },
          {
            parent: owner,
            ...(given !== undefined && { work: owner.coordinator }),
          },
        );

        owner = success(chosen, "a known parent is always accepted");

        expect(owner.coordinator).toBe(root);
        expect(owner.parent).toBe(parent);
        expect(owner.flagged).toBeUndefined();
      });
    },
  ),
);

propTest(
  "a session started for a run has the run's coordinator and is never General flagged",
  property(coordinator, run, role, (owner, runId, asRole) => {
    const chosen = success(
      chooseOwner({ role: asRole, run: runId }, { run: owner }),
      "a known run is always accepted",
    );

    expect(chosen.coordinator).toBe(owner);
    expect(chosen.run).toBe(runId);
    expect(chosen.flagged).toBeUndefined();
  }),
);

const facts = gen.record({
  parent: optional(
    gen.record({ coordinator, work: optional(work) }).map((found) => ({
      coordinator: found.coordinator,
      ...(found.work !== undefined && { work: found.work }),
    })),
  ),
  work: optional(coordinator),
  run: optional(coordinator),
  coordinatorActive: optional(gen.bool()),
  repo: optional(coordinator),
});

propTest(
  "a request naming no parent, work, run or coordinator goes to the coordinator claiming its repository, else General, flagged",
  property(role, facts, (asRole, found) => {
    const chosen = success(
      chooseOwner({ role: asRole }, found),
      "an anonymous request always has an owner",
    );

    expect(chosen).toEqual(
      found.repo === undefined
        ? { coordinator: general, flagged: "unowned" }
        : { coordinator: found.repo },
    );
  }),
);

const request = gen.record({
  role,
  parent: optional(gen.constantFrom(SessionId.make("s0"))),
  work: optional(work),
  run: optional(run),
  coordinator: optional(coordinator),
});

propTest(
  "the owner is only ever one a fact or the request named, never the newest coordinator",
  property(request, facts, (asked, found) => {
    const chosen = chooseOwner(asked, found);

    if (Result.isFailure(chosen)) return;

    const named = [
      found.parent?.coordinator,
      found.work,
      found.run,
      asked.coordinator,
      found.repo,
      general,
    ];

    expect(named).toContain(chosen.success.coordinator);

    if (asked.parent !== undefined)
      expect(chosen.success.coordinator === found.parent?.coordinator).toBe(
        true,
      );
  }),
);

propTest(
  "a refused request names why: nothing it names is guessed",
  property(request, (asked) => {
    const chosen = chooseOwner(asked, {});

    if (
      asked.parent === undefined &&
      asked.work === undefined &&
      asked.run === undefined &&
      asked.coordinator === undefined
    )
      return;

    expect(Result.isFailure(chosen)).toBe(true);
  }),
);
