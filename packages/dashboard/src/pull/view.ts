/**
 * What the card for a pull request says, worked out from the card the server
 * keeps: its text cut into the pieces drawn one by one (so a box can be ticked
 * and a piece commented on), what a drawn page hides, and what became of an
 * approval. Pure, so it's tested without a page.
 */
import { misleadingLinks, sentBack } from "@upkeep/api/held/pull";
import type {
  Held,
  PullAttachment,
  PullBlank,
  PullBox,
  PullCall,
  PullCard,
} from "@upkeep/api/held/Schema";
import type { DateTime } from "effect";

/**
 * A piece of the text from line `line`: one of the user's boxes, or a
 * paragraph, heading or list item. `indent` is how deep in a list it sits.
 */
export type Block =
  | { readonly kind: "box"; readonly line: number; readonly label: string }
  | {
      readonly kind: "text";
      readonly line: number;
      readonly text: string;
      readonly indent: number;
    };

const definition = /^ {0,3}\[[^\]]+\]:\s*\S+/;
const item = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+/;
const heading = /^ {0,3}#{1,6}\s/;

/** The text's `[name]: url` lines, which each piece needs to draw its links. */
export const referencesOf = (body: string) =>
  body
    .split("\n")
    .filter((line) => definition.test(line))
    .join("\n");

/**
 * The text as GitHub draws it, in pieces to press: HTML comments outside code
 * are left out, and each of the user's boxes is a piece of its own.
 */
export const blocksOf = (
  body: string,
  boxes: ReadonlyArray<PullBox>,
): ReadonlyArray<Block> => {
  const blocks: Array<Block> = [];
  let lines: Array<string> = [];
  let start = 1;
  let indent = 0;
  let listed = false;
  let fence: string | undefined;
  let comment = false;

  const end = () => {
    if (lines.some((line) => line.trim() !== ""))
      blocks.push({
        kind: "text",
        line: start,
        text: lines.join("\n"),
        indent,
      });

    lines = [];
  };

  const add = (line: number, text: string) => {
    if (lines.length === 0) start = line;

    lines.push(text);
  };

  for (const [index, raw] of body.split("\n").entries()) {
    const number = index + 1;
    let text = raw.replace(/\r$/, "");

    if (fence !== undefined) {
      if (text.trim().startsWith(fence)) fence = undefined;

      add(number, text);
      continue;
    }

    const commented = comment || text.includes("<!--");

    if (comment) {
      const close = text.indexOf("-->");

      if (close < 0) continue;

      comment = false;
      text = text.slice(close + 3);
    }

    text = text.replace(/<!--[\s\S]*?-->/g, "");

    const open = text.indexOf("<!--");

    if (open >= 0) {
      comment = true;
      text = text.slice(0, open);
    }

    // A line that held only a comment doesn't part what's around it
    if (commented && text.trim() === "") continue;

    if (definition.test(text)) continue;

    const box = boxes.find((each) => each.line === number);

    if (box !== undefined) {
      end();
      blocks.push({ kind: "box", line: number, label: box.label });
      listed = true;
      continue;
    }

    if (text.trim() === "") {
      end();
      continue;
    }

    const depth = /^\s*/.exec(text)?.[0].length ?? 0;
    const starts = item.test(text) || heading.test(text);

    if (starts) end();

    // Cut from its list, an indented item or paragraph would draw as code
    if (lines.length === 0) {
      listed = item.test(text) || (listed && depth > 0);
      indent = listed ? Math.floor(depth / 2) : 0;
    }

    if (listed) text = text.slice(Math.min(depth, indent * 2));

    fence = /^\s*(```+|~~~+)/.exec(text)?.[1];
    add(number, text);

    if (heading.test(text)) end();
  }

  end();

  return blocks;
};

/** Markdown as words alone, for a control's label. */
export const plainOf = (markdown: string) =>
  markdown
    .replace(/\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/\*\*|`/g, "");

/** `owner/repo#123` for a blank whose number is known. */
export const filled = (blank: PullBlank) =>
  blank.number === undefined ? undefined : `${blank.repo}#${blank.number}`;

const linked = (repo: string, number: string | number, label: string) =>
  `[${label}](https://github.com/${repo}/pull/${number})`;

/**
 * Markdown as GitHub would show it here: its blanks drawn by name, and `#123`
 * and `owner/repo#123` as links. Code is left as it is.
 */
export const githubText = (
  markdown: string,
  repo: string,
  blanks: ReadonlyArray<PullBlank> = [],
) =>
  markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`|\]\([^)]*\))/)
    .map((part, index) => {
      if (index % 2 === 1) return part;

      return part
        .replace(
          /(?<![\w/[])((?:[\w.-]+\/[\w.-]+)?)#(\d+)\b/g,
          (match, other: string, number: string) =>
            linked(other === "" ? repo : other, number, match),
        )
        .replace(/\{\{upkeep:([a-z0-9-]+)\}\}/g, (match, name: string) => {
          const blank = blanks.find((each) => each.name === name);

          if (blank === undefined) return `\`blank: ${name}\``;

          return blank.number === undefined
            ? `\`blank: ${name}, filled in once it's opened\``
            : linked(blank.repo, blank.number, `${blank.repo}#${blank.number}`);
        });
    })
    .join("");

