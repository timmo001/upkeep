/**
 * What a pull request's title and text mean for its card: the boxes that are
 * the user's, what ticking them sends, what a drawn page hides, and the line
 * that names everything Approve does. Pure, so the server, the worker and the
 * dashboard read them the same way.
 */
import { Result } from "effect";
import type { PullBox, PullCard, PullHidden, PullText } from "./Schema.ts";

const boxLine = /^\s*(?:>\s*)*(?:[-*+]|\d{1,9}[.)])\s+\[([ xX])\]\s+(.*)$/;

/** Each line GitHub draws as a checkbox, from 1: not one in a code block or a comment. */
const drawn = (body: string) => {
  const found: Array<PullBox & { readonly ticked: boolean }> = [];
  let fence: string | undefined;
  let comment = false;

  for (const [index, raw] of body.split("\n").entries()) {
    if (fence !== undefined) {
      if (raw.trim().startsWith(fence)) fence = undefined;
      continue;
    }

    const commented = comment;
    const last = raw.lastIndexOf("<!--");

    if (last >= 0 || comment)
      comment = raw.indexOf("-->", Math.max(last, 0)) < 0;

    if (commented) continue;

    fence = /^\s*(```+|~~~+)/.exec(raw)?.[1];

    const box = boxLine.exec(raw.replace(/\r$/, ""));

    if (box !== null)
      found.push({
        line: index + 1,
        label: (box[2] ?? "").trim(),
        ticked: box[1] !== " ",
      });
  }

  return found;
};

/** The user's boxes by their lines, or why one of those isn't an empty box. */
export const boxesOf = (
  body: string,
  lines: ReadonlyArray<number>,
): Result.Result<ReadonlyArray<PullBox>, string> => {
  const all = drawn(body);
  const boxes: Array<PullBox> = [];

  for (const line of lines) {
    const box = all.find((each) => each.line === line);

    if (box === undefined)
      return Result.fail(`Line ${line} of the text isn't a box`);

    if (box.ticked)
      return Result.fail(
        `The box on line ${line} is already ticked: the user's boxes start empty`,
      );

    if (boxes.some((each) => each.line === line))
      return Result.fail(`The box on line ${line} is named twice`);

    boxes.push({ line, label: box.label });
  }

  return Result.succeed(boxes.sort((a, b) => a.line - b.line));
};

/** The text to send: as shown, with the ticked lines' `[ ]` now `[x]` and nothing else changed. */
export const tick = (body: string, ticked: ReadonlyArray<number>) =>
  body
    .split("\n")
    .map((line, index) =>
      ticked.includes(index + 1) ? line.replace("[ ]", "[x]") : line,
    )
    .join("\n");

const unseen =
  /(?![\t\n\r])[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cf}]/gu;

// The joiner and the variation selector inside an emoji are part of its picture
const emoji =
  /\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*/gu;

const mention = /(?<![\w./@-])@([A-Za-z\d][\w-]*(?:\/[\w.-]*\w)?)/g;

const comment = /<!--[\s\S]*?(?:-->|$)/g;

export const hiddenIn = (
  title: string,
  body: string,
  template = "",
): PullHidden => {
  const lines = [title, ...body.split("\n")];
  const own = body.match(comment) ?? [];
  const known = template.replaceAll("\r", "");

  return {
    comments: lines.flatMap((text, line) =>
      Array.from(text.matchAll(/<!--/g), () => line),
    ),
    template:
      own.length > 0 &&
      !title.includes("<!--") &&
      own.every((each) => known.includes(each.replaceAll("\r", ""))),
    invisible: lines.flatMap((text, line) =>
      (text.replaceAll(emoji, "").match(unseen) ?? []).map((each) => ({
        line,
        char: `U+${(each.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`,
      })),
    ),
    mentions: lines.flatMap((text, line) =>
      Array.from(text.matchAll(mention), (match) => ({
        line,
        name: match[1] ?? "",
      })),
    ),
  };
};

/** The pictures and files the text names on this machine, which would need uploading. */
export const localFiles = (body: string): ReadonlyArray<string> =>
  [
    ...body.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g),
    ...body.matchAll(/<(?:img|video|source)\b[^>]*?\bsrc=["']([^"']+)/gi),
    ...body.matchAll(/\]\(\s*<?((?:file:|\/|\.\.?\/)[^)\s>]+)/g),
  ].flatMap((match) => {
    const target = match[1] ?? "";

    return /^(?:https?:|data:|#)/i.test(target) ? [] : [target];
  });

/** The parts an edit changes. */
export const changed = (
  before: PullText,
  after: PullText,
): ReadonlyArray<"title" | "body" | "base"> =>
  (["title", "body", "base"] as const).filter(
    (part) => before[part] !== after[part],
  );

const named = { title: "title", body: "text", base: "base branch" } as const;

/** Everything Approve does, in the one line at its button: what isn't named isn't done. */
export const approveLine = (card: PullCard) => {
  if (card.number !== undefined && card.before !== undefined)
    return `Change the ${changed(card.before, card)
      .map((part) => named[part])
      .join(" and ")} of ${card.repo}#${card.number}`;

  const at = `${card.headRepo}:${card.branch}`;
  const short = card.commit?.slice(0, 8) ?? "";

  const push =
    card.from === card.commit
      ? `${at} already has ${short}: `
      : card.from === undefined
        ? `Push ${short} to the new branch ${at}, `
        : `Push ${short} to ${at}, moving it on from ${card.from.slice(0, 8)}, `;

  const line = `${push}open a ${card.draft ? "draft " : ""}pull request on ${card.repo} into ${card.base}${card.shepherd ? ", and hand it to Shepherd" : ""}`;

  return card.boxes.length === 0
    ? line
    : `${line}. Boxes you don't tick stay empty`;
};
