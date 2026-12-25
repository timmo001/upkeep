import { expect, test } from "bun:test";
import { renderMarkdown } from "./markdown.ts";
import { couldLoad } from "./rich.ts";

test("only a task list's disabled box gets through as an input", () => {
  const list = renderMarkdown("- [x] done\n- [ ] not yet");

  expect(list).toContain('<input checked="" disabled="" type="checkbox">');
  expect(list).toContain('<input disabled="" type="checkbox">');

  for (const input of [
    '<input type="checkbox">',
    '<input disabled="" type="text">',
    '<input disabled="" type="checkbox" onclick="alert(1)">',
    '<input disabled="" type="checkbox" autofocus="">',
  ])
    expect(renderMarkdown(input)).not.toContain("<input");
});

test("raw HTML shows as its source, never as an element", () => {
  for (const quoted of [
    "<ScRiPt>alert(1)</sCrIpT>",
    "a <IMG SRC=x OnErRoR=alert(1)>",
    "hi <pre> <img src=x onerror=a() </pre>",
    '<gw-expansion storage-key="k">x</gw-expansion>',
    ":::info\n<video autoplay src=x></video>\n:::",
    "<details><summary><img src=x></summary>\n<iframe></iframe>\n</details>",
    "| a |\n|-|\n| <svg onload=a()> |",
  ]) {
    const html = renderMarkdown(quoted).replaceAll(/="[^"]*"/g, "");

    expect(html).not.toMatch(
      /<(script|img|pre> <|video|svg|iframe)|<gw-expansion storage/i,
    );
  }

  // A picture's words go in an attribute, a link or a line, by where it is
  for (const href of [
    "data:image/png;base64,AA==",
    "https://x.com/p",
    "data:image/svg+xml;base64,AA==",
    "/tmp/p.png",
  ])
    for (const words of [
      '<gw-alert tone="danger">x</gw-alert>',
      '<img src="/api/x">',
      '**<pre data-rich="mermaid">x</pre>**',
    ])
      expect(
        renderMarkdown(`![${words}](${href}) [![${words}](${href})](/a)`)
          .replaceAll(/="[^"]*"/g, "")
          .replaceAll("<img src alt loading>", ""),
      ).not.toMatch(/<(gw-|img|pre)/);
});

test("nothing a message names elsewhere loads by itself", () => {
  const html = renderMarkdown(
    "![a](https://x.com/p?d=1) ![b](//x.com/p) ![c](/tmp/p.png) ![d](file:///tmp/p.mp4) ![e](data:image/svg+xml;base64,AA==) ![f](https:x.com) <img src=//x.com>",
  );

  expect(html).not.toContain("<img");
  expect(html).toContain(">a (x.com)</a>");
  expect(renderMarkdown("![g](data:image/png;base64,AA==)")).toContain("<img");
});

test("a link that can't be followed is its words", () => {
  expect(
    renderMarkdown(
      "[x](javascript:alert(1)) [y](data:text/html,z) [w](&#106;a:1)",
    ),
  ).toBe("<p>x y w</p>\n");
  expect(renderMarkdown("[log](file:///tmp/a.log)")).toContain(
    'title="/tmp/a.log">log<span data-aside> (/tmp/a.log)</span>',
  );
});

test("`//site` isn't followed, in a link or a picture's", () => {
  expect(renderMarkdown("[p](//x.com/p) [r](/\\\\x.com) ![q](//x.com/q)")).toBe(
    "<p>p r q (x.com)</p>\n",
  );
});

test("a scheme written large still links", () => {
  expect(
    renderMarkdown(
      "[u](HTTPS://x.com) [m](MAILTO:a@x.com) ![p](HTTPS://x.com)",
    ),
  ).toBe(
    '<p><a href="https://x.com" target="_blank" rel="noopener noreferrer">u</a> <a href="mailto:a@x.com" target="_blank" rel="noopener noreferrer">m</a> <a href="https://x.com" target="_blank" rel="noopener noreferrer">p (x.com)</a></p>\n',
  );
});

