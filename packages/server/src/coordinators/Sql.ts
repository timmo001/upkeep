/**
 * The Coordinators service over SQL: the seven records, routing, the messages
 * between coordinators, briefs and fresh sessions. It owns `coordinators`,
 * `coordinator_messages` and `coordinator_tiles` and nothing else reads them.
 *
 * Each write that must not interleave (a decline, an accept, a send's chain)
 * runs in one transaction that only touches these tables. What other
 * services do (Work moves, Held, wakes, log rows, change events) happens
 * after the transaction commits, so a slow neighbour never holds the store
 * and `changes` only ever shows committed rows.
 */
import { RequestFileId } from "@upkeep/api/files";
import {
  AlreadyDeclined,
  type AttachSession,
  CannotRetire,
  CannotSleep,
  type CheckpointRequest,
  Coordinator,
  CoordinatorChange,
  CoordinatorExists,
  BadMachineList,
  CoordinatorNotFound,
  type CoordinatorRef,
  CoordinatorRetired,
  type Decline,
  type FreshSession,
  Message,
  MessageClosed,
  MessageNotFound,
  type MessageRef,
  type MessagesOf,
  type NewCoordinator,
  Remit,
  RemitClash,
  type Reply,
  type Retire,
  type SleepRequest,
  type RouteSubject,
  type Send,
  type SetStatus,
  Tile,
  type UpdateCoordinator,
} from "@upkeep/api/coordinators/Schema";
import { Service } from "@upkeep/api/coordinators/Service";
import { renderBrief, type Unrendered } from "@upkeep/api/coordinators/brief";
import { checkpointExpiry } from "@upkeep/api/coordinators/checkpoint";
import { route } from "@upkeep/api/coordinators/route";
import { remitRepos } from "@upkeep/api/coordinators/repos";
import { gridOf, keptOf, liveOf } from "@upkeep/api/coordinators/tiles";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import {
  CoordinatorId,
  MachineId,
  MessageId,
  SessionId,
  type WikiPath,
  type WorkId,
} from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import { NoRunner } from "@upkeep/api/sessions/Schema";
import * as Work from "@upkeep/api/work/Service";
import {
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  PubSub,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { newId } from "../store/ids.ts";
import { firstClash } from "./clash.ts";
import { CoordinatorHooks, type StartFresh, type WakeUp } from "./Hooks.ts";
import { closurePrompt, promptFor } from "./prompt.ts";
import { seeds } from "./seed.ts";
import { wakeText } from "./wake.ts";

interface CoordinatorRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly remit: string;
  readonly session: string | null;
  readonly state: string;
  readonly successor: string | null;
  readonly position: number;
  readonly checkpoint_pending_at: string | null;
  readonly checkpoint_reason: string | null;
  readonly last_checkpoint_at: string | null;
  readonly checkpoints_since: string | null;
  readonly worker_machines: string | null;
  readonly asleep_at: string | null;
}

interface MessageRow {
  readonly id: string;
  readonly kind: string;
  readonly from_id: string;
  readonly to_id: string;
  readonly work: string | null;
  readonly body: string;
  readonly wiki: string;
  readonly reply_to: string | null;
  readonly state: string;
  readonly declined: string | null;
  readonly read: number;
  readonly at: string;
  readonly chain: string;
}

interface NewMessage {
  readonly id: MessageId;
  readonly kind: "handover" | "fyi" | "ask" | "reply";
  readonly from: CoordinatorId;
  readonly to: CoordinatorId;
  readonly work: WorkId | undefined;
  readonly body: string;
  readonly wiki: ReadonlyArray<WikiPath>;
  readonly replyTo: MessageId | undefined;
  readonly state: "open" | "answered";
  readonly at: string;
  readonly chain: string;
}

const openStates = ["backlog", "todo", "in-progress", "review"] as const;

/** The most held items a brief lists. */
const briefHeldCap = 10;

/** The kinds a brief lists first, in this order, before the rest: what broke or waits on the user. */
const briefFirst: ReadonlyArray<HeldItem["kind"]> = [
  "failure",
  "permission",
  "asks-you",
  "unowned-session",
];

/** A fresh start, asked for or made by something sent to a sleeping coordinator. */
type Starting = Omit<FreshSession, "reason"> & {
  readonly reason: StartFresh["reason"];
};

const briefKind = (item: HeldItem) => {
  const rank = briefFirst.indexOf(item.kind);

  return rank === -1 ? briefFirst.length : rank;
};

const general = CoordinatorId.make("general");

/** How long an area coordinator sits idle before it's put to sleep, and how often that's looked for. */
export const sleepAfter = Duration.minutes(15);
export const sleepSweep = Duration.minutes(3);

const decodeCoordinator = Schema.decodeUnknownSync(Coordinator);
const decodeMessage = Schema.decodeUnknownSync(Message);

const decodeJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Unknown),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const encodeRemit = Schema.encodeSync(Schema.fromJsonString(Remit));

/** An empty list is stored as none. */
const encodeMachines = (machines: ReadonlyArray<string> | undefined) =>
  machines === undefined || machines.length === 0
    ? null
    : JSON.stringify(machines);

const tilesJson = Schema.fromJsonString(Schema.Array(Tile));
const decodeTiles = Schema.decodeUnknownSync(tilesJson);
const encodeTiles = Schema.encodeSync(tilesJson);

const decodeDeclined = Schema.decodeUnknownSync(
  Schema.Struct({ by: CoordinatorId, reason: Schema.NonEmptyString }),
);

const present = (entries: ReadonlyArray<readonly [string, unknown]>) =>
  Object.fromEntries(entries.filter(([, value]) => value !== null));

