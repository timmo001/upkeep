/**
 * The brief's text as a property: for any brief, however many messages, work
 * items and wiki pages it has and however long they run, the rendered text
 * stays under 4,000 characters and never carries a log entry, which a brief
 * has no place for. When messages have to go, the oldest go first.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Brief } from "@upkeep/api/coordinators/Schema";
import { Schema } from "effect";
import { limit, renderBrief } from "./brief.ts";

const decode = Schema.decodeUnknownSync(Brief);

const text = (max: number) => gen.string({ minLength: 0, maxLength: max });

const kinds = ["handover", "fyi", "ask", "reply"] as const;

interface Parts {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly others: ReadonlyArray<{ name: string; description: string }>;
  readonly work: ReadonlyArray<number>;
  readonly onRepos: ReadonlyArray<number>;
  readonly wiki: ReadonlyArray<number>;
  readonly messages: ReadonlyArray<{
    kind: (typeof kinds)[number];
    body: string;
  }>;
}

const parts = gen.record({
  name: text(40),
  description: text(600),
  prompt: text(900),
  others: gen.array(gen.record({ name: text(30), description: text(200) }), {
    maxLength: 12,
  }),
  work: gen.array(gen.int({ min: 0, max: 99999 }), { maxLength: 80 }),
  onRepos: gen.array(gen.int({ min: 0, max: 99999 }), { maxLength: 40 }),
  wiki: gen.array(gen.int({ min: 0, max: 99999 }), { maxLength: 60 }),
  messages: gen.array(
    gen.record({ kind: gen.constantFrom(...kinds), body: text(900) }),
    { maxLength: 12 },
  ),
});

/** Message `index` is written at minute `index * 7 % 60`: all different, and not in list order. */
const minuteOf = (index: number) => (index * 7) % 60;

const briefOf = (given: Parts) =>
  decode({
    coordinator: {
      id: "upkeep",
      name: given.name === "" ? "Upkeep" : given.name,
      description: given.description,
      remit: {
        repos: ["timmo001/upkeep"],
        ownerGlobs: [],
        paths: [],
        machines: [],
        topics: [],
      },
      state: "active",
    },
    others: given.others.map((other, index) => ({
      id: `other${index}`,
      name: other.name,
      description: other.description,
    })),
    openWork: given.work.map((id) => `work-${id}`),
    othersOnRepos: given.onRepos.map((id) => ({
      work: `work-${id}`,
      coordinator: "dotfiles",
      repo: "timmo001/skills",
    })),
    unreadMessages: given.messages.map((entry, index) => ({
      id: `msg-${index}`,
      kind: entry.kind,
      from: "dotfiles",
      to: "upkeep",
      body: `[m${index}] ${entry.body}`,
      wiki: [],
      state: "open",
      read: false,
      at: `2026-12-18T12:${String(minuteOf(index)).padStart(2, "0")}:00.000Z`,
    })),
    wiki: given.wiki.map((id) => `repos/page-${id}`),
    prompt: given.prompt,
  });

propTest(
  "a rendered brief stays under 4,000 characters",
  property(parts, (given) => {
    expect(renderBrief(briefOf(given)).length).toBeLessThan(limit);
  }),
);

propTest(
  "a brief has no place for a log entry: one smuggled onto it never reaches the text",
  property(parts, (given) => {
    const brief = Object.assign({}, briefOf(given), {
      log: [{ text: "LOG-ENTRY-MARKER" }],
    });

    expect(renderBrief(brief)).not.toContain("LOG-ENTRY-MARKER");
  }),
);

propTest(
  "when messages have to go the oldest go first: the ones kept are the newest",
  property(parts, (given) => {
    const rendered = renderBrief(briefOf(given));

    const byAge = given.messages
      .map((_entry, index) => index)
      .toSorted((a, b) => minuteOf(a) - minuteOf(b));

    const kept = byAge.map((index) => rendered.includes(`[m${index}] `));

    const firstKept = kept.indexOf(true);

    if (firstKept !== -1)
      expect(kept.slice(firstKept).every(Boolean)).toBe(true);
  }),
);
