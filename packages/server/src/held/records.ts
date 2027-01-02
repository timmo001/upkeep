/**
 * The record of every permission request, for the audit: what was asked, by
 * whom, and how it ended. Kept apart from `held`, since a request of a
 * session Upkeep doesn't own gets no card.
 */
import {
  type Answer,
  noAnswer,
  type PermissionContext,
  type PermissionEnding,
  PermissionRecord,
  type PermissionRecordFilter,
  permissionRecordDays,
  type PermissionReply,
  type PullCard,
  RecordedPermission,
  replyFor,
  type SettledPermission,
  type TheirReason,
} from "@upkeep/api/held/Schema";
import { redactAskedBy } from "@upkeep/api/held/asked-by";
import { alwaysTheirs, countedKind, whyTheirs } from "@upkeep/api/held/kinds";
import { redactSecrets } from "@upkeep/api/held/redact";
import { DateTime, Effect, Option, Schema, Struct } from "effect";
import type { SqlClient } from "effect/sql";

import { offersScript } from "./scripts.ts";
import type { Lasting } from "./standing.ts";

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

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json),
);

const isRecord = Schema.is(RecordedPermission);

const isObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

const isLasting = Schema.is(
  Schema.Struct({
    action: Schema.String,
    repository: Schema.optional(Schema.String),
    machine: Schema.optional(Schema.String),
    why: Schema.optional(Schema.String),
    session: Schema.optional(Schema.String),
    work: Schema.optional(Schema.String),
    limited: Schema.optional(Schema.Array(Schema.String)),
    whyLimited: Schema.optional(Schema.String),
    workRepos: Schema.Array(Schema.String),
    kinds: Schema.optional(Schema.Array(Schema.String)),
    exact: Schema.optional(
      Schema.Struct({
        hash: Schema.String,
        shown: Schema.String,
        resources: Schema.Array(Schema.String),
        folder: Schema.String,
      }),
    ),
  }),
);

/** A column's object; none when it's not there or can't be read. */
const objectOf = (text: string | null) => {
  const value =
    text === null ? undefined : Option.getOrUndefined(decodeJson(text));

  return isObject(value) ? value : undefined;
};

/** A record as it was written down; none when it can't be read. */
const recordOf = (text: string): RecordedPermission | undefined => {
  const value = objectOf(text);

  return isRecord(value) ? value : undefined;
};

/** A record's lasting facts; none when it has none or they can't be read. */
const lastingIn = (text: string | null) => {
  const value = objectOf(text);

  return isLasting(value) ? value : undefined;
};

/** Whether a card asks what a request's record does. */
const sameAsk = (
  record: RecordedPermission,
  card: PermissionContext | undefined,
) =>
  (card?.action === undefined || masked(card.action) === record.action) &&
  (card?.resources === undefined ||
    (card.resources.length === record.resources.length &&
      card.resources.every(
        (each, index) => masked(each) === record.resources[index],
      )));

/**
 * Whether a request's record bears its card out, so it's off the user's list:
 * on record, off their list, and asking what the card shows.
 */
export const vouches = (
  record: RecordedPermission | undefined,
  card: PermissionContext | undefined,
) =>
  record !== undefined &&
  record.required !== true &&
  card?.required !== true &&
  sameAsk(record, card);

/** What no coordinator may allow: bringing Home Assistant down, a machine's power and a post in the user's name, a pull request's words among them. */
const neverAllowed: ReadonlySet<TheirReason> = new Set([
  "home-assistant",
  "machine",
  "comment",
  "pull-request",
]);

/**
 * Whether no coordinator may allow a request, judged from its record: it's one
 * of those, or its card disagrees with the record, so could be. One with no
 * record is a coordinator's to judge like any other.
 */
export const barred = (
  record: RecordedPermission | undefined,
  card: PermissionContext | undefined,
) => {
  if (record === undefined) return false;

  if (!sameAsk(record, card)) return true;

  if (record.required !== true) return card?.required === true;

  // Marked before reasons were kept: it can't be told apart, so it counts
  return record.reason === undefined || neverAllowed.has(record.reason);
};

