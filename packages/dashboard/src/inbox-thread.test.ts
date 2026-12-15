/** Tests for Plannotator Inbox thread decoding, markdown block stripping, and answer payloads. */
import type { Api } from "@upkeep/api";
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Option } from "effect";
import {
  buildQuestionAnswer,
  decodeThreadModel,
  draftHasAnswer,
  initialQuestionDraft,
  latestSeq,
  pairingOrder,
  pickedQuestionsOf,
  replyTargetMessageId,
  stripPlannotatorBlocks,
  threadTitle,
  type InboxQuestion,
  type InboxThreadDetail,
} from "./inbox-thread.ts";

describe("stripPlannotatorBlocks", () => {
  test("removes question and action blocks while keeping surrounding prose and code fences", () => {
    const body = [
      "Here is the summary.",
      "",
      ":::question",
      "Pick one?",
      "",
      "- [ ] A",
      "- [ ] B",
      ":::",
      "",
      "```markdown",
      ":::question",
      "Example inside code fence",
      ":::",
      "```",
      "",
      ":::action",
      "Approve the deploy",
      ":::",
      "",
      "Done.",
    ].join("\n");

    expect(stripPlannotatorBlocks(body)).toBe(
      [
        "Here is the summary.",
        "",
        "```markdown",
        ":::question",
        "Example inside code fence",
        ":::",
        "```",
        "",
        "Done.",
      ].join("\n"),
    );
  });

  const blockKindGen = gen.constantFrom(
    "question",
    "question-multi",
    "question-text",
    "action",
    "plan",
  );

  const proseGen = gen.constantFrom(
    "Summary line.",
    "Second paragraph.",
    "Check the result.",
  );

  const segmentGen = gen.oneOf(
    proseGen.map((line) => ({ kind: "prose" as const, text: line })),
    gen.tuple(blockKindGen, proseGen).map(([kind, inner]) => ({
      kind: "block" as const,
      text: `:::${kind}\n${inner}\n:::`,
    })),
    gen.tuple(blockKindGen, proseGen).map(([kind, inner]) => ({
      kind: "code" as const,
      text: `\`\`\`markdown\n:::${kind}\n${inner}\n:::\n\`\`\``,
    })),
  );

  propTest(
    "stripPlannotatorBlocks is idempotent, removes top-level blocks and keeps prose and code fences",
    property(gen.array(segmentGen, { minLength: 0, maxLength: 6 }), (parts) => {
      const body = parts.map((part) => part.text).join("\n\n");
      const stripped = stripPlannotatorBlocks(body);

      // Idempotent
      expect(stripPlannotatorBlocks(stripped)).toBe(stripped);

      // Never leaves 3+ consecutive newlines
      expect(stripped.includes("\n\n\n")).toBe(false);

      // Every prose line and code fence stays intact
      for (const part of parts) {
        if (part.kind === "prose" || part.kind === "code") {
          expect(stripped).toContain(part.text);
        }
      }

      // No top-level :::question/:::action/:::plan outside code fences
      let inCode = false;

      for (const line of stripped.split("\n")) {
        const trimmed = line.trim();

        if (/^(```|~~~)/.test(trimmed)) {
          inCode = !inCode;
          continue;
        }

        if (!inCode) {
          expect(
            /^:::(question(?:-multi|-text)?|action|plan)(?:\s.*)?$/.test(
              trimmed,
            ),
          ).toBe(false);
        }
      }
    }),
  );
});

describe("buildQuestionAnswer & drafts", () => {
  const singleQuestion: InboxQuestion = {
    key: "q-12345678",
    kind: "single",
    prompt: "Where should it go?",
    state: "open",
    choices: [{ label: "Local" }, { label: "Server" }],
  };

  const multiQuestion: InboxQuestion = {
    key: "q-abcdef01",
    kind: "multi",
    prompt: "Which checks?",
    state: "open",
    choices: [{ label: "Lint" }, { label: "Test" }],
  };

  const textQuestion: InboxQuestion = {
    key: "q-99999999",
    kind: "text",
    prompt: "Reason?",
    state: "open",
  };

  test("builds single-choice, custom other, multi-choice, and text payloads", () => {
    expect(
      buildQuestionAnswer(singleQuestion, {
        selected: ["Local"],
        useOther: false,
        other: "",
        text: "",
        note: "keeps it fast",
      }),
    ).toEqual({
      v: 1,
      key: "q-12345678",
      kind: "single",
      prompt: "Where should it go?",
      selected: ["Local"],
      note: "keeps it fast",
    });

    expect(
      buildQuestionAnswer(singleQuestion, {
        selected: ["Local"],
        useOther: true,
        other: "Hybrid",
        text: "",
        note: "",
      }),
    ).toEqual({
      v: 1,
      key: "q-12345678",
      kind: "single",
      prompt: "Where should it go?",
      selected: [],
      other: "Hybrid",
    });

    expect(
      buildQuestionAnswer(multiQuestion, {
        selected: ["Lint", "Test"],
        useOther: false,
        other: "Build",
        text: "",
        note: "",
      }),
    ).toEqual({
      v: 1,
      key: "q-abcdef01",
      kind: "multi",
      prompt: "Which checks?",
      selected: ["Lint", "Test"],
      other: "Build",
    });

    expect(
      buildQuestionAnswer(textQuestion, {
        selected: [],
        useOther: false,
        other: "",
        text: "Looks good",
        note: "",
      }),
    ).toEqual({
      v: 1,
      key: "q-99999999",
      kind: "text",
      prompt: "Reason?",
      selected: [],
      text: "Looks good",
    });
  });

  test("initializes draft from saved answer and validates emptiness", () => {
    const picked: InboxQuestion = {
      key: "q-12345678",
      kind: "single",
      prompt: "Where should it go?",
      choices: [{ label: "Local" }, { label: "Server" }],
      state: "picked",
      answer: { selected: ["Server"], note: "for sync" },
    };

    const draft = initialQuestionDraft(picked);

    expect(draft).toEqual({
      selected: ["Server"],
      useOther: false,
      other: "",
      text: "",
      note: "for sync",
    });
    expect(draftHasAnswer(picked, draft)).toBe(true);
    expect(
      draftHasAnswer(singleQuestion, initialQuestionDraft(singleQuestion)),
    ).toBe(false);
  });
});

describe("thread helpers", () => {
  const sample: InboxThreadDetail = {
    thread_id: "msg_01",
    subject: "Fallback subject",
    thread_name: "Named thread",
    messages: [
      {
        id: "msg_01",
        author: { kind: "agent", name: "opencode" },
        body: "First",
        created_at: "2026-12-14T10:00:00Z",
        seq: 10,
        questions: [
          {
            key: "q-11111111",
            kind: "single",
            prompt: "Proceed?",
            state: "picked",
            revision: 2,
            answer: { selected: ["Yes"] },
          },
        ],
      },
      {
        id: "msg_02",
        author: { kind: "person", name: "You" },
        body: "Second",
        created_at: "2026-12-14T10:05:00Z",
        seq: 14,
      },
    ],
  };

  test("decodes ThreadModel JSON and extracts title, reply target, seq, and picks", () => {
    const decoded = decodeThreadModel({
      row: { unread: true, waiting_on_person: true },
      thread: sample,
    });

    expect(Option.isSome(decoded)).toBe(true);
    expect(threadTitle(sample)).toBe("Named thread");
    expect(replyTargetMessageId(sample)).toBe("msg_01");
    expect(latestSeq(sample)).toEqual(Option.some(14));
    expect(pickedQuestionsOf(sample)).toEqual([
      { message_id: "msg_01", key: "q-11111111", revision: 2 },
    ]);
  });

  test("orders pairings by preferred id, machine name, online local, online, and skips revoked", () => {
    const mk = (
      id: string,
      name: string,
      state: Api.InboxPairing["state"],
      local: boolean,
    ): Api.InboxPairing => ({
      id,
      name,
      door: null,
      local,
      device: "dev_1",
      createdAt: 0,
      state,
      window: null,
    });

    const ordered = pairingOrder(
      [
        mk("ibx_revoked", "old", "revoked", false),
        mk("ibx_off", "laptop", "offline", false),
        mk("ibx_remote", "desktop", "online", false),
        mk("ibx_local", "station", "online", true),
      ],
      "",
      "desktop",
    );

    expect(ordered.map((each) => each.id)).toEqual([
      "ibx_remote",
      "ibx_local",
      "ibx_off",
    ]);
  });
});
