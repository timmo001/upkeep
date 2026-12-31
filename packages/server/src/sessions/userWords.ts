/**
 * What the user wrote to an agent that isn't a coordinator. Its coordinator is
 * told in front of the next message Upkeep sends it, without being woken for
 * it, and until the agent has answered no other agent ends it.
 */
import { type CoordinatorId, SessionId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime, Effect, Semaphore } from "effect";
import type { SqlClient } from "effect/sql";

interface Words {
  readonly key: string;
  readonly session: string;
  readonly title: string;
  readonly text: string;
  readonly at: string;
  readonly sent: string | null;
}

const quoted = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

const inFrontOf = (words: ReadonlyArray<Words>, message: string) =>
  [
    "The user wrote to your agents directly. These are the user's own words, which the agents get themselves, so there's nothing to pass on:",
    ...words.map(
      (said) =>
        `To ${said.title} (session ${said.session}):\n${quoted(said.text)}`,
    ),
    "---",
    message,
  ]
    .filter((part) => part !== "")
    .join("\n\n");

/** What was typed, when `sent` really starts with these words put in front of it. */
const typedIn = (words: ReadonlyArray<Words>, sent: string) => {
  const front = inFrontOf(words, "");

  if (sent === front) return "";

  return sent.startsWith(`${front}\n\n`)
    ? sent.slice(front.length + 2)
    : undefined;
};

export const userWords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
) {
  const claiming = yield* Semaphore.make(1);
  // The messages on their way now, so two at once don't carry the same words
  const sending = new Set<string>();
  // The words still on their way to their agent, by key: a send can yet fail
  const onTheirWay = new Set<string>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const record = Effect.fnUntraced(function* (input: {
    readonly key: string;
    readonly session: string;
    readonly coordinator: string;
    readonly title: string;
    readonly text: string;
  }) {
    yield* sql`INSERT INTO session_user_words (key, session, coordinator, title, text, at)
      VALUES (${input.key}, ${input.session}, ${input.coordinator}, ${input.title}, ${input.text}, ${yield* nowIso})
      ON CONFLICT (key) DO NOTHING`.pipe(Effect.orDie);
  });

  /** Runs `send`, holding the words under `key` back from their coordinator until it ends. */
  const onItsWay = <A, E, R>(key: string, send: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      onTheirWay.add(key);

      return send;
    }).pipe(Effect.ensuring(Effect.sync(() => onTheirWay.delete(key))));

  /** Takes back a message that didn't go. */
  const forget = (key: string) =>
    claiming.withPermits(1)(
      sql`DELETE FROM session_user_words WHERE key = ${key}`.pipe(Effect.orDie),
    );

  /** A turn of its ended: it has answered all it was sent, bar what still waits for its machine. */
  const answered = Effect.fnUntraced(function* (session: string) {
    yield* sql`UPDATE session_user_words SET answered_at = ${yield* nowIso}
      WHERE session = ${session} AND answered_at IS NULL
      AND key NOT IN (SELECT id FROM session_wakes)`.pipe(Effect.orDie);
  });

  const unanswered = (session: string) =>
    sql<Words>`SELECT * FROM session_user_words
      WHERE session = ${session} AND answered_at IS NULL ORDER BY at, rowid`.pipe(
      Effect.orDie,
    );

  /** When the last message between it and him was: his, or the turn that answered it. */
  const lastAt = (session: string) =>
    sql<{
      readonly at: string | null;
    }>`SELECT MAX(COALESCE(answered_at, at)) AS at FROM session_user_words WHERE session = ${session}`.pipe(
      Effect.orDie,
      Effect.map((rows) => rows[0]?.at ?? undefined),
    );

  const claim = Effect.fnUntraced(function* (
    coordinator: CoordinatorId,
    key: string,
  ) {
    const untold = yield* sql<Words>`SELECT * FROM session_user_words
        WHERE coordinator = ${coordinator} AND told_at IS NULL ORDER BY at, rowid`.pipe(
      Effect.orDie,
    );

    // A repeat of a message carries what the first try did, as OpenCode keeps that one
    const again = untold.filter((said) => said.sent === key);

    if (again.length > 0) return again;

    const fresh = untold.filter(
      (said) =>
        !onTheirWay.has(said.key) &&
        (said.sent === null || !sending.has(said.sent)),
    );

    for (const said of fresh)
      yield* sql`UPDATE session_user_words SET sent = ${key} WHERE key = ${said.key}`.pipe(
        Effect.orDie,
      );

    return fresh;
  });

  /**
   * Sends a coordinator's `message`, which goes under `key`, with what it hasn't
   * been told yet in front. Told only once `send` succeeds.
   */
  const inFront = <A, E, R>(
    coordinator: CoordinatorId,
    key: string,
    message: string,
    send: (message: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    claiming
      .withPermits(1)(
        claim(coordinator, key).pipe(
          Effect.tap(() => Effect.sync(() => sending.add(key))),
        ),
      )
      .pipe(
        Effect.flatMap((words) =>
          words.length === 0
            ? send(message)
            : send(inFrontOf(words, message)).pipe(
                Effect.tap(() =>
                  Effect.flatMap(nowIso, (at) =>
                    sql`UPDATE session_user_words SET told_at = ${at}
                        WHERE sent = ${key} AND told_at IS NULL`.pipe(
                      Effect.orDie,
                    ),
                  ),
                ),
              ),
        ),
        Effect.ensuring(Effect.sync(() => sending.delete(key))),
      );

  /**
   * These messages, with what each of the user's carried of their words split
   * off as `told`. One that no longer matches its rows is left whole.
   */
  const splitFrom = Effect.fnUntraced(function* (
    messages: ReadonlyArray<TranscriptMessage>,
  ) {
    const ids = messages.flatMap((message) =>
      message.role === "user" ? [message.id] : [],
    );

    if (ids.length === 0) return messages;

    // The order they were put in front in
    const rows =
      yield* sql<Words>`SELECT * FROM session_user_words WHERE ${sql.in("sent", ids)}
        ORDER BY at, rowid`.pipe(Effect.orDie);

    if (rows.length === 0) return messages;

    return messages.map((message) => {
      const words = rows.filter((said) => said.sent === message.id);

      const text =
        words.length === 0 ? undefined : typedIn(words, message.text);

      return text === undefined
        ? message
        : Object.assign({}, message, {
            text,
            told: words.map((said) => ({
              session: SessionId.make(said.session),
              title: said.title,
              text: said.text,
            })),
          });
    });
  });

  /** Drops what its coordinator was told before `cutoff`. */
  const prune = (cutoff: string) =>
    sql`DELETE FROM session_user_words WHERE told_at IS NOT NULL AND at < ${cutoff}`.pipe(
      Effect.orDie,
    );

  return {
    record,
    onItsWay,
    forget,
    answered,
    unanswered,
    lastAt,
    inFront,
    splitFrom,
    prune,
  };
});
