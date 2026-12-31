/**
 * The record of every permission request, for the audit: what was asked, by
 * whom, and how it ended. Kept apart from `held`, since a subagent's request
 * or one of a session Upkeep doesn't own gets no card.
 */
import {
  type Answer,
  type PermissionEnding,
  PermissionRecord,
  type PermissionRecordFilter,
  permissionRecordDays,
  type PermissionReply,
  type RecordedPermission,
  replyFor,
  type SettledPermission,
} from "@upkeep/api/held/Schema";
import { permissionKind } from "@upkeep/api/held/permission-format";
import { redactSecrets } from "@upkeep/api/held/redact";
import { DateTime, Effect, Schema, Struct } from "effect";
import type { SqlClient } from "effect/sql";

/** How much of a heredoc or a long quoted string is kept. */
const bodyKept = 200;

const heredoc = /(<<-?[ \t]*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?)(\n[ \t]*\3\b|$)/g;

// Cut after the secrets are hidden, so a cut never splits one
const quoted = /"(?:\\.|[^"\\])*"|'[^']*'/g;

/** Secrets hidden first, then heredocs and long strings cut. */
const masked = (text: string) =>
  redactSecrets(text)
    .replace(
      heredoc,
      (_, open: string, _quote, _tag, body: string, close: string) =>
        `${open}${body.slice(0, bodyKept)}${close}`,
    )
    .replace(quoted, (whole) =>
      whole.length <= bodyKept + 2
        ? whole
        : `${whole.slice(0, bodyKept + 1)}${whole.slice(-1)}`,
    );

const decodeRecord = Schema.decodeUnknownSync(PermissionRecord);

/** The key a session's card for a request is held under. */
export const cardKey = (session: string, request: string) =>
  `permission:${session}:${request}`;

/** How a request ended, as stored and as its line shows it. */
export interface Ending {
  readonly event: "answered" | "ended";
  readonly answer?: PermissionReply;
  readonly scope?: Answer["scope"];
  readonly answeredBy?: "user" | "coordinator" | "rule" | "unknown";
  readonly answeredIn?: string;
  readonly via?: "upkeep" | "opencode";
  readonly endedBy?: PermissionEnding;
  readonly sessionEnded?: SettledPermission["sessionEnded"];
  readonly note?: Answer["note"];
  readonly standing?: string;
}

/**
 * What OpenCode's reply was, and whose: the card's answer when OpenCode was
 * told what it says, else one given in OpenCode itself, by who Upkeep can't
 * tell.
 */
export const endingOf = (
  { reply, endedBy, sessionEnded }: SettledPermission,
  card: Answer | undefined,
): Ending => {
  if (reply === undefined) {
    // What Upkeep knows about the session beats the worker's guess, which
    // sees only its turn stop; a restart or reload is what it saw
    if (
      sessionEnded !== undefined &&
      endedBy !== "restarted" &&
      endedBy !== "reloaded"
    )
      return {
        event: "ended",
        endedBy: "session-ended",
        sessionEnded,
      };

    return { event: "ended", endedBy: endedBy ?? "unknown" };
  }

  if (
    card === undefined ||
    card.from === "opencode" ||
    replyFor(card.choice) !== reply
  )
    return {
      event: "answered",
      answer: reply,
      answeredBy: "unknown",
      via: "opencode",
    };

  const session = card.decidedBy?.session ?? card.recordedBy?.session;

  return {
    event: "answered",
    answer: reply,
    answeredBy:
      card.standing !== undefined
        ? "rule"
        : card.decidedBy !== undefined
          ? "coordinator"
          : "user",
    via: "upkeep",
    ...(session !== undefined && { answeredIn: session }),
    ...(card.scope !== undefined && { scope: card.scope }),
    ...(card.note !== undefined && { note: card.note }),
    ...(card.standing !== undefined && { standing: card.standing }),
  };
};

interface Row {
  readonly asked_at: string;
  readonly asked: string;
  readonly kind: string | null;
  readonly ended_at: string | null;
  readonly ended: string | null;
  readonly held: string | null;
}

