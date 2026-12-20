/**
 * The report renderer's guarantees: the page is the same every time, nothing
 * a report carries can run on it, and the Markdown a report is written in
 * (tables, code, folds, relative links) comes through.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { checkPage } from "@timmo001/groundwork-pages";
import { render } from "./index.ts";

/** What the report's own Markdown became, without the page around it. */
const bodyOf = (markdown: string) => {
  const page = render({ id: "r", title: "Report", markdown });
  const start = page.indexOf('<div class="upkeep-report">');
  const end = page.indexOf("</div>", start);

  return page.slice(start, end);
};

const attacks = [
  "<script>alert(1)</script>",
  "<SCRIPT SRC=https://example.com/x.js></SCRIPT>",
  "<img src=x onerror=alert(1)>",
  "<a href=\"javascript:alert(1)\" onclick='alert(1)'>click</a>",
  "[click](javascript:alert(1))",
  "[click](java&#x09;script:alert(1))",
  "[click](JaVaScRiPt:alert(1))",
  "[click](data:text/html;base64,PHNjcmlwdD4=)",
  "![pic](javascript:alert(1))",
  "<iframe src=https://example.com></iframe>",
  "<style>body{display:none}</style>",
  "<svg onload=alert(1)></svg>",
  "<details open ontoggle=alert(1)><summary>More</summary>text</details>",
  "<input type=image src=x onerror=alert(1)>",
  "<!-- <script>alert(1)</script> -->",
];

const fragments = [
  ...attacks,
  "Some **bold** text",
  "| a | b |\n| - | - |\n| 1 | 2 |",
  "```ts\nconst a = 1;\n```",
  "- [x] done\n- [ ] to do",
];

propTest(
  "nothing in a report's Markdown can run on its page",
  property(
    gen.array(gen.constantFrom(...fragments), { minLength: 1, maxLength: 6 }),
    (parts) => {
      const body = bodyOf(parts.join("\n\n"));

      expect(body).not.toMatch(/<(script|style|iframe|svg)/i);
      expect(body).not.toMatch(/javascript:/i);
      expect(body).not.toMatch(/\son[a-z]+\s*=/i);
      expect(body).not.toContain("data:text");
    },
  ),
);

const markdown = [
  "## Changed behaviour",
  "",
  "Pairing now takes a code. See the [last report](./daily-summary-2026-12-18.html), the [sheet](?sheet=abc) and [notes](notes/today.html).",
  "",
  "| Part | State |",
  "| ---- | ----- |",
  "| Events | done |",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
  "<details><summary>Patch updates</summary>",
  "",
  "Nine packages moved by a patch.",
  "",
  "</details>",
  "",
  "![shot](https://example.com/shot.png) and [mail](mailto:someone@example.com)",
].join("\n");

test("the same report renders to the same page, byte for byte", () => {
  const report = { id: "daily-summary", title: "Daily summary", markdown };

  expect(render(report)).toBe(render({ ...report }));
});

test("scripts, event handlers and javascript links are stripped, not escaped", () => {
  const body = bodyOf(attacks.join("\n\n"));

  expect(body).not.toContain("<script");
  expect(body).not.toContain("alert(1)");
  expect(body).not.toContain("onerror");
  expect(body).not.toContain("onclick");
  expect(body).not.toContain("javascript:");
  expect(body).not.toContain("&lt;script");
  expect(body).not.toContain("body{display:none}");
});

test("tables, code, folds, pictures and relative links survive", () => {
  const body = bodyOf(markdown);

  expect(body).toContain("<table>");
  expect(body).toContain("<th>Part</th>");
  expect(body).toContain("<pre><code>");
  expect(body).toContain("const answer = 42;");
  expect(body).toContain("<details>");
  expect(body).toContain("<summary>Patch updates</summary>");
  expect(body).toContain('href="./daily-summary-2026-12-18.html"');
  expect(body).toContain('href="?sheet=abc"');
  expect(body).toContain('href="notes/today.html"');
  expect(body).toContain('src="https://example.com/shot.png"');
  expect(body).toContain('href="mailto:someone@example.com"');
});

test("a table's cells keep their words whole, so a wide table scrolls in its own box", () => {
  const page = render({ id: "r", title: "T", markdown });

  expect(page).toMatch(
    /\.upkeep-report th,\s*\.upkeep-report td \{[^}]*overflow-wrap: normal/,
  );
});

test("a page carries its own fonts, theme and script, and passes the Inbox's rules", () => {
  const page = render({ id: "r", title: "A <report>", markdown });

  expect(page).toContain("<title>A &lt;report&gt;</title>");
  expect(checkPage(page)).toEqual({ errors: [], warnings: [] });
});
