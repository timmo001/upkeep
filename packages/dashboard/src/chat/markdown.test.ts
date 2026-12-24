import { expect, test } from "bun:test";
import { renderMarkdown } from "./markdown.ts";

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
