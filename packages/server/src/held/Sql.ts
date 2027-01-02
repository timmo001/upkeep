/**
 * The Held service over SQL: one queue of everything waiting on him. The
 * first answer stands, wherever it came from, and every write is announced on
 * `changes` once it has committed, in commit order, because writes take one
 * lock and publish before they release it.
 *
 * Log rows: holding an item is notable (`Held for you: <title>`), as is an
 * answer (one a session recorded as `Answered in chat, recorded by <x>`), his
 * Dismiss and an agent's pull-back (`Pulled back by <coordinator>:
 * <reason>`), the recorded answer and the pull-back linked to the item in
 * their data. Other withdrawals, and the two warnings (a decision with no
 * recommendation, a `supersedes` id that can't be superseded), are not. An
 * imported item, held with its own `at`, writes none of these.
 * Rows are written after the write has committed, so a failed log never
 * undoes a decision.
 */
import {
  AlreadyAnswered,
  HeldClosed,
  HeldNotFound,
  InvalidAnswer,
  Answer,
  Held,
  pulledBackLine,
  recordedLine,
  noAnswer,
  PermissionContext,
  ReviewDetail,
  PullOutcome,
  type SettledPermission,
  type Recorder,
  isLasting,
  coversEveryMachine,
  lastingScope,
  scriptChoice,
  type LastingChoice,
  type RecordedPermission,
} from "@upkeep/api/held/Schema";
import type {
  AnswerHeld,
  Choice,
  HeldRef,
  HeldFilter,
  InboxPayload,
  MarkSent,
  NewHeld,
  PullCard,
  SettlePull,
  WithdrawHeld,
} from "@upkeep/api/held/Schema";
import { pullFace } from "./pull-face.ts";
import { type Card, fillsFor, known } from "./blanks.ts";
import { seenOf } from "@upkeep/api/held/pull";
import { ServerConfig } from "../store/Config.ts";
import {
  generalCoordinator,
  machinesCoordinator,
  workCoordinator,
} from "@upkeep/api/coordinators/Schema";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { heldOrder } from "@upkeep/api/held/order";
import { capPatch } from "@upkeep/api/held/patch";
import { Service } from "@upkeep/api/held/Service";
import { type CoordinatorId, HeldId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import * as Work from "@upkeep/api/work/Service";
import {
  hideSecrets,
  permissionCard,
} from "@upkeep/api/held/permission-format";
import { redactSecrets } from "@upkeep/api/held/redact";
import { Asking, coordinatorTime, retryAfter } from "./Asking.ts";
import { inboxChoices, isStanding } from "./permission.ts";
import {
  asksFor,
  barred,
  cardKey,
  type Ending,
  endingOf,
  make as makeRecords,
  vouches,
} from "./records.ts";
import { make as makeScripts, offersScript } from "./scripts.ts";
import { choicesFor, lastingOf, make as makeStanding } from "./standing.ts";
import { takesWords } from "./stopped.ts";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Queue,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { newId } from "../store/ids.ts";

interface Row {
  readonly id: string;
  readonly key: string | null;
  readonly kind: string;
  readonly coordinator: string;
  readonly title: string;
  readonly summary: string;
  readonly recommendation: string | null;
  readonly choices: string;
  readonly about: string;
  readonly urgent: number;
  readonly area: string;
  readonly state: string;
  readonly answer: string | null;
  readonly superseded_by: string | null;
  readonly sent_thread: string | null;
  readonly sent_message: string | null;
  readonly created_at: string;
  readonly settled_at: string | null;
  readonly pulled_back: string | null;
  readonly permission: string | null;
  readonly with_coordinator: string | null;
  readonly ask_user_at: string | null;
  readonly passed_on: string | null;
}

const decodeHeld = Schema.decodeUnknownSync(Held);
const decodeId = Schema.decodeUnknownSync(HeldId);
const encodeAnswer = Schema.encodeSync(Answer);
const encodeDetail = Schema.encodeSync(ReviewDetail);
const decodeDetail = Schema.decodeUnknownSync(ReviewDetail);
const encodeContext = Schema.encodeSync(PermissionContext);

/** A card's choice for a reply given in OpenCode itself. */
const choiceFor = {
  once: "allow-once",
  always: "allow-always",
  reject: "deny",
} as const;

/** How long a settled item's change is kept. */
const detailsKeptDays = 30;

/** A value with its fields writable, to build up field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What a row decodes from: `Held`'s encoded form, with the SQL text for the JSON fields parsed. */
interface EncodedHeld {
  id: string;
  kind: string;
  coordinator: string;
  title: string;
  summary: string;
  recommendation?: string;
  choices: unknown;
  about: unknown;
  urgent: boolean;
  area: string;
  state: string;
  answer?: unknown;
  supersededBy?: string;
  sent?: { thread: string; message: string };
  createdAt: string;
  settledAt?: string;
  pulledBack?: unknown;
  permission?: unknown;
  withCoordinator?: { coordinator: string; until: string };
  passedOn?: unknown;
}

const toHeld = (row: Row): Held => {
  const encoded: EncodedHeld = {
    id: row.id,
    kind: row.kind,
    coordinator: row.coordinator,
    title: row.title,
    summary: row.summary,
    choices: JSON.parse(row.choices),
    about: JSON.parse(row.about),
    urgent: row.urgent === 1,
    area: row.area,
    state: row.state,
    createdAt: row.created_at,
  };

  if (row.recommendation !== null) encoded.recommendation = row.recommendation;

  if (row.answer !== null) encoded.answer = JSON.parse(row.answer);

  if (row.superseded_by !== null) encoded.supersededBy = row.superseded_by;

  if (row.sent_thread !== null && row.sent_message !== null)
    encoded.sent = { thread: row.sent_thread, message: row.sent_message };

  if (row.settled_at !== null) encoded.settledAt = row.settled_at;

  if (row.pulled_back !== null)
    encoded.pulledBack = JSON.parse(row.pulled_back);

  if (row.permission !== null) encoded.permission = JSON.parse(row.permission);

  if (row.with_coordinator !== null && row.ask_user_at !== null)
    encoded.withCoordinator = {
      coordinator: row.with_coordinator,
      until: row.ask_user_at,
    };

  if (row.passed_on !== null) encoded.passedOn = JSON.parse(row.passed_on);

  return decodeHeld(encoded);
};

/** What a hold did: the item, and what it superseded or couldn't. */
interface Outcome {
  readonly held: Held;
  readonly created: boolean;
  readonly superseded: ReadonlyArray<Held>;
  readonly skipped: ReadonlyArray<string>;
  /** A repeated key renamed the open item. */
  readonly retitled?: boolean;
}

/** A hold that repeated a key: the item already there, and nothing new. */
const outcomeOf = (held: Held): Outcome => ({
  held,
  created: false,
  superseded: [],
  skipped: [],
});

const allowOnce: Choice = { id: "allow-once", label: "Allow once" };

const deny: Choice = { id: "deny", label: "Deny" };

const allowScript = (tool: string): Choice => ({
  id: scriptChoice,
  label: `Allow \`${tool}\` until this script ends`,
  detail:
    "Later calls won't ask, whatever values they use. Anything only you can answer still asks.",
});

/** The error for an item that can't be answered because it isn't open. */
const settled = (held: Held) =>
  held.state === "answered" && held.answer !== undefined
    ? new AlreadyAnswered({ held: held.id, answer: held.answer })
    : new HeldClosed({ held: held.id, state: held.state });

const newestFirst = (a: Held, b: Held) =>
  DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt) ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The Inbox's detail separator: a spaced em-dash. */
