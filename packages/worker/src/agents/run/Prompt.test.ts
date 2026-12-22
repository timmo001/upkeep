/**
 * The prompt as properties: it holds the contract's instructions and every
 * finding's key (until the 40 KB cut, then the count left out), gives the
 * same text for the same input, and says Upkeep pushes, not the agent.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Finding, OutputContract } from "@upkeep/api/steps";
import { expect } from "bun:test";
import { guide } from "./Output.ts";
import { compose, findingsLimit, fit, type PromptInput } from "./Prompt.ts";

const contracts = gen.constantFrom<OutputContract>(
  "findings",
  "change",
  "review",
  "report",
  "wiki-proposals",
  "answer",
);

const finding = gen
  .tuple(gen.int({ min: 0, max: 99_999 }), gen.string({ maxLength: 40 }))
  .map(([n, summary]): Finding => ({ key: `finding-${n}`, summary }));

const input = gen
  .tuple(
    contracts,
    gen.array(finding, { maxLength: 8 }),
    gen.bool(),
    gen.bool(),
    gen.string({ minLength: 1, maxLength: 40 }),
  )
  .map(([contract, findings, edits, hold, prompt]): PromptInput => ({
    role: "builder",
    run: "run_1",
    automation: "auto",
    coordinator: "General",
    prompt,
    findings,
    workspace: { kind: "checkout", path: "/work/a" },
    edits,
    contract,
    hold,
  }));

propTest(
  "the prompt holds the contract's instructions, every key and the step's own prompt",
  property(input, (each) => {
    const text = compose(each);

    expect(text).toContain(guide[each.contract].instructions);
    expect(text).toContain(guide[each.contract].example);
    expect(text).toContain(each.prompt);
    expect(text).toContain("/work/a");

    for (const one of each.findings) expect(text).toContain(one.key);

    expect(text.includes("Nothing will be pushed or posted.")).toBe(each.hold);
    expect(text.includes("Never push")).toBe(each.edits);
  }),
);

propTest(
  "the same input always makes the same prompt",
  property(input, (each) => {
    expect(compose(each)).toBe(compose({ ...each }));
  }),
);

propTest(
  "findings past 40 KB are cut, in order, with how many were left out",
  property(gen.int({ min: 1, max: 400 }), (count) => {
    const findings = Array.from({ length: count }, (_, index): Finding => ({
      key: `k-${index}`,
      summary: "x".repeat(1000),
    }));

    const { kept, left } = fit(findings);

    expect(kept.length + left).toBe(count);
    expect(kept).toEqual(findings.slice(0, kept.length));
    expect(
      new TextEncoder().encode(JSON.stringify(kept)).length,
    ).toBeLessThanOrEqual(findingsLimit);

    if (left > 0) {
      const input: PromptInput = {
        role: "researcher",
        run: "r",
        automation: "a",
        coordinator: "c",
        prompt: "p",
        findings,
        workspace: { kind: "scratch", path: "/s" },
        edits: false,
        contract: "findings",
        hold: false,
      };

      expect(compose(input)).toContain(`${left} more findings were left out`);
      expect(compose({ ...input, all: "/s/findings.jsonl" })).toContain(
        `All ${count} are in /s/findings.jsonl`,
      );
    }
  }),
);
