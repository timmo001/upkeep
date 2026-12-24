/**
 * Properties of how the transcript reads as turns: every message lands in
 * exactly one entry, in order; a person's message is never part of a turn; a
 * step that only used tools draws no bubble of its own; and a turn counts
 * every tool call its messages made.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime, Match, Option } from "effect";
import {
  codeSummary,
  diffCounts,
  duration,
  sectionsOf,
  splitPath,
  toolOf,
} from "./parts.ts";
import { entriesOf, indexHolding, notesOnly, spoken } from "./turns.ts";

const tool = (id: string, status: string) => ({
  type: "tool",
  id,
  name: "read",
  state: {
    status,
    input: { filePath: "/home/me/repos/app/src/index.ts" },
    content: [{ type: "text", text: "ok" }],
  },
  time: { created: 1000, ran: 1000, completed: 2500 },
});

const thought = { type: "reasoning", text: "hmm", time: { created: 0 } };

const messageGen = gen.record({
  role: gen.constantFrom(
    "user",
    "assistant",
    "assistant",
    "assistant",
    "system",
  ),
  text: gen.constantFrom("", "said"),
  tools: gen.int(0, 3),
  thinks: gen.bool(),
});

const messagesGen = gen.array(messageGen, { minLength: 0, maxLength: 12 });

const build = (
  all: ReadonlyArray<{
    role: string;
    text: string;
    tools: number;
    thinks: boolean;
  }>,
): ReadonlyArray<TranscriptMessage> =>
  all.map((each, index): TranscriptMessage => {
    const role = Match.value(each.role).pipe(
      Match.when("user", () => "user" as const),
      Match.when("system", () => "system" as const),
      Match.orElse(() => "assistant" as const),
    );

    const base = {
      id: `m${index}`,
      role,
      text: role !== "assistant" && each.text === "" ? "hi" : each.text,
      at: DateTime.makeUnsafe(index),
    };

    if (role !== "assistant") return base;

    return {
      ...base,
      parts: [
        ...(each.thinks ? [thought] : []),
        ...Array.from({ length: each.tools }, (_, n) =>
          tool(`t${index}-${n}`, "completed"),
        ),
      ],
    };
  });

propTest(
  "every message is in exactly one entry, in order, unless it is an empty step",
  property(messagesGen, (all) => {
    const messages = build(all);

    const seen = entriesOf(messages).flatMap((entry) =>
      entry.kind === "message"
        ? [entry.message.id]
        : entry.turn.messages.map((m) => m.id),
    );

    const left = messages.filter((m) => !seen.includes(m.id));

    expect(seen).toEqual(
      messages.filter((m) => seen.includes(m.id)).map((m) => m.id),
    );

    // Only a run of assistant steps with nothing said and no work draws nothing
    for (const m of left) {
      expect(m.role).toBe("assistant");
      expect(m.text).toBe("");
    }
  }),
);

propTest(
  "a turn always has something to draw",
  property(messagesGen, (all) => {
    for (const entry of entriesOf(build(all)))
      if (entry.kind === "turn")
        expect(entry.turn.blocks.length).toBeGreaterThan(0);
  }),
);

propTest(
  "older messages loaded above keep the row he was reading findable, with only older rows ahead of it",
  property(
    gen.record({ all: messagesGen, cut: gen.int(0, 12) }),
    ({ all, cut }) => {
      const messages = build(all);
      const newer = messages.slice(cut);
      const [first] = entriesOf(newer);

      if (first === undefined) return;

      const rows = (list: typeof messages) =>
        entriesOf(list).map((entry) =>
          entry.kind === "turn"
            ? { key: entry.turn.key, turn: entry.turn }
            : { key: entry.message.id },
        );

      const anchor = first.kind === "turn" ? first.turn.key : first.message.id;
      const after = rows(messages);
      const index = indexHolding(after, anchor);

      expect(index).toBeGreaterThanOrEqual(0);

      const older = new Set(messages.slice(0, cut).map((m) => m.id));

      for (const row of after.slice(0, index))
        expect(older.has(row.key)).toBe(true);

      // Joined or not, every block of work and words is there once
      const drawn = (list: typeof messages) =>
        entriesOf(list).flatMap((entry) =>
          entry.kind === "turn"
            ? entry.turn.blocks.flatMap((block) =>
                block.kind === "work"
                  ? block.items.map((item) => `${item.kind}:${item.key}`)
                  : [`${block.kind}:${block.message.id}`],
              )
            : [],
        );

      const all_ = drawn(messages);

      expect(new Set(all_).size).toBe(all_.length);

      for (const key of drawn(newer)) expect(all_).toContain(key);
    },
  ),
);

propTest(
  "a person's message never joins a turn",
  property(messagesGen, (all) => {
    for (const entry of entriesOf(build(all)))
      if (entry.kind === "turn")
        for (const each of entry.turn.messages)
          expect(each.role).not.toBe("user");
  }),
);

propTest(
  "a system note joins the turn around it, in order, unless the assistant had finished, when it starts the next",
  property(messagesGen, (all) => {
    const messages = build(all);
    const entries = entriesOf(messages);

    // Said something and called no tool
    const finished = (message: TranscriptMessage | undefined) =>
      message?.role === "assistant" &&
      message.text !== "" &&
      [message.parts].flat().every((part) => part === thought || !part);

    entries.forEach((entry, index) => {
      if (entry.kind !== "turn") return;

      const next = entries[index + 1];

      if (next?.kind === "turn") {
        expect(next.turn.messages[0]?.role).toBe("system");
        expect(finished(entry.turn.messages.at(-1))).toBe(true);
      }

      entry.turn.messages.forEach((each, at) => {
        if (at > 0 && each.role === "system")
          expect(finished(entry.turn.messages[at - 1])).toBe(false);
      });

      const sources = entry.turn.blocks.flatMap((block) =>
        block.kind === "work"
          ? // Keys are `m3`, `m3:0` and `t3-1`: each starts with its message's number
            block.items.map((item) => Number(/\d+/.exec(item.key)?.[0]))
          : [Number(block.message.id.slice(1))],
      );

      expect(sources).toEqual(sources.toSorted((a, b) => a - b));

      const notes = entry.turn.blocks.flatMap((block) =>
        block.kind === "work"
          ? block.items.flatMap((item) =>
              item.kind === "note" ? [item.key] : [],
            )
          : [],
      );

      expect(notes).toEqual(
        entry.turn.messages.flatMap((each) =>
          each.role === "system" ? [each.id] : [],
        ),
      );

      for (const block of entry.turn.blocks)
        if (block.kind === "work" && notesOnly(block)) {
          expect(block.tools).toBe(0);
          expect(block.failed).toBe(0);
          expect(block.unfinished).toBe(false);
        }
    });
  }),
);

propTest(
  "a step with no text and no question draws no say block",
  property(messagesGen, (all) => {
    for (const entry of entriesOf(build(all)))
      if (entry.kind === "turn")
        for (const block of entry.turn.blocks)
          if (block.kind === "say")
            expect(block.message.text.trim()).not.toBe("");
  }),
);

propTest(
  "a turn counts every tool its messages made, and its copy holds no work",
  property(messagesGen, (all) => {
    const messages = build(all);

    for (const entry of entriesOf(messages))
      if (entry.kind === "turn") {
        const made = all
          .filter((_, index) =>
            entry.turn.messages.some((m) => m.id === `m${index}`),
          )
          .reduce(
            (sum, each) => sum + (each.role === "assistant" ? each.tools : 0),
            0,
          );

        const counted = entry.turn.blocks.reduce(
          (sum, block) => sum + (block.kind === "work" ? block.tools : 0),
          0,
        );

        expect(counted).toBe(made);
        expect(spoken(entry.turn)).not.toContain("hmm");
      }
  }),
);

propTest(
  "a diff's counts are its added and removed lines",
  property(
    gen.record({ added: gen.int(0, 9), removed: gen.int(0, 9) }),
    ({ added, removed }) => {
      const patch = [
        "--- a/f",
        "+++ b/f",
        "@@",
        ...Array.from({ length: removed }, (_, n) => `-old ${n}`),
        ...Array.from({ length: added }, (_, n) => `+new ${n}`),
      ].join("\n");

      expect(diffCounts(patch)).toEqual({ added, removed });
    },
  ),
);

propTest(
  "a duration always reads with a unit and never negative",
  property(gen.int(-5000, 10_000_000), (ms) => {
    expect(duration(ms)).toMatch(
      /^(<0\.1s|\d+(\.\d)?s|\d+m \d\ds|\d+h \d\dm)$/,
    );
  }),
);

propTest(
  "a finished read shows its input and output, never raw JSON braces",
  property(gen.int(0, 3), (n) => {
    const found = toolOf(tool(`t${n}`, "completed"));

    if (!Option.isSome(found)) throw new Error("not a tool");

    for (const section of sectionsOf(found.value))
      expect(section.text).not.toContain("{");

    expect(found.value.summary).toBe("Read index.ts");
    expect(found.value.place).toBe("app/src");
    expect(found.value.state).toBe("done");
  }),
);

propTest(
  "an execute row counts its distinct tools, and says how many calls there were",
  property(
    gen.array(
      gen.constantFrom(
        "git.status",
        "git.log",
        "gh.pr_list",
        "mise.run",
        "dot.repo_list",
      ),
      {
        minLength: 0,
        maxLength: 9,
      },
    ),
    (calls) => {
      const line = codeSummary(calls);
      const distinct = new Set(calls).size;
      const more = /and (\d+) more/.exec(line);

      expect(more === null ? 0 : Number(more[1])).toBe(
        Math.max(0, distinct - 3),
      );

      if (calls.length > distinct)
        expect(line).toContain(`${calls.length} calls`);
      else expect(line).not.toContain("calls");
    },
  ),
);

propTest(
  "a path reads as its name first, with the folder after it",
  property(
    gen.record({
      dirs: gen.array(gen.constantFrom("app", "src", "chat", "x"), {
        minLength: 1,
        maxLength: 4,
      }),
      name: gen.constantFrom("work.ts", "index.ts", "a.md"),
    }),
    ({ dirs, name }) => {
      expect(splitPath(`${dirs.join("/")}/${name}`)).toEqual({
        name,
        place: dirs.join("/"),
      });
    },
  ),
);