const separator = " \u2014 ";

const inboxBody = (held: Held, reviewNotes?: string, heldBecause?: string) => {
  const labelOf = (id: string) =>
    held.choices.find((choice) => choice.id === id)?.label ?? id;

  const choices =
    held.kind === "permission" ? inboxChoices(held.choices) : held.choices;

  const offered = choices.map(
    (choice) =>
      `${choice.label}${choice.detail === undefined || choice.detail === "" ? "" : separator + choice.detail.replaceAll("\n", " ")}`,
  );

  const recommended =
    held.recommendation === undefined
      ? undefined
      : labelOf(held.recommendation);

  // The Inbox's form has no line under the choices, so it goes above them
  const stakes =
    held.kind === "permission" &&
    held.choices.some((choice) => coversEveryMachine(choice.id))
      ? lastingScope
      : undefined;

  if (held.kind === "permission" && held.permission !== undefined) {
    const card = permissionCard(held.permission, {
      choices: offered,
      recommended,
      stakes,
      scriptOpen: held.choices.some((choice) => choice.id === scriptChoice),
    });

    return held.passedOn === undefined
      ? card
      : `${held.passedOn.reason}\n\n${card}`;
  }

  // A permission's summary ends in the line that ties it to its prompt, which
  // is Upkeep's to read, not his
  const summary =
    held.kind === "permission"
      ? held.summary.replace(/(?:^|\n)Permission \S+\s*$/, "").trimEnd()
      : held.summary;

  const lines = [
    ...(heldBecause !== undefined && summary.startsWith(heldBecause)
      ? [
          heldBecause,
          ...(reviewNotes === undefined ? [] : ["", `Review:\n${reviewNotes}`]),
          ...(summary.slice(heldBecause.length).trim() === ""
            ? []
            : ["", summary.slice(heldBecause.length).trim()]),
        ]
      : [
          summary,
          ...(reviewNotes === undefined ? [] : ["", `Review:\n${reviewNotes}`]),
        ]),
    "",
    held.choices.length === 0 ? ":::question-text" : ":::question",
    held.title,
    "",
    ...(stakes === undefined ? [] : [`Stakes: ${stakes}`, ""]),
    ...offered.map((choice) => `- [ ] ${choice}`),
    ...(held.choices.length === 0 ? [] : [""]),
    ...(recommended === undefined ? [] : [`Recommended: ${recommended}`]),
    ":::",
  ];

  return lines.join("\n");
};

