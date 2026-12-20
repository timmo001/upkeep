/**
 * How the transcript's messages read as a page: a person's message or a
 * system note stands alone, and a run of assistant messages, each of which
 * is one model step, is one turn. A turn's blocks follow what happened in
 * order: what the assistant said, and the work between (its thinking and
 * tool calls), with the work of consecutive steps joined into one group, so a
 * step that only used tools never shows as a bubble of its own. Pure, so it
 * can be property-tested.
 */
import { HeldId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import type { DateTime } from "effect";
import { Option, Schema } from "effect";
import { editedBy, type Tool, type Work, took, workOf } from "./parts.ts";

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ held: HeldId }));

/**
 * The held item a message asked him about, when the runner marked its parts
 * with one (`{ held: "<id>" }`, alone or among the parts).
 */
export const askedHeld = (
  parts: TranscriptMessage["parts"],
): HeldId | undefined =>
  [parts]
    .flat()
    .flatMap((part) => {
      const asked = decodeAsked(part);

      return Option.isSome(asked) ? [asked.value.held] : [];
    })
    .at(0);

/** What the assistant said in one of a turn's messages. */
export interface Say {
  readonly kind: "say";
  readonly message: TranscriptMessage;
}

/** Thinking and tool calls that ran together, with nothing said between them. */
export interface Group {
  readonly kind: "work";
  /** The first item's key, which stays as the turn grows. */
  readonly key: string;
  readonly items: ReadonlyArray<Work>;
  readonly tools: number;
  readonly failed: number;
  /** The files its edits changed, each once, in the order they were first changed. */
  readonly edited: ReadonlyArray<string>;
  /** Some call has not finished; whether it is still going depends on the session. */
  readonly unfinished: boolean;
  readonly startedAt: number | undefined;
  readonly endedAt: number | undefined;
}

export type Block = Say | Group;

export interface Turn {
  /** The first message's id, which stays as the turn grows. */
  readonly key: string;
  readonly at: DateTime.DateTime;
  readonly messages: ReadonlyArray<TranscriptMessage>;
  readonly blocks: ReadonlyArray<Block>;
}

export type Entry =
  | { readonly kind: "message"; readonly message: TranscriptMessage }
  | { readonly kind: "turn"; readonly turn: Turn };

const isTool = (work: Work): work is Tool => work.kind === "tool";

/** A group of work, with the counts and span its row shows. */
export const groupOf = (items: ReadonlyArray<Work>): Group => {
  const tools = items.filter(isTool);

  const starts = items.flatMap((each) =>
    each.startedAt === undefined ? [] : [each.startedAt],
  );

  const unfinished = items.some((each) =>
    each.kind === "tool"
      ? each.state === "running" || each.state === "pending"
      : each.endedAt === undefined,
  );

  const ends = items.flatMap((each) =>
    each.endedAt === undefined ? [] : [each.endedAt],
  );

  return {
    kind: "work",
    key: items[0]?.key ?? "",
    items,
    tools: tools.length,
    failed: tools.filter((each) => each.state === "failed").length,
    edited: [...new Set(items.flatMap(editedBy))],
    unfinished,
    startedAt: starts.length === 0 ? undefined : Math.min(...starts),
    endedAt: unfinished || ends.length === 0 ? undefined : Math.max(...ends),
  };
};

/** How long a group of work took, once it has ended. */
export const spanOf = (group: Group) =>
  group.startedAt === undefined || group.endedAt === undefined
    ? undefined
    : Math.max(0, group.endedAt - group.startedAt);

/** The sum of the calls' own times, for a group whose span can't be told. */
export const busyOf = (group: Group) =>
  group.items.reduce((sum, each) => sum + (took(each) ?? 0), 0);

const said = (message: TranscriptMessage) =>
  message.text.trim() !== "" || askedHeld(message.parts) !== undefined;

/** The blocks of a run of assistant messages: in each, its thinking, then what it said, then its tool calls. */
export const blocksOf = (
  messages: ReadonlyArray<TranscriptMessage>,
): ReadonlyArray<Block> => {
  const blocks: Array<Block> = [];
  let open: Array<Work> = [];

  const close = () => {
    if (open.length > 0) blocks.push(groupOf(open));

    open = [];
  };

  for (const message of messages) {
    const work = workOf(message.id, message.parts);

    open.push(...work.filter((each) => each.kind === "thought"));

    if (said(message)) {
      close();
      blocks.push({ kind: "say", message });
    }

    open.push(...work.filter(isTool));
  }

  close();

  return blocks;
};

/** The transcript as it is drawn: people's messages alone, each run of assistant messages a turn. */
export const entriesOf = (
  messages: ReadonlyArray<TranscriptMessage>,
): ReadonlyArray<Entry> => {
  const entries: Array<Entry> = [];
  let run: Array<TranscriptMessage> = [];

  const flush = () => {
    const first = run[0];
    const blocks = blocksOf(run);

    // A turn with nothing to say or show draws nothing, not a bare header
    if (first !== undefined && blocks.length > 0)
      entries.push({
        kind: "turn",
        turn: {
          key: first.id,
          at: first.at,
          messages: run,
          blocks,
        },
      });

    run = [];
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      run.push(message);

      continue;
    }

    flush();
    entries.push({ kind: "message", message });
  }

  flush();

  return entries;
};

/**
 * Where a message is among the drawn rows: its own row, or the turn it is
 * part of, which after older messages join it is no longer keyed by it.
 */
export const indexHolding = (
  items: ReadonlyArray<{ readonly key: string; readonly turn?: Turn }>,
  id: string,
) =>
  items.findIndex(
    (item) =>
      item.key === id ||
      item.turn?.messages.some((message) => message.id === id) === true,
  );

/** What copying a turn takes: what the assistant said, in order, and none of the work. */
export const spoken = (turn: Turn) =>
  turn.blocks
    .flatMap((block) =>
      block.kind === "say" ? [block.message.text.trim()] : [],
    )
    .filter((text) => text !== "")
    .join("\n\n");
