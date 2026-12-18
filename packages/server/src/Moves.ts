/**
 * Move: a session and everything under it on its machine (a coordinator's
 * workers there, and every subagent) goes to another machine at once, with
 * no agent involved. A running turn is stopped, since only a stopped session
 * can move. Each session is exported from the old machine's OpenCode, its
 * checkout packed by that machine's Upkeep worker, and both held here. On
 * the new machine its worker makes a fresh worktree at the same commit with
 * the changes in it, the sessions are imported there, parents first, their
 * tasks' links follow them, and each is sent a handoff, so a coordinator
 * carries on by itself. The originals are archived once that's done.
 *
 * To a machine that's off, a move waits here and lands when its worker is
 * back; it can be cancelled until it starts landing. A move picks up where
 * it stopped after a restart, from what it keeps in the store. OpenCode's
 * export and import routes are experimental, so `Moves.tear.ts` pins how
 * this behaves against them.
 */
import { Api, Channel, Domain } from "@upkeep/api";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { call } from "./Machines";
import { OpenCodes } from "./OpenCodes";
import { Store, storeFile } from "./Store";

/** The agent a coordinator session runs as. */
const coordinatorAgent = "coordinator";

const SessionInfo = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  location: Schema.optionalKey(Schema.Struct({ directory: Schema.String })),
  time: Schema.optionalKey(
    Schema.Struct({
      updated: Schema.optionalKey(Schema.Finite),
      archived: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    }),
  ),
  metadata: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});

type SessionInfo = typeof SessionInfo.Type;

const OneSession = Schema.Struct({ data: SessionInfo });

const SessionPage = Schema.Struct({
  data: Schema.Array(SessionInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
});

const Active = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Unknown),
});

const Transcript = Schema.Struct({
  info: Schema.Record(Schema.String, Schema.Json),
  messages: Schema.Array(Schema.Json),
});

type Transcript = typeof Transcript.Type;

const Exported = Schema.Struct({ data: Transcript });

/** When a session last changed, by its own machine's clock, from its exported info. */
const updatedOf = (info: Transcript["info"]) => {
  const time = info["time"];

  return Predicate.isObject(time) &&
    !Array.isArray(time) &&
    Predicate.hasProperty(time, "updated") &&
    Predicate.isNumber(time.updated)
    ? time.updated
    : 0;
};

const isArchived = (info: SessionInfo) =>
  info.time?.archived !== undefined && info.time.archived !== null;

const isTopLevel = (info: SessionInfo) =>
  info.parentID === undefined || info.parentID === null;

const isCoordinator = (info: SessionInfo) =>
  info.agent === coordinatorAgent && isTopLevel(info);

/** Something a machine couldn't do for a move, naming the machine it asked. */
export class MoveStep extends Schema.TaggedError<MoveStep>()("MoveStep", {
  machine: Schema.String,
  message: Schema.String,
}) {}

const stepOf =
  (machine: string, what: string) => (error: { readonly message: string }) =>
    new MoveStep({ machine, message: `${what}: ${error.message}` });

/**
 * One machine's OpenCode as a move uses it, over `client`: the experimental
 * export and import routes, and the plain session routes around them.
 */
export const openCodeOver = (
  machine: string,
  client: HttpClient.HttpClient,
) => {
  const at = (id: string) => `/api/session/${encodeURIComponent(id)}`;

  const json = <S extends Schema.Constraint>(
    schema: S,
    request: HttpClientRequest.HttpClientRequest,
  ) =>
    client
      .execute(request)
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)));

  const send = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.asVoid);

  return {
    /** A session, or none when this machine doesn't have it. */
    session: (id: string) =>
      json(OneSession, HttpClientRequest.get(at(id))).pipe(
        Effect.map((one) => Option.some(one.data)),
        Effect.catchIf(
          (error) =>
            Predicate.hasProperty(error, "response") &&
            Predicate.hasProperty(error.response, "status") &&
            error.response.status === 404,
          () => Effect.succeed(Option.none<SessionInfo>()),
        ),
        Effect.mapError(stepOf(machine, `Couldn't read ${id}`)),
      ),
    /** A session's subagents, archived or not. */
    children: (id: string) =>
      Effect.gen(function* () {
        const found: Array<SessionInfo> = [];
        let cursor: string | null = null;

        do {
          const page: typeof SessionPage.Type = yield* json(
            SessionPage,
            HttpClientRequest.get("/api/session").pipe(
              HttpClientRequest.setUrlParams({
                parentID: id,
                limit: "200",
                ...(cursor !== null && { cursor }),
              }),
            ),
          );

          found.push(...page.data);
          cursor = page.cursor?.next ?? null;
        } while (cursor !== null);

        return found;
      }).pipe(
        Effect.mapError(stepOf(machine, `Couldn't list ${id}'s subagents`)),
      ),
    /** The top-level sessions not archived, newest first. */
    roots: json(
      SessionPage,
      HttpClientRequest.get("/api/session").pipe(
        HttpClientRequest.setUrlParams({
          limit: "200",
          order: "desc",
          archived: "false",
        }),
      ),
    ).pipe(
      Effect.map((page) => page.data.filter(isTopLevel)),
      Effect.mapError(stepOf(machine, "Couldn't list its sessions")),
    ),
    /** The sessions with a turn running. */
    active: json(Active, HttpClientRequest.get("/api/session/active")).pipe(
      Effect.map((active) => new Set(Object.keys(active.data))),
      Effect.mapError(
        stepOf(machine, "Couldn't read which sessions are working"),
      ),
    ),
    interrupt: (id: string) =>
      send(HttpClientRequest.post(`${at(id)}/interrupt`)).pipe(
        Effect.mapError(stepOf(machine, `Couldn't stop ${id}'s turn`)),
      ),
    export: (id: string) =>
      json(
        Exported,
        HttpClientRequest.get(
          `/api/experimental/session/${encodeURIComponent(id)}/export`,
        ),
      ).pipe(
        Effect.map((exported) => exported.data),
        Effect.mapError(stepOf(machine, `Couldn't export ${id}`)),
      ),
    /** Import a transcript to work in `directory`; `exists` when the session is already here. */
    import: (transcript: Transcript, directory: string) =>
      client
        .execute(
          HttpClientRequest.post("/api/experimental/session/import").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              info: transcript.info,
              messages: transcript.messages,
              location: { directory },
            }),
          ),
        )
        .pipe(
          Effect.as("imported" as const),
          // OpenCode refuses one it already has, archived or not
          Effect.catchIf(
            (error) =>
              Predicate.hasProperty(error, "response") &&
              Predicate.hasProperty(error.response, "status") &&
              error.response.status === 409,
            () => Effect.succeed("exists" as const),
          ),
          Effect.mapError(
            stepOf(machine, `Couldn't import ${idOf(transcript)}`),
          ),
        ),
    remove: (id: string) =>
      send(HttpClientRequest.delete(at(id))).pipe(
        Effect.mapError(stepOf(machine, `Couldn't delete ${id}`)),
      ),
    archive: (id: string) =>
      send(
        HttpClientRequest.patch(at(id)).pipe(
          HttpClientRequest.bodyJsonUnsafe({ archived: true }),
        ),
      ).pipe(Effect.mapError(stepOf(machine, `Couldn't archive ${id}`))),
    /** Add a message it reads as yours, starting a turn when `resume`. */
    handoff: (id: string, text: string, resume: boolean) =>
      send(
        HttpClientRequest.post(`${at(id)}/synthetic`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            text,
            description: "Moved by Upkeep",
            resume,
          }),
        ),
      ).pipe(
        Effect.mapError(stepOf(machine, `Couldn't send ${id} its handoff`)),
      ),
  };
};

