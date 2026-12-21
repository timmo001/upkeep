/**
 * Putting a new page's line in `index.md`: under the `##` section of its
 * first path segment, in sorted place, below its parent page's entry when the
 * index lists one, with every other line as it was.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { lineProblems, listed, withLine } from "./indexLine.ts";

const index = [
  "# Index",
  "",
  "Every page.",
  "",
  "## Sources",
  "",
  "- [[sources/actionlint]]: a checker.",
  "- [aiodocker](https://aiodocker.readthedocs.io/): the Docker client.",
  "- [[sources/bun]]: the runtime.",
  "- [[sources/zod]]: schemas.",
  "",
  "## Repos",
  "",
  "- [[repos/home-assistant/core]]: the application.",
  "  - [[repos/home-assistant/core/architecture]]: the event bus.",
  "  - [[repos/home-assistant/core/tooling]]: CI.",
  "- [[repos/timmo001/upkeep]]: the rebuilt system.",
  "",
].join("\n");

test("a source goes in its sorted place under Sources, not in Repos", () => {
  const next = withLine(index, "sources/hex", "- [[sources/hex]]: dictation.");

  expect(next?.split("\n").slice(4, 12)).toEqual([
    "## Sources",
    "",
    "- [[sources/actionlint]]: a checker.",
    "- [aiodocker](https://aiodocker.readthedocs.io/): the Docker client.",
    "- [[sources/bun]]: the runtime.",
    "- [[sources/hex]]: dictation.",
    "- [[sources/zod]]: schemas.",
    "",
  ]);
  expect(next?.split("\n")).toHaveLength(index.split("\n").length + 1);
});

test("a page that sorts last goes at the end of its section, ahead of the blank line before the next heading", () => {
  const next = withLine(index, "sources/zzz", "- [[sources/zzz]]: last.");

  expect(next?.split("\n").slice(9, 13)).toEqual([
    "- [[sources/zod]]: schemas.",
    "- [[sources/zzz]]: last.",
    "",
    "## Repos",
  ]);
});

test("a topic page goes under its parent's entry, indented, among its siblings", () => {
  const next = withLine(
    index,
    "repos/home-assistant/core/frontend-crossover",
    "- [[repos/home-assistant/core/frontend-crossover]]: the frontend.",
  );

  expect(next?.split("\n").slice(13, 18)).toEqual([
    "- [[repos/home-assistant/core]]: the application.",
    "  - [[repos/home-assistant/core/architecture]]: the event bus.",
    "  - [[repos/home-assistant/core/frontend-crossover]]: the frontend.",
    "  - [[repos/home-assistant/core/tooling]]: CI.",
    "- [[repos/timmo001/upkeep]]: the rebuilt system.",
  ]);
});

test("a repository page without a parent entry sorts among the top level", () => {
  const next = withLine(
    index,
    "repos/timmo001/kestrel",
    "- [[repos/timmo001/kestrel]]: cameras.",
  );

  expect(next?.split("\n").slice(-4)).toEqual([
    "  - [[repos/home-assistant/core/tooling]]: CI.",
    "- [[repos/timmo001/kestrel]]: cameras.",
    "- [[repos/timmo001/upkeep]]: the rebuilt system.",
    "",
  ]);
});

test("a section the index lacks takes nothing", () => {
  expect(withLine(index, "notes/idea", "- [[notes/idea]]: x.")).toBeUndefined();
});

test("a line has to be one list item naming the page first", () => {
  expect(lineProblems("sources/hex", "- [[sources/hex]]: fine.")).toEqual([]);
  expect(lineProblems("sources/hex", "- [[sources/hex|Hex]]: fine.")).toEqual(
    [],
  );
  expect(lineProblems("sources/hex", "[[sources/hex]]: no dash")).toHaveLength(
    1,
  );
  expect(
    lineProblems("sources/hex", "- [[sources/other]]: wrong"),
  ).toHaveLength(1);
  expect(
    lineProblems("sources/hex", "- [[sources/hex]]: two\n- lines"),
  ).toHaveLength(1);
  expect(
    lineProblems("sources/bad", "- ## Injected [[sources/bad]]: heading"),
  ).toHaveLength(1);
  expect(
    lineProblems("sources/bad", "- any text [[sources/bad]]"),
  ).toHaveLength(1);
});

test("a page into an empty section keeps a blank line before the next heading", () => {
  const next = withLine(
    "## Sources\n\n## Repos\n\n- [[repos/a]]\n",
    "sources/hex",
    "- [[sources/hex]]: x.",
  );

  expect(next).toBe(
    "## Sources\n\n- [[sources/hex]]: x.\n\n## Repos\n\n- [[repos/a]]\n",
  );
});

test("a page into an empty last section keeps a trailing newline", () => {
  expect(withLine("## Sources\n", "sources/hex", "- [[sources/hex]]: x.")).toBe(
    "## Sources\n\n- [[sources/hex]]: x.\n",
  );
  expect(
    withLine("## Sources\n\n", "sources/hex", "- [[sources/hex]]: x."),
  ).toBe("## Sources\n\n- [[sources/hex]]: x.\n");
  expect(
    withLine("## Sources\n## Repos\n", "sources/hex", "- [[sources/hex]]: x."),
  ).toBe("## Sources\n\n- [[sources/hex]]: x.\n\n## Repos\n");
});

test("the index lists a page as the vault's check reads it", () => {
  expect(listed(index, "sources/bun")).toBe(true);
  expect(listed("- [[sources/bun|Bun]]", "sources/bun")).toBe(true);
  expect(listed(index, "sources/hex")).toBe(false);
});

const pool = ["acme", "bun", "dot", "hex", "mise", "node", "oxlint", "zod"];

propTest(
  "adding a line leaves every other line as it was, in order, and the section stays sorted",
  property(
    gen.array(gen.constantFrom(...pool), { maxLength: 6 }),
    gen.constantFrom(...pool),
    (listedNames, name) => {
      const names = [...new Set(listedNames)]
        .filter((each) => each !== name)
        .toSorted();

      const before = [
        "## Sources",
        "",
        ...names.map((each) => `- [[sources/${each}]]: x.`),
        "",
        "## Repos",
        "",
      ];

      const line = `- [[sources/${name}]]: new.`;
      const after = withLine(before.join("\n"), `sources/${name}`, line);

      const lines = after?.split("\n") ?? [];

      expect(lines.filter((each) => each !== line)).toEqual(before);
      expect(
        lines
          .filter((each) => each.startsWith("- [[sources/"))
          .map((each) => /\[\[sources\/([^\]]+)\]\]/.exec(each)?.[1]),
      ).toEqual([...names, name].toSorted());
    },
  ),
);
