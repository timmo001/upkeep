/**
 * What a pull request's title and text mean for its card: the boxes that are
 * the user's, what ticking them sends, what a drawn page hides, and the line
 * that names everything Approve does. Pure, so the server, the worker and the
 * dashboard read them the same way.
 */
import { Hash, Result } from "effect";
import type {
  PullBox,
  PullCard,
  PullHidden,
  PullText,
  ReviewExplanation,
} from "./Schema.ts";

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

/**
 * What the agent says the change does, as the card draws it: what it's for,
 * then its checks and chapters. What each file is for is said on the file.
 */
export const saidOf = (detail: {
  readonly explained?: ReviewExplanation;
  readonly agentSummary?: string;
}) => {
  const { explained } = detail;

  const parts =
    explained === undefined
      ? [detail.agentSummary ?? ""]
      : [
          explained.intent,
          explained.checks,
          ...explained.chapters.map(
            (chapter) => `**${chapter.title}**\n\n${chapter.overview}`,
          ),
        ];

  const said = parts.filter((part) => part.trim() !== "").join("\n\n");

  return said === "" ? undefined : said;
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
  if (card.number !== undefined && card.before !== undefined) {
    const parts = changed(card.before, card).map((part) => named[part]);
    const boxes = card.boxes.length;
    const tick = `tick ${boxes} ${boxes === 1 ? "box" : "boxes"}`;
    const pull = `${card.repo}#${card.number}`;

    if (parts.length === 0)
      return `Tick ${boxes} ${boxes === 1 ? "box" : "boxes"} on ${pull}`;

    return `Change the ${parts.join(" and ")} of ${pull}${boxes === 0 ? "" : ` and ${tick}`}`;
  }

  const at = `${card.headRepo}:${card.branch}`;
  const short = card.commit?.slice(0, 8) ?? "";

  const push =
    card.from === card.commit
      ? `${at} already has ${short}: `
      : card.from === undefined
        ? `Push ${short} to the new branch ${at}, `
        : `Push ${short} to ${at}, moving it on from ${card.from.slice(0, 8)}, `;

  const line = `${push}open a ${card.draft ? "draft " : ""}pull request on ${card.repo} into ${card.base}${card.shepherd ? ", and hand it to Shepherd" : ""}`;

  const blanks = (card.blanks ?? []).map((blank) =>
    blank.number === undefined
      ? `. The blank ${blank.name} is sent empty, and filled in with the number of the pull request from ${blank.headRepo}:${blank.branch} on ${blank.repo} once Upkeep opens it`
      : `. The blank ${blank.name} is filled in with ${blank.repo}#${blank.number}`,
  );

  return `${line}${blanks.join("")}${card.boxes.length === 0 ? "" : ". Boxes you don't tick stay empty"}`;
};

/**
 * What a card showed, as its approval sends it back in `seen`: the title, the
 * text, the commit and every setting of what Approve does. An answer without
 * it, or with another card's, comes from somewhere that didn't show this one.
 */
export const seenOf = (card: PullCard) =>
  (
    Hash.string(
      JSON.stringify([
        card.repo,
        card.number,
        card.headRepo,
        card.branch,
        card.base,
        card.title,
        card.body,
        card.before && [card.before.title, card.before.body, card.before.base],
        card.draft,
        card.boxes.map((box) => box.line),
        card.shepherd,
        card.commit,
        card.from,
        card.mergeBase,
        card.blanks?.map((blank) => [
          blank.name,
          blank.repo,
          blank.headRepo,
          blank.branch,
          blank.number,
        ]),
      ]),
    ) >>> 0
  ).toString(16);

/** How a blank is written in a pull request's text. */
export const blankMark = (name: string) => `{{upkeep:${name}}}`;

/** Why the text and the named blanks don't go together, when they don't. */
export const blankProblem = (
  title: string,
  body: string,
  names: ReadonlyArray<string>,
): string | undefined => {
  let rest = body;

  for (const [index, name] of names.entries()) {
    if (!/^[a-z0-9-]+$/.test(name))
      return `A blank's name is small letters, digits and dashes: “${name}” isn't`;

    if (names.indexOf(name) !== index)
      return `The blank ${name} is named twice`;

    if (!body.includes(blankMark(name)))
      return `The text has no ${blankMark(name)}`;

    rest = rest.replaceAll(blankMark(name), "");
  }

  if (title.includes("{{upkeep:")) return "A title can't have a blank";

  return rest.includes("{{upkeep:")
    ? "The text writes {{upkeep:…}} for a blank that isn't named in `blanks`"
    : undefined;
};

/** The text with each blank's pull request written in, or nothing where there's none yet. */
export const fillBlanks = (
  body: string,
  blanks: ReadonlyArray<{
    readonly name: string;
    readonly repo: string;
    readonly number?: number;
  }>,
) =>
  blanks.reduce(
    (text, blank) =>
      text.replaceAll(
        blankMark(blank.name),
        blank.number === undefined ? "" : `${blank.repo}#${blank.number}`,
      ),
    body,
  );

/**
 * What to write where `sent` was and blanks are now known (`next`): the boxes
 * stay as GitHub has them. None when anything else was changed since it was
 * sent.
 */
export const refill = (current: string, sent: string, next: string) => {
  const plain = (line: string) =>
    line.replace(/\r$/, "").replace(/\[[xX]\]/, "[ ]");

  const now = current.split("\n");
  const was = sent.split("\n");
  const will = next.split("\n");

  if (now.length !== was.length) return undefined;

  // Written already, by a run that was cut off or by the other side's
  if (now.every((line, index) => plain(line) === plain(will[index] ?? "")))
    return current;

  if (now.some((line, index) => plain(line) !== plain(was[index] ?? "")))
    return undefined;

  return now
    .map((line, index) => {
      const to = will[index] ?? "";

      if (was[index] === to) return line;

      return /\[[xX]\]/.test(line) ? to.replace("[ ]", "[x]") : to;
    })
    .join("\n");
};