/** A line of the exact source, cut where something in it has to be shown as what it is. */
export type Piece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "unseen"; readonly code: string }
  | { readonly kind: "blank"; readonly name: string };

const unseen =
  /(\{\{upkeep:[a-z0-9-]+\}\}|(?![\t\r])[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cf}])/u;

export const piecesOf = (line: string): ReadonlyArray<Piece> =>
  line
    .replace(/\r$/, "")
    .split(unseen)
    .flatMap((part, index): ReadonlyArray<Piece> => {
      if (index % 2 === 0)
        return part === "" ? [] : [{ kind: "text", text: part }];

      return part.startsWith("{{")
        ? [{ kind: "blank", name: part.slice(9, -2) }]
        : [
            {
              kind: "unseen",
              code: `U+${(part.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`,
            },
          ];
    });

const counted = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the drawn text doesn't show, or shows without saying it does something. */
export const hiddenLine = ({ hidden, body }: PullCard) => {
  const comments =
    hidden.comments.length === 0
      ? "No hidden comments."
      : `GitHub hides ${counted(hidden.comments.length, "comment")} here${hidden.template ? ", all from the repository's template" : ""}.`;

  const invisible =
    hidden.invisible.length === 0
      ? "No invisible characters"
      : `${counted(hidden.invisible.length, "invisible or direction-changing character")} (${[...new Set(hidden.invisible.map((each) => each.char))].join(", ")}), marked in Source`;

  const mentions =
    hidden.mentions.length === 0
      ? "no mentions of people or teams"
      : `it mentions ${[...new Set(hidden.mentions.map((each) => `@${each.name}`))].join(", ")}`;

  const links = misleadingLinks(body).map(
    (link) => ` A link reads “${link.words}” but goes to ${link.to}.`,
  );

  return `${comments} ${invisible}, ${mentions}.${links.join("")}`;
};

/** Whether that line is only the usual: nothing hidden but the template's own comments. */
export const hiddenPlain = ({ hidden, body }: PullCard) =>
  (hidden.comments.length === 0 || hidden.template) &&
  hidden.invisible.length === 0 &&
  hidden.mentions.length === 0 &&
  misleadingLinks(body).length === 0;

/** Each thing Approve does, with when it was done. */
export const stepsOf = (card: PullCard) => {
  const edit = card.number !== undefined;

  return [
    ...(edit || card.from === card.commit
      ? []
      : [{ id: "pushed", label: "Pushed the commit", at: card.steps?.pushed }]),
    {
      id: "opened",
      label: edit ? "Changed the pull request" : "Opened the pull request",
      at: card.steps?.opened,
    },
    ...(card.shepherd
      ? [
          {
            id: "shepherd",
            label: "Handed to Shepherd",
            at: card.steps?.shepherd,
          },
        ]
      : []),
    { id: "told", label: "Told the agent", at: card.steps?.told },
  ];
};

/**
 * The drawn text with no picture of a local file the call attaches: the card
 * draws no previews, and the path is nothing here to load. Source keeps it.
 */
export const unpictured = (
  text: string,
  attachments: ReadonlyArray<PullAttachment>,
) => {
  // A leading `./` names the same file, as the upload matches it
  const bare = (path: string) => path.replace(/^\.\//, "");

  return text.replace(
    /!\[[^\]]*\]\(\s*<?([^)\s>]+)[^)]*\)/g,
    (picture: string, target: string) =>
      attachments.some(({ path }) => bare(path) === bare(target))
        ? `\`file to attach: ${target.split("/").at(-1)}\``
        : picture,
  );
};

/** The labels and people an agent's own call also sends, adds or removes: each list that has any, named. */
export const alsoOf = (call: PullCall) =>
  (
    [
      ["Labels", call.labels],
      ["Assignees", call.assignees],
      ["Reviewers", call.reviewers],
      ["Adds labels", call.addLabels],
      ["Removes labels", call.removeLabels],
      ["Adds assignees", call.addAssignees],
      ["Removes assignees", call.removeAssignees],
      ["Adds reviewers", call.addReviewers],
      ["Removes reviewers", call.removeReviewers],
    ] as const
  ).flatMap(([name, values]) =>
    values === undefined || values.length === 0 ? [] : [{ name, values }],
  );

/**
 * The two answers to an agent's own call: what the one that isn't Allow says,
 * and which can be pressed. Both take a sign-in of the user's, and comments go
 * only with sending it back.
 */
export const callAnswers = (comments: number, approves: boolean) => ({
  back: comments === 0 ? "Deny" : `Send feedback (${comments})`,
  backOff: !approves,
  allowOff: !approves || comments > 0,
});

/** How an agent's own call ended, as far as its card knows: never whether anything was then sent. */
export const endedLine = (
  { answer, settledAt }: Pick<Held, "answer" | "settledAt">,
  when: (time: DateTime.Utc) => string,
) => {
  const at = (time: DateTime.Utc | undefined) =>
    time === undefined ? "" : ` at ${when(time)}`;

  if (answer?.choice !== "allow-once" && answer?.choice !== "deny")
    return `The agent stopped asking, so this closed${at(settledAt)}.`;

  const said =
    answer.choice === "allow-once"
      ? "You allowed it"
      : sentBack(answer) === undefined
        ? "You denied it"
        : "You sent it back with your feedback";

  return `${said}${at(answer.at)}${answer.device === undefined ? "" : `, from ${answer.device}`}.`;
};