export const layerSql = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const work = yield* Work.Service;

    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<Held>(),
      PubSub.shutdown,
    );

    const lock = yield* Semaphore.make(1);
    // Told of each permission a coordinator is given, to watch its time
    const waits = yield* Queue.sliding<void>(1);
    const config = yield* Effect.serviceOption(ServerConfig);

    const records = makeRecords(sql);
    const standing = makeStanding(sql, log);
    const scripts = makeScripts();

    const find = (id: string) =>
      sql<Row>`SELECT * FROM held WHERE id = ${id}`.pipe(
        Effect.map((rows) =>
          rows[0] === undefined ? undefined : toHeld(rows[0]),
        ),
        Effect.catchTag("SqlError", Effect.die),
      );

    const keyOf = (id: string) =>
      sql<{ readonly key: string | null }>`SELECT key FROM held
        WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]?.key ?? ""),
        Effect.orDie,
      );

    const theirs = Effect.fn("Held.theirs")(function* (id: HeldId) {
      const item = yield* find(id).pipe(Effect.orDie);

      if (item?.kind !== "permission") return false;

      const { record } = yield* records.byKey(yield* keyOf(id));

      return !vouches(record, item.permission);
    });

    const isBarred = Effect.fn("Held.barred")(function* (id: HeldId) {
      const item = yield* find(id).pipe(Effect.orDie);

      if (item?.kind !== "permission") return false;

      const { record, unreadable } = yield* records.byKey(yield* keyOf(id));

      return unreadable || barred(record, item.permission);
    });

    const note = (
      held: Held,
      text: string,
      options: {
        readonly notable: boolean;
        readonly warn?: boolean;
        /** Links the row to the item it's about, and the session that acted. */
        readonly data?: { readonly held: string; readonly session?: string };
      },
    ) => {
      const entry: Mutable<NewEntry> = {
        kind: held.about.work === undefined || options.warn ? "system" : "work",
        text,
        notable: options.notable,
        level: options.warn ? "warn" : "info",
        coordinator: held.coordinator,
      };

      if (options.data !== undefined) entry.data = options.data;

      if (held.about.work !== undefined) entry.work = held.about.work;

      if (held.about.run !== undefined) entry.run = held.about.run;

      if (held.about.session !== undefined) entry.session = held.about.session;

      return log.append(entry);
    };

    /** Every pull request card, oldest first. */
    const pullCards = Effect.gen(function* () {
      const rows = yield* sql<
        Row & { readonly detail: string }
      >`SELECT held.*, held_details.detail AS detail FROM held
        JOIN held_details ON held_details.held = held.id
        WHERE json_extract(held_details.detail, '$.pull') IS NOT NULL
        ORDER BY held.rowid`.pipe(Effect.catchTag("SqlError", Effect.die));

      return rows.flatMap((row): Array<Card> => {
        const { pull } = decodeDetail(JSON.parse(row.detail));

        return pull === undefined ? [] : [{ item: toHeld(row), pull }];
      });
    });

    /** A card's blanks whose pull requests are already open are shown with them. */
    const withBlanks = Effect.fnUntraced(function* (input: NewHeld) {
      const detail = input.detail;
      const card = detail?.pull;

      if (detail === undefined || card?.blanks === undefined) return input;

      const pull = { ...card, blanks: known(yield* pullCards, card.blanks) };

      return Object.assign({}, input, pullFace(pull), {
        detail: { ...detail, pull },
      });
    });

    const hold = Effect.fn("Held.hold")(function* (
      handed: NewHeld,
      first?: CoordinatorId,
    ) {
      const input = yield* withBlanks(handed);

      const outcome = yield* lock
        .withPermit(
          Effect.gen(function* () {
            const result = yield* sql.withTransaction(
              Effect.gen(function* () {
                if (input.key !== undefined) {
                  const rows =
                    yield* sql<Row>`SELECT * FROM held WHERE key = ${input.key}`;

                  const first = rows[0];

                  if (first !== undefined) {
                    // A session nobody owns can be renamed while it waits:
                    // its open item says what it's called now
                    if (
                      input.kind !== "unowned-session" ||
                      first.kind !== "unowned-session" ||
                      first.state !== "open" ||
                      first.title === input.title
                    )
                      return outcomeOf(toHeld(first));

                    const renamed =
                      yield* sql<Row>`UPDATE held SET title = ${input.title}
                        WHERE id = ${first.id} RETURNING *`;

                    return {
                      ...outcomeOf(toHeld(renamed[0] ?? first)),
                      retitled: true,
                    };
                  }
                }

                const id = decodeId(yield* newId("held"));
                const at = input.at ?? (yield* DateTime.now);

                const permission =
                  input.kind === "permission" && input.choices.length === 0;

                // Its record says whose it is, never the card: with none, or
                // one that disagrees, it's the user's alone
                const request =
                  input.kind === "permission" && input.key !== undefined
                    ? yield* records.byKey(input.key)
                    : undefined;

                // A card that carries a pull request is the user's alone,
                // whatever its prompt says
                const prompt =
                  input.kind === "permission" &&
                  input.detail?.pull !== undefined &&
                  input.permission !== undefined
                    ? Struct.assign(input.permission, {
                        required: true,
                        pull: true,
                      })
                    : input.permission;

                const vouched = vouches(request?.record, prompt);

                // A request on the user's list, and one nothing lasting may
                // cover, offers once and deny alone
                const lasting =
                  permission && vouched ? request?.lasting : undefined;

                const { before, after } = choicesFor(lasting);

                // Only with the whole script on the card, to be read first
                const scripted =
                  permission &&
                  vouched &&
                  prompt?.scripts !== undefined &&
                  prompt.truncated === undefined
                    ? request?.record
                    : undefined;

                const choices = !permission
                  ? input.choices
                  : [
                      allowOnce,
                      ...(scripted?.scriptTool === undefined
                        ? []
                        : [allowScript(scripted.scriptTool)]),
                      ...before,
                      deny,
                      ...after,
                    ];

                // A pull request's own card is the user's review of its words.
                // Anything else goes to a coordinator first: General's, when
                // there's no record of it, unless it's General's own
                const asked =
                  !permission || prompt?.pull === true
                    ? undefined
                    : request?.record === undefined &&
                        first !== undefined &&
                        first !== machinesCoordinator
                      ? generalCoordinator
                      : first;

                // An older worker's prompt is the command as it came, so a
                // permission's secrets are hidden here too
                const stored = (text: string) =>
                  input.kind === "permission" ? redactSecrets(text) : text;

                // The user's alone, so the card says so and why, and every
                // surface bars it before a press. Only the server says why
                const why =
                  request?.record === undefined
                    ? "unrecorded"
                    : request.record.required === true
                      ? request.record.reason
                      : prompt?.required === true
                        ? "listed"
                        : "unrecorded";

                // What the card says when an answer it might have isn't there
                const lacking =
                  before.length + after.length === 0
                    ? `No "Always allow" or "Allow for" here: ${request?.lasting?.why ?? "Upkeep has no record of this request to check. Allow it once if you're happy with it, or deny it"}.`
                    : request?.lasting?.whyLimited === undefined
                      ? undefined
                      : `No "Allow for" here: ${request.lasting.whyLimited}.`;

                const context =
                  input.kind === "permission" && prompt !== undefined
                    ? encodeContext(
                        hideSecrets({
                          ...Struct.omit(prompt, ["reason", "noLasting"]),
                          ...(!vouched && {
                            required: true,
                            ...(why !== undefined && { reason: why }),
                          }),
                          ...(permission &&
                            vouched &&
                            lacking !== undefined && { noLasting: lacking }),
                        }),
                      )
                    : undefined;

                const recommendation =
                  input.recommendation ??
                  (permission ? "allow-once" : undefined);

                const area =
                  input.area ??
                  (input.coordinator === workCoordinator ? "work" : "personal");

                yield* sql`INSERT INTO held (
                  id, key, kind, coordinator, title, summary, recommendation,
                  choices, about, about_work, about_session, about_repo,
                  about_number, urgent, area, state, created_at, permission,
                  with_coordinator, ask_user_at
                ) VALUES (
                  ${id}, ${input.key ?? null}, ${input.kind}, ${input.coordinator},
                  ${stored(input.title)}, ${stored(input.summary)}, ${recommendation ?? null},
                  ${JSON.stringify(choices)}, ${JSON.stringify(input.about)},
                  ${input.about.work ?? null}, ${input.about.session ?? null},
                  ${input.about.repo ?? null}, ${input.about.number ?? null},
                  ${input.urgent === true ? 1 : 0}, ${area}, 'open',
                  ${DateTime.formatIso(at)},
                  ${context === undefined ? null : JSON.stringify(context)},
                  ${asked ?? null},
                  ${asked === undefined ? null : DateTime.formatIso(DateTime.addDuration(at, coordinatorTime))}
                  )`;

                // Asked before the script's answer and held after it: it's
                // covered already, so it's no card to answer
                const given =
                  scripted === undefined
                    ? undefined
                    : scripts.covering(scripted, at);

                if (given !== undefined && input.key !== undefined) {
                  yield* coverCard(input.key, given, at);
                  yield* records.coveredBy(input.key, given.standing);
                }

                const superseded: Array<Held> = [];
                const skipped: Array<string> = [];

                for (const older of input.supersedes ?? []) {
                  const rows = yield* sql<Row>`UPDATE held
                  SET state = 'superseded', superseded_by = ${id},
                  settled_at = ${DateTime.formatIso(at)}
                  WHERE id = ${older} AND state = 'open' RETURNING *`;

                  const row = rows[0];

                  if (row === undefined) skipped.push(older);
                  else superseded.push(toHeld(row));
                }

                // A repeat: the same step, kind and subject for the same
                // coordinator and repository replaces what it found last time
                // and is still open, so Decisions doesn't pile up
                if (input.about.subject !== undefined) {
                  const repeats = yield* sql<Row>`UPDATE held
                    SET state = 'superseded', superseded_by = ${id},
                    settled_at = ${DateTime.formatIso(at)}
                    WHERE state = 'open' AND id != ${id} AND kind = ${input.kind}
                    AND coordinator = ${input.coordinator}
                    AND about_repo IS ${input.about.repo ?? null}
                    AND json_extract(about, '$.subject') = ${input.about.subject}
                    RETURNING *`;

                  superseded.push(...repeats.map(toHeld));
                }

                const created = yield* find(id);

                if (created === undefined)
                  return yield* Effect.die(
                    `Held ${id} vanished after its insert`,
                  );

                if (input.detail !== undefined) {
                  const capped = capPatch(input.detail.patch);

                  yield* sql`INSERT INTO held_details (held, detail) VALUES (
                    ${id},
                    ${JSON.stringify(
                      encodeDetail({
                        ...input.detail,
                        patch: capped.patch,
                        ...(capped.partial && { partial: true }),
                      }),
                    )}
                  )`;
                }

                return {
                  held: created,
                  created: true,
                  superseded,
                  skipped,
                } satisfies Outcome;
              }),
            );

            if (result.created && result.held.withCoordinator !== undefined)
              yield* Queue.offer(waits, undefined);

            if (result.created || result.retitled)
              yield* PubSub.publish(changes, result.held);

            for (const each of result.superseded)
              yield* PubSub.publish(changes, each);

            return result;
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die));

      // An imported item (one with its own time) was held before the switch:
      // writing that now would put it in the Log on the wrong day. One a
      // script's answer covered was never held for him
      if (
        outcome.created &&
        input.at === undefined &&
        outcome.held.state === "open"
      ) {
        const { held } = outcome;

        if (held.kind === "decision" && held.recommendation === undefined)
          yield* note(
            held,
            `Held decision has no recommendation: ${held.title}`,
            {
              notable: false,
              warn: true,
            },
          );

        for (const id of outcome.skipped)
          yield* note(
            held,
            `Held couldn't supersede ${id}: not open, or unknown`,
            {
              notable: false,
              warn: true,
            },
          );

        yield* note(held, `Held for you: ${held.title}`, { notable: true });
      }

      return outcome.held;
    });

    const get = Effect.fn("Held.get")(function* (input: HeldRef) {
      const held = yield* find(input.held);

      if (held === undefined)
        return yield* new HeldNotFound({ held: input.held });

      return held;
    });

    const list = Effect.fn("Held.list")(function* (input: HeldFilter) {
      const states = input.states ?? ["open"];

      const rows = yield* sql<Row>`SELECT * FROM held WHERE ${sql.and([
        sql.in("state", states),
        ...(input.coordinator === undefined
          ? []
          : [sql`coordinator = ${input.coordinator}`]),
        ...(input.kinds === undefined ? [] : [sql.in("kind", input.kinds)]),
        ...(input.area === undefined || input.area === "all"
          ? []
          : [sql`area = ${input.area}`]),
      ])}`.pipe(Effect.catchTag("SqlError", Effect.die));

      const items = rows.map(toHeld);

      return [
        ...heldOrder(items),
        ...items
          .filter(
            (item) => item.state === "superseded" || item.state === "withdrawn",
          )
          .toSorted(newestFirst),
      ];
    });

    const factsOf = (id: string) =>
      keyOf(id).pipe(
        Effect.flatMap(records.byKey),
        Effect.map((found) => found.lasting),
      );

    /** Saves the lasting answer a card's choice asks for, if its request is still on record. */
    const keep = Effect.fnUntraced(function* (
      held: Held,
      choice: LastingChoice,
      from: "dashboard" | "inbox",
    ) {
      const lasting = yield* factsOf(held.id);

      if (lasting === undefined) return false;

      yield* standing.save({
        lasting,
        choice,
        label: held.choices.find((each) => each.id === choice)?.label ?? choice,
        from,
        held: held.id,
      });

      return true;
    });

    /** Answers an open card as a script's answer covers it, if it's still open. */
    const coverCard = (
      key: string,
      given: { readonly standing: string; readonly from: Answer["from"] },
      at: DateTime.Utc,
    ) =>
      sql<Row>`UPDATE held SET state = 'answered', answer = ${JSON.stringify(
        encodeAnswer({
          choice: "allow-once",
          from: given.from,
          standing: given.standing,
          at,
        }),
      )},
        settled_at = ${DateTime.formatIso(at)},
        with_coordinator = NULL, ask_user_at = NULL
        WHERE key = ${key} AND state = 'open' AND kind = 'permission'
        AND EXISTS (SELECT 1 FROM json_each(held.choices)
          WHERE json_extract(value, '$.id') = ${scriptChoice})
        RETURNING *`;

    /**
     * Answers each other open card of the script's tool that the answer now
     * covers, from calls made side by side. Their Log line is the answer's.
     */
    const settleScript = (session: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          for (const record of yield* records.scripted(session)) {
            const at = yield* DateTime.now;
            const given = scripts.covering(record, at);

            if (given === undefined) continue;

            const key = cardKey(record.session, record.request);

            const [row] = yield* coverCard(key, given, at).pipe(Effect.orDie);

            if (row === undefined) continue;

            yield* records.coveredBy(key, given.standing);
            yield* PubSub.publish(changes, toHeld(row));
          }
        }),
      );

    /** Answers each other open request a lasting answer now covers. */
    const settleCovered = lock.withPermit(
      Effect.gen(function* () {
        for (const request of yield* records.waiting) {
          const found = yield* standing.find(request.lasting);

          if (found === undefined) continue;

          const at = yield* DateTime.now;

          const encoded = encodeAnswer({
            choice: "allow-once",
            from: found.from,
            standing: found.id,
            at,
          });

          const [row] = yield* sql<Row>`UPDATE held
            SET state = 'answered', answer = ${JSON.stringify(encoded)},
            settled_at = ${DateTime.formatIso(at)}
            WHERE key = ${request.key} AND state = 'open'
            AND kind = 'permission' RETURNING *`.pipe(Effect.orDie);

          if (row === undefined) continue;

          yield* records.coveredBy(request.key, found.id);
          yield* standing.used(found.id);

          const held = toHeld(row);

          yield* PubSub.publish(changes, held);
          yield* note(
            held,
            `${held.title}: allowed by your lasting answer: ${found.label}`,
            {
              notable: true,
            },
          );
        }
      }),
    );

    const answer = Effect.fn("Held.answer")(function* (input: AnswerHeld) {
      let savedLate = false;

      const answered = yield* lock
        .withPermit(
          Effect.gen(function* () {
            const current = yield* find(input.held);

            if (current === undefined)
              return yield* new HeldNotFound({ held: input.held });

            if (current.state !== "open") {
              // The Inbox's late lasting answer still counts when it's wider
              // than the one that stood
              const late = input.from === "inbox" ? input.choice : undefined;

              if (
                current.answer !== undefined &&
                isLasting(late) &&
                current.choices.some((choice) => choice.id === late) &&
                isStanding({ choice: late }, current.answer)
              )
                savedLate = yield* keep(current, late, "inbox");

              return yield* settled(current);
            }

            const invalid = (message: string) =>
              new InvalidAnswer({ held: current.id, message });

            const words =
              input.choice === undefined && (input.text ?? "").trim() !== "";

            if (current.choices.length > 0) {
              if (
                !(words && takesWords(current)) &&
                !current.choices.some((choice) => choice.id === input.choice)
              )
                return yield* invalid(
                  `Answer with one of: ${current.choices.map((choice) => choice.id).join(", ")}`,
                );
            } else if (input.choice !== undefined) {
              return yield* invalid("This has no choices to answer with");
            } else if ((input.text ?? "").trim() === "") {
              return yield* invalid("Answer with some text");
            }

            if (
              current.kind === "permission" &&
              input.choice === "allow-for" &&
              input.scope === undefined
            )
              return yield* invalid(
                "Allow for needs a scope: these-repos, all-repos or globally",
              );

            const lasting =
              current.kind === "permission" && isLasting(input.choice)
                ? input.choice
                : undefined;

            const forScript =
              current.kind === "permission" && input.choice === scriptChoice;

            const source =
              input.from === "dashboard" || input.from === "inbox"
                ? input.from
                : undefined;

            if (
              (lasting !== undefined || forScript) &&
              (source === undefined ||
                input.decidedBy !== undefined ||
                input.recordedBy !== undefined)
            )
              return yield* invalid(
                forScript
                  ? "Only the user's own answer can allow a tool for the rest of a script: answer allow-once or deny"
                  : "Only the user's own answer can last: answer allow-once or deny",
              );

            const card =
              current.kind === "review" || current.permission?.pull === true
                ? (yield* stored(current.id))?.pull
                : undefined;

            if (card !== undefined) {
              const link = Option.match(config, {
                onNone: () => "",
                onSome: ({ publicUrl }) =>
                  publicUrl === ""
                    ? ""
                    : `: ${publicUrl.replace(/\/$/, "")}/?sheet=review&held=${current.id}`,
              });

              if (
                input.decidedBy !== undefined ||
                input.recordedBy !== undefined
              )
                return yield* invalid(
                  `Only the user's own answer counts for a pull request. To take it back, withdraw it${link}`,
                );

              if (input.from !== "dashboard")
                return yield* invalid(
                  `A pull request is answered on the dashboard or the phone app, never from the Inbox or a shell${link}`,
                );

              const ticked = input.ticked ?? [];

              if (
                new Set(ticked).size !== ticked.length ||
                ticked.some(
                  (line) => !card.boxes.some((box) => box.line === line),
                )
              )
                return yield* invalid("A ticked line isn't one of the boxes");

              // A hand-in is approved, and an agent's own call is allowed
              if (
                (input.choice === "approve" && input.ticked === undefined) ||
                ((input.choice === "approve" ||
                  input.choice === "allow-once") &&
                  input.seen !== seenOf(card))
              )
                return yield* invalid(
                  `Open the card to approve this: an approval carries what the card showed and the boxes ticked on it${link}`,
                );
            }

            const at = yield* DateTime.now;

            const answer: Mutable<Answer> = { from: input.from, at };

            if (input.choice !== undefined) answer.choice = input.choice;

            if (input.text !== undefined) answer.text = input.text;

            if (input.scope !== undefined) answer.scope = input.scope;

            if (card !== undefined && input.ticked !== undefined)
              answer.ticked = input.ticked;

            if (card !== undefined && input.notes !== undefined)
              answer.notes = input.notes;

            if (input.device !== undefined) answer.device = input.device;

            if (input.from === "session" && input.recordedBy !== undefined)
              answer.recordedBy = input.recordedBy;

            if (input.decidedBy !== undefined)
              answer.decidedBy = input.decidedBy;

            if (current.kind === "permission" && input.note !== undefined)
              answer.note = input.note;

            // OpenCode, and a worker that knows no other, is told once
            if (lasting !== undefined || forScript) {
              answer.choice = "allow-once";
              answer.picked = lasting ?? scriptChoice;
            }

            const facts =
              lasting === undefined ? undefined : yield* factsOf(current.id);

            if (lasting !== undefined && facts === undefined)
              return yield* invalid(
                "Its request is no longer on record, so nothing can be saved: answer allow-once or deny",
              );

            const scripted = forScript
              ? (yield* records.byKey(yield* keyOf(current.id))).record
              : undefined;

            if (forScript && scripted?.scriptTool === undefined)
              return yield* invalid(
                "Its request is no longer on record, so it can't cover the script: answer allow-once or deny",
              );

            const encoded = encodeAnswer(answer);

            const rows = yield* sql<Row>`UPDATE held
            SET state = 'answered', answer = ${JSON.stringify(encoded)},
            settled_at = ${DateTime.formatIso(at)}
            WHERE id = ${current.id} AND state = 'open' RETURNING *`.pipe(
              Effect.catchTag("SqlError", Effect.die),
            );

            const row = rows[0];

            if (row === undefined) {
              const latest = yield* find(current.id);

              if (latest === undefined)
                return yield* new HeldNotFound({ held: current.id });

              return yield* settled(latest);
            }

            const held = toHeld(row);

            if (lasting !== undefined && source !== undefined)
              yield* keep(held, lasting, source);

            if (scripted !== undefined)
              scripts.allow(scripted, held.id, input.from, at);

            yield* PubSub.publish(changes, held);

            return held;
          }),
        )
        .pipe(Effect.tapError(() => (savedLate ? settleCovered : Effect.void)));

      if (isLasting(answered.answer?.picked)) yield* settleCovered;

      const session = answered.about.session;

      if (answered.answer?.picked === scriptChoice && session !== undefined)
        yield* settleScript(session);

      const reply =
        answered.answer?.text !== undefined &&
        answered.answer.text.trim() !== ""
          ? answered.answer.text
          : undefined;

      const label =
        answered.choices.find(
          (choice) =>
            choice.id === (answered.answer?.picked ?? answered.answer?.choice),
        )?.label ??
        reply?.slice(0, 80) ??
        "";

      const recorded = recordedLine(answered.answer);
      const by = answered.answer?.decidedBy ?? answered.answer?.recordedBy;

      yield* note(
        answered,
        recorded === undefined
          ? `${input.from} answered ${answered.title}: ${label}`
          : `${answered.title}: ${recorded}${label === "" ? "" : `: ${label}`}`,
        {
          notable: true,
          ...(recorded !== undefined && {
            data: {
              held: answered.id,
              ...(by !== undefined && { session: by.session }),
            },
          }),
        },
      );

      return answered;
    });

    const withdraw = Effect.fn("Held.withdraw")(function* (
      input: WithdrawHeld,
    ) {
      const pulledBack =
        input.reason !== undefined && input.session !== undefined
          ? JSON.stringify({ reason: input.reason, session: input.session })
          : null;

      const result = yield* lock.withPermit(
        Effect.gen(function* () {
          const at = DateTime.formatIso(yield* DateTime.now);

          const rows = yield* sql<Row>`UPDATE held
            SET state = 'withdrawn', settled_at = ${at},
            pulled_back = ${pulledBack}
            WHERE id = ${input.held} AND state = 'open' RETURNING *`.pipe(
            Effect.catchTag("SqlError", Effect.die),
          );

          const row = rows[0];

          if (row !== undefined) {
            const held = toHeld(row);

            yield* PubSub.publish(changes, held);

            return { held, changed: true };
          }

          const held = yield* find(input.held);

          if (held === undefined)
            return yield* new HeldNotFound({ held: input.held });

          return { held, changed: false };
        }),
      );

      if (result.changed) {
        const pulled = pulledBackLine(result.held);

        yield* note(
          result.held,
          input.by === "him"
            ? `${result.held.title} dismissed by you`
            : pulled === undefined
              ? `Withdrew ${result.held.title}`
              : `${result.held.title}: ${pulled}`,
          {
            notable: input.by === "him" || pulled !== undefined,
            ...(result.held.pulledBack !== undefined && {
              data: {
                held: result.held.id,
                session: result.held.pulledBack.session,
              },
            }),
          },
        );
      }

      return result.held;
    });

    /** A review item's stored change, when it has one. */
    const stored = (id: string) =>
      sql<{
        readonly detail: string;
      }>`SELECT detail FROM held_details WHERE held = ${id}`.pipe(
        Effect.catchTag("SqlError", Effect.die),
        Effect.map(([row]) =>
          row === undefined ? undefined : decodeDetail(JSON.parse(row.detail)),
        ),
      );

    const detail = Effect.fn("Held.detail")(function* (input: HeldRef) {
      yield* get(input);

      return (yield* stored(input.held)) ?? null;
    });

    // One part of a card at a time, so a step and the outcome never overwrite each other
    const record = (item: Held, part: (card: PullCard) => Partial<PullCard>) =>
      lock.withPermit(
        Effect.gen(function* () {
          const kept = yield* stored(item.id);

          if (kept?.pull === undefined) return;

          yield* sql`UPDATE held_details SET detail = ${JSON.stringify(
            encodeDetail({
              ...kept,
              pull: { ...kept.pull, ...part(kept.pull) },
            }),
          )} WHERE held = ${item.id}`.pipe(
            Effect.catchTag("SqlError", Effect.die),
          );

          yield* PubSub.publish(changes, item);
        }),
      );

    const signedBy = (item: Held) =>
      item.answer?.device === undefined
        ? "on the dashboard"
        : `with the sign-in “${item.answer.device}”`;

    const pullFills = Effect.fn("Held.pullFills")(function* (input: HeldRef) {
      yield* get(input);

      return fillsFor(yield* pullCards, input.held);
    });

    const settlePull = Effect.fn("Held.settlePull")(function* (
      input: SettlePull,
    ) {
      const item = yield* get(input);
      const kept = yield* stored(item.id);
      const card = kept?.pull;

      // Only a number Upkeep itself has for that blank is taken
      const written = (
        pull: PullCard,
        cards: ReadonlyArray<Card>,
        filled: ReadonlyArray<{
          readonly name: string;
          readonly number: number;
        }>,
      ) =>
        known(cards, pull.blanks ?? []).map((blank, index) =>
          filled.some(
            (each) => each.name === blank.name && each.number === blank.number,
          )
            ? Object.assign({}, blank, { filled: true })
            : (pull.blanks?.[index] ?? blank),
        );

      // Written into one already open, once its blanks' pull request was
      if (input.filled !== undefined) {
        const cards = yield* pullCards;
        const { filled } = input;

        if (card?.outcome?._tag !== "Done") return item;

        yield* record(item, (pull) => ({
          blanks: written(pull, cards, filled),
        }));

        for (const { name, number } of filled)
          if (
            card.blanks?.some(
              (blank) => blank.name === name && blank.filled !== true,
            )
          )
            yield* note(
              item,
              `Filled the blank ${name} of ${card.repo}#${card.outcome.number} with #${number}, approved ${signedBy(item)}`,
              { notable: true, data: { held: item.id } },
            );

        return item;
      }

      // Once only: the first outcome stands
      if (
        kept === undefined ||
        card === undefined ||
        card.outcome !== undefined ||
        item.state !== "answered" ||
        item.answer?.choice !== "approve"
      )
        return item;

      if (input.step !== undefined) {
        const at = yield* DateTime.now;
        const { step, url } = input;

        yield* record(item, ({ steps }) => ({
          steps: {
            [step]: at,
            ...(url !== undefined && { url }),
            // The first time a step was done is when it was done
            ...steps,
          },
        }));

        return item;
      }

      const { done, again } = input;

      if (done !== undefined) {
        const at = yield* DateTime.now;
        const { filled, ...opened } = done;
        const cards = filled === undefined ? [] : yield* pullCards;

        yield* record(item, (pull) => ({
          outcome: PullOutcome.cases.Done.make({ ...opened, at }),
          ...(filled !== undefined && {
            blanks: written(pull, cards, filled),
          }),
        }));

        yield* note(
          item,
          `${card.number === undefined ? "Opened" : "Edited"} ${card.repo}#${done.number}, approved ${signedBy(item)}: ${done.url}${done.note === undefined ? "" : `. ${done.note}`}`,
          {
            notable: true,
            warn: done.note !== undefined,
            data: { held: item.id },
          },
        );

        return item;
      }

      if (again === undefined) return item;

      const gathered = again.gathered;

      // Nothing of the last try goes with it: boxes start empty again
      const { steps: _steps, others: _others, from: _from, ...last } = card;
      const read = gathered?.card ?? card;

      const next: PullCard = {
        ...last,
        ...(read.from !== undefined && { from: read.from }),
        ...(read.mergeBase !== undefined && { mergeBase: read.mergeBase }),
        ...(read.files !== undefined && { files: read.files }),
        ...(read.before !== undefined && { before: read.before }),
        ...(gathered?.card.others !== undefined && {
          others: gathered.card.others,
        }),
        why: again.why,
        replaces: item.id,
      };

      // The explanation's notes are on the diff's lines, so it goes with them
      const { explained, ...rest } = kept;
      const moved = gathered !== undefined && gathered.diff !== kept.diff;

      const held = yield* hold({
        key: `pull-again:${item.id}`,
        kind: "review",
        coordinator: item.coordinator,
        about: item.about,
        ...pullFace(next),
        detail: {
          ...rest,
          ...(!moved && explained !== undefined && { explained }),
          ...(gathered !== undefined && {
            commits: gathered.commits,
            patch: gathered.diff,
            diff: gathered.diff,
          }),
          pull: next,
        },
      });

      yield* record(item, () => ({
        outcome: PullOutcome.cases.Again.make({
          held: held.id,
          why: again.why,
        }),
      }));

      return held;
    });

    const inboxPayload = Effect.fn("Held.inboxPayload")(function* (
      input: HeldRef,
    ): Effect.fn.Return<InboxPayload, HeldNotFound> {
      const held = yield* get(input);

      const thread =
        held.about.work === undefined
          ? undefined
          : yield* work.get({ work: held.about.work }).pipe(
              Effect.map((found) => found.thread),
              Effect.catchTag("WorkNotFound", () => Effect.succeed(undefined)),
            );

      const reviewDetail =
        held.kind === "review" ? yield* detail(input) : undefined;

      const reviewNotes = reviewDetail?.reviewNotes;

      const payload: Mutable<InboxPayload> = {
        held: held.id,
        subject: held.title,
        body: inboxBody(held, reviewNotes, reviewDetail?.heldBecause),
      };

      if (thread !== undefined) payload.thread = thread;

      return payload;
    });

    const markSent = Effect.fn("Held.markSent")(function* (input: MarkSent) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const rows = yield* sql<Row>`UPDATE held
            SET sent_thread = ${input.thread}, sent_message = ${input.message}
            WHERE id = ${input.held}
              AND (sent_thread IS NULL OR ${input.replace === true ? 1 : 0})
            RETURNING *`.pipe(Effect.catchTag("SqlError", Effect.die));

          const row = rows[0];

          if (row !== undefined) {
            const held = toHeld(row);

            yield* PubSub.publish(changes, held);

            return held;
          }

          const held = yield* find(input.held);

          if (held === undefined)
            return yield* new HeldNotFound({ held: input.held });

          return held;
        }),
      );
    });

    // A settled item's change is kept for a month, then pruned: it was only for looking at and landing
    const pruneDetails = Effect.gen(function* () {
      const now = yield* DateTime.now;

      const cutoff = DateTime.formatIso(
        DateTime.subtract(now, { days: detailsKeptDays }),
      );

      yield* sql`DELETE FROM held_details WHERE held IN (
        SELECT id FROM held WHERE state != 'open'
        AND COALESCE(json_extract(answer, '$.at'), created_at) < ${cutoff}
      )`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Pruning old review details failed", cause),
      ),
    );

    yield* pruneDetails.pipe(
      Effect.repeat(Schedule.spaced(Duration.days(1))),
      Effect.forkScoped,
    );

    const settledRequest = Effect.fn("Held.settled")(function* (
      input: SettledPermission,
    ) {
      // Its script went with it
      if (input.endedBy === "stopped" || input.sessionEnded !== undefined)
        scripts.forget(input.session);

      const rows = yield* sql<Row>`SELECT * FROM held
        WHERE key = ${cardKey(input.session, input.request)}`.pipe(
        Effect.orDie,
      );

      const card = rows[0] === undefined ? undefined : toHeld(rows[0]);

      const covered = yield* records.byKey(
        cardKey(input.session, input.request),
      );

      // Allowed by a lasting answer, unless someone answered its card first
      const ending: Ending =
        covered.standing !== undefined &&
        input.reply === "once" &&
        (card?.answer === undefined || card.answer.standing !== undefined)
          ? {
              event: "answered",
              answer: "once",
              answeredBy: "rule",
              via: "upkeep",
              standing: covered.standing,
            }
          : endingOf(input, card?.answer);

      yield* records.end(input.session, input.request, ending);

      if (card === undefined || card.state !== "open") return;

      const gone = withdraw({ held: card.id }).pipe(Effect.asVoid);

      yield* (
        input.reply === undefined
          ? gone
          : answer({
              held: card.id,
              choice: choiceFor[input.reply],
              from: "opencode",
            }).pipe(
              Effect.asVoid,
              // A card that doesn't offer what OpenCode was told
              Effect.catchTag("InvalidAnswer", () => gone),
            )
      ).pipe(
        // Someone got there first, and theirs stands
        Effect.catchTags({
          AlreadyAnswered: () => Effect.void,
          HeldClosed: () => Effect.void,
          HeldNotFound: () => Effect.void,
        }),
      );
    });

    /** Writes a change to a permission a coordinator still has, and publishes it. */
    const moved = (change: Effect.Effect<ReadonlyArray<Row>, SqlError>) =>
      lock.withPermit(
        Effect.gen(function* () {
          const [row] = yield* change.pipe(Effect.orDie);

          if (row === undefined) return undefined;

          const held = toHeld(row);

          yield* PubSub.publish(changes, held);

          return held;
        }),
      );

    const passOn = Effect.fn("Held.passOn")(function* (
      held: HeldId,
      reason: string,
      by?: Recorder,
    ) {
      const passed = {
        reason: redactSecrets(reason),
        at: DateTime.formatIso(yield* DateTime.now),
        ...(by !== undefined && { by }),
      };

      return yield* moved(
        sql<Row>`UPDATE held SET with_coordinator = NULL, ask_user_at = NULL,
          passed_on = ${JSON.stringify(passed)}
          WHERE id = ${held} AND state = 'open'
          AND with_coordinator IS NOT NULL RETURNING *`,
      );
    });

    const handOn = (held: HeldId, coordinator: CoordinatorId) =>
      moved(
        sql<Row>`UPDATE held SET with_coordinator = ${coordinator}
          WHERE id = ${held} AND state = 'open'
          AND with_coordinator IS NOT NULL RETURNING *`,
      );

    /** Denies one no coordinator answered: it's never passed to the user. */
    const denyUnanswered = Effect.fnUntraced(function* (held: HeldId) {
      const at = yield* DateTime.now;

      const answer = encodeAnswer({
        choice: "deny",
        text: `Nobody answered this within ${Duration.toMinutes(coordinatorTime)} minutes, so it's denied. Leave that step out, carry on with the rest of your task, and tell your coordinator.`,
        // Any source but OpenCode's own, so the worker replies to the prompt
        from: "cli",
        standing: noAnswer,
        at,
      });

      const denied = yield* moved(
        sql<Row>`UPDATE held SET state = 'answered',
          answer = ${JSON.stringify(answer)},
          settled_at = ${DateTime.formatIso(at)},
          with_coordinator = NULL, ask_user_at = NULL
          WHERE id = ${held} AND state = 'open'
          AND with_coordinator IS NOT NULL RETURNING *`,
      );

      if (denied !== undefined)
        yield* note(
          denied,
          `${denied.title}: ${recordedLine(denied.answer) ?? ""}`,
          {
            notable: true,
          },
        );
    });

    // The time is kept in the row, so a restart neither loses it nor starts it again
    const denyLate = Effect.gen(function* () {
      const late = yield* sql<{ readonly id: string }>`SELECT id FROM held
        WHERE state = 'open' AND ask_user_at <= ${DateTime.formatIso(yield* DateTime.now)}`;

      for (const { id } of late) yield* denyUnanswered(decodeId(id));

      // Each has the same time, so none held from now on is due before these
      const [next] = yield* sql<{
        readonly at: string | null;
      }>`SELECT MIN(ask_user_at) AS at FROM held WHERE state = 'open'`;

      if (next === undefined || next.at === null)
        return yield* Queue.take(waits);

      yield* Effect.sleep(
        Duration.millis(
          Date.parse(next.at) - DateTime.toEpochMillis(yield* DateTime.now),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Denying unanswered permissions failed", cause).pipe(
          Effect.andThen(Effect.sleep(retryAfter)),
        ),
      ),
    );

    // An older server's open requests are judged before anyone can answer them
    yield* records.rejudge;

    /** Their cards, brought into line: the user's own are marked so. */
    const bringIntoLine = Effect.gen(function* () {
      const rows = yield* sql<
        Row & { readonly theirs: number }
      >`SELECT held.*, asked.required AS theirs FROM held
        JOIN permission_records AS asked
        ON held.key = 'permission:' || asked.session || ':' || asked.request
        WHERE held.state = 'open' AND held.kind = 'permission'
        AND asked.ended IS NULL AND (asked.required = 1
          OR CASE WHEN json_valid(asked.asked)
            THEN json_array_length(asked.asked, '$.save') END = 0)`.pipe(
        Effect.orDie,
      );

      for (const row of rows) {
        const held = toHeld(row);
        const theirs = row.theirs === 1;

        const choices = held.choices.filter(
          (choice) =>
            choice.id === "allow-once" || !choice.id.startsWith("allow-"),
        );

        if (
          choices.length === held.choices.length &&
          (!theirs || held.permission?.required === true)
        )
          continue;

        const permission =
          theirs && held.permission !== undefined
            ? JSON.stringify(
                encodeContext({ ...held.permission, required: true }),
              )
            : row.permission;

        yield* moved(
          sql<Row>`UPDATE held SET choices = ${JSON.stringify(choices)},
            permission = ${permission}
            WHERE id = ${row.id} AND state = 'open' RETURNING *`,
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Bringing permission cards into line failed", cause),
      ),
    );

    // Work done is work whose answers end, even if it's opened again before
    // anything else asks
    yield* work.changes().pipe(
      Stream.filter((changed) => changed.state === "done"),
      Stream.runForEach(() => standing.sweep),
      Effect.forkScoped,
    );

    // Waits first, so the Inbox and the notifications are listening by then
    yield* Effect.sleep(retryAfter).pipe(
      Effect.andThen(bringIntoLine),
      Effect.andThen(Effect.forever(denyLate)),
      Effect.forkScoped,
    );

    const askedRequest = Effect.fn("Held.asked")(function* (
      input: RecordedPermission,
    ) {
      const lasting = yield* lastingOf(input);
      const found = yield* standing.find(lasting);

      // A script's answer judges each later call afresh, from the whole of it
      const covered =
        found?.id ??
        (offersScript(input)
          ? scripts.covering(input, yield* DateTime.now)?.standing
          : undefined);

      yield* records.asked(input, lasting, covered);

      if (covered === undefined) return {};

      if (found !== undefined) yield* standing.used(found.id);

      return { standing: covered };
    });

    const service = Service.of({
      asked: askedRequest,
      settled: settledRequest,
      records: records.list,
      standing: standing.list,
      removeStanding: (input) => standing.remove(input.standing),
      hold,
      get,
      list,
      answer,
      withdraw,
      detail,
      settlePull,
      pullFills,
      inboxPayload,
      markSent,
      changes: () => Stream.fromPubSub(changes),
    });

    return Context.make(Service, service).pipe(
      Context.add(Asking, {
        hold,
        known: (key) =>
          sql`SELECT 1 FROM held WHERE key = ${key}`.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
        passOn,
        handOn,
        theirs,
        barred: isBarred,
        keyOf,
        parentOf: (key) =>
          records.byKey(key).pipe(Effect.map(({ record }) => record?.parent)),
        asksFor: (key, pull) =>
          records.byKey(key).pipe(
            Effect.map(({ record }) => asksFor(record, pull)),
            Effect.orDie,
          ),
        often: records.often,
        endScripts: (session) => Effect.sync(() => scripts.forget(session)),
      }),
    );
  }),
);