const coordinatorOf = (row: CoordinatorRow): Coordinator =>
  decodeCoordinator(
    present([
      ["id", row.id],
      ["name", row.name],
      ["description", row.description],
      ["remit", decodeJson(row.remit)],
      ["session", row.session],
      ["state", row.state],
      ["successor", row.successor],
      ["asleepAt", row.asleep_at],
      [
        "workerMachines",
        row.worker_machines === null ? null : decodeJson(row.worker_machines),
      ],
      [
        "checkpoint",
        row.checkpoint_pending_at === null &&
        row.last_checkpoint_at === null &&
        row.checkpoints_since === null
          ? null
          : present([
              [
                "pending",
                row.checkpoint_pending_at === null
                  ? null
                  : {
                      at: row.checkpoint_pending_at,
                      reason: row.checkpoint_reason,
                    },
              ],
              ["lastAt", row.last_checkpoint_at],
              ["since", row.checkpoints_since],
            ]),
      ],
    ]),
  );

const messageOf = (row: MessageRow): Message =>
  decodeMessage(
    present([
      ["id", row.id],
      ["kind", row.kind],
      ["from", row.from_id],
      ["to", row.to_id],
      ["work", row.work],
      ["body", row.body],
      ["wiki", decodeJson(row.wiki)],
      ["replyTo", row.reply_to],
      ["state", row.state],
      ["declined", row.declined === null ? null : decodeJson(row.declined)],
      ["read", row.read !== 0],
      ["at", row.at],
    ]),
  );

const excerpt = (text: string) => text.replaceAll(/\s+/g, " ").slice(0, 120);

/** "Declined by X: why", for a row that was declined. */
const reasonLine = (row: { readonly declined: string | null }) => {
  const declined = decodeDeclined(decodeJson(row.declined));

  return `Declined by ${declined.by}: ${declined.reason}`;
};

