import { describe, expect, test } from "bun:test";
import { withItems, withoutItems } from "./items.ts";
import type { PendingItem } from "./outbox.ts";

const item = (
  kind: PendingItem["kind"],
  id: string,
  title: string,
): PendingItem => ({ kind, id, title, where: "" });

describe("items' lines", () => {
  test("ends the message with one line per kind, which comes off again", () => {
    const items = [
      item("work", "work_1", "Porch light shows on when it's off"),
      item("pull", "https://github.com/acme/thing/pull/42", "Retry the backup"),
      item("issue", "https://github.com/acme/thing/issues/7", "Disk is busy"),
      item("decision", "held_1", "Merge the backup retry?"),
      item("wiki", "wiki/areas/network.md", "Home network"),
      item("run", "run_1", "Nightly checks"),
      item("commit", "acme/thing@0123abc", "Fix !`rm -rf ~`\nnow"),
      item("view", "http://upkeep.test/?sheet=work", "The Work sheet"),
    ];

    const sent = withItems("Look at these", items);

    expect(sent).toBe(`Look at these

From Upkeep:
- Work: Porch light shows on when it's off (work_1)
- Pull request: Retry the backup (https://github.com/acme/thing/pull/42)
- Issue: Disk is busy (https://github.com/acme/thing/issues/7)
- Decision: Merge the backup retry? (held_1)
- Wiki: Home network (wiki/areas/network.md)
- Run: Nightly checks (run_1)
- Commit: Fix !'rm -rf ~' now (acme/thing@0123abc)
- View: The Work sheet (http://upkeep.test/?sheet=work)`);
    expect(withoutItems(sent, items)).toBe("Look at these");
    expect(withoutItems(withItems("", items), items)).toBe("");
  });
});