export type MoveOpenCode = ReturnType<typeof openCodeOver>;

/** A session in a move: where it worked, whether it was mid-turn, and what it is. */
const Member = Schema.Struct({
  id: Schema.String,
  parentID: Schema.NullOr(Schema.String),
  title: Schema.String,
  directory: Schema.NullOr(Schema.String),
  running: Schema.Boolean,
  /** A worker of the session moved, rather than the session or a subagent. */
  worker: Schema.Boolean,
  /** A coordinator's own session. */
  coordinator: Schema.Boolean,
});

type Member = typeof Member.Type;

/** What a move keeps beside its public shape, so it picks up where it stopped. */
const Progress = Schema.Struct({
  tree: Schema.Array(Member),
  /**
   * Workers under it left where they are: sessions on other machines, and
   * agents in hc terminals, which never move, by their terminal.
   */
  left: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      machine: Schema.String,
      pane: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** When the copy held here was taken, or null before. */
  heldAt: Schema.NullOr(Schema.Finite),
  /**
   * When each session last changed as its machine said in the copy, so a
   * change after it is found on that machine's own clock.
   */
  seen: Schema.Record(Schema.String, Schema.Finite),
  /** Originals that changed after the copy landed, left unarchived. */
  kept: Schema.Array(Schema.String),
  /** Where each old folder landed. */
  landed: Schema.Record(Schema.String, Channel.Unpacked),
  imported: Schema.Array(Schema.String),
  relinked: Schema.Boolean,
  handed: Schema.Boolean,
  archived: Schema.Array(Schema.String),
});

type Progress = typeof Progress.Type;

const Kept = Schema.Struct({ move: Api.SessionMove, progress: Progress });

type Kept = typeof Kept.Type;

const encodeKept = Schema.encodeEffect(Schema.fromJsonString(Kept));

const decodeKept = Schema.decodeUnknownEffect(Schema.fromJsonString(Kept));

/** The copy a move holds while it waits: each session's transcript and each folder's pack. */
export const Held = Schema.Struct({
  transcripts: Schema.Record(Schema.String, Transcript),
  packs: Schema.Record(Schema.String, Channel.CheckoutPack),
});

export type Held = typeof Held.Type;

/** Where held copies are kept. */
export interface HeldStore {
  readonly put: (id: string, held: Held) => Effect.Effect<void>;
  readonly get: (id: string) => Effect.Effect<Option.Option<Held>>;
  readonly remove: (id: string) => Effect.Effect<void>;
}

/** The machines a move reaches, as the server has them. */
export interface MoveMachines {
  readonly local: string;
  readonly online: Effect.Effect<ReadonlyArray<string>>;
  /** Machines with an OpenCode to move to, the server's own first. */
  readonly targets: Effect.Effect<ReadonlyArray<string>>;
  readonly opencode: (machine: string) => Effect.Effect<MoveOpenCode, MoveStep>;
  /** One call to a machine's Upkeep worker, `pack` or `unpack`, as JSON. */
  readonly call: (
    machine: string,
    op: string,
    body: string,
  ) => Effect.Effect<string, MoveStep>;
  /** Run a move's work: in the background on the server, at once in a model. */
  readonly fork: (work: Effect.Effect<void>) => Effect.Effect<void>;
}

const capitalise = (machine: string) =>
  machine === ""
    ? machine
    : `${machine[0]?.toUpperCase() ?? ""}${machine.slice(1)}`;

const short = (commit: string) => commit.slice(0, 7);

const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

/** What a session's own folder became, in a sentence of its handoff. */
const landingLine = (
  pack: Channel.CheckoutPack | undefined,
  landed: Channel.Unpacked,
) => {
  const where =
    landed.branch !== null
      ? `${landed.directory}, on ${landed.branch}`
      : pack?._tag === "Git"
        ? `${landed.directory}, detached at ${short(pack.head)}`
        : landed.directory;

  const carried =
    pack?._tag !== "Git"
      ? ""
      : pack.commits === 0 && pack.files === 0
        ? " It had no unpushed commits or uncommitted changes."
        : ` Its ${[
            pack.commits > 0 ? plural(pack.commits, "unpushed commit") : null,
            pack.files > 0
              ? `uncommitted changes to ${plural(pack.files, "file")}`
              : null,
          ]
            .filter(Predicate.isNotNull)
            .join(" and ")} came with it.`;

  return `It now works in ${where}.${carried}${landed.note === null ? "" : ` ${landed.note}`}`;
};

