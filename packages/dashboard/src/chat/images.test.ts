/**
 * How a message's images read: the `image` parts it carries, and the
 * `[Image N]` in its text that become links to them.
 */
import { expect, test } from "bun:test";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import { imageHref, imagesOf, indexOf, sourceOf, withLinks } from "./images.ts";

const image = (start?: number, end?: number) => ({
  type: "image",
  mime: "image/png",
  name: "clipboard",
  data: "iVBORw0KGgo=",
  ...(start !== undefined && end !== undefined && { mention: { start, end } }),
});

const message = (parts?: TranscriptMessage["parts"]): TranscriptMessage => ({
  id: "msg_1",
  role: "user",
  text: "",
  ...(parts !== undefined && { parts }),
  at: DateTime.makeUnsafe(0),
});

test("a message's images are its image parts, and a part of another kind or a mime that isn't an image's is none", () => {
  const found = imagesOf(
    message([
      image(),
      { type: "tool", id: "t" },
      { ...image(), mime: "text/html" },
    ]),
  );

  expect(found.map(sourceOf)).toEqual(["data:image/png;base64,iVBORw0KGgo="]);
  expect(imagesOf(message())).toEqual([]);
});

test("each [Image N] a part stands for becomes a link to it, in any order, and nothing else changes", () => {
  const text = "[Image 1] and [Image 2], then [Image 3] is plain";
  const images = imagesOf(message([image(14, 23), image(0, 9)]));

  expect(withLinks(text, images)).toBe(
    `[Image 1](${imageHref(1)}) and [Image 2](${imageHref(0)}), then [Image 3] is plain`,
  );
  expect(withLinks(text, [])).toBe(text);
});

test("a mention that isn't a bracketed name is left as it is", () => {
  const images = imagesOf(message([image(0, 4)]));

  expect(withLinks("some text", images)).toBe("some text");
});

test("a link's index reads back, and any other link has none", () => {
  expect(indexOf(imageHref(3))).toBe(3);
  expect(indexOf("#other")).toBeUndefined();
  expect(indexOf("https://example.com/#image-1")).toBeUndefined();
});
