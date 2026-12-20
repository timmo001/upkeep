/**
 * Properties of which agents a chat owns: a session is in the chat's chain
 * exactly when walking up its parents reaches the chat's session, however
 * deep, whatever loops or unknown parents the sessions point at, and a card
 * lands at the last row that had begun when its agent started, once.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { SessionId } from "@upkeep/api/ids";
import { chainOf, type Kin, parentsOf, placeAgents } from "./agents.ts";

const ids = Array.from({ length: 8 }, (_, index) =>
  SessionId.make(`s${index}`),
);

const roles = ["coordinator", "worker", "builder"];

/** A parent among the sessions (a session may be its own, or loop), one nobody knows, or none. */
const parentGen = gen.option(gen.constantFrom(...ids, SessionId.make("gone")));

const kinGen = gen.array(gen.tuple(parentGen, gen.constantFrom(...roles)), {
  minLength: 1,
  maxLength: ids.length,
});

const kinOf = (
  entries: ReadonlyArray<readonly [SessionId | null, string]>,
): ReadonlyArray<Kin> =>
  entries.map(([parent, role], index) => ({
    id: ids[index] ?? SessionId.make("s0"),
    parent: parent ?? undefined,
    role,
  }));

/** Whether walking up from `id` through the named parents reaches `root`, never going round twice. */
const leadsTo = (
  root: SessionId,
  id: SessionId,
  kin: ReadonlyArray<Kin>,
): boolean => {
  const seen = new Set<SessionId>();

  for (
    let at: SessionId | undefined = id;
    at !== undefined && !seen.has(at);
    at = kin.find((each) => each.id === at)?.parent
  ) {
    if (at === root) return true;

    seen.add(at);
  }

  return false;
};

propTest(
  "a session is in a chat's chain exactly when its parents lead back to the chat's session",
  property(kinGen, gen.constantFrom(...ids), (entries, wanted, cx) => {
    const kin = kinOf(entries);
    const root = kin.find((each) => each.id === wanted)?.id;

    cx.assume(root !== undefined);

    if (root === undefined) return;

    const chain = chainOf(root, parentsOf(kin, undefined));

    for (const each of kin)
      expect(chain.has(each.id)).toBe(leadsTo(root, each.id, kin));

    expect(chain.has(root)).toBe(true);
    expect(chain.has(SessionId.make("gone"))).toBe(false);
  }),
);

propTest(
  "a worker nothing named a parent for belongs to the coordinator's chat, and nothing already in it leaves",
  property(kinGen, (entries, cx) => {
    const kin = kinOf(entries);
    const adopter = kin[0];

    cx.assume(adopter !== undefined);

    if (adopter === undefined) return;

    const plain = chainOf(adopter.id, parentsOf(kin, undefined));
    const chain = chainOf(adopter.id, parentsOf(kin, adopter.id));

    for (const each of kin) {
      if (plain.has(each.id)) expect(chain.has(each.id)).toBe(true);

      if (
        each.parent === undefined &&
        each.role !== "coordinator" &&
        each.id !== adopter.id
      )
        expect(chain.has(each.id)).toBe(true);
    }
  }),
);

const instantGen = gen.int({ min: 0, max: 10 });

propTest(
  "each agent's card lands once, after the last row that had begun and before the next",
  property(
    gen.array(instantGen, { minLength: 0, maxLength: 6 }),
    gen.array(instantGen, { minLength: 0, maxLength: 6 }),
    gen.bool(),
    (rows, starts, older) => {
      const begins = rows.toSorted((a, b) => a - b);

      const agents = starts.map((at, index) => ({
        id: ids[index] ?? SessionId.make("s0"),
        at,
      }));

      const placed = placeAgents(begins, agents, older);
      const out = [...placed.values()].flat();

      for (const agent of agents) {
        const first = begins[0];
        const early = first === undefined || agent.at < first;

        if (early && older) {
          expect(out).not.toContain(agent.id);

          continue;
        }

        expect(out.filter((id) => id === agent.id)).toHaveLength(1);

        const [at] =
          [...placed].find(([, held]) => held.includes(agent.id)) ?? [];

        expect(at).toBeDefined();

        if (at === undefined) continue;

        // Everything up to its row had begun; nothing after it had
        if (at >= 0)
          expect(begins[at] ?? Infinity).toBeLessThanOrEqual(agent.at);

        expect(begins[at + 1] ?? Infinity).toBeGreaterThan(agent.at);
      }
    },
  ),
);
