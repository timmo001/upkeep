/**
 * The attention context job: ask an agent once about each Attention item that
 * changed since its last note, rather than on every collection. It reads each
 * item's thread, with who a review waits on, the reviews given, the failing
 * checks and the last push, then asks for a short note naming what it waits
 * on, with an optional recheck date, and what to do about your comments, and
 * sends the answers to the server. It runs on the attention agent, or the
 * first of the heal agents.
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

/** The most items one run asks about, most urgent first. */
const maxItems = 20;

/** How much of a description or comment the agent reads. */
const maxText = 1200;

/** The sections worth a note; the backlog and Watching aren't. */
const urgent: ReadonlyArray<Domain.AttentionSection> = [
  "needs-you",
  "blocked",
  "stale",
  "waiting",
];

class NoAgent extends Schema.TaggedError<NoAgent>()("NoAgent", {}) {
  override get message() {
    return "No agent for the context: set attention.agent, or add one to heal.agents, in the worker's settings";
  }
}

class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", {
  reply: Schema.String,
}) {
  override get message() {
    return `The agent's reply wasn't the JSON asked for: ${this.reply.slice(0, 300)}`;
  }
}

const Login = Schema.NullOr(Schema.Struct({ login: Schema.String }));

const Comment = Schema.Struct({
  author: Login,
  body: Schema.String,
  createdAt: Schema.String,
});

const Nodes = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ nodes: Schema.Array(Schema.NullOr(node)) });

const Thread = Schema.Struct({
  resource: Schema.NullOr(
    Schema.Struct({
      body: Schema.optionalKey(Schema.String),
      comments: Schema.optionalKey(Nodes(Comment)),
      reviewRequests: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            requestedReviewer: Schema.NullOr(
              Schema.Struct({
                login: Schema.optionalKey(Schema.String),
                combinedSlug: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
      ),
      latestReviews: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            author: Login,
            state: Schema.String,
            submittedAt: Schema.NullOr(Schema.String),
          }),
        ),
      ),
      commits: Schema.optionalKey(
        Nodes(
          Schema.Struct({
            commit: Schema.Struct({
              committedDate: Schema.String,
              statusCheckRollup: Schema.NullOr(
                Schema.Struct({
                  contexts: Nodes(
                    Schema.Struct({
                      name: Schema.optionalKey(Schema.String),
                      conclusion: Schema.optionalKey(
                        Schema.NullOr(Schema.String),
                      ),
                      context: Schema.optionalKey(Schema.String),
                      state: Schema.optionalKey(Schema.String),
                    }),
                  ),
                }),
              ),
            }),
          }),
        ),
      ),
    }),
  ),
});

const threadDocument = `
query ($url: URI!) {
  resource(url: $url) {
    ... on Issue { body comments(last: 5) { nodes { author { login } body createdAt } } }
    ... on PullRequest {
      body
      comments(last: 5) { nodes { author { login } body createdAt } }
      reviewRequests(first: 10) {
        nodes { requestedReviewer { ... on User { login } ... on Team { combinedSlug } } }
      }
      latestReviews(first: 10) { nodes { author { login } state submittedAt } }
      commits(last: 1) {
        nodes {
          commit {
            committedDate
            statusCheckRollup {
              contexts(first: 50) {
                nodes {
                  ... on CheckRun { name conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

/** How a check that failed ends, as a check run or a commit status. */
const failed = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
]);

/** A review's state as the note would say it. */
const reviewWords = new Map([
  ["APPROVED", "approved"],
  ["CHANGES_REQUESTED", "asked for changes"],
  ["COMMENTED", "commented"],
]);

const clip = (text: string) =>
  text.length > maxText ? `${text.slice(0, maxText)}…` : text;

/** A GitHub timestamp's day, or nothing when it's missing. */
const dayOf = (at: string | null) => (at === null ? "" : at.slice(0, 10));

/**
 * What a note can name about an item: who a review is asked of, the reviews
 * given and when, the failing checks, the last push, its description and its
 * last few comments with their dates. Nothing on failure.
 */
const threadOf = (url: string) =>
  Graphql.query(threadDocument, { url }, Thread).pipe(
    Effect.map(({ resource }) => {
      const asked = (resource?.reviewRequests?.nodes ?? []).flatMap((node) => {
        const reviewer = node?.requestedReviewer;

        return reviewer?.login ?? reviewer?.combinedSlug ?? [];
      });

      // Copilot's review is a bot's overview, not someone the item waits on
      const reviews = (resource?.latestReviews?.nodes ?? []).flatMap(
        (review) => {
          const words =
            review === null ? undefined : reviewWords.get(review.state);

          return review === null ||
            words === undefined ||
            (review.author?.login ?? "").startsWith("copilot")
            ? []
            : [
                `${review.author?.login ?? "someone"} ${words} on ${dayOf(review.submittedAt)}`,
              ];
        },
      );

      const [head] = resource?.commits?.nodes ?? [];

      const failing = (
        head?.commit.statusCheckRollup?.contexts.nodes ?? []
      ).flatMap((check) => {
        const end = check?.conclusion ?? check?.state;

        return end !== undefined && end !== null && failed.has(end)
          ? (check?.name ?? check?.context ?? [])
          : [];
      });

      return [
        ...(asked.length === 0
          ? []
          : [`  Review asked of: ${asked.join(", ")}`]),
        ...(reviews.length === 0 ? [] : [`  Reviews: ${reviews.join("; ")}`]),
        ...(failing.length === 0
          ? []
          : [`  Failing checks: ${[...new Set(failing)].join(", ")}`]),
        ...(head === undefined || head === null
          ? []
          : [`  Last push: ${dayOf(head.commit.committedDate)}`]),
        ...(resource?.body === undefined || resource.body.trim() === ""
          ? []
          : [`  Description: ${clip(resource.body.trim())}`]),
        ...(resource?.comments?.nodes ?? []).flatMap((comment) =>
          comment === null
            ? []
            : [
                `  Comment by ${comment.author?.login ?? "someone"} on ${dayOf(comment.createdAt)}: ${clip(comment.body.trim())}`,
              ],
        ),
      ].join("\n");
    }),
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't read ${url}: ${reason(cause)}`).pipe(Effect.as("")),
    ),
  );

