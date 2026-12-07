/**
 * The attention review job: write up each pull request in the Attention
 * page's review queue that has a new commit since its last write-up, so a
 * reviewer knows what they'd be signing off before opening it. It reads each
 * one's description, changed files, linked issues and Copilot's overview,
 * asks the attention agent once for all of them, and sends a short note, a
 * longer read and whether a maintainer's call comes first. Kept apart from
 * the context job, which reads twenty items a little each; a review needs
 * the whole of a few.
 */
import { Graphql } from "@timmo001/effect-gh";
import type { Api, Domain } from "@upkeep/api";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { Effect, Option, Schema } from "effect";
import { reason } from "../Failure";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { run } from "./bump";

/** The most pull requests one run writes up, highest priority first. */
const maxReviews = 8;

/** How much of a description, issue or overview the agent reads. */
const maxText = 4000;

/** How many changed files the agent sees by name. */
const maxFiles = 60;

/** The review queue's sections that get a write-up. */
const queued: ReadonlySet<Domain.AttentionSection> = new Set([
  "review",
  "decide",
]);

class NoAgent extends Schema.TaggedError<NoAgent>()("NoAgent", {}) {
  override get message() {
    return "No agent for review write-ups: set attention.agent, or add one to heal.agents, in the worker's settings";
  }
}

class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", {
  reply: Schema.String,
}) {
  override get message() {
    return `The agent's reply wasn't the JSON asked for: ${this.reply.slice(0, 300)}`;
  }
}

const Heads = Schema.Record(
  Schema.String,
  Schema.NullOr(
    Schema.Struct({ headRefOid: Schema.optionalKey(Schema.String) }),
  ),
);

/** Each pull request's head commit now, by page, in one aliased query. */
const headsOf = Effect.fnUntraced(function* (urls: ReadonlyArray<string>) {
  if (urls.length === 0) return new Map<string, string>();

  const fields = urls.map(
    (url, index) =>
      `p${index}: resource(url: ${JSON.stringify(url)}) { ... on PullRequest { headRefOid } }`,
  );

  const result = yield* Graphql.query(
    `query { ${fields.join("\n")} }`,
    {},
    Heads,
  );

  return new Map(
    urls.flatMap((url, index) => {
      const head = result[`p${index}`]?.headRefOid;

      return head === undefined ? [] : [[url, head] as const];
    }),
  );
});

const Labels = Schema.Struct({
  nodes: Schema.Array(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
});

const Details = Schema.Struct({
  resource: Schema.NullOr(
    Schema.Struct({
      headRefOid: Schema.String,
      body: Schema.String,
      additions: Schema.Int,
      deletions: Schema.Int,
      changedFiles: Schema.Int,
      authorAssociation: Schema.String,
      labels: Labels,
      files: Schema.NullOr(
        Schema.Struct({
          nodes: Schema.Array(
            Schema.NullOr(
              Schema.Struct({
                path: Schema.String,
                additions: Schema.Int,
                deletions: Schema.Int,
              }),
            ),
          ),
        }),
      ),
      closingIssuesReferences: Schema.NullOr(
        Schema.Struct({
          nodes: Schema.Array(
            Schema.NullOr(
              Schema.Struct({
                url: Schema.String,
                title: Schema.String,
                body: Schema.String,
                labels: Labels,
              }),
            ),
          ),
        }),
      ),
      copilotReview: Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(Schema.Struct({ body: Schema.String })),
        ),
      }),
    }),
  ),
});

const detailsDocument = `
query ($url: URI!) {
  resource(url: $url) {
    ... on PullRequest {
      headRefOid body additions deletions changedFiles authorAssociation
      labels(first: 20) { nodes { name } }
      files(first: ${maxFiles}) { nodes { path additions deletions } }
      closingIssuesReferences(first: 5) {
        nodes { url title body labels(first: 10) { nodes { name } } }
      }
      copilotReview: reviews(author: "copilot-pull-request-reviewer[bot]", last: 1) {
        nodes { body }
      }
    }
  }
}
`;

const clip = (text: string) =>
  text.length > maxText ? `${text.slice(0, maxText)}…` : text;