/** A placement in a session's metadata following it from `from` to `to`. */
const withPlacement = (
  info: Transcript["info"],
  from: string,
  to: string,
): Transcript["info"] => {
  const metadata = objectOf(info["metadata"]);

  if (metadata === undefined) return info;

  const placement = objectOf(metadata["upkeep"]);

  if (placement === undefined || placement["machine"] !== from) return info;

  const followed: ReadonlyArray<readonly [string, Schema.Json]> = [
    ...Object.entries(placement),
    ["machine", to],
    ...(placement["machines"] === from ? [["machines", to] as const] : []),
  ];

  return Object.fromEntries([
    ...Object.entries(info),
    [
      "metadata",
      Object.fromEntries([
        ...Object.entries(metadata),
        ["upkeep", Object.fromEntries(followed)],
      ]),
    ],
  ]);
};

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

/** A JSON value as an object of its keys, or undefined when it isn't one. */
const objectOf = (
  value: Schema.Json | undefined,
): Schema.JsonObject | undefined => (isJsonObject(value) ? value : undefined);

/** A transcript's session, by its ID as exported. */
const idOf = (transcript: Transcript) => {
  const id = transcript.info["id"];

  return Predicate.isString(id) ? id : "a session";
};

export class Moves extends Context.Service<
  Moves,
  {
    readonly list: Effect.Effect<Api.SessionMoves>;
    /** Without `from`, the session moves from the online machine it's on. */
    readonly start: (input: {
      readonly session: string;
      readonly from?: string;
      readonly to: string;
    }) => Effect.Effect<Api.SessionMove, Api.MoveRefused>;
    readonly startAll: (input: {
      readonly from: string;
      readonly to: string;
    }) => Effect.Effect<ReadonlyArray<Api.SessionMove>, Api.MoveRefused>;
    readonly cancel: (
      id: string,
    ) => Effect.Effect<Api.SessionMove, Api.MoveRefused>;
    /** Carry on every move that can: one waiting whose machine is back, one landed whose originals' machine is. */
    readonly reconcile: Effect.Effect<void>;
  }
>()("@upkeep/server/Moves") {
  /** On the server: its machines through `OpenCodes`, held copies beside the store. */
  static readonly layer = Layer.effect(
    Moves,
    Effect.gen(function* () {
      const opencodes = yield* OpenCodes;
      const store = yield* Store;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(path.dirname(yield* storeFile), "moves");

      const fileOf = (id: string) => path.join(folder, `${id}.json`);

      const encodeHeld = Schema.encodeEffect(Schema.fromJsonString(Held));

      const decodeHeld = Schema.decodeUnknownEffect(
        Schema.fromJsonString(Held),
      );

      const held: HeldStore = {
        put: (id, value) =>
          fs.makeDirectory(folder, { recursive: true }).pipe(
            Effect.andThen(encodeHeld(value)),
            Effect.flatMap((text) => fs.writeFileString(fileOf(id), text)),
            Effect.orDie,
          ),
        get: (id) =>
          fs
            .readFileString(fileOf(id))
            .pipe(Effect.flatMap(decodeHeld), Effect.option),
        remove: (id) =>
          fs.remove(fileOf(id), { force: true }).pipe(Effect.ignore),
      };

      const machines: MoveMachines = {
        local: opencodes.local,
        online: opencodes.online,
        targets: store.agents().pipe(
          Effect.orElseSucceed((): ReadonlyArray<Domain.WorkerAgents> => []),
          Effect.map((agents) => [
            opencodes.local,
            ...agents
              .filter(
                (agent) =>
                  agent.worker !== opencodes.local &&
                  agent.machine?.only === false,
              )
              .map((agent) => agent.worker)
              .toSorted((a, b) => a.localeCompare(b)),
          ]),
        ),
        opencode: (machine) =>
          opencodes.client(machine).pipe(
            Effect.map((client) => openCodeOver(machine, client)),
            Effect.mapError(stepOf(machine, "Its OpenCode can't be reached")),
          ),
        call: (machine, op, body) =>
          call(machine, op, body).pipe(
            Effect.map((answer) => answer.body),
            Effect.mapError(
              (error) => new MoveStep({ machine, message: error.message }),
            ),
            Effect.provideService(OpenCodes, opencodes),
          ),
        fork: (work) => Effect.forkDetach(work).pipe(Effect.asVoid),
      };

      const moves = yield* make(machines, held).pipe(
        Effect.provideService(Store, store),
      );

      // Moves that stopped with the server carry on, and waiting ones land
      // if their machine is back
      yield* moves.reconcile;

      return moves;
    }),
  );
}

/** The unpack answer, or why the machine couldn't. */
const unpackAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ok: Channel.Unpacked }),
    Schema.Struct({ failed: Schema.String }),
  ]),
);

const packAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ok: Channel.CheckoutPack }),
    Schema.Struct({ failed: Schema.String }),
  ]),
);