test("a diagram that spells a style out or hides it in a comment stays source", () => {
  for (const style of [
    "fill:&#x75;rl(https://x.com/p)",
    "fill:&#0117rl(https://x.com/p)",
    "fill:#x55;rl(https://x.com/p)",
    "fill:u&#x0072l(https://x.com/p)",
    "background:u/**/rl(https://x.com/p)",
  ])
    expect(couldLoad(`graph TD\n A\n style A ${style}`)).toBe(true);

  expect(couldLoad("graph TD\n A\n style A fill:#40e0d0")).toBe(false);
});

test("boxes and folds hold Markdown, and one still streaming holds the rest", () => {
  expect(renderMarkdown(":::warning Careful\n**now**\n:::\nafter")).toBe(
    '<gw-alert static tone="warning" heading="Careful">\n<p><strong>now</strong></p>\n</gw-alert>\n<p>after</p>\n',
  );
  expect(
    renderMarkdown("<details>\n<summary>a</summary>\n\n```\n</details>"),
  ).toContain('data-fold="0">\n<pre><code>&lt;/details&gt;');
  expect(renderMarkdown(":::warning[Careful]\n**now**\n:::\nafter")).toBe(
    renderMarkdown(":::warning Careful\n**now**\n:::\nafter"),
  );
  expect(renderMarkdown("```\n:::info\n<details>\n```")).not.toContain("<gw-");

  const nested = renderMarkdown(":::info\n".repeat(3000));

  expect(nested.match(/<gw-alert/g)).toHaveLength(8);
});

const file = (name: string, mime: string) => ({
  id: `file_${"A".repeat(26)}`,
  name,
  mime,
  bytes: 2048,
});

const shot = {
  path: "/tmp/a%20b.png",
  status: "kept" as const,
  file: file("a b.png", "image/png"),
};

const clip = {
  path: "file:///tmp/clip.mp4",
  status: "kept" as const,
  file: file("clip.mp4", "video/mp4"),
};

test("a path the server kept draws as its copy, matched as written", () => {
  const { id } = shot.file;

  expect(renderMarkdown("![s](/tmp/a%20b.png)", [shot])).toContain(
    `<img data-kept="${id}" alt="s">`,
  );
  expect(renderMarkdown("[see **it**](/tmp/a%20b.png)", [shot])).toContain(
    `<button data-kept="${id}">see <strong>it</strong></button>`,
  );

  for (const written of [
    "![c](file:///tmp/clip.mp4)",
    "[c](file:///tmp/clip.mp4)",
  ])
    expect(renderMarkdown(written, [clip])).toContain(
      `<gw-video data-kept="${id}"></gw-video>`,
    );

  expect(renderMarkdown("![s](/tmp/a%20b.png)")).toContain("data-local-media");

  for (const near of [
    "/tmp/a b.png",
    "/tmp/A%20b.png",
    "file:///tmp/a%20b.png",
  ])
    expect(renderMarkdown(`![s](<${near}>)`, [shot])).not.toContain(
      "data-kept",
    );
});

test("a message can't write a kept file or name one itself", () => {
  const { id } = shot.file;

  for (const written of [
    `<img data-kept="${id}">`,
    `:::info\n<button data-kept="${id}">x</button>\n:::`,
    `![s](/tmp/x.png "data-kept=${id}")`,
  ])
    expect(renderMarkdown(written)).not.toMatch(/<[a-z-]+[^<>]* data-kept="/);
});

test("a message can't write a player of its own, or give one anything", () => {
  const { id } = clip.file;
  const player = `<gw-video data-kept="${id}" src="https://example.com/x.mp4" poster="https://example.com/x.png"><source src=x></gw-video>`;

  for (const written of [player, `:::info\n${player}\n:::`, `a ${player} b`])
    expect(renderMarkdown(written, [clip])).not.toContain("<gw-video");
});
