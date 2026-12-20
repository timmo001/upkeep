/**
 * The brief's text as a property: for any brief, however many messages, work
 * items, held items and wiki pages it has and however long they run, the
 * rendered text stays under 4,000 characters and never carries a log entry,
 * which a brief has no place for. When messages have to go, the oldest go
 * first; held items read newest first, each with its kind and age.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Brief } from "@upkeep/api/coordinators/Schema";
import { DateTime, Schema } from "effect";
import { limit, renderBrief } from "./brief.ts";

const decode = Schema.decodeUnknownSync(Brief);

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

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
  readonly held: ReadonlyArray<{ title: string; hours: number }>;
  readonly heldMore?: number;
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
  held: gen.array(
    gen.record({
      title: text(120),
      hours: gen.int({ min: 1, max: 20 }),
    }),
    { maxLength: 10 },
  ),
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
    held: given.held.map((item, index) => ({
      id: `held_${index}`,
      kind: "failure",
      title: item.title === "" ? `Failure ${index}` : item.title,
      at: DateTime.formatIso(DateTime.subtract(now, { hours: item.hours })),
    })),
    ...(given.heldMore !== undefined && { heldMore: given.heldMore }),
    wiki: given.wiki.map((id) => `repos/page-${id}`),
    prompt: given.prompt,
  });

propTest(
  "a rendered brief stays under 4,000 characters",
  property(parts, (given) => {
    expect(renderBrief(briefOf(given), now).length).toBeLessThan(limit);
  }),
);

propTest(
  "a brief has no place for a log entry: one smuggled onto it never reaches the text",
  property(parts, (given) => {
    const brief = Object.assign({}, briefOf(given), {
      log: [{ text: "LOG-ENTRY-MARKER" }],
    });

    expect(renderBrief(brief, now)).not.toContain("LOG-ENTRY-MARKER");
  }),
);

propTest(
  "when messages have to go the oldest go first: the ones kept are the newest",
  property(parts, (given) => {
    const rendered = renderBrief(briefOf(given), now);

    const byAge = given.messages
      .map((_entry, index) => index)
      .toSorted((a, b) => minuteOf(a) - minuteOf(b));

    const kept = byAge.map((index) => rendered.includes(`[m${index}] `));

    const firstKept = kept.indexOf(true);

    if (firstKept !== -1)
      expect(kept.slice(firstKept).every(Boolean)).toBe(true);
  }),
);

propTest(
  "held items show their id, kind and age, in the order the brief gives them",
  property(
    gen.array(gen.int({ min: 1, max: 20 }), { minLength: 1, maxLength: 4 }),
    (hours) => {
      const rendered = renderBrief(
        briefOf({
          name: "",
          description: "",
          prompt: "",
          others: [],
          work: [],
          onRepos: [],
          wiki: [],
          messages: [],
          held: hours.map((each, index) => ({
            title: `Failure ${index}`,
            hours: each,
          })),
        }),
        now,
      );

      const lines = rendered
        .split("\n")
        .filter((line) => line.startsWith("- held_"));

      expect(lines).toEqual(
        hours.map(
          (each, index) =>
            `- held_${index} (failure, ${each}h): Failure ${index}`,
        ),
      );
    },
  ),
);

propTest(
  "held items the server's cap cut off are counted on the last line of their section, whatever else is shortened",
  property(
    gen.int({ min: 1, max: 30 }),
    gen.int({ min: 1, max: 10 }),
    (more, shown) => {
      const rendered = renderBrief(
        briefOf({
          name: "",
          description: "",
          prompt: "",
          others: [],
          work: [],
          onRepos: [],
          wiki: [],
          messages: [],
          held: Array.from({ length: shown }, (_, index) => ({
            title: `Failure ${index}`,
            hours: 1,
          })),
          heldMore: more,
        }),
        now,
      );

      const section = rendered
        .split("\n")
        .slice(rendered.split("\n").indexOf("## Held for him") + 1);

      expect(section.slice(0, shown + 1).at(-1)).toBe(`- ... and ${more} more`);
      expect(section.filter((line) => line.startsWith("- held_"))).toHaveLength(
        shown,
      );
    },
  ),
);

propTest(
  "unread messages show their id, kind and sender, so one can be answered or accepted by id",
  property(gen.int({ min: 1, max: 4 }), (count) => {
    const rendered = renderBrief(
      briefOf({
        name: "",
        description: "",
        prompt: "",
        others: [],
        work: [],
        onRepos: [],
        wiki: [],
        held: [],
        messages: Array.from({ length: count }, (_, index) => ({
          kind: kinds[index % kinds.length] ?? "ask",
          body: `Body ${index}`,
        })),
      }),
      now,
    );

    for (let index = 0; index < count; index++) {
      const kind = kinds[index % kinds.length];

      expect(rendered).toContain(`- ${kind} msg-${index} from dotfiles at `);
    }
  }),
);