/** Copilot's overview as words, without its pictures and markup. */
const plain = (markdown: string) =>
  markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<picture>[\s\S]*?<\/picture>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const names = (labels: typeof Labels.Type) =>
  labels.nodes.flatMap((label) => (label === null ? [] : [label.name]));

/** One pull request as the agent reads it, and the head it read. */
interface Read {
  readonly item: Domain.AttentionItem;
  readonly head: string;
  readonly text: string;
}

/** A pull request's description, files, linked issues and Copilot's overview. */
const readOf = (item: Domain.AttentionItem) =>
  Graphql.query(detailsDocument, { url: item.url }, Details).pipe(
    Effect.map(({ resource }): Read | null => {
      if (resource === null) return null;

      const files = (resource.files?.nodes ?? []).flatMap((file) =>
        file === null
          ? []
          : [`    ${file.path} (+${file.additions}/-${file.deletions})`],
      );

      const issues = (resource.closingIssuesReferences?.nodes ?? []).flatMap(
        (issue) =>
          issue === null
            ? []
            : [
                `  Closes ${issue.url}: ${issue.title} (labels: ${names(issue.labels).join(", ") || "none"})`,
                ...(issue.body.trim() === ""
                  ? []
                  : [
                      `    ${clip(issue.body.trim()).replaceAll("\n", "\n    ")}`,
                    ]),
              ],
      );

      const overview = resource.copilotReview.nodes.at(-1)?.body;

      return {
        item,
        head: resource.headRefOid,
        text: [
          `- ${item.url} ${item.title}`,
          `  Author: ${item.author ?? "unknown"} (${resource.authorAssociation.toLowerCase()}); labels: ${names(resource.labels).join(", ") || "none"}`,
          `  Size: +${resource.additions}/-${resource.deletions} in ${resource.changedFiles} files`,
          "  Files:",
          ...files,
          ...(resource.changedFiles > files.length
            ? [`    and ${resource.changedFiles - files.length} more`]
            : []),
          ...issues,
          `  Description: ${resource.body.trim() === "" ? "none" : clip(resource.body.trim())}`,
          ...(overview === undefined
            ? []
            : [`  Copilot's review overview: ${clip(plain(overview))}`]),
        ].join("\n"),
      };
    }),
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't read ${item.url}: ${reason(cause)}`).pipe(
        Effect.as(null),
      ),
    ),
  );

/** The agent's answer: one write-up per pull request. */
const Answer = Schema.Struct({
  reviews: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      text: Schema.String,
      detail: Schema.optionalKey(Schema.NullOr(Schema.String)),
      decision: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer));

