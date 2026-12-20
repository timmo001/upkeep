/**
 * The standing notes a prompt carries: the repository's `###` entry and the
 * coordination entry from `## Standing notes`, nothing from other entries or
 * sections, nothing when the page has neither, and a cut at the limit.
 */
import { expect, test } from "bun:test";
import { compose } from "./Prompt.ts";
import { standingLimit, standingNotes } from "./Standing.ts";

const page = [
  "# Kestrel",
  "",
  "## Remit",
  "",
  "### timmo001/kestrel",
  "Not a standing note.",
  "",
  "## Standing notes",
  "",
  "### Coordination",
  "- Ask before touching the wiki.",
  "",
  "### timmo001/kestrel",
  "- Never push to main.",
  "- Run `mise run check` first.",
  "",
  "### timmo001/other",
  "- Something else.",
  "",
  "## Later",
  "",
  "### timmo001/kestrel",
  "Not a standing note either.",
].join("\n");

test("the repository's entry and the coordination entry are kept, and no other", () => {
  const text = standingNotes(page, "timmo001/kestrel");

  expect(text).toBe(
    [
      "### timmo001/kestrel",
      "- Never push to main.",
      "- Run `mise run check` first.",
      "",
      "### Coordination",
      "- Ask before touching the wiki.",
    ].join("\n"),
  );
  expect(text).not.toContain("Something else");
  expect(text).not.toContain("Not a standing note");
});

test("a page with no section, no entry or no repository gives nothing but what matches", () => {
  expect(standingNotes("# Page\n\n## Remit\n\nText", "timmo001/kestrel")).toBe(
    "",
  );
  expect(standingNotes(page, "timmo001/nobody")).toBe(
    "### Coordination\n- Ask before touching the wiki.",
  );
  expect(standingNotes(page, undefined)).toBe(
    "### Coordination\n- Ask before touching the wiki.",
  );
  expect(standingNotes("", "timmo001/kestrel")).toBe("");
});

test("a long entry is cut at the limit", () => {
  const long = `## Standing notes\n\n### a/b\n${"x".repeat(standingLimit * 2)}`;

  expect(standingNotes(long, "a/b").length).toBeLessThan(standingLimit + 80);
  expect(standingNotes(long, "a/b")).toContain("(cut");
});

test("the prompt carries them after the step's prompt, and nothing when there are none", () => {
  const base = {
    role: "investigator",
    run: "run_1",
    automation: "heal",
    coordinator: "Kestrel",
    prompt: "Find out why.",
    findings: [],
    workspace: { kind: "checkout", path: "/work/a" },
    edits: false,
    contract: "findings",
    hold: false,
  } as const;

  const withNotes = compose({ ...base, standing: "### a/b\n- Never push." });

  expect(withNotes).toContain("Never push.");
  expect(withNotes.indexOf("Find out why.")).toBeLessThan(
    withNotes.indexOf("Never push."),
  );
  expect(compose({ ...base, standing: "" })).toBe(compose(base));
});
