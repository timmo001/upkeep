/**
 * A decision model's first read of what came in on a pull request: the row
 * of Shepherd's table each item will likely need. It's one input to the
 * agent, which reads it in its prompt and decides for itself; nothing is
 * decided by the model alone. With no decision model set up, or when it
 * fails, the agent goes without.
 */
import { Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";
import * as Decisions from "../Decisions";
import { pretty } from "../Failure";
import * as RunLog from "../RunLog";
import type * as Settings from "../settings";

/** The most items one fix asks about, so a busy pull request can't run up the model's use. */
const maxItems = 8;

const Item = Schema.Struct({
  kind: Schema.String,
  author: Schema.NullOr(Schema.String),
  title: Schema.String,
});

const instructions =
  "Which kind of fix will `title` most likely need on a pull request, as `kind`, said by `author`, comes in?";

const RowPick = Decision.make({
  input: Item,
  decisions: {
    row: Decision.classify({
      instructions,
      criteria: Object.fromEntries(
        Domain.shepherdRows.map((row) => [row.row, row.row]),
      ),
    }),
  },
});

const Answer = Schema.Struct({ row: Schema.String });

/** The model's row for one item, with how sure it was when it says. */
const pick = Effect.fnUntraced(function* (
  item: typeof Item.Type,
  model: Settings.DecisionModel,
  opencode: string,
) {
  if (model.provider !== "opencode")
    return yield* DecisionModel.DecisionModel.pipe(
      Effect.flatMap((decisions) => decisions.decide(RowPick, { input: item })),
      Effect.map(({ answers: { row } }) => ({
        row: row.label,
        sure: Math.round((row.probabilities[row.label] ?? 0) * 100),
      })),
      Effect.provide(Decisions.layer(model)),
    );

  const { row } = yield* Decisions.decideByAgent({
    answer: Answer,
    prompt: [
      `${instructions} Don't use any tools: reply with only one line of JSON, \`{"row": ...}\`, the row word for word, and nothing else.`,
      "",
      "Rows:",
      ...Domain.shepherdRows.map((each) => `- ${each.row}`),
      "",
      JSON.stringify(item),
    ].join("\n"),
    title: "Upkeep Shepherd row",
    model,
    opencode,
  });

  return { row, sure: null };
});

/**
 * The model's row for each item, as lines for the agent's prompt, or none
 * without a model or when it fails.
 */
export const suggest = Effect.fnUntraced(function* (
  events: ReadonlyArray<Domain.ShepherdEvent>,
  model: Settings.DecisionModel | undefined,
  opencode: string,
) {
  if (model === undefined) return [];

  return yield* Effect.forEach(
    events.slice(0, maxItems),
    Effect.fnUntraced(function* (event) {
      const { row, sure } = yield* pick(
        { kind: event.kind, author: event.author, title: event.title },
        model,
        opencode,
      );

      return `- ${event.title}: ${row}${sure === null ? "" : ` (${sure}% sure)`}`;
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      RunLog.warn(
        `The decision model couldn't read the items, so the agent goes without: ${pretty(cause)}`,
      ).pipe(Effect.as([])),
    ),
  );
});