export const make = (sql: SqlClient.SqlClient) => {
  const cutoff = DateTime.now.pipe(
    Effect.map((now) =>
      DateTime.formatIso(
        DateTime.subtract(now, { days: permissionRecordDays }),
      ),
    ),
  );

  /** Writes a request down, once; a repeat changes nothing. */
  const asked = Effect.fnUntraced(function* (input: RecordedPermission) {
    const at = DateTime.formatIso(yield* DateTime.now);

    const facts = Struct.assign(input, {
      action: masked(input.action),
      resources: input.resources.map(masked),
      ...(input.save !== undefined && { save: input.save.map(masked) }),
    });

    yield* sql`INSERT INTO permission_records
      (session, request, machine, asked_at, asked, required, kind)
      VALUES (${input.session}, ${input.request}, ${input.machine}, ${at},
        ${JSON.stringify(facts)}, ${input.required === true ? 1 : 0},
        ${permissionKind(facts) ?? null})
      ON CONFLICT (session, request) DO NOTHING`;

    yield* sql`DELETE FROM permission_records WHERE asked_at < ${yield* cutoff}`;

    return {};
  }, Effect.orDie);

  /** Writes how a request ended. The first ending stands, except that OpenCode's reply replaces a guess. */
  const end = Effect.fnUntraced(function* (
    session: string,
    request: string,
    ending: Ending,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const replied = ending.event === "answered" ? 1 : 0;

    yield* sql`UPDATE permission_records
      SET ended_at = ${at}, ended = ${JSON.stringify(ending)}
      WHERE session = ${session} AND request = ${request}
      AND (ended IS NULL
        OR (${replied} = 1 AND json_extract(ended, '$.event') = 'ended'))`;
  }, Effect.orDie);

  const list = Effect.fnUntraced(function* (input: PermissionRecordFilter) {
    const since =
      input.since === undefined
        ? yield* cutoff
        : DateTime.formatIso(input.since);

    const rows = yield* sql<Row>`SELECT r.asked_at, r.asked, r.kind,
      r.ended_at, r.ended, held.id AS held
      FROM permission_records r
      LEFT JOIN held ON held.key = 'permission:' || r.session || ':' || r.request
      WHERE ${sql.and([
        sql`r.asked_at >= ${since}`,
        ...(input.open === true ? [sql`r.ended IS NULL`] : []),
        ...(input.machine === undefined
          ? []
          : [sql`r.machine = ${input.machine}`]),
      ])}
      ORDER BY r.asked_at, r.request`;

    return rows.flatMap((row) => {
      const line = {
        ...JSON.parse(row.asked),
        harness: "opencode",
        ...(row.held !== null && { held: row.held }),
        ...(row.kind !== null && { kind: row.kind }),
      };

      const asked = decodeRecord({ ...line, event: "asked", at: row.asked_at });

      return row.ended === null
        ? [asked]
        : [
            asked,
            decodeRecord({
              ...line,
              ...JSON.parse(row.ended),
              at: row.ended_at,
            }),
          ];
    });
  }, Effect.orDie);

  /**
   * The third request of a kind in a week, taken once for that kind and week,
   * with every one of them. Requests on the user's list don't count.
   */
  const often = Effect.fnUntraced(function* (session: string, request: string) {
    const now = yield* DateTime.now;
    const week = DateTime.formatIso(DateTime.subtract(now, { days: 7 }));

    const [this_] = yield* sql<{ readonly kind: string }>`SELECT kind
      FROM permission_records WHERE session = ${session}
      AND request = ${request} AND required = 0 AND kind IS NOT NULL`;

    if (this_ === undefined) return undefined;

    const same = yield* sql<Row>`SELECT asked_at, asked, ended
      FROM permission_records WHERE kind = ${this_.kind} AND required = 0
      AND asked_at >= ${week} ORDER BY asked_at`;

    if (same.length < 3) return undefined;

    const claimed = yield* sql`INSERT INTO permission_raised (kind, at)
      VALUES (${this_.kind}, ${DateTime.formatIso(now)})
      ON CONFLICT (kind) DO UPDATE SET at = excluded.at
      WHERE permission_raised.at < ${week} RETURNING kind`;

    if (claimed.length === 0) return undefined;

    return {
      kind: this_.kind,
      requests: same.map((row) => {
        const facts: RecordedPermission = JSON.parse(row.asked);

        const ending: Ending | undefined =
          row.ended === null ? undefined : JSON.parse(row.ended);

        return Struct.assign(facts, {
          at: row.asked_at,
          ...(ending !== undefined && { ending }),
        });
      }),
    };
  }, Effect.orDie);

  return { asked, end, list, often };
};