/** Moves over `machines`, keeping each in the store and held copies in `held`. */
export const make = Effect.fnUntraced(function* (
  machines: MoveMachines,
  held: HeldStore,
) {
  const store = yield* Store;
  const running = yield* Ref.make(new Set<string>());

  // Starting a move and ending one take turns, so a start never reads a
  // session as free while a move of it archives its originals
  const ledger = yield* Semaphore.make(1);

  const refused = (message: string) => new Api.MoveRefused({ message });

  const keep = (kept: Kept) =>
    encodeKept(kept).pipe(
      Effect.flatMap((body) =>
        store.putSessionMove(
          kept.move.id,
          body,
          Api.moveEnded(kept.move.state),
        ),
      ),
      Effect.orDie,
    );

  const all = store.sessionMoves().pipe(
    Effect.orDie,
    Effect.flatMap((bodies) =>
      Effect.forEach(bodies, (body) => decodeKept(body).pipe(Effect.option)),
    ),
    Effect.map((each) => each.flatMap(Option.toArray)),
  );

  const find = (id: string) =>
    all.pipe(Effect.map((each) => each.find((kept) => kept.move.id === id)));

  /** Change a move, keeping it at once. */
  const update = Effect.fnUntraced(function* (
    kept: Kept,
    move: Partial<Pick<Api.SessionMove, "state" | "message" | "sessions">>,
    progress: Partial<Progress> = {},
  ) {
    const next: Kept = {
      move: {
        ...kept.move,
        ...move,
        updatedAt: yield* Clock.currentTimeMillis,
      },
      progress: { ...kept.progress, ...progress },
    };

    yield* keep(next);

    return next;
  });

  /** Open tasks, for the workers under a session and their links. */
  const openTasks = store
    .tasks(false)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<Domain.Task> => []));

  /**
   * The session and everything under it on `from`, parents first: a
   * coordinator's workers there (sessions linked to its open tasks, and to
   * tasks those workers started), then every subagent of each. Workers on
   * other machines are left where they are.
   */
  const gather = Effect.fnUntraced(function* (from: string, root: SessionInfo) {
    const opencode = yield* machines.opencode(from);
    const tasks = yield* openTasks;
    const active = yield* opencode.active;
    const tree: Array<Member> = [];
    const left: Array<{ id: string; machine: string; pane?: boolean }> = [];
    const seen = new Set<string>();

    const member = (info: SessionInfo, worker: boolean): Member => ({
      id: info.id,
      parentID: info.parentID ?? null,
      title: info.title ?? info.id,
      directory: info.location?.directory ?? null,
      running: active.has(info.id),
      worker,
      coordinator: isCoordinator(info),
    });

    seen.add(root.id);
    tree.push(member(root, false));

    // Workers by task: a coordinator's on every task it's linked to, anyone
    // else's on the tasks it started, where it's the first session linked
    const queue: Array<SessionInfo> = [root];

    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const owner = next;

      const owned = tasks.filter((task) => {
        const sessions = task.links.filter((link) => link.kind === "session");

        return isCoordinator(owner)
          ? sessions.some((link) => link.ref === owner.id)
          : sessions[0]?.ref === owner.id;
      });

      for (const link of owned.flatMap((task) => task.links)) {
        // A pane agent never moves: it stays on its machine, which the
        // handoff names so the moved session can still reach it
        if (link.kind === "pane" && !seen.has(`pane:${link.ref}`)) {
          seen.add(`pane:${link.ref}`);
          left.push({
            id: link.ref,
            machine: link.machine ?? from,
            pane: true,
          });
          continue;
        }

        if (link.kind !== "session" || seen.has(link.ref)) continue;

        seen.add(link.ref);

        if (link.machine !== null && link.machine !== from) {
          left.push({ id: link.ref, machine: link.machine });
          continue;
        }

        const found = yield* opencode.session(link.ref);

        if (
          Option.isNone(found) ||
          isArchived(found.value) ||
          !isTopLevel(found.value) ||
          isCoordinator(found.value)
        )
          continue;

        tree.push(member(found.value, true));
        queue.push(found.value);
      }
    }

    // Every subagent, after the session that started it
    for (let index = 0; index < tree.length; index += 1) {
      const parent = tree[index];

      if (parent === undefined) continue;

      for (const child of yield* opencode.children(parent.id)) {
        if (seen.has(child.id)) continue;

        seen.add(child.id);
        tree.push(member(child, false));
      }
    }

    return { tree, left };
  });

  /** The root, if it can move: on `from`, not archived, and not a subagent. */
  const rootOn = Effect.fnUntraced(function* (from: string, session: string) {
    const opencode = yield* machines
      .opencode(from)
      .pipe(Effect.mapError((error) => refused(error.message)));

    const found = yield* opencode
      .session(session)
      .pipe(Effect.mapError((error) => refused(error.message)));

    if (Option.isNone(found))
      return yield* refused(`${session} isn't on ${capitalise(from)}`);

    if (isArchived(found.value))
      return yield* refused(`${session} is archived`);

    if (!isTopLevel(found.value))
      return yield* refused(
        `${session} is a subagent; move ${found.value.parentID ?? "its parent"} instead`,
      );

    return found.value;
  });

  const open = all.pipe(
    Effect.map((each) =>
      each.filter((kept) => !Api.moveEnded(kept.move.state)),
    ),
  );

  /** The online machine with a live copy of a session, for a move that doesn't say. */
  const machineWith = Effect.fnUntraced(function* (session: string) {
    for (const machine of yield* machines.online) {
      const found = yield* machines.opencode(machine).pipe(
        Effect.flatMap((opencode) => opencode.session(session)),
        Effect.orElseSucceed(() => Option.none<SessionInfo>()),
      );

      if (Option.isSome(found) && !isArchived(found.value)) return machine;
    }

    return yield* refused(`${session} isn't on a machine that's online`);
  });

  const start = Effect.fn("Moves.start")(function* (input: {
    readonly session: string;
    readonly from?: string;
    readonly to: string;
  }) {
    const kept = yield* ledger.withPermits(1)(
      begin({
        session: input.session,
        from: input.from ?? (yield* machineWith(input.session)),
        to: input.to,
      }),
    );

    yield* machines.fork(drive(kept.move.id));

    return (yield* find(kept.move.id))?.move ?? kept.move;
  });

  /** Check a move can start, and keep it. */
  const begin = Effect.fnUntraced(function* (input: {
    readonly session: string;
    readonly from: string;
    readonly to: string;
  }) {
    const targets = yield* machines.targets;

    if (input.from === input.to)
      return yield* refused(`It's already on ${capitalise(input.to)}`);

    if (!targets.includes(input.to))
      return yield* refused(
        `${capitalise(input.to)} isn't a machine sessions move to`,
      );

    if (!(yield* machines.online).includes(input.from))
      return yield* refused(
        `${capitalise(input.from)} is offline, so its sessions can't move until it's back`,
      );

    const root = yield* rootOn(input.from, input.session);

    const { tree, left } = yield* gather(input.from, root).pipe(
      Effect.mapError((error) => refused(error.message)),
    );

    const ids = new Set(tree.map((each) => each.id));

    const clash = (yield* open).find((kept) =>
      kept.move.sessions.some((id) => ids.has(id)),
    );

    if (clash !== undefined)
      return yield* refused(
        `${clash.move.title} is already moving to ${capitalise(clash.move.to)}`,
      );

    const now = yield* Clock.currentTimeMillis;

    const kept: Kept = {
      move: {
        // Only one move of a session is open at a time
        id: `mv_${now.toString(36)}_${root.id}`,
        session: root.id,
        title: root.title ?? root.id,
        from: input.from,
        to: input.to,
        state: "moving",
        sessions: tree.map((each) => each.id),
        message: `Moving to ${capitalise(input.to)}`,
        createdAt: now,
        updatedAt: now,
      },
      progress: {
        tree,
        left,
        heldAt: null,
        seen: {},
        kept: [],
        landed: {},
        imported: [],
        relinked: false,
        handed: false,
        archived: [],
      },
    };

    yield* keep(kept);

    return kept;
  });

  const startAll = Effect.fn("Moves.startAll")(function* (input: {
    readonly from: string;
    readonly to: string;
  }) {
    if (!(yield* machines.online).includes(input.from))
      return yield* refused(
        `${capitalise(input.from)} is offline, so its sessions can't move until it's back`,
      );

    const opencode = yield* machines
      .opencode(input.from)
      .pipe(Effect.mapError((error) => refused(error.message)));

    const now = yield* Clock.currentTimeMillis;
    const day = 24 * 60 * 60 * 1000;

    // Today's sessions, coordinators first so each carries its workers
    const roots = (yield* opencode.roots.pipe(
      Effect.mapError((error) => refused(error.message)),
    ))
      .filter(
        (info) =>
          (info.time?.updated ?? 0) >= now - day &&
          !Domain.isCheckInSession(info.metadata),
      )
      .toSorted((a, b) => Number(isCoordinator(b)) - Number(isCoordinator(a)));

    const started: Array<Api.SessionMove> = [];

    for (const root of roots) {
      const moving = new Set(
        (yield* open).flatMap((kept) => kept.move.sessions),
      );

      if (moving.has(root.id)) continue;

      const one = yield* start({
        session: root.id,
        from: input.from,
        to: input.to,
      }).pipe(Effect.option);

      if (Option.isSome(one)) started.push(one.value);
    }

    return started;
  });

  const cancel = Effect.fn("Moves.cancel")(function* (id: string) {
    const kept = yield* find(id);

    if (kept === undefined) return yield* refused(`There's no move ${id}`);

    if (kept.move.state !== "waiting")
      return yield* refused(
        Api.moveEnded(kept.move.state)
          ? "That move is over"
          : "That move is landing now, so it can't be cancelled",
      );

    if (kept.progress.imported.length > 0)
      return yield* refused(
        `It's part way onto ${capitalise(kept.move.to)}, so it finishes when that's back`,
      );

    if ((yield* Ref.get(running)).has(id))
      return yield* refused(
        "That move is landing now, so it can't be cancelled",
      );

    yield* held.remove(id);

    return (yield* update(kept, {
      state: "cancelled",
      message: `Cancelled; it stayed on ${capitalise(kept.move.from)}`,
    })).move;
  });

  /** Stop every turn running in the tree, and wait until each has. */
  const stopTurns = Effect.fnUntraced(function* (
    opencode: MoveOpenCode,
    tree: ReadonlyArray<Member>,
  ) {
    const working = tree.filter((each) => each.running);

    if (working.length === 0) return;

    yield* Effect.forEach(working, (each) => opencode.interrupt(each.id), {
      discard: true,
    });

    yield* opencode.active.pipe(
      Effect.flatMap((active) =>
        working.some((each) => active.has(each.id))
          ? Effect.fail(
              new MoveStep({ machine: "", message: "A turn didn't stop" }),
            )
          : Effect.void,
      ),
      Effect.retry({
        schedule: Schedule.spaced("500 millis"),
        times: 30,
        while: (error) => error.message === "A turn didn't stop",
      }),
    );
  });

  /** Take the copy to hold: every transcript, and every folder packed. */
  const snapshot = Effect.fnUntraced(function* (kept: Kept, root: SessionInfo) {
    const { from } = kept.move;
    const opencode = yield* machines.opencode(from);
    const { tree, left } = yield* gather(from, root);

    yield* stopTurns(opencode, tree);

    // A turn that was cut off by an earlier pass stays marked as cut off
    const wasRunning = new Set(
      kept.progress.tree.filter((each) => each.running).map((each) => each.id),
    );

    const marked = tree.map((each) => ({
      ...each,
      running: each.running || wasRunning.has(each.id),
    }));

    const transcripts: Record<string, Transcript> = {};

    for (const each of marked)
      transcripts[each.id] = yield* opencode.export(each.id);

    const packs: Record<string, Channel.CheckoutPack> = {};

    for (const directory of new Set(
      marked.flatMap((each) =>
        each.directory === null ? [] : [each.directory],
      ),
    )) {
      const answer = yield* machines.call(
        from,
        "pack",
        JSON.stringify({ directory }),
      );

      const decoded = yield* Schema.decodeUnknownEffect(packAnswer)(
        answer,
      ).pipe(
        Effect.mapError(
          stepOf(
            from,
            `Its Upkeep answered a pack in a way this one can't read; update it`,
          ),
        ),
      );

      if ("failed" in decoded)
        return yield* new MoveStep({ machine: from, message: decoded.failed });

      packs[directory] = decoded.ok;
    }

    yield* held.put(kept.move.id, { transcripts, packs });

    const seen: Record<string, number> = {};

    for (const [id, transcript] of Object.entries(transcripts))
      seen[id] = updatedOf(transcript.info);

    return yield* update(
      kept,
      { sessions: marked.map((each) => each.id) },
      { tree: marked, left, heldAt: yield* Clock.currentTimeMillis, seen },
    );
  });

  /** The machine a task's coordinator, which didn't move, is on. */
  const coordinatorOf = Effect.fnUntraced(function* (
    task: Domain.Task,
    moved: ReadonlySet<string>,
  ) {
    const candidates = task.links.filter(
      (link) =>
        link.kind === "session" &&
        link.machine === null &&
        !moved.has(link.ref),
    );

    const refs = new Set(candidates.map((link) => link.ref));

    // A move that has relinked it knows where it is, even while its copy
    // there and its original both still show
    const last = (yield* all)
      .filter(
        (kept) =>
          kept.move.state !== "failed" &&
          kept.move.state !== "cancelled" &&
          kept.progress.relinked &&
          kept.move.sessions.some((id) => refs.has(id)),
      )
      .toSorted((a, b) => b.move.updatedAt - a.move.updatedAt)[0];

    if (last !== undefined) return last.move.to;

    for (const machine of yield* machines.online) {
      const opencode = yield* machines.opencode(machine).pipe(Effect.option);

      if (Option.isNone(opencode)) continue;

      for (const link of candidates) {
        const found = yield* opencode.value
          .session(link.ref)
          .pipe(Effect.orElseSucceed(() => Option.none<SessionInfo>()));

        if (
          Option.isSome(found) &&
          isCoordinator(found.value) &&
          !isArchived(found.value)
        )
          return machine;
      }
    }

    return machines.local;
  });

  /**
   * The links of the open tasks the moved sessions are on, following them.
   * A session or pane is linked with no machine when it's on its task's
   * coordinator's machine, and by its machine otherwise, so when the
   * coordinator moves every link of its tasks is read again against where
   * it is now.
   */
  const relink = Effect.fnUntraced(function* (kept: Kept) {
    const { from, to } = kept.move;

    const moved = new Set(
      kept.progress.tree
        .filter((each) => each.parentID === null)
        .map((each) => each.id),
    );

    const root = kept.progress.tree[0];

    for (const task of yield* openTasks) {
      const sessions = task.links.filter((link) => link.kind === "session");

      if (!sessions.some((link) => moved.has(link.ref))) continue;

      // The task moves with its coordinator: the root when it's one, or when
      // it started the task, as a worker starting workers of its own does
      const coordinatorMoved =
        root !== undefined &&
        sessions.some((link) => link.ref === root.id) &&
        (root.coordinator || sessions[0]?.ref === root.id);

      const coordinatorWas = coordinatorMoved
        ? from
        : sessions.some((link) => moved.has(link.ref) && link.machine === null)
          ? from
          : yield* coordinatorOf(task, moved);

      const coordinatorIs = coordinatorMoved ? to : coordinatorWas;

      for (const link of task.links) {
        if (link.kind !== "session" && link.kind !== "pane") continue;

        const was = link.machine ?? coordinatorWas;
        const is = link.kind === "session" && moved.has(link.ref) ? to : was;
        const machine = is === coordinatorIs ? null : is;

        if (machine !== link.machine)
          yield* store
            .linkTask(task.id, { kind: link.kind, ref: link.ref, machine })
            .pipe(Effect.ignore);
      }
    }
  });

  /** The handoff a moved session reads first on its new machine. */
  const handoffOf = (
    kept: Kept,
    each: Member,
    packs: Held["packs"],
  ): string => {
    const { from, to } = kept.move;

    const landed =
      each.directory === null
        ? undefined
        : kept.progress.landed[each.directory];

    const pack = each.directory === null ? undefined : packs[each.directory];

    const workers = kept.progress.tree.filter(
      (other) => other.worker && other.id !== each.id,
    );

    const isRoot = each.id === kept.move.session;

    return [
      `Upkeep moved this session from ${capitalise(from)} to ${capitalise(to)}${
        each.running ? ", stopping the turn it was in" : ""
      }.${landed === undefined ? "" : ` ${landingLine(pack, landed)}`}`,
      ...(isRoot && workers.length > 0
        ? [
            `Its workers moved with it and are on ${capitalise(to)} too, so reach them without a machine: ${workers
              .map((worker) => {
                const where =
                  worker.directory === null
                    ? undefined
                    : kept.progress.landed[worker.directory];

                return `${worker.title} (${worker.id})${where === undefined ? "" : ` in ${where.directory}`}`;
              })
              .join("; ")}.`,
          ]
        : []),
      ...(isRoot && kept.progress.left.length > 0
        ? [
            `Workers on other machines stayed there, so reach them with their machine: ${kept.progress.left
              .map((other) =>
                other.pane === true
                  ? `the agent in hc terminal ${other.id} on ${capitalise(other.machine)} (pane: "${other.id}", machine: "${other.machine}")`
                  : `${other.id} on ${capitalise(other.machine)} (machine: "${other.machine}")`,
              )
              .join("; ")}.`,
          ]
        : []),
      `Before carrying on, ${
        pack !== undefined && Predicate.isTagged(pack, "Git")
          ? `check git status and that HEAD is ${short(pack.head)}, and `
          : ""
      }re-read any files you changed earlier, since their paths may have changed.`,
    ].join("\n\n");
  };

  /** Land the held copy on `to`: folders, then sessions, links and handoffs. */
  const land = Effect.fnUntraced(function* (initial: Kept, copy: Held) {
    let kept = initial;
    const { to, from } = kept.move;
    const target = yield* machines.opencode(to);

    for (const [directory, pack] of Object.entries(copy.packs)) {
      if (kept.progress.landed[directory] !== undefined) continue;

      const answer = yield* machines.call(
        to,
        "unpack",
        JSON.stringify({ move: kept.move.id, pack }),
      );

      const decoded = yield* Schema.decodeUnknownEffect(unpackAnswer)(
        answer,
      ).pipe(
        Effect.mapError(
          stepOf(
            to,
            `Its Upkeep answered an unpack in a way this one can't read; update it`,
          ),
        ),
      );

      if ("failed" in decoded)
        return yield* new MoveStep({ machine: to, message: decoded.failed });

      kept = yield* update(
        kept,
        {},
        {
          landed: { ...kept.progress.landed, [directory]: decoded.ok },
        },
      );
    }

    for (const each of kept.progress.tree) {
      if (kept.progress.imported.includes(each.id)) continue;

      const transcript = copy.transcripts[each.id];

      if (transcript === undefined) continue;

      // An archived copy here is the one left by an earlier move away
      const there = yield* target.session(each.id);

      if (Option.isSome(there)) {
        if (!isArchived(there.value))
          return yield* new MoveStep({
            machine: to,
            message: `${each.title} (${each.id}) is already on ${capitalise(to)} and not archived`,
          });

        yield* target.remove(each.id);
      }

      const landedIn =
        each.directory === null
          ? undefined
          : kept.progress.landed[each.directory];

      const result = yield* target.import(
        {
          info: withPlacement(transcript.info, from, to),
          messages: transcript.messages,
        },
        landedIn?.directory ?? each.directory ?? "/",
      );

      if (result === "exists")
        return yield* new MoveStep({
          machine: to,
          message: `${each.id} appeared on ${capitalise(to)} while it moved`,
        });

      kept = yield* update(
        kept,
        {},
        { imported: [...kept.progress.imported, each.id] },
      );
    }

    // One move relinks at a time, so two never write a task's links over
    // each other, and each reads where the other left them
    if (!kept.progress.relinked) {
      const relinking = kept;

      kept = yield* ledger.withPermits(1)(
        relink(relinking).pipe(
          Effect.andThen(update(relinking, {}, { relinked: true })),
        ),
      );
    }

    if (!kept.progress.handed) {
      for (const each of kept.progress.tree) {
        if (each.parentID !== null) continue;

        const isRoot = each.id === kept.move.session;

        // The moved session carries on; a worker that was mid-turn too, and
        // an idle one reads it when it's next prompted
        yield* target.handoff(
          each.id,
          handoffOf(kept, each, copy.packs),
          isRoot || each.running,
        );
      }

      kept = yield* update(kept, {}, { handed: true });
    }

    return kept;
  });

  /** Archive the originals on `from`, children first. */
  const archive = Effect.fnUntraced(function* (initial: Kept) {
    let kept = initial;
    const { from, to } = kept.move;
    const source = yield* machines.opencode(from);

    // One that changed after the copy, while its machine was off as it
    // landed, keeps what it has: it's left there unarchived with its
    // subagents rather than lose it
    const changed = new Set([
      ...kept.progress.kept,
      ...(yield* changedOn(source, kept)),
    ]);

    const keptIds = new Set(
      kept.progress.tree
        .filter(
          (each) =>
            changed.has(each.id) ||
            (each.parentID !== null && changed.has(rootOf(kept, each.id))),
        )
        .map((each) => each.id),
    );

    kept = yield* update(kept, {}, { kept: [...changed] });

    for (const each of kept.progress.tree.toReversed()) {
      if (kept.progress.archived.includes(each.id) || keptIds.has(each.id))
        continue;

      const found = yield* source.session(each.id);

      if (Option.isSome(found) && !isArchived(found.value))
        yield* source.archive(each.id);

      kept = yield* update(
        kept,
        {},
        { archived: [...kept.progress.archived, each.id] },
      );
    }

    yield* held.remove(kept.move.id);

    const landedRoot = kept.progress.tree[0]?.directory;

    const where =
      landedRoot === undefined || landedRoot === null
        ? undefined
        : kept.progress.landed[landedRoot];

    const on = `On ${capitalise(to)}${where === undefined ? "" : ` in ${where.directory}`}`;

    return yield* update(kept, {
      state: "done",
      message:
        changed.size === 0
          ? `${on}; the originals are archived`
          : `${on}. ${[...changed].join(", ")} changed on ${capitalise(from)} after it was copied, so ${changed.size === 1 ? "it's" : "they're"} left there unarchived`,
    });
  });

  /** The top-level session a session in the tree is under. */
  const rootOf = (kept: Kept, id: string): string => {
    const byId = new Map(kept.progress.tree.map((each) => [each.id, each]));
    let at = byId.get(id);

    while (at !== undefined && at.parentID !== null) {
      const parent = byId.get(at.parentID);

      if (parent === undefined) break;

      at = parent;
    }

    return at?.id ?? id;
  };

  /**
   * Undo a landing that hasn't handed off yet: its sessions on `to` go, and
   * its folders land afresh next time, so it can be landed again or moved
   * again. The worktrees it made there stay, with what they had.
   */
  const rollBack = Effect.fnUntraced(function* (kept: Kept) {
    if (kept.progress.handed || kept.progress.imported.length === 0)
      return kept;

    const target = yield* machines.opencode(kept.move.to).pipe(Effect.option);

    if (Option.isNone(target)) return kept;

    for (const id of kept.progress.imported.toReversed())
      yield* target.value.remove(id).pipe(Effect.ignore);

    return yield* update(kept, {}, { imported: [], landed: {} });
  });

  /**
   * Whether the originals changed since the copy was taken, such as you
   * typing in one while it waited, so the copy has to be taken again.
   */
  const changedSince = Effect.fnUntraced(function* (
    source: MoveOpenCode,
    kept: Kept,
  ) {
    if (kept.progress.heldAt === null) return true;

    return (yield* changedOn(source, kept)).length > 0;
  });

  /** The top-level originals that changed after the copy was taken, by their machine's clock. */
  const changedOn = Effect.fnUntraced(function* (
    source: MoveOpenCode,
    kept: Kept,
  ) {
    const changed: Array<string> = [];

    for (const each of kept.progress.tree) {
      if (each.parentID !== null) continue;

      const seen = kept.progress.seen[each.id];
      const found = yield* source.session(each.id);

      if (
        seen !== undefined &&
        Option.isSome(found) &&
        !isArchived(found.value) &&
        (found.value.time?.updated ?? 0) > seen
      )
        changed.push(each.id);
    }

    return changed;
  });

  /** One pass of a move, as far as its machines let it get. */
  const step = Effect.fnUntraced(function* (initial: Kept) {
    let kept = initial;
    const { from, to } = kept.move;
    const online = yield* machines.online;

    if (kept.move.state === "landed") {
      if (!online.includes(from)) return kept;

      return yield* finish(kept);
    }

    let copy = yield* held.get(kept.move.id);

    // Before the handoff the originals are the truth: a copy taken before
    // they changed is taken again, as they are now, undoing any part of it
    // already landed
    if (online.includes(from) && !kept.progress.handed) {
      const source = yield* machines.opencode(from);
      const root = yield* source.session(kept.move.session);

      if (
        Option.isSome(root) &&
        !isArchived(root.value) &&
        (Option.isNone(copy) || (yield* changedSince(source, kept)))
      ) {
        if (kept.progress.imported.length > 0 && online.includes(to))
          kept = yield* rollBack(kept);

        if (kept.progress.imported.length === 0) {
          kept = yield* snapshot(kept, root.value);
          copy = yield* held.get(kept.move.id);
        }
      }
    }

    if (Option.isNone(copy))
      return yield* update(kept, {
        state: "waiting",
        message: `Waiting for ${capitalise(from)} to come back`,
      });

    if (!online.includes(to))
      return yield* update(kept, {
        state: "waiting",
        message: `Waiting for ${capitalise(to)} to come back; held on ${capitalise(machines.local)} till then`,
      });

    kept = yield* update(kept, {
      state: "moving",
      message: `Landing on ${capitalise(to)}`,
    });

    kept = yield* land(kept, copy.value);

    if (!(yield* machines.online).includes(from))
      return yield* update(kept, {
        state: "landed",
        message: `On ${capitalise(to)}; the originals are archived once ${capitalise(from)} is back`,
      });

    return yield* finish(kept);
  });

  /**
   * Archive the originals and end the move, under the lock a start checks
   * for moves in, so a move started meanwhile sees either this one still
   * going or its originals archived.
   */
  const finish = (kept: Kept) => ledger.withPermits(1)(archive(kept));

  /**
   * Whether a move held up by a machine could go on now: a machine that came
   * back while the move was busy found it so and left it to itself.
   */
  const unblocked = (kept: Kept | undefined, online: ReadonlyArray<string>) =>
    kept !== undefined &&
    ((kept.move.state === "waiting" &&
      online.includes(kept.move.to) &&
      (online.includes(kept.move.from) || kept.progress.heldAt !== null)) ||
      (kept.move.state === "landed" && online.includes(kept.move.from)));

  /** Carry a move on, once at a time, failing it or leaving it waiting when a step can't be done. */
  const drive = (id: string, rounds = 3): Effect.Effect<void> =>
    Effect.gen(function* () {
      const claimed = yield* Ref.modify(running, (set) =>
        set.has(id) ? [false, set] : [true, new Set(set).add(id)],
      );

      if (!claimed) return;

      yield* pass(id).pipe(
        Effect.ensuring(
          Ref.update(running, (set) => {
            const rest = new Set(set);

            rest.delete(id);

            return rest;
          }),
        ),
      );

      if (rounds > 0 && unblocked(yield* find(id), yield* machines.online))
        yield* drive(id, rounds - 1);
    });

  /** One step of a move, failing it or leaving it waiting when the step can't be done. */
  const pass = (id: string) =>
    Effect.gen(function* () {
      const kept = yield* find(id);

      if (kept === undefined || Api.moveEnded(kept.move.state)) return;

      yield* step(kept).pipe(
        Effect.catchTag("MoveStep", (error) =>
          Effect.gen(function* () {
            const now = (yield* find(id)) ?? kept;
            const online = yield* machines.online;

            // A machine that went away mid-move: it carries on when it's back
            if (error.machine !== "" && !online.includes(error.machine))
              return yield* update(now, {
                state: now.progress.handed ? "landed" : "waiting",
                message: `Waiting for ${capitalise(error.machine)} to come back`,
              });

            const rolled = yield* rollBack(now);

            if (rolled.progress.handed)
              return yield* update(rolled, {
                state: "landed",
                message: `On ${capitalise(rolled.move.to)}, but the originals weren't archived: ${error.message}`,
              });

            yield* held.remove(id);

            return yield* update(rolled, {
              state: "failed",
              message: `${error.message}. The originals stay on ${capitalise(rolled.move.from)}`,
            });
          }),
        ),
      );
    });

  const reconcile = Effect.gen(function* () {
    for (const kept of yield* open) yield* machines.fork(drive(kept.move.id));
  });

  const list = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const hour = 60 * 60 * 1000;

    return {
      moves: (yield* all)
        .filter(
          (kept) =>
            !Api.moveEnded(kept.move.state) ||
            kept.move.updatedAt >= now - hour,
        )
        .map((kept) => kept.move)
        .toSorted((a, b) => b.createdAt - a.createdAt),
      targets: yield* machines.targets,
    };
  });

  return Moves.of({ list, start, startAll, cancel, reconcile });
});
