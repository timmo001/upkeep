/**
 * Parsing, secret redaction and formatting for a shell permission request's
 * `message` field (`Asked by:` + `Rule:` / `Reason:`), plus plain-text
 * fallbacks for messages in no known shape.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  cardReasonOf,
  formatWakeAskedBy,
  parseAskedBy,
  plainRule,
  redactAskedBy,
} from "./asked-by.ts";

test("parses single Rule and Reason pairs", () => {
  expect(
    parseAskedBy(
      "Asked by: ssh a@b.test 'true; gh pr comment 1'\nRule: ssh *gh *",
    ),
  ).toEqual({
    parts: [
      {
        part: "ssh a@b.test 'true; gh pr comment 1'",
        rule: "ssh *gh *",
      },
    ],
  });

  expect(
    parseAskedBy("Asked by: $PY cmp.py\nReason: `$PY` can't be read"),
  ).toEqual({
    parts: [
      {
        part: "$PY cmp.py",
        reason: "`$PY` can't be read",
      },
    ],
  });
});

test("parses up to five parts separated by blank lines or consecutive", () => {
  const message = [
    "Asked by: cmd1",
    "Rule: cmd1 *",
    "",
    "Asked by: cmd2",
    "Reason: can't be read",
    "Asked by: cmd3",
    "Rule: *",
    "",
    "Asked by: cmd4",
    "Reason: writes outside checkout",
    "",
    "Asked by: cmd5 ⏎ line2",
    "Rule: ssh *",
  ].join("\n");

  expect(parseAskedBy(message)).toEqual({
    parts: [
      { part: "cmd1", rule: "cmd1 *" },
      { part: "cmd2", reason: "can't be read" },
      { part: "cmd3", rule: "*" },
      { part: "cmd4", reason: "writes outside checkout" },
      { part: "cmd5 ⏎ line2", rule: "ssh *" },
    ],
  });
});

test("keeps unrecognised messages and mixed leftover lines as plain text", () => {
  expect(parseAskedBy("Custom guard note\nsecond line")).toEqual({
    parts: [],
    text: "Custom guard note\nsecond line",
  });

  expect(
    parseAskedBy("Asked by: lone line without detail\nAsked by: a\nRule: a *"),
  ).toEqual({
    parts: [{ part: "a", rule: "a *" }],
    text: "Asked by: lone line without detail",
  });
});

test("returns undefined for missing or blank messages", () => {
  expect(parseAskedBy(undefined)).toBeUndefined();
  expect(parseAskedBy(null)).toBeUndefined();
  expect(parseAskedBy("   \n\t  ")).toBeUndefined();
});

test("redacts secrets in parts, rules, reasons and plain text", () => {
  const token = "ghp_1234567890abcdef1234567890abcdef1234";

  const parsed = parseAskedBy(
    `Asked by: curl -H "Authorization: Bearer ${token}" https://example.com\nReason: sends ${token}\nplain ${token}`,
  );

  expect(parsed).toBeDefined();

  if (parsed === undefined) return;

  const redacted = redactAskedBy(parsed);

  expect(JSON.stringify(redacted)).not.toContain(token);
  expect(redacted.parts[0]?.part).toContain("[redacted]");
  expect(redacted.parts[0]?.reason).toContain("[redacted]");
  expect(redacted.text).toContain("[redacted]");
});

test("cardReasonOf hides arbitrary Rule patterns and translates wildcard", () => {
  expect(plainRule("*")).toBe("not on the allow list");
  expect(plainRule("ssh *gh *")).toBeUndefined();
  expect(
    cardReasonOf({ part: "ssh a@b.test 'gh pr comment 1'", rule: "ssh *gh *" }),
  ).toBeUndefined();
  expect(cardReasonOf({ part: "foo", rule: "*" })).toBe(
    "not on the allow list",
  );
  expect(
    cardReasonOf({ part: "$PY cmp.py", reason: "`$PY` can't be read" }),
  ).toBe("`$PY` can't be read");
});

test("formatWakeAskedBy includes rules and reasons for the coordinator", () => {
  const one = parseAskedBy(
    "Asked by: ssh a@b.test 'true; gh pr comment 1'\nRule: ssh *gh *",
  );

  expect(one).toBeDefined();

  if (one !== undefined)
    expect(formatWakeAskedBy(one)).toBe(
      "Asked because of: `ssh a@b.test 'true; gh pr comment 1'` (rule `ssh *gh *`)",
    );

  const many = parseAskedBy(
    "Asked by: $PY cmp.py\nReason: `$PY` can't be read\nAsked by: rm -rf /tmp/x\nRule: rm *",
  );

  expect(many).toBeDefined();

  if (many !== undefined)
    expect(formatWakeAskedBy(many)).toBe(
      [
        "Asked because of:",
        "- `$PY cmp.py` (`$PY` can't be read)",
        "- `rm -rf /tmp/x` (rule `rm *`)",
      ].join("\n"),
    );

  const plain = parseAskedBy("Unusual message");

  expect(plain).toBeDefined();

  if (plain !== undefined)
    expect(formatWakeAskedBy(plain)).toBe("Asked because of: Unusual message");
});

propTest(
  "every non-empty message is preserved either in parts or plain text",
  property(gen.string({ minLength: 1, maxLength: 120 }), (raw) => {
    const parsed = parseAskedBy(raw);

    if (raw.trim() === "") {
      expect(parsed).toBeUndefined();

      return;
    }

    expect(parsed).toBeDefined();
    expect(
      (parsed?.parts.length ?? 0) > 0 || (parsed?.text?.length ?? 0) > 0,
    ).toBe(true);
  }),
);