/** The agent's answer, each list optional so a quiet reply still decodes. */
const Answer = Schema.Struct({
  notes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        text: Schema.String,
        recheck: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  comments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        outcome: Schema.String,
        rule: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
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
 * When the prompt last changed what a note should say. A note from before
 * it is written again, once, as if its item had changed.
 */
const promptSince = Date.parse("2026-12-06T19:00:00Z");

/** What one run asks about. */
export interface Asked {
  readonly items: ReadonlyArray<Domain.AttentionItem>;
  readonly comments: ReadonlyArray<Domain.AttentionComment>;
}

/**
 * What's worth asking about: items in the urgent sections whose note is
 * missing, older than their last change or from an older prompt, up to
 * `maxItems`, plus anything you commented on.
 */
export const askedOf = (page: Domain.Attention): Asked => {
  const comments = page.comments.filter((comment) => comment.doneAt === null);
  const commented = new Set(comments.flatMap((comment) => comment.url ?? []));

  const rank = (item: Domain.AttentionItem) => urgent.indexOf(item.section);

  const stale = page.items
    .filter(
      (item) =>
        !item.hidden &&
        urgent.includes(item.section) &&
        (item.note === null ||
          item.note.fingerprint !== item.fingerprint ||
          item.note.at < promptSince),
    )
    .toSorted((a, b) => rank(a) - rank(b) || b.activityAt - a.activityAt)
    .slice(0, maxItems);

  const picked = new Set(stale.map((item) => item.url));

  const items = [
    ...stale,
    ...page.items.filter(
      (item) => commented.has(item.url) && !picked.has(item.url),
    ),
  ];

  return { items, comments };
};

const day = (millis: number) => new Date(millis).toISOString().slice(0, 10);

/** The prompt: what to do, the standing rules, then what to look at. */
const promptFor = (
  page: Domain.Attention,
  asked: Asked,
  threads: ReadonlyMap<string, string>,
  now: number,
) => {
  const describeItem = (item: Domain.AttentionItem) =>
    [
      `- ${item.url} [${item.section}${item.yours ? ", yours" : ""}] ${item.title}`,
      `  Author: ${item.author ?? "unknown"}; signals: ${item.signals.map((signal) => signal.kind).join(", ") || "none"}; labels: ${item.labels.join(", ") || "none"}; last activity ${day(item.activityAt)}`,
      ...(item.note === null
        ? []
        : [`  Your last note (${day(item.note.at)}): ${item.note.text}`]),
      ...asked.comments.flatMap((comment) =>
        comment.url === item.url
          ? [`  Comment ${comment.id} from the developer: ${comment.text}`]
          : [],
      ),
      threads.get(item.url) ?? "",
    ]
      .filter((line) => line !== "")
      .join("\n");

  // Comments on an item no longer on the page, or on a group from before
  // groups went, still need an answer, or they'd be asked about on every run
  const shownItems = new Set(asked.items.map((item) => item.url));

  const others = asked.comments.filter(
    (comment) => comment.url === null || !shownItems.has(comment.url),
  );

  return [
    "You keep a developer's Attention page in Upkeep: their GitHub pull requests and issues, sorted by what needs them. Read what's below and reply with one JSON object only, no other text, in this shape:",
    '{"notes": [{"url": "...", "text": "...", "recheck": "YYYY-MM-DD" or null}], "comments": [{"id": "...", "outcome": "...", "rule": null or "..."}]}',
    "",
    "- notes: one per item below, at most 12 words, on what it waits on and who or what that is: name the person, the check or the date from the facts below. When nothing waits on anyone else, say what the next step is and whose it is.",
    '  Good: "bramkragten asked for changes on 1 Dec; nothing pushed since", "`lint` fails on the last push", "Your reply to piitaya\'s question from 3 Dec", "Waiting on the December release".',
    '  Bad: "Awaiting review", "This PR needs attention", "Changes have been requested", "The author is working on it". These say nothing the section doesn\'t.',
    "  Don't repeat the title, the section or the labels, and don't say what the row already shows: that checks pass or how many comments there are.",
    `  Give a recheck date only when it waits on something with a date; until then it stays out of Going stale. Today is ${day(now)}.`,
    "- comments: one per developer comment, saying in a sentence what this reply does about it, and nothing it doesn't do. When a comment is a standing instruction rather than about one item, also give it as a short rule, and act on it in this reply too.",
    "Write plain UK English, no em dashes, and don't invent anything that isn't below.",
    ...(page.rules.length === 0
      ? []
      : ["", "Standing rules:", ...page.rules.map((rule) => `- ${rule.text}`)]),
    "",
    "Items:",
    ...asked.items.map(describeItem),
    ...(others.length === 0
      ? []
      : [
          "",
          "Comments about items no longer on the page:",
          ...others.map(
            (comment) =>
              `- Comment ${comment.id} on ${comment.url ?? "a removed group"}: ${comment.text}`,
          ),
        ]),
  ].join("\n");
};

/**
 * The answers worth sending: notes only on items asked about, and answers
 * only to comments waiting. Groups are no longer asked about, so there are
 * no follow-ups or links.
 */
export const contextOf = (
  asked: Asked,
  answer: typeof Answer.Type,
): Api.AttentionContext => {
  const items = new Map(asked.items.map((item) => [item.url, item]));
  const comments = new Set(asked.comments.map((comment) => comment.id));

  return {
    notes: (answer.notes ?? []).flatMap((note) => {
      const item = items.get(note.url);
      const recheck = Date.parse(note.recheck ?? "");

      return item === undefined || note.text.trim() === ""
        ? []
        : [
            {
              url: note.url,
              text: note.text.trim(),
              recheckAt: Number.isNaN(recheck) ? null : recheck,
              fingerprint: item.fingerprint,
            },
          ];
    }),
    followUps: [],
    comments: (answer.comments ?? []).flatMap((comment) =>
      comments.has(comment.id)
        ? [
            {
              id: comment.id,
              outcome: comment.outcome,
              rule: comment.rule ?? null,
            },
          ]
        : [],
    ),
    links: [],
  };
};

export const attentionContext = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const agent = settings.attention?.agent ?? settings.heal?.agents?.[0];

  if (agent === undefined) return yield* new NoAgent();

  const page = yield* reporter.attentionPage();
  const asked = askedOf(page);

  if (asked.items.length === 0 && asked.comments.length === 0) {
    return yield* summary("Nothing new to read");
  }

  const threads = new Map(
    yield* Effect.forEach(
      asked.items,
      (item) =>
        threadOf(item.url).pipe(
          Effect.map((text) => [item.url, text] as const),
        ),
      { concurrency: 4 },
    ),
  );

  const model =
    agent.variant === undefined
      ? agent.model
      : `${agent.model}#${agent.variant}`;

  yield* RunLog.info(
    `Asking ${model} about ${asked.items.length} items and ${asked.comments.length} comments`,
  );

  const output = yield* run(
    settings.heal?.opencode ?? "opencode2",
    [
      "run",
      "--model",
      model,
      "--title",
      "Upkeep attention context",
      promptFor(page, asked, threads, Date.now()),
    ],
    { cwd: tmpdir(), trusted: tmpdir() },
  );

  const answer = answerOf(output);

  if (Option.isNone(answer)) return yield* new NoAnswer({ reply: output });

  const context = contextOf(asked, answer.value);

  yield* reporter.attentionContext(context);

  yield* summary(
    `${context.notes.length} notes, ${context.comments.length} comments answered`,
  );
});