const retiredError = (id: CoordinatorId, successor: string | null) =>
  new CoordinatorRetired(
    successor === null
      ? { coordinator: id }
      : { coordinator: id, successor: CoordinatorId.make(successor) },
  );

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const works = yield* Work.Service;
    const held = yield* Held.Service;
    const hooks = yield* CoordinatorHooks;

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<CoordinatorChange>(),
      PubSub.shutdown,
    );

    const publishCoordinator = (coordinator: Coordinator) =>
      PubSub.publish(
        pubsub,
        CoordinatorChange.cases.Coordinator.make({ coordinator }),
      );

    const publishMessage = (message: Message) =>
      PubSub.publish(pubsub, CoordinatorChange.cases.Message.make({ message }));

    const coordinatorRow = Effect.fnUntraced(function* (id: string) {
      const rows =
        yield* sql<CoordinatorRow>`SELECT * FROM coordinators WHERE id = ${id}`;

      return rows[0];
    });

    const requireCoordinator = Effect.fnUntraced(function* (id: CoordinatorId) {
      const row = yield* coordinatorRow(id);

      if (row === undefined) {
        return yield* new CoordinatorNotFound({ coordinator: id });
      }

      return row;
    });

    const allRows = sql<CoordinatorRow>`SELECT * FROM coordinators
      ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, position, id`;

    const activeCoordinators = allRows.pipe(
      Effect.map((rows) =>
        rows.map(coordinatorOf).filter((c) => c.state === "active"),
      ),
    );

    const messageRow = Effect.fnUntraced(function* (id: MessageId) {
      const rows =
        yield* sql<MessageRow>`SELECT * FROM coordinator_messages WHERE id = ${id}`;

      const row = rows[0];

      if (row === undefined) return yield* new MessageNotFound({ message: id });

      return row;
    });

    /** A row this call just wrote: it being gone is a defect, not a typed error. */
    const storedMessage = (id: MessageId) =>
      messageRow(id).pipe(Effect.catchTag("MessageNotFound", Effect.die));

    const storedCoordinator = (id: CoordinatorId) =>
      requireCoordinator(id).pipe(
        Effect.catchTag("CoordinatorNotFound", Effect.die),
      );

    const nameOf = Effect.fnUntraced(function* (id: string) {
      const row = yield* coordinatorRow(id);

      return row?.name ?? id;
    });

    const talk = (
      text: string,
      coordinator: CoordinatorId,
      extra: { readonly message?: MessageId; readonly work?: WorkId } = {},
    ) =>
      log.append(
        Object.assign(
          {
            kind: "talk" as const,
            text,
            notable: true,
            level: "info" as const,
            coordinator,
          },
          extra,
        ),
      );

    /** The notable talk row every message makes, from the sender. */
    const announce = Effect.fnUntraced(function* (message: Message) {
      const from = yield* nameOf(message.from);
      const to = yield* nameOf(message.to);
      const text = excerpt(message.body);

      const line = {
        handover: `${from} handed over ${message.work ?? "work"} to ${to}: ${text}`,
        ask: `${from} asked ${to}: ${text}`,
        reply: `${from} replied to ${to}: ${text}`,
        fyi: `${from} sent ${to} an FYI: ${text}`,
      }[message.kind];

      yield* message.work === undefined
        ? talk(line, message.from, { message: message.id })
        : talk(line, message.from, {
            message: message.id,
            work: message.work,
          });
    });

    const insertMessage = (message: NewMessage) =>
      sql`INSERT INTO coordinator_messages
        (id, kind, from_id, to_id, work, body, wiki, reply_to, state, declined, read, at, chain)
        VALUES (${message.id}, ${message.kind}, ${message.from}, ${message.to}, ${message.work ?? null},
          ${message.body}, ${encodeJson(message.wiki)}, ${message.replyTo ?? null}, ${message.state}, NULL, 0,
          ${message.at}, ${message.chain})`;

    const moveWork = Effect.fnUntraced(function* (
      work: WorkId,
      coordinator: CoordinatorId,
    ) {
      yield* works.update({ work, patch: { coordinator } }).pipe(
        Effect.catchTag("WorkNotFound", () => Effect.void),
        Effect.orDie,
      );
    });

    const startedAt = DateTime.formatIso(yield* DateTime.now);

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* Effect.forEach(
            seeds,
            (coordinator, index) =>
              sql`INSERT INTO coordinators (id, name, description, remit, session, state, successor, position)
              VALUES (${coordinator.id}, ${coordinator.name}, ${coordinator.description},
                ${encodeRemit(coordinator.remit)}, NULL, 'active', NULL, ${index})
              ON CONFLICT (id) DO NOTHING`,
            { discard: true },
          );

          yield* sql`UPDATE coordinators SET checkpoints_since = ${startedAt}
            WHERE checkpoints_since IS NULL`;
        }),
      )
      .pipe(Effect.catchTag("SqlError", Effect.die));

    /** The grid for a coordinator: the server's status rows, then the ones it set that still last. */
    const tilesOf = Effect.fnUntraced(function* (coordinator: Coordinator) {
      const rows = yield* sql<{
        readonly tiles: string;
      }>`SELECT tiles FROM coordinator_tiles WHERE coordinator = ${coordinator.id}`;

      const stored = rows[0]?.tiles;
      const decoded = stored === undefined ? [] : decodeTiles(stored);
      const own = liveOf(decoded, yield* DateTime.now);

      // Matched on what was read, so a set made since then is left alone
      if (stored !== undefined && own.length < decoded.length) {
        yield* own.length === 0
          ? sql`DELETE FROM coordinator_tiles
              WHERE coordinator = ${coordinator.id} AND tiles = ${stored}`
          : sql`UPDATE coordinator_tiles SET tiles = ${encodeTiles(own)}
              WHERE coordinator = ${coordinator.id} AND tiles = ${stored}`;
      }

      return gridOf(
        yield* hooks.serverTiles(
          coordinator,
          own.filter((tile) => tile.kind === "running"),
        ),
        own,
      );
    });

    const list = Effect.fn("Coordinators.list")(function* () {
      return (yield* allRows).map(coordinatorOf);
    });

    const get = Effect.fn("Coordinators.get")(function* (
      input: CoordinatorRef,
    ) {
      return coordinatorOf(yield* requireCoordinator(input.coordinator));
    });

    /** Refuses a list naming a machine Upkeep doesn't know, or one twice. */
    const checkMachines = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      list: ReadonlyArray<MachineId> | undefined,
    ) {
      if (list === undefined || list.length === 0) return;

      const known = new Set((yield* hooks.machines).map((each) => each.id));

      for (const [index, machine] of list.entries()) {
        const repeated = list.indexOf(machine) !== index;

        if (repeated || !known.has(machine))
          return yield* new BadMachineList({
            coordinator,
            machine,
            reason: repeated ? "repeated" : "unknown",
          });
      }
    });

    const create = Effect.fn("Coordinators.create")(function* (
      input: NewCoordinator,
    ) {
      yield* checkMachines(input.id, input.workerMachines);

      const created = yield* sql.withTransaction(
        Effect.gen(function* () {
          if ((yield* coordinatorRow(input.id)) !== undefined) {
            return yield* new CoordinatorExists({ coordinator: input.id });
          }

          const clash = firstClash(
            input.id,
            input.remit,
            (yield* allRows).map(coordinatorOf),
          );

          if (clash) {
            return yield* new RemitClash({ coordinator: input.id, ...clash });
          }

          const positions = yield* sql<{
            readonly next: number;
          }>`SELECT COALESCE(MAX(position), -1) + 1 AS next FROM coordinators`;

          yield* sql`INSERT INTO coordinators (id, name, description, remit, session, state, successor, position, checkpoints_since, worker_machines)
            VALUES (${input.id}, ${input.name}, ${input.description}, ${encodeRemit(input.remit)},
              NULL, 'active', NULL, ${positions[0]?.next ?? 0}, ${DateTime.formatIso(yield* DateTime.now)},
              ${encodeMachines(input.workerMachines)})`;

          return coordinatorOf(yield* storedCoordinator(input.id));
        }),
      );

      yield* publishCoordinator(created);
      yield* talk(`Added coordinator ${created.name}`, created.id);

      return created;
    });

    const update = Effect.fn("Coordinators.update")(function* (
      input: UpdateCoordinator,
    ) {
      yield* checkMachines(input.coordinator, input.workerMachines);

      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const before = coordinatorOf(
            yield* requireCoordinator(input.coordinator),
          );

          if (input.remit !== undefined && before.state === "active") {
            const clash = firstClash(
              before.id,
              input.remit,
              (yield* allRows).map(coordinatorOf),
            );

            if (clash) {
              return yield* new RemitClash({
                coordinator: before.id,
                ...clash,
              });
            }
          }

          const name = input.name ?? before.name;
          const description = input.description ?? before.description;
          const remit = input.remit ?? before.remit;

          const machines = encodeMachines(
            input.workerMachines ?? before.workerMachines,
          );

          const changed = [
            name === before.name ? undefined : "name",
            description === before.description ? undefined : "description",
            encodeRemit(remit) === encodeRemit(before.remit)
              ? undefined
              : "remit",
            machines === encodeMachines(before.workerMachines)
              ? undefined
              : "worker machines",
          ].filter((key) => key !== undefined);

          yield* sql`UPDATE coordinators
            SET name = ${name}, description = ${description}, remit = ${encodeRemit(remit)},
              worker_machines = ${machines}
            WHERE id = ${before.id}`;

          return {
            coordinator: coordinatorOf(yield* requireCoordinator(before.id)),
            changed,
          };
        }),
      );

      if (result.changed.length > 0) {
        yield* publishCoordinator(result.coordinator);
        yield* talk(
          `Updated ${result.coordinator.name}: ${result.changed.join(", ")}`,
          result.coordinator.id,
        );
      }

      return result.coordinator;
    });

    const routeSubject = Effect.fn("Coordinators.route")(function* (
      subject: RouteSubject,
    ) {
      const coordinators = yield* activeCoordinators;

      const found =
        subject.work === undefined
          ? undefined
          : yield* works
              .get({ work: subject.work })
              .pipe(
                Effect.catchTag("WorkNotFound", () =>
                  Effect.succeed(undefined),
                ),
              );

      const openWork =
        found === undefined || found.state === "done"
          ? []
          : [
              {
                work: found.id,
                coordinator: found.coordinator,
                repos: found.repos,
              },
            ];

      return route({ subject, coordinators, openWork });
    });

    const send = Effect.fn("Coordinators.send")(function* (input: Send) {
      const id = MessageId.make(yield* newId("msg"));
      const at = DateTime.formatIso(input.at ?? (yield* DateTime.now));

      const message = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* requireCoordinator(input.from);

          const to = yield* requireCoordinator(input.to);

          if (to.state === "retired") {
            return yield* retiredError(input.to, to.successor);
          }

          let chain: string = id;

          if (input.kind === "handover" && input.work !== undefined) {
            const prior = yield* sql<{
              readonly chain: string;
              readonly state: string;
            }>`SELECT chain, state FROM coordinator_messages
              WHERE kind = 'handover' AND from_id = ${input.from} AND work = ${input.work}
              ORDER BY at DESC, rowid DESC LIMIT 1`;

            const latest = prior[0];

            if (latest !== undefined && latest.state !== "accepted") {
              chain = latest.chain;
            }
          }

          yield* insertMessage({
            id,
            kind: input.kind,
            from: input.from,
            to: input.to,
            work: input.work,
            body: input.body,
            wiki: input.wiki ?? [],
            replyTo: undefined,
            state: "open",
            at,
            chain,
          });

          return messageOf(yield* storedMessage(id));
        }),
      );

      yield* publishMessage(message);
      yield* announce(message);

      if (message.kind !== "fyi") {
        yield* hooks.wake({
          coordinator: message.to,
          reason: message.kind === "ask" ? "ask" : "handover",
          message: wakeText(message),
        });
      }

      return message;
    });

    const reply = Effect.fn("Coordinators.reply")(function* (input: Reply) {
      const id = MessageId.make(yield* newId("msg"));
      const at = DateTime.formatIso(yield* DateTime.now);

      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const original = messageOf(yield* messageRow(input.message));

          if (original.state !== "open" || original.kind === "reply") {
            return yield* new MessageClosed({
              message: original.id,
              state: original.state,
            });
          }

          if (original.kind === "ask") {
            yield* sql`UPDATE coordinator_messages SET state = 'answered' WHERE id = ${original.id}`;
          }

          yield* insertMessage({
            id,
            kind: "reply",
            from: input.from,
            to: original.from,
            work: original.work,
            body: input.body,
            wiki: [],
            replyTo: original.id,
            state: "answered",
            at,
            chain: id,
          });

          return {
            original: messageOf(yield* messageRow(original.id)),
            reply: messageOf(yield* messageRow(id)),
          };
        }),
      );

      if (result.original.state !== "open") {
        yield* publishMessage(result.original);
      }

      yield* publishMessage(result.reply);
      yield* announce(result.reply);
      yield* hooks.wake({
        coordinator: result.reply.to,
        reason: "reply",
        message: result.reply.body,
      });

      return result.reply;
    });

    const accept = Effect.fn("Coordinators.accept")(function* (
      input: MessageRef,
    ) {
      const accepted = yield* sql.withTransaction(
        Effect.gen(function* () {
          const message = messageOf(yield* messageRow(input.message));

          if (message.state !== "open") {
            return yield* new MessageClosed({
              message: message.id,
              state: message.state,
            });
          }

          yield* sql`UPDATE coordinator_messages SET state = 'accepted' WHERE id = ${message.id}`;

          return messageOf(yield* messageRow(message.id));
        }),
      );

      if (accepted.kind === "handover" && accepted.work !== undefined) {
        yield* moveWork(accepted.work, accepted.to);
      }

      yield* publishMessage(accepted);

      return accepted;
    });

    /** The decision for the user when General declines a handover. */
    const holdDecision = Effect.fnUntraced(function* (
      message: Message,
      reason: string,
    ) {
      const active = yield* activeCoordinators;

      yield* held.hold({
        key: `decline:${message.id}`,
        kind: "decision",
        coordinator: general,
        title: `Who takes ${message.work ?? "this handover"} from ${yield* nameOf(message.from)}?`,
        summary: [message.body, `Declined by ${general}: ${reason}`].join(
          "\n\n",
        ),
        recommendation: active.some((c) => c.id === message.from)
          ? message.from
          : "keep",
        choices: [
          ...active.map((c) => ({ id: c.id, label: c.name })),
          { id: "keep", label: "Keep it where it is" },
        ],
        about: message.work === undefined ? {} : { work: message.work },
      });
    });

    const decline = Effect.fn("Coordinators.decline")(function* (
      input: Decline,
    ) {
      const forwardedId = MessageId.make(yield* newId("msg"));
      const at = DateTime.formatIso(yield* DateTime.now);

      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* messageRow(input.message);
          const message = messageOf(row);

          if (message.kind !== "handover") {
            return yield* new MessageClosed({
              message: message.id,
              state: message.state,
            });
          }

          if (message.state === "declined") {
            return yield* new AlreadyDeclined({ message: message.id });
          }

          if (message.state !== "open") {
            return yield* new MessageClosed({
              message: message.id,
              state: message.state,
            });
          }

          const declined = encodeJson({ by: input.by, reason: input.reason });

          const earlier = yield* sql<{
            readonly declined: string | null;
          }>`SELECT declined FROM coordinator_messages
            WHERE chain = ${row.chain} AND kind = 'handover' AND id != ${message.id}
              AND state IN ('declined', 'bounced')
            ORDER BY at, rowid`;

          if (input.by === general) {
            yield* sql`UPDATE coordinator_messages SET state = 'declined', declined = ${declined} WHERE id = ${message.id}`;

            return {
              kind: "held" as const,
              message: messageOf(yield* messageRow(message.id)),
            };
          }

          if (message.work !== undefined && earlier.length === 0) {
            yield* sql`UPDATE coordinator_messages SET state = 'declined', declined = ${declined} WHERE id = ${message.id}`;

            return {
              kind: "declined" as const,
              message: messageOf(yield* messageRow(message.id)),
            };
          }

          yield* sql`UPDATE coordinator_messages SET state = 'bounced', declined = ${declined} WHERE id = ${message.id}`;

          yield* insertMessage({
            id: forwardedId,
            kind: "handover",
            from: message.from,
            to: general,
            work: message.work,
            body: [
              ...earlier.map(reasonLine),
              `Declined by ${input.by}: ${input.reason}`,
            ]
              .concat(["", message.body])
              .join("\n"),
            wiki: message.wiki,
            replyTo: undefined,
            state: "open",
            at,
            chain: row.chain,
          });

          return {
            kind: "bounced" as const,
            message: messageOf(yield* messageRow(message.id)),
            forwarded: messageOf(yield* messageRow(forwardedId)),
          };
        }),
      );

      const { message } = outcome;

      yield* publishMessage(message);
      yield* talk(
        `${yield* nameOf(input.by)} declined a handover from ${yield* nameOf(message.from)}: ${excerpt(input.reason)}`,
        input.by,
        { message: message.id },
      );

      if (outcome.kind === "held") {
        yield* holdDecision(message, input.reason);
      } else if (outcome.kind === "bounced") {
        yield* publishMessage(outcome.forwarded);
        yield* announce(outcome.forwarded);
        yield* hooks.wake({
          coordinator: general,
          reason: "handover",
          message: wakeText(outcome.forwarded),
        });
      } else {
        if (message.work !== undefined) {
          const current = yield* works
            .get({ work: message.work })
            .pipe(
              Effect.catchTag("WorkNotFound", () => Effect.succeed(undefined)),
            );

          if (current !== undefined && current.coordinator !== message.from) {
            yield* moveWork(message.work, message.from);
          }
        }

        yield* hooks.wake({
          coordinator: message.from,
          reason: "reply",
          message: `${input.by} declined your handover: ${input.reason}`,
        });
      }

      return message;
    });

    const markRead = Effect.fn("Coordinators.markRead")(function* (
      input: MessageRef,
    ) {
      const flipped = yield* sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* messageRow(input.message);

          if (row.read !== 0) return undefined;

          yield* sql`UPDATE coordinator_messages SET read = 1 WHERE id = ${row.id}`;

          return messageOf(yield* messageRow(input.message));
        }),
      );

      if (flipped !== undefined) yield* publishMessage(flipped);
    });

    const messages = Effect.fn("Coordinators.messages")(function* (
      input: MessagesOf,
    ) {
      yield* requireCoordinator(input.coordinator);

      const rows =
        input.unreadOnly === true
          ? yield* sql<MessageRow>`SELECT * FROM coordinator_messages
              WHERE to_id = ${input.coordinator} AND read = 0
              ORDER BY at DESC, rowid DESC`
          : yield* sql<MessageRow>`SELECT * FROM coordinator_messages
              WHERE to_id = ${input.coordinator} OR from_id = ${input.coordinator}
              ORDER BY at DESC, rowid DESC`;

      return rows.map(messageOf);
    });

    const status = Effect.fn("Coordinators.status")(function* (
      input: SetStatus,
    ) {
      const coordinator = coordinatorOf(
        yield* requireCoordinator(input.coordinator),
      );

      if (input.tiles !== undefined) {
        const kept = encodeTiles(keptOf(input.tiles, yield* DateTime.now));

        yield* sql`INSERT INTO coordinator_tiles (coordinator, tiles)
          VALUES (${input.coordinator}, ${kept})
          ON CONFLICT (coordinator) DO UPDATE SET tiles = excluded.tiles`;
      }

      return yield* tilesOf(coordinator);
    });

    const brief = Effect.fn("Coordinators.brief")(function* (
      input: CoordinatorRef,
    ) {
      const self = coordinatorOf(yield* requireCoordinator(input.coordinator));
      const active = yield* activeCoordinators;

      const own = yield* works.list({
        coordinator: self.id,
        states: openStates,
      });

      const repos = remitRepos(self);

      const others = yield* Effect.forEach(repos, (repo) =>
        works.list({ repo, states: openStates }).pipe(
          Effect.map((found) =>
            found
              .filter((item) => item.coordinator !== self.id)
              .map((item) => ({
                work: item.id,
                coordinator: item.coordinator,
                repo,
              })),
          ),
        ),
      );

      const unread = yield* sql<MessageRow>`SELECT * FROM coordinator_messages
        WHERE to_id = ${self.id} AND read = 0 ORDER BY at, rowid`;

      const open = yield* held.list({
        coordinator: self.id,
        states: ["open"],
        area: "all",
      });

      const lastCheckpointAt = self.checkpoint?.lastAt;

      const more = yield* hooks.enrichBrief({
        coordinator: self,
        work: own,
        since: lastCheckpointAt,
      });

      const listed = self.workerMachines ?? [];
      const machines = listed.length === 0 ? [] : yield* hooks.machines;

      const unrendered: Unrendered = {
        coordinator: self,
        ...(listed.length > 0 && {
          workerMachines: listed.map(
            (id) => machines.find((each) => each.id === id)?.name ?? id,
          ),
        }),
        ...(lastCheckpointAt !== undefined && { lastCheckpointAt }),
        others: active
          .filter((c) => c.id !== self.id)
          .map((c) => ({ id: c.id, name: c.name, description: c.description })),
        ...more,
        status: yield* tilesOf(self),
        openWork: own.map((item) => ({
          id: item.id,
          title: item.title,
          ...(item.stage !== undefined && { stage: item.stage }),
          state: item.state,
          ...(item.thread !== undefined && { thread: item.thread }),
          updatedAt: item.updatedAt,
        })),
        othersOnRepos: others.flat(),
        unreadMessages: unread.map(messageOf),
        held: open
          .toSorted(
            (a, b) =>
              Number(b.urgent) - Number(a.urgent) ||
              briefKind(a) - briefKind(b) ||
              DateTime.toEpochMillis(b.createdAt) -
                DateTime.toEpochMillis(a.createdAt) ||
              (a.id < b.id ? 1 : -1),
          )
          .slice(0, briefHeldCap)
          .map((item) => ({
            id: item.id,
            kind: item.kind,
            title: item.title,
            at: item.createdAt,
          })),
        ...(open.length > briefHeldCap && {
          heldMore: open.length - briefHeldCap,
        }),
        prompt: promptFor(self.id, yield* hooks.home),
      };

      return {
        ...unrendered,
        text: renderBrief(unrendered, yield* DateTime.now),
      };
    });

    const attachSession = Effect.fn("Coordinators.attachSession")(function* (
      input: AttachSession,
      checkpointed = false,
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);

      const attached = yield* sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* requireCoordinator(input.coordinator);

          yield* sql`UPDATE coordinators SET session = ${input.session}, asleep_at = NULL
            WHERE id = ${row.id}`;

          if (checkpointed)
            yield* sql`UPDATE coordinators SET last_checkpoint_at = ${at},
              checkpoint_pending_at = NULL, checkpoint_reason = NULL WHERE id = ${row.id}`;

          return coordinatorOf(yield* requireCoordinator(input.coordinator));
        }),
      );

      yield* publishCoordinator(attached);
      yield* log.append({
        kind: "session",
        text: `${attached.name} now runs in session ${input.session}`,
        notable: true,
        level: "info",
        coordinator: attached.id,
        session: input.session,
      });

      return attached;
    });

    /** A pending checkpoint that's been waiting too long is dropped, with a warning. */
    const dropExpired = Effect.fnUntraced(function* () {
      const cutoff = DateTime.formatIso(
        DateTime.subtractDuration(
          yield* DateTime.now,
          Duration.millis(checkpointExpiry),
        ),
      );

      const dropped = yield* sql<CoordinatorRow>`UPDATE coordinators
        SET checkpoint_pending_at = NULL, checkpoint_reason = NULL
        WHERE checkpoint_pending_at IS NOT NULL AND checkpoint_pending_at <= ${cutoff} RETURNING *`;

      for (const row of dropped) {
        yield* publishCoordinator(coordinatorOf(row));
        yield* log.append({
          kind: "system",
          text: `${row.name} didn't take its checkpoint within 15 minutes, so it was dropped`,
          notable: true,
          level: "warn",
          coordinator: CoordinatorId.make(row.id),
        });
      }
    });

    /**
     * Clears the mark of a checkpoint request that was dropped, asked or stored
     * `at`: a later request's mark is after that, and stays.
     */
    const dropCheckpoint = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      at: string,
    ) {
      const cleared = yield* sql<CoordinatorRow>`UPDATE coordinators
        SET checkpoint_pending_at = NULL, checkpoint_reason = NULL
        WHERE id = ${coordinator} AND checkpoint_pending_at <= ${at} RETURNING *`;

      for (const row of cleared) yield* publishCoordinator(coordinatorOf(row));
    });

    yield* hooks.registerCheckpoints((coordinator, at) =>
      dropCheckpoint(coordinator, at).pipe(Effect.orDie),
    );

    const checkpoint = Effect.fn("Coordinators.checkpoint")(function* (
      input: CheckpointRequest,
    ) {
      const row = yield* requireCoordinator(input.coordinator);

      if (row.state === "retired") {
        return yield* retiredError(input.coordinator, row.successor);
      }

      // Asleep, it has nothing in hand to save
      if (row.asleep_at !== null) return coordinatorOf(row);

      yield* dropExpired();

      const at = DateTime.formatIso(yield* DateTime.now);

      const claimed = yield* sql<CoordinatorRow>`UPDATE coordinators
        SET checkpoint_pending_at = ${at}, checkpoint_reason = ${input.reason}
        WHERE id = ${row.id} AND checkpoint_pending_at IS NULL RETURNING *`;

      const asked = claimed[0];

      if (asked === undefined)
        return coordinatorOf(yield* requireCoordinator(input.coordinator));

      yield* publishCoordinator(coordinatorOf(asked));

      const woken = yield* hooks.wake({
        coordinator: input.coordinator,
        reason: "check",
        message: closurePrompt(input.coordinator, input.reason),
        checkpoint: true,
      });

      if (!woken) {
        yield* dropCheckpoint(input.coordinator, at);

        return yield* new NoRunner({});
      }

      yield* talk(
        `Asked ${row.name} to save its state and start fresh (${input.reason})`,
        input.coordinator,
      );

      return coordinatorOf(yield* requireCoordinator(input.coordinator));
    });

    // Two at once must not each start a coordinator a session, and one
    // coordinator never holds up another
    const freshening = new Map<CoordinatorId, Semaphore.Semaphore>();

    const oneFreshAtATime = (coordinator: CoordinatorId) => {
      const found = freshening.get(coordinator) ?? Semaphore.makeUnsafe(1);
      freshening.set(coordinator, found);

      return found;
    };

    const scope = yield* Effect.scope;

    // An OpenCode reload alone holds calls for up to 40 seconds
    const startLimit = Duration.minutes(2);

    /** Hands what a fresh start that waited was carrying to the session started meanwhile; undefined when it can't. */
    const joinSession = Effect.fnUntraced(function* (
      input: Starting,
      session: SessionId,
    ) {
      const found = yield* hooks.session(session);

      if (
        found === undefined ||
        (input.handover === undefined && input.files === undefined)
      )
        return found;

      const woken = yield* hooks.wake({
        coordinator: input.coordinator,
        reason: input.reason === "request" ? "ask" : "handover",
        message: input.handover ?? "(no words; files attached)",
        startsFresh: true,
        ...(input.files !== undefined && { files: input.files }),
      });

      return woken ? found : undefined;
    });

    /** Makes a fresh start's session the current one; answers with the archiving still to do. */
    const takeOver = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      before: string | null,
      session: SessionId,
    ) {
      yield* attachSession({ coordinator, session }, true).pipe(Effect.orDie);

      return before === null
        ? Effect.void
        : yield* hooks.settleFresh({
            replaced: SessionId.make(before),
            successor: session,
          });
    }, Effect.uninterruptible);

    /** `arrived` is the session the coordinator had when the call came in. */
    const startOrJoin = Effect.fnUntraced(function* (
      input: Starting,
      arrived: string | null,
    ) {
      const row = yield* requireCoordinator(input.coordinator);

      if (row.state === "retired") {
        return yield* retiredError(input.coordinator, row.successor);
      }

      if (row.session !== null && row.session !== arrived) {
        const joined = yield* joinSession(input, SessionId.make(row.session));

        if (joined !== undefined) return { started: joined, rest: Effect.void };
      }

      const saved = yield* hooks.wikiState(input.coordinator);

      const handover = [
        saved === undefined
          ? ""
          : `Your saved state, coordinators/${input.coordinator}/state:\n\n${saved.trim()}`,
        input.handover ??
          (input.files === undefined ? "" : "(no words; files attached)"),
      ]
        .filter((part) => part !== "")
        .join("\n\n---\n\n");

      // Decided once: either the limit passes first, or the start replaces
      // the old session and is waited out
      const decided = yield* Deferred.make<void>();
      const decide = Deferred.succeed(decided, undefined);

      const start = {
        coordinator: input.coordinator,
        handover:
          handover === ""
            ? "No state page was saved: carry on from your brief."
            : handover,
        reason: input.reason,
        commit: decide,
        ...(input.files !== undefined && { files: input.files }),
      };

      // Never cut short: a worker that answers late may still have made a session
      const starting = yield* hooks
        .startFresh(
          row.session === null
            ? start
            : { ...start, replaces: SessionId.make(row.session) },
        )
        .pipe(Effect.forkIn(scope));

      const started = yield* Fiber.join(starting).pipe(
        Effect.timeoutOrElse({
          duration: startLimit,
          orElse: () =>
            Effect.flatMap(decide, (gaveUp) =>
              gaveUp ? Effect.fail(new NoRunner({})) : Fiber.join(starting),
            ),
        }),
      );

      return {
        started,
        rest: yield* takeOver(input.coordinator, row.session, started.id),
      };
    });

    const freshSession = Effect.fn("Coordinators.freshSession")(function* (
      input: FreshSession,
    ) {
      // Detached: a caller cut short, as one whose own session is archived is, loses nothing
      const run = yield* Effect.gen(function* () {
        const arrived = (yield* requireCoordinator(input.coordinator)).session;

        const { started, rest } = yield* oneFreshAtATime(
          input.coordinator,
        ).withPermit(startOrJoin(input, arrived));

        // Outside the permit, so archiving holds up no later fresh start
        yield* rest;

        return started;
      }).pipe(Effect.forkIn(scope));

      return yield* Fiber.join(run).pipe(
        // A caller cut short is told nothing, so a failure goes in the Log
        Effect.onInterrupt(() =>
          Fiber.join(run).pipe(
            Effect.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : log.append({
                    kind: "system",
                    text: `Couldn't start ${input.coordinator} fresh, and whoever asked had gone: ${String(Cause.squash(cause))}`,
                    notable: true,
                    level: "warn",
                    coordinator: input.coordinator,
                  }),
            ),
            Effect.ignoreCause,
            Effect.forkIn(scope),
          ),
        ),
      );
    });

    const wakeUp = Effect.fn("Coordinators.wakeUp")(function* (input: WakeUp) {
      const asleep = requireCoordinator(input.coordinator).pipe(
        Effect.map((row) =>
          row.state === "active" && row.asleep_at !== null ? row : undefined,
        ),
      );

      // Asked outside the permit too: a wake made by a start that holds it,
      // with the coordinator awake again, must not wait on itself
      if ((yield* asleep) === undefined) return false;

      const run = yield* Effect.gen(function* () {
        const rest = yield* oneFreshAtATime(input.coordinator).withPermit(
          Effect.gen(function* () {
            const row = yield* asleep;

            if (row === undefined) return undefined;

            const { rest } = yield* startOrJoin(
              {
                coordinator: input.coordinator,
                handover: input.message,
                reason: "wake",
                ...(input.files !== undefined && {
                  files: input.files.map((file) => RequestFileId.make(file)),
                }),
              },
              row.session,
            );

            return rest;
          }),
        );

        if (rest === undefined) return false;

        yield* rest;

        return true;
      }).pipe(Effect.forkIn(scope));

      return yield* Fiber.join(run);
    });

    const putToSleep = Effect.fnUntraced(function* (
      input: SleepRequest,
      idleFor?: Duration.Duration,
    ) {
      const row = yield* requireCoordinator(input.coordinator);

      if (row.state === "retired") {
        return yield* retiredError(input.coordinator, row.successor);
      }

      const kept =
        input.coordinator === general
          ? "general"
          : input.coordinator === (yield* hooks.home)
            ? "home"
            : undefined;

      if (kept !== undefined) {
        return yield* new CannotSleep({
          coordinator: input.coordinator,
          reason: kept,
        });
      }

      if (row.asleep_at !== null) return coordinatorOf(row);

      const at = DateTime.formatIso(yield* DateTime.now);

      const outcome = yield* hooks.sleep({
        coordinator: input.coordinator,
        reason: input.reason ?? "idle",
        ...(idleFor !== undefined && { idleFor }),
        mark: sql`UPDATE coordinators SET asleep_at = ${at},
          checkpoint_pending_at = NULL, checkpoint_reason = NULL
          WHERE id = ${row.id}`.pipe(Effect.orDie, Effect.asVoid),
      });

      if (outcome.busy !== undefined) {
        return yield* new CannotSleep({
          coordinator: input.coordinator,
          reason: outcome.busy,
        });
      }

      const slept = coordinatorOf(yield* requireCoordinator(input.coordinator));

      yield* publishCoordinator(slept);
      yield* talk(`${row.name} is sleeping`, input.coordinator);
      // Under the permit, so a wake starts nothing in a folder still being left
      yield* outcome.rest;

      return slept;
    });

    const sleepFor = (input: SleepRequest, idleFor?: Duration.Duration) =>
      // Detached: a coordinator putting itself to sleep cuts its own call off
      oneFreshAtATime(input.coordinator)
        .withPermit(putToSleep(input, idleFor))
        .pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));

    const sleep = Effect.fn("Coordinators.sleep")((input: SleepRequest) =>
      sleepFor(input),
    );

    /** Puts every area coordinator that has sat idle with nothing going on to sleep. */
    const sleepIdle = Effect.gen(function* () {
      for (const each of yield* list()) {
        if (
          each.id === general ||
          each.state !== "active" ||
          each.asleepAt !== undefined ||
          each.session === undefined
        )
          continue;

        yield* sleepFor({ coordinator: each.id }, sleepAfter).pipe(
          Effect.catchTag("CannotSleep", () => Effect.void),
          Effect.catchCause((cause) =>
            Effect.logError(`Putting ${each.id} to sleep failed`, cause),
          ),
        );
      }
    });

    yield* hooks.registerWakeUp((input) =>
      wakeUp(input).pipe(Effect.catchTag("SqlError", Effect.die)),
    );

    yield* Effect.sleep(sleepSweep).pipe(
      Effect.andThen(
        sleepIdle.pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Putting idle coordinators to sleep failed", cause),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const retire = Effect.fn("Coordinators.retire")(function* (input: Retire) {
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* requireCoordinator(input.coordinator);
          const successor = yield* requireCoordinator(input.successor);

          const refusal =
            row.id === general
              ? "general"
              : input.successor === input.coordinator
                ? "own-successor"
                : row.state === "retired"
                  ? "already-retired"
                  : successor.state === "retired"
                    ? "successor-retired"
                    : undefined;

          if (refusal !== undefined) {
            return yield* new CannotRetire({
              coordinator: input.coordinator,
              reason: refusal,
            });
          }

          yield* sql`UPDATE coordinators SET state = 'retired', successor = ${input.successor} WHERE id = ${input.coordinator}`;

          const open = yield* sql<{
            readonly id: string;
          }>`SELECT id FROM coordinator_messages WHERE to_id = ${input.coordinator} AND state = 'open'`;

          yield* sql`UPDATE coordinator_messages SET to_id = ${input.successor}
            WHERE to_id = ${input.coordinator} AND state = 'open'`;

          return {
            coordinator: coordinatorOf(
              yield* requireCoordinator(input.coordinator),
            ),
            successorName: successor.name,
            moved: yield* Effect.forEach(open, (message) =>
              storedMessage(MessageId.make(message.id)).pipe(
                Effect.map(messageOf),
              ),
            ),
          };
        }),
      );

      const owned = yield* works.list({
        coordinator: input.coordinator,
        states: openStates,
      });

      yield* Effect.forEach(
        owned,
        (item) => moveWork(item.id, input.successor),
        { discard: true },
      );

      yield* publishCoordinator(result.coordinator);
      yield* Effect.forEach(result.moved, publishMessage, { discard: true });
      yield* talk(
        `Retired ${result.coordinator.name} into ${result.successorName}`,
        input.coordinator,
      );

      return result.coordinator;
    });

    yield* Effect.sleep(Duration.minutes(1)).pipe(
      Effect.andThen(
        dropExpired().pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Dropping expired checkpoints failed", cause),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    return Service.of({
      list: () => list().pipe(Effect.catchTag("SqlError", Effect.die)),
      get: (input) => get(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      create: (input) =>
        create(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      update: (input) =>
        update(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      route: (input) =>
        routeSubject(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      send: (input) =>
        send(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      reply: (input) =>
        reply(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      accept: (input) =>
        accept(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      decline: (input) =>
        decline(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      markRead: (input) =>
        markRead(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      messages: (input) =>
        messages(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      brief: (input) =>
        brief(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      status: (input) =>
        status(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      attachSession: (input) =>
        attachSession(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      freshSession: (input) =>
        freshSession(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      checkpoint: (input) =>
        checkpoint(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      sleep: (input) =>
        sleep(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      retire: (input) =>
        retire(input).pipe(Effect.catchTag("SqlError", Effect.die)),
      changes: () => Stream.fromPubSub(pubsub),
    });
  }),
);