/** The JSON object in the agent's reply, without OpenCode's header lines. */
const answerOf = (output: string) => {
  const text = stripVTControlCharacters(output)
    .split("\n")
    .filter((line) => !line.startsWith("> "))
    .join("\n");

  return decodeAnswer(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
};

/**
 * When the prompt last changed what a write-up should say. One from before
 * it is written again, once, as if a new commit had come.
 */
const promptSince = Date.parse("2026-12-06T19:00:00Z");

/**
 * The pull requests worth a write-up: in the review queue, not hidden, and
 * with no write-up yet, one of an older commit or one from an older prompt,
 * highest priority first.
 */
export const pickedOf = (
  page: Domain.Attention,
  heads: ReadonlyMap<string, string>,
) =>
  page.items
    .filter(
      (item) =>
        item.kind === "pull" &&
        !item.hidden &&
        queued.has(item.section) &&
        heads.has(item.url) &&
        (item.note?.head !== heads.get(item.url) ||
          (item.note?.at ?? 0) < promptSince),
    )
    .toSorted(
      (a, b) =>
        (a.priority ?? Number.MAX_SAFE_INTEGER) -
          (b.priority ?? Number.MAX_SAFE_INTEGER) ||
        b.activityAt - a.activityAt,
    )
    .slice(0, maxReviews);

/** The prompt: what to write, the standing rules, then the pull requests. */
const promptFor = (page: Domain.Attention, reads: ReadonlyArray<Read>) =>
  [
    "You help a maintainer get through a review queue of other people's pull requests. Each one below already passes its checks and has no open review threads. Read each and reply with one JSON object only, no other text, in this shape:",
    '{"reviews": [{"url": "...", "text": "...", "detail": "...", "decision": false}]}',
    "",
    "- text: one sentence of at most 20 words on what the maintainer would be signing off, naming the thing it changes, such as the card, the setting or the integration. Don't open with \"This PR\" and don't repeat the title.",
    '  Good: "Adds a colour picker to the tile card\'s icon settings, with no change to existing cards". Bad: "This PR makes some improvements to the frontend".',
    "- detail: markdown for the maintainer to expand, as a short list that leads with the question for the maintainer when there is one, then: what the change does, anything its description leaves out or gets wrong against the files, and what the size, files touched and tests (added or not) suggest. Name files and behaviours rather than saying the change is good or looks fine.",
    "- decision: true only when a maintainer's call is needed before the code is worth reviewing, such as a new feature or behaviour with no agreed issue or spec, a design or user experience change, a new dependency, or a change of direction. A bug fix, a fix to agreed work, or a small polish is false.",
    "Write plain UK English, no em dashes, and don't invent anything that isn't below.",
    'Where a pull request follows an outside source, such as a spec, a design system or a tool\'s docs, Upkeep\'s wiki may say what\'s known or was decided about it: its `wiki_search` operation finds pages by words, through the `upkeep` Code Mode namespace or `upkeep agent call wiki_search` with `{"query": "..."}` on stdin. Use it to check a claim, not to write about it.',
    ...(page.rules.length === 0
      ? []
      : ["", "Standing rules:", ...page.rules.map((rule) => `- ${rule.text}`)]),
    "",
    "Pull requests:",
    ...reads.map((read) => read.text),
  ].join("\n");

/** The write-ups worth sending: only for pull requests asked about. */
export const notesOf = (
  reads: ReadonlyArray<Read>,
  answer: typeof Answer.Type,
): Api.AttentionContext["notes"] => {
  const byUrl = new Map(reads.map((read) => [read.item.url, read]));

  return answer.reviews.flatMap((review) => {
    const read = byUrl.get(review.url);

    return read === undefined || review.text.trim() === ""
      ? []
      : [
          {
            url: review.url,
            text: review.text.trim(),
            recheckAt: null,
            fingerprint: read.item.fingerprint,
            detail: review.detail?.trim() || null,
            decision: review.decision === true,
            head: read.head,
          },
        ];
  });
};

export const attentionReview = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const agent = settings.attention?.agent ?? settings.heal?.agents?.[0];

  if (agent === undefined) return yield* new NoAgent();

  const page = yield* reporter.attentionPage();

  const queue = page.items.filter(
    (item) => item.kind === "pull" && !item.hidden && queued.has(item.section),
  );

  if (queue.length === 0) return yield* summary("Nothing in the review queue");

  const heads = yield* headsOf(queue.map((item) => item.url));
  const picked = pickedOf(page, heads);

  if (picked.length === 0) {
    return yield* summary(
      `All ${queue.length} in the review queue have a write-up of their latest commit`,
    );
  }

  const reads = (yield* Effect.forEach(picked, readOf, {
    concurrency: 4,
  })).flatMap((read) => (read === null ? [] : [read]));

  if (reads.length === 0)
    return yield* summary("Couldn't read any to write up");

  const model =
    agent.variant === undefined
      ? agent.model
      : `${agent.model}#${agent.variant}`;

  yield* RunLog.info(
    `Asking ${model} to write up ${reads.length} pull requests`,
  );

  const output = yield* run(
    settings.heal?.opencode ?? "opencode2",
    [
      "run",
      "--model",
      model,
      "--title",
      "Upkeep attention review",
      promptFor(page, reads),
    ],
    { cwd: tmpdir(), trusted: tmpdir() },
  );

  const answer = answerOf(output);

  if (Option.isNone(answer)) return yield* new NoAnswer({ reply: output });

  const notes = notesOf(reads, answer.value);

  yield* reporter.attentionContext({ notes, comments: [] });

  const decisions = notes.filter((note) => note.decision === true).length;

  yield* summary(
    `${notes.length} write-ups, ${decisions} needing a decision; ${queue.length - picked.length} already current`,
  );
});
