/**
 * Properties of which agents a chat owns: a session is in the chat's chain
 * exactly when walking up its parents reaches the chat's session, however
 * deep, whatever loops or unknown parents the sessions point at, and a card
 * lands at the last row that had begun when its agent started, once. A fold
 * counts agents, never prompts, and names the ones that ended.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { SessionId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import {
  type Card,
  chainOf,
  type Kin,
  lineOrder,
  parentsOf,
  placeAgents,
  startsOf,
  summaryOf,
} from "./agents.ts";
import { entriesOf, partsOf, spoken } from "./turns.ts";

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

const states = ["running", "starting", "idle", "waiting", "ended"] as const;

const message = (children: ReadonlyArray<SessionId>): TranscriptMessage => ({
  id: "m",
  role: "assistant",
  text: "",
  at: DateTime.makeUnsafe(0),
  children,
});

propTest(
  "an agent a message names is placed at that message's entry whatever the clock says, once, and the others fall back to the clock",
  property(
    gen.array(gen.int({ min: 0, max: 4 }), { minLength: 1, maxLength: 5 }),
    gen.array(gen.int({ min: 0, max: 10 }), { minLength: 1, maxLength: 5 }),
    gen.bool(),
    (named, starts, older) => {
      const begins = starts.map((_, index) => index * 2);

      const agents = starts.map((at, index) => ({
        id: ids[index] ?? SessionId.make("s0"),
        at,
      }));

      // The entry at index `named[i]` says it started agent i, for the agents it names
      const entries = begins.map((_, entry) =>
        agents.flatMap((agent, index) =>
          named[index] === entry ? [message([agent.id])] : [],
        ),
      );

      const found = startsOf(entries.flat());

      // Each message's entry, as the messages are placed among
      const flat = entries.flatMap((each, entry) => each.map(() => entry));
      const placed = placeAgents(begins, agents, older, found);

      for (const [index, agent] of agents.entries()) {
        const entry = named[index];
        const at = [...placed].find(([, held]) => held.includes(agent.id))?.[0];

        if (entry !== undefined && entry < begins.length) {
          expect(at).toBe(found.get(agent.id));
          expect(flat[found.get(agent.id) ?? -1]).toBe(entry);
        }
      }
    },
  ),
);

propTest(
  "agents started at steps of one long reply sit after their own messages, which all stay, once and in order, with the whole reply still to copy",
  property(
    gen.array(gen.int({ min: 0, max: 11 }), { minLength: 3, maxLength: 3 }),
    (steps) => {
      const messages = Array.from(
        { length: 12 },
        (_, n): TranscriptMessage => ({
          id: `m${n}`,
          role: "assistant",
          text: `step ${n}`,
          at: DateTime.makeUnsafe(n),
          children: steps.flatMap((step, agent) =>
            step === n ? [ids[agent] ?? SessionId.make("s0")] : [],
          ),
        }),
      );

      const [entry] = entriesOf(messages);

      if (entry?.kind !== "turn") throw new Error("not a turn");

      const placed = placeAgents(
        messages.map((each) => DateTime.toEpochMillis(each.at)),
        steps.map((_, agent) => ({
          id: ids[agent] ?? SessionId.make("s0"),
          at: 0,
        })),
        false,
        startsOf(messages),
      );

      const parts = partsOf(entry.turn, (index) => placed.get(index) ?? []);

      expect(parts.flatMap((part) => part.turn.messages)).toEqual(messages);

      for (const { turn, after } of parts)
        for (const id of after)
          expect(turn.messages.at(-1)?.children).toContain(id);

      expect(parts.flatMap((part) => part.after).length).toBe(3);

      expect(parts.map((part) => spoken(part.turn)).join("\n\n")).toBe(
        spoken(entry.turn),
      );
    },
  ),
);

const cardGen = gen.record({
  state: gen.constantFrom(...states),
  asking: gen.int({ min: 0, max: 3 }),
  below: gen.int({ min: 0, max: 2 }),
});

const cardsOf = (
  entries: ReadonlyArray<{
    readonly state: (typeof states)[number];
    readonly asking: number;
    readonly below: number;
  }>,
) =>
  entries.map((entry, index): Card => ({
    id: ids[index] ?? SessionId.make("s0"),
    badge: undefined,
    title: "agent",
    role: "worker",
    state: entry.state,
    chip: entry.state,
    tone: "neutral",
    asking: entry.asking,
    below: entry.below,
    doing: "",
    ran: undefined,
  }));

propTest(
  "a fold counts agents, not prompts, and names the ones that ended",
  property(gen.array(cardGen, { minLength: 0, maxLength: 8 }), (entries) => {
    const cards = cardsOf(entries);
    const summary = summaryOf(cards);
    const asking = cards.filter((card) => card.asking + card.below > 0).length;
    const ended = cards.filter((card) => card.state === "ended").length;

    expect(summary.heading).toBe(`${cards.length} agents`);
    expect(summary.asking).toBe(asking);

    const parts = summary.detail === "" ? [] : summary.detail.split(" · ");

    expect(parts.includes(`${asking} on a permission`)).toBe(asking > 0);
    expect(parts.includes(`${ended} ended`)).toBe(ended > 0);
    expect(parts.some((part) => part.endsWith("on a permission"))).toBe(
      asking > 0,
    );
  }),
);

propTest(
  "the running line lists waiting agents first, then the newest, and holds the order it's given",
  property(
    gen.tuple(
      gen.array(gen.tuple(cardGen, gen.int(0, 5)), {
        minLength: 0,
        maxLength: 8,
      }),
      gen.array(gen.constantFrom(...ids), { minLength: 0, maxLength: 8 }),
    ),
    ([entries, picked]) => {
      const cards = cardsOf(entries.map(([entry]) => entry));

      const agents = cards.map((card, index) => ({
        card,
        at: entries[index]?.[1] ?? 0,
      }));

      const at = (card: Card) =>
        agents.find((each) => each.card.id === card.id)?.at ?? 0;

      const waits = (card: Card) => card.asking + card.below > 0;

      const sorted = lineOrder(agents);

      expect(sorted.map((card) => card.id).toSorted()).toEqual(
        cards.map((card) => card.id).toSorted(),
      );

      sorted.slice(1).forEach((card, index) => {
        const above = sorted[index] ?? card;

        expect(Number(waits(above))).toBeGreaterThanOrEqual(
          Number(waits(card)),
        );

        if (waits(above) === waits(card))
          expect(at(above)).toBeGreaterThanOrEqual(at(card));
      });

      // Those on screen stay as they were; any other goes after them, in order
      const held = [...new Set(picked)];
      const used = lineOrder(agents, held).map((card) => card.id);
      const stayed = held.filter((id) => used.includes(id));

      expect(used).toEqual([
        ...stayed,
        ...sorted.map((card) => card.id).filter((id) => !held.includes(id)),
      ]);
    },
  ),
);
