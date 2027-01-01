/**
 * What a pull request's title and text mean for its card: the boxes that are
 * the user's, what ticking them sends, what a drawn page hides, and the line
 * that names everything Approve does. Pure, so the server, the worker and the
 * dashboard read them the same way.
 */
import { Hash, Result, Struct } from "effect";
import type {
  Answer,
  PermissionCall,
  PullBox,
  PullCall,
  PullCard,
  PullHidden,
  PullText,
  ReviewExplanation,
} from "./Schema.ts";

const boxLine = /^\s*(?:>\s*)*(?:[-*+]|\d{1,9}[.)])\s+\[([ xX])\]\s(.*)$/;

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

// A bare word is only taken for a host when it ends like one, so `manifest.json`
// and `Node.js` stay words
const address =
  /^(?:(https?:\/\/)\S+|((?:[\p{L}\p{N}-]+\.)+(?:com|org|net|io|dev|app|ai|co|uk|de|fr|nl|eu|us|info|biz|me|xyz|ru|cn|jp|in|ca|au|ch|se|no|es|it|pl|br|tv|cc|gg|ly|to|site|online|tech|cloud|page|link|top|shop|gov|edu|example|test|local))(?::\d+)?([/?#]\S*)?)$/iu;

/** The named entities that draw ASCII punctuation, a space or nothing. */
const entities = new Map(
  Object.entries({
    Tab: "\t",
    NewLine: "\n",
    excl: "!",
    quot: '"',
    QUOT: '"',
    num: "#",
    dollar: "$",
    percnt: "%",
    amp: "&",
    AMP: "&",
    apos: "'",
    lpar: "(",
    rpar: ")",
    ast: "*",
    midast: "*",
    plus: "+",
    comma: ",",
    period: ".",
    sol: "/",
    colon: ":",
    semi: ";",
    lt: "<",
    LT: "<",
    equals: "=",
    gt: ">",
    GT: ">",
    quest: "?",
    commat: "@",
    lsqb: "[",
    lbrack: "[",
    bsol: "\\",
    rsqb: "]",
    rbrack: "]",
    Hat: "^",
    lowbar: "_",
    grave: "`",
    lcub: "{",
    lbrace: "{",
    verbar: "|",
    vert: "|",
    rcub: "}",
    rbrace: "}",
    nbsp: "\u00a0",
    shy: "\u00ad",
    zwj: "\u200d",
    zwnj: "\u200c",
  }),
);

const decoded = (text: string) =>
  text.replace(
    /&(?:#0*(\d{1,8});?|#x0*([\da-f]{1,8});?|([a-z]{2,8});)/gi,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return entities.get(name) ?? whole;

      const code =
        decimal === undefined
          ? Number.parseInt(hex ?? "", 16)
          : Number(decimal);

      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );

interface Span {
  readonly from: number;
  readonly to: number;
}

/** The rest of an HTML tag: where it ends, or -1, and its first `href`'s value. */
interface Rest {
  readonly end: number;
  readonly href?: Span;
}

/**
 * Reads HTML tags, quoted values whole. What's read from a place is kept, so
 * tags that run into each other are read once however many there are.
 */
const tagsIn = (body: string) => {
  const known = new Map<number, Rest>();
  const space = /\s*/y;
  const bare = /[^\s>]*/y;
  const named = /href\s*=/iy;
  let run: Span = { from: 0, to: -1 };

  const after = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;

    return pattern.test(body) ? pattern.lastIndex : undefined;
  };

  /** The value after an `=`; none where its quote never closes. */
  const valueAt = (at: number) => {
    const from = after(space, at) ?? at;
    const quote = body[from];

    if (quote === '"' || quote === "'") {
      const to = body.indexOf(quote, from + 1);

      return to < 0 ? undefined : { from: from + 1, to, next: to + 1 };
    }

    if (from < run.from || from > run.to)
      run = { from, to: after(bare, from) ?? from };

    return { from, to: run.to, next: run.to };
  };

  return (from: number): Rest => {
    const passed: Array<{ readonly at: number; readonly href?: Span }> = [];
    let rest: Rest = { end: -1 };
    let at = from;

    while (at < body.length) {
      const seen = known.get(at);

      if (seen !== undefined) {
        rest = seen;
        break;
      }

      if (body[at] === ">") {
        rest = { end: at + 1 };
        break;
      }

      const value = body[at] === "=" ? valueAt(at + 1) : undefined;

      if (body[at] === "=" && value === undefined) break;

      const equals = /[\s/"']/.test(body[at - 1] ?? "")
        ? after(named, at)
        : undefined;

      const href = equals === undefined ? undefined : valueAt(equals);

      passed.push({ at, ...(href !== undefined && { href }) });
      at = value?.next ?? at + 1;
    }

    for (const { at, href } of passed.reverse()) {
      if (href !== undefined) rest = { end: rest.end, href };

      known.set(at, rest);
    }

    return rest;
  };
};

/** Each `<a href>`: the words up to the next link tag, and where it goes. */
const anchorsOf = (body: string) => {
  const tag = tagsIn(body);
  const name = /<\/?([a-z][^\s<>/=]{0,40})(?=[\s/>])/iy;
  const stops = new Map<number, number>();

  /** From `from`, each piece of words up to the next link tag. */
  const words = (from: number, piece: (from: number, to: number) => void) => {
    let at = from;

    for (let next = body.indexOf("<", at); next >= 0;) {
      name.lastIndex = next;
      const found = name.exec(body);

      if (found?.[1]?.toLowerCase() === "a") {
        piece(at, next);

        return next;
      }

      // Another tag's quoted value holds no link tag
      const end = found === null ? -1 : tag(name.lastIndex).end;

      if (end >= 0) {
        piece(at, next);
        at = end;
      }

      next = body.indexOf("<", end >= 0 ? end : next + 1);
    }

    piece(at, body.length);

    return body.length;
  };

  // Links whose words stop at one place share them: the words from the first,
  // and the first and last target, as one `<a` inside another's quotes has its
  const links = new Map<number, { from: number; first: Span; last: Span }>();

  for (const { index } of body.matchAll(/<a(?=[\s/])/gi)) {
    const { end, href } = tag(index + 2);

    if (end < 0 || href === undefined) continue;

    const stop = stops.get(end) ?? words(end, () => {});

    stops.set(end, stop);
    const link = links.get(stop);

    links.set(stop, {
      from: Math.min(link?.from ?? end, end),
      first: link?.first ?? href,
      last: href,
    });
  }

  return Array.from(links.values()).flatMap(({ from, first, last }) => {
    let text = "";

    words(from, (start, end) => {
      text += body.slice(start, end);
    });

    return [
      ...new Set(
        [first, last].map((href) => decoded(body.slice(href.from, href.to))),
      ),
    ].map((to) => ({ text, to }));
  });
};

/** A markdown link's target as it's followed: escapes and entities read. */
const destination = (to: string) =>
  decoded(to.replace(/\\(?=[!-/:-@[-`{-~])/g, ""));

/** Each link's words and where it goes, however it's written: not a picture. */
const linksOf = (body: string) => {
  const words = String.raw`((?:\\.|[^\[\]\\]|\[(?:\\.|[^\[\]\\])*\])*)`;
  const defined = new Map<string, string>();
  const key = (id: string) => id.trim().replace(/\s+/g, " ").toLowerCase();

  for (const [, id = "", to = ""] of body.matchAll(
    /^[ \t>]*\[([^\]\n]+)\]:\s*(<[^>\n]*>|\S+)/gm,
  ))
    if (!defined.has(key(id))) defined.set(key(id), to);

  // A `[` that isn't escaped: one that is opens no link
  const open = String.raw`\[(?<!(?<!\\)(?:\\\\)*\\\[)`;

  // The first `(?!\s)` keeps the runs of space from being tried every way
  const inline = new RegExp(
    String.raw`(?<!!)${open}${words}\]\(\s*(?!\s)(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`,
    "g",
  );

  const named = new RegExp(
    String.raw`(?<![!\]])${open}${words}\](?:\[([^\]]*)\])?(?![(:\[])`,
    "g",
  );

  // One definition may serve thousands of links: its target is read once
  const read = new Map<string, string>();

  const target = (raw: string) => {
    const known = read.get(raw) ?? destination(raw);

    read.set(raw, known);

    return known;
  };

  return [
    ...Array.from(body.matchAll(inline), ([, text = "", to = ""]) => ({
      text,
      to: target(to),
    })),
    ...Array.from(body.matchAll(named), ([, text = "", id]) => ({
      text,
      to: target(
        defined.get(key(id === undefined || id === "" ? text : id)) ?? "",
      ),
    })),
    ...anchorsOf(body),
  ].filter(({ to }) => to !== "");
};

const parsed = (url: string) =>
  URL.parse(url.replace(/^<|>$/g, ""), "https://github.com/");

const hostOf = (url: URL) => url.host.replace(/^www\./, "");

const pathOf = (url: URL) =>
  `${url.pathname.replace(/\/$/, "")}${url.search}${url.hash}`;

/** Where a link goes, read once for all the links that go there. */
const placeOf = (to: string) => {
  const goes = parsed(to);

  return {
    href: goes?.href ?? to,
    host: goes === null ? undefined : hostOf(goes),
    path: goes === null ? undefined : pathOf(goes),
    found: new Set<string>(),
  };
};

/**
 * The links whose words read as an address or a host that isn't where they go,
 * each with where that is. A link with ordinary words says nothing about it.
 */
export const misleadingLinks = (
  body: string,
): ReadonlyArray<{ readonly words: string; readonly to: string }> => {
  const places = new Map<string, ReturnType<typeof placeOf>>();
  const found: Array<{ readonly words: string; readonly to: string }> = [];

  for (const { text, to } of linksOf(body)) {
    const place = places.get(to) ?? placeOf(to);

    places.set(to, place);

    // As it's drawn, with the dots a browser takes for dots
    const read = decoded(text.replace(/<[^<>]*>/g, ""))
      .normalize("NFKC")
      .replaceAll("\u3002", ".")
      .replace(/\\(?=\p{P})|[`*~]/gu, "")
      .replace(unseen, "");

    for (const word of read.split(/\s+/)) {
      // The lookbehind has the end tried once for each run, not at every mark
      const words = word.replace(
        /^[_("'<[{]+|(?<![_)"'>\]}.,;:!?])[_)"'>\]}.,;:!?]+$/g,
        "",
      );

      const match = address.exec(words);

      if (match === null) continue;

      const [, scheme, , path] = match;
      const says = parsed(scheme === undefined ? `https://${words}` : words);

      const same =
        says !== null &&
        says.username === "" &&
        hostOf(says) === place.host &&
        // A host on its own names only the host
        ((scheme === undefined && path === undefined) ||
          pathOf(says) === place.path);

      if (same || place.found.has(words)) continue;

      place.found.add(words);
      found.push({ words, to: place.href });
    }
  }

  return found;
};

/** The pictures and files the text names on this machine, which would need uploading. */
export const localFiles = (body: string): ReadonlyArray<string> =>
  [
    // Each stops at the next one's start, so a run of them stays quick
    ...body.matchAll(/!\[(?:(?!!\[)[^\]])*\]\(\s*<?([^)\s>]+)/g),
    ...body.matchAll(
      /<(?:img|video|source)\b(?:(?!<(?:img|video|source)\b)[^>])*?\bsrc=["']([^"']+)/gi,
    ),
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

/** Lists that change nothing when empty, so the card never shows one. */
const lists = [
  "labels",
  "assignees",
  "reviewers",
  "addLabels",
  "removeLabels",
  "addAssignees",
  "removeAssignees",
  "addReviewers",
  "removeReviewers",
  "attachments",
] as const;

const filled = (sent: PullCall): PullCall =>
  Struct.omit(
    sent,
    lists.filter((key) => sent[key]?.length === 0),
  );

/**
 * The card of an agent's own call, before its diff is read. An edit's head
 * isn't in the call: `headRepo` and `branch` hold until GitHub says.
 */
export const callCard = (call: PermissionCall): PullCard => {
  const fixed = { boxes: [], shepherd: false };

  if (call.tool === "pr_create") {
    const {
      v: _v,
      tool: _tool,
      repo,
      headRepo,
      branch,
      headSha,
      base,
      title,
      body,
      draft,
      ...sent
    } = call;

    return {
      ...fixed,
      repo,
      headRepo,
      branch,
      base,
      title,
      body,
      draft,
      commit: headSha,
      hidden: hiddenIn(title, body),
      call: filled(sent),
    };
  }

  const {
    v: _v,
    tool: _tool,
    repo,
    number,
    before,
    title = before.title,
    body = before.body,
    base = before.base,
    ...sent
  } = call;

  return {
    ...fixed,
    repo,
    number,
    headRepo: repo,
    branch: "",
    base,
    title,
    body,
    before,
    draft: false,
    hidden: hiddenIn(title, body),
    call: filled(sent),
  };
};

const counted = (items: ReadonlyArray<unknown> | undefined, one: string) =>
  items === undefined || items.length === 0
    ? []
    : [`${items.length} ${one}${items.length === 1 ? "" : "s"}`];

const listed = (parts: ReadonlyArray<string>) =>
  parts.length < 2
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** What Allow lets an agent's own call do. */
const callLine = (card: PullCard, sent: PullCall) => {
  if (card.number === undefined) {
    const at =
      card.headRepo === card.repo
        ? card.branch
        : `${card.headRepo}:${card.branch}`;

    const more = listed([
      ...counted(sent.labels, "label"),
      ...counted(sent.assignees, "assignee"),
      ...counted(sent.reviewers, "reviewer"),
      ...counted(sent.attachments, "attachment"),
    ]);

    return `Opens a pull request on ${card.repo} from ${at} at ${card.commit?.slice(0, 8) ?? ""}${card.draft ? ", as a draft" : ""}${more === "" ? "" : `, with ${more}`}`;
  }

  const parts =
    card.before === undefined
      ? []
      : changed(card.before, card).map((part) => named[part]);

  const does = (verb: string, what: ReadonlyArray<string>) =>
    what.length === 0 ? [] : [`${verb} ${listed(what)}`];

  return `Edits ${card.repo}#${card.number}: ${listed([
    ...does("changes the", parts),
    ...does("adds", [
      ...counted(sent.addLabels, "label"),
      ...counted(sent.addAssignees, "assignee"),
      ...counted(sent.addReviewers, "reviewer"),
    ]),
    ...does("removes", [
      ...counted(sent.removeLabels, "label"),
      ...counted(sent.removeAssignees, "assignee"),
      ...counted(sent.removeReviewers, "reviewer"),
    ]),
    ...does("uploads", counted(sent.attachments, "attachment")),
  ])}`;
};

/**
 * The user's words and line comments on a pull request they sent back, as the
 * agent reads them; nothing when they left none.
 */
export const sentBack = (answer: Answer | undefined) => {
  const notes = (answer?.notes ?? []).map(
    (note) =>
      `- ${note.path === undefined ? "The text" : `${note.path} (${note.side ?? "new"})`}, line ${note.line}: ${note.text}`,
  );

  const said = [answer?.text?.trim() ?? "", notes.join("\n")]
    .filter((part) => part !== "")
    .join("\n\n");

  return said === "" ? undefined : said;
};

/** Everything Approve does, in the one line at its button: what isn't named isn't done. */
export const approveLine = (card: PullCard) => {
  if (card.call !== undefined) return callLine(card, card.call);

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
        ...(card.call === undefined ? [] : [card.call]),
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