/** Whether a request's record asks for what a pull request card would send. */
export const asksFor = (
  record: RecordedPermission | undefined,
  card: PullCard,
) => {
  if (record === undefined || card.call === undefined) return false;

  // The call's own repository: the session's folder says nothing of it
  const named = `${card.number === undefined ? "pr_create" : "pr_edit"} ${card.repo}`;

  return [record.action, ...record.resources].some(
    (each) => each === `gh.write ${named}` || each === `gh_${named}`,
  );
};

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
    ...(card.standing !== undefined &&
      card.standing !== noAnswer && { standing: card.standing }),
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

  /**
   * Writes a request down, once; a repeat changes only which lasting answer
   * covers it, for one saved since.
   */
  const asked = Effect.fnUntraced(function* (
    input: RecordedPermission,
    lasting: Lasting | undefined,
    standing: string | undefined,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);

    // The unmasked text and input are never written down
    const { command, workdir } = input;

    const request = Struct.omit(input, [
      "command",
      "input",
      "workdir",
      "root",
      "workRepos",
      "pushRepository",
      "reason",
      "scriptTool",
    ]);

    // Judged from the whole request, before anything of it is hidden or cut
    const reason = whyTheirs(input);
    const theirs = reason !== undefined;

    const facts = Struct.assign(request, {
      // Kept only where one answer may cover the script's later calls
      ...(offersScript(input) && { scriptTool: input.scriptTool }),
      action: masked(input.action),
      resources: input.resources.map(masked),
      ...(input.save !== undefined && { save: input.save.map(masked) }),
      ...(input.askedBy !== undefined && {
        askedBy: redactAskedBy(input.askedBy),
      }),
      ...(theirs && { required: true, reason }),
      judged: true,
    });

    const kind = countedKind({
      ...facts,
      ...(command !== undefined && { command: masked(command) }),
      ...(workdir !== undefined && { workdir }),
    });

    yield* sql`INSERT INTO permission_records
      (session, request, machine, asked_at, asked, required, kind, lasting, standing)
      VALUES (${input.session}, ${input.request}, ${input.machine}, ${at},
        ${JSON.stringify(facts)}, ${theirs ? 1 : 0},
        ${kind ?? null},
        ${lasting === undefined ? null : JSON.stringify(lasting)},
        ${standing ?? null})
      ON CONFLICT (session, request) DO UPDATE
        SET standing = COALESCE(permission_records.standing, excluded.standing)
        WHERE permission_records.ended IS NULL`;

    yield* sql`DELETE FROM permission_records WHERE asked_at < ${yield* cutoff}`;
  }, Effect.orDie);

  /** A request's record, its lasting facts and the answer that covers it, by its card's key. */
  const byKey = Effect.fnUntraced(function* (key: string) {
    const [row] = yield* sql<{
      readonly asked: string;
      readonly lasting: string | null;
      readonly standing: string | null;
    }>`SELECT asked, lasting, standing FROM permission_records
      WHERE 'permission:' || session || ':' || request = ${key}`;

    const record = row === undefined ? undefined : recordOf(row.asked);

    const lasting = lastingIn(row?.lasting ?? null);

    return {
      record,
      lasting,
      standing: row?.standing ?? undefined,
      // On record, in a way that says nothing
      unreadable: row !== undefined && record === undefined,
    };
  }, Effect.orDie);

  /**
   * Brings the open requests an older server wrote down up to today's rules,
   * judged on what their records keep: no command or input, so a call that only
   * its input showed to be harmless is the user's alone. So is one whose record
   * or lasting facts can't be read, so it never stops the server.
   */
  const rejudge = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly session: string;
      readonly request: string;
      readonly asked: string;
      readonly required: number;
      readonly lasting: string | null;
    }>`SELECT session, request, asked, required, lasting
      FROM permission_records WHERE ended IS NULL`;

    for (const row of rows) {
      const record = recordOf(row.asked);

      if (
        record === undefined ||
        (row.lasting !== null && lastingIn(row.lasting) === undefined)
      ) {
        yield* Effect.logError(
          "A permission record can't be read, so it's the user's alone",
          {
            session: row.session,
            request: row.request,
          },
        );

        yield* sql`UPDATE permission_records SET required = 1, lasting = NULL
          WHERE session = ${row.session} AND request = ${row.request}`;

        continue;
      }

      if (row.required !== 0 || objectOf(row.asked)?.["judged"] !== undefined)
        continue;

      const theirs = alwaysTheirs(record);

      // Nothing lasting covers either
      if (!theirs && record.save?.length !== 0) continue;

      yield* sql`UPDATE permission_records
        SET asked = ${JSON.stringify(theirs ? Struct.assign(record, { required: true }) : record)},
        required = ${theirs ? 1 : 0}, lasting = NULL
        WHERE session = ${row.session} AND request = ${row.request}`;
    }
  }).pipe(Effect.orDie);

  /** The open requests a lasting answer could cover, by their cards' keys. */
  const waiting = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly session: string;
      readonly request: string;
      readonly lasting: string;
    }>`SELECT session, request, lasting FROM permission_records
      WHERE ended IS NULL AND standing IS NULL AND lasting IS NOT NULL
      ORDER BY asked_at`;

    return rows.flatMap((row) => {
      const lasting = lastingIn(row.lasting);

      return lasting === undefined
        ? []
        : [{ key: cardKey(row.session, row.request), lasting }];
    });
  }).pipe(Effect.orDie);

  /** A session's requests no answer covers yet that one for a script could. */
  const scripted = Effect.fnUntraced(function* (session: string) {
    const rows = yield* sql<{ readonly asked: string }>`SELECT asked
      FROM permission_records
      WHERE session = ${session} AND ended IS NULL AND standing IS NULL
      ORDER BY asked_at`;

    return rows.flatMap((row) => {
      const record = recordOf(row.asked);

      return record?.scriptTool === undefined ? [] : [record];
    });
  }, Effect.orDie);

  /** Marks the answer that covers a request, as its card is answered by it. */
  const coveredBy = Effect.fnUntraced(function* (key: string, id: string) {
    yield* sql`UPDATE permission_records SET standing = ${id}
      WHERE 'permission:' || session || ':' || request = ${key}`;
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
      const facts = recordOf(row.asked);

      // The audit can't say what an unreadable record asked
      if (facts === undefined) return [];

      const line = Struct.assign(facts, {
        harness: "opencode",
        ...(row.held !== null && { held: row.held }),
        ...(row.kind !== null && { kind: row.kind }),
      });

      const asked = decodeRecord({ ...line, event: "asked", at: row.asked_at });
      const ending = objectOf(row.ended);

      return ending === undefined
        ? [asked]
        : [
            asked,
            decodeRecord(
              Struct.assign(Struct.assign(line, ending), { at: row.ended_at }),
            ),
          ];
    });
  }, Effect.orDie);

  /**
   * The third request of a kind in a week, taken once for that kind and week,
   * with every one of them. Requests on the user's list don't count, and nor
   * do those of a session Upkeep doesn't own, which has no role here and is
   * on record for the audit only.
   */
  const often = Effect.fnUntraced(function* (session: string, request: string) {
    const now = yield* DateTime.now;
    const week = DateTime.formatIso(DateTime.subtract(now, { days: 7 }));

    const counted = sql`required = 0 AND json_valid(asked)
      AND json_extract(asked, '$.role') IS NOT NULL`;

    const [this_] = yield* sql<{ readonly kind: string }>`SELECT kind
      FROM permission_records WHERE session = ${session}
      AND request = ${request} AND ${counted} AND kind IS NOT NULL`;

    if (this_ === undefined) return undefined;

    const same = yield* sql<Row>`SELECT asked_at, asked, ended
      FROM permission_records WHERE kind = ${this_.kind} AND ${counted}
      AND asked_at >= ${week} ORDER BY asked_at`;

    if (same.length < 3) return undefined;

    const claimed = yield* sql`INSERT INTO permission_raised (kind, at)
      VALUES (${this_.kind}, ${DateTime.formatIso(now)})
      ON CONFLICT (kind) DO UPDATE SET at = excluded.at
      WHERE permission_raised.at < ${week} RETURNING kind`;

    if (claimed.length === 0) return undefined;

    return {
      kind: this_.kind,
      requests: same.flatMap((row) => {
        const facts = recordOf(row.asked);

        const ending: Ending | undefined =
          row.ended === null ? undefined : JSON.parse(row.ended);

        return facts === undefined
          ? []
          : [
              Struct.assign(facts, {
                at: row.asked_at,
                ...(ending !== undefined && { ending }),
              }),
            ];
      }),
    };
  }, Effect.orDie);

  return {
    asked,
    end,
    list,
    often,
    byKey,
    waiting,
    scripted,
    coveredBy,
    rejudge,
  };
};
