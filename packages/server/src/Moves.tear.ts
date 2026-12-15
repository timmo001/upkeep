/**
 * A Tear model of Move over the real store in memory and the real `Moves`,
 * with each machine's OpenCode faked at the HTTP boundary as its experimental
 * export and import routes answer (a session ID is kept on import, one that's
 * there already, archived or not, is refused with 409, and a subagent needs
 * its parent first), and each machine's Upkeep worker packing and unpacking
 * checkouts. Machines go off and on, moves start, wait, land and are
 * cancelled, and you keep typing in a session that waits to move. It checks
 * that every session has exactly one live copy and loses no messages, that
 * nothing is left mid-move or waits without a reason, that each move hands
 * off once (the moved session carrying on, a subagent never), that the
 * changes and the placement travel with it, that a move that doesn't say
 * which machine it's from finds the one with the live copy, and that task
 * links stay relative to the coordinator's machine.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Channel, type Api, type Domain } from "@upkeep/api";
import { Cause, Effect, Exit, Layer, Option, Predicate, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  make,
  MoveStep,
  openCodeOver,
  type Held,
  type MoveMachines,
} from "./Moves";
import { Store } from "./Store";
import { openStore, runOn, type StoreApp } from "./tear-store";

type Machine = "station" | "desktop" | "laptop";

type Act =
  | {
      op: "move";
      session: "ses_coord" | "ses_worker";
      to: Machine;
      /** Whether it says which machine it moves from, as the dashboard does. */
      named: boolean;
    }
  | { op: "moveAll"; from: Machine }
  | { op: "power"; machine: "desktop" | "laptop"; online: boolean }
  | { op: "cancel" }
  | { op: "touch" };

type Reply =
  | {
      readonly started: number;
      readonly refused: string | null;
      /** For a move that didn't say where from: whether it found the machine with the live copy. */
      readonly foundFrom?: boolean;
    }
  | { readonly cancelled: boolean }
  | { readonly touched: boolean }
  | { readonly powered: boolean };

interface FakeSession {
  info: {
    id: string;
    parentID: string | null;
    agent: string;
    title: string;
    location: { directory: string };
    time: { created: number; updated: number; archived?: number };
    metadata: { upkeep: { machine: string; machines: string } };
  };
  messages: Array<string>;
  active: boolean;
  handoffs: Array<{ readonly resume: boolean; readonly text: string }>;
}

interface FakeMachine {
  online: boolean;
  readonly sessions: Map<string, FakeSession>;
  /** Uncommitted files in each folder, which a pack carries. */
  readonly dirty: Map<string, number>;
}

interface App extends StoreApp<never> {
  readonly machines: Record<Machine, FakeMachine>;
  readonly held: Map<string, Held>;
  moves: Effect.Success<ReturnType<typeof make>> | null;
  /** The moves as they stood after the last step, read without waiting. */
  lastMoves: ReadonlyArray<Api.SessionMove>;
}

interface SessionView {
  readonly machine: Machine;
  readonly archived: boolean;
  readonly directory: string;
  readonly messages: number;
  readonly handoffs: ReadonlyArray<boolean>;
  /** Whether its handoff names the pane worker it left on Station, with how to reach it. */
  readonly handoffNamesPane: boolean | null;
  readonly placement: string | null;
}

interface Snap {
  readonly online: Record<Machine, boolean>;
  readonly sessions: Record<string, ReadonlyArray<SessionView>>;
  readonly moves: ReadonlyArray<{
    readonly state: Api.SessionMoveState;
    readonly from: string;
    readonly to: string;
    readonly sessions: ReadonlyArray<string>;
    readonly message: string | null;
  }>;
  readonly links: ReadonlyArray<{
    readonly ref: string;
    readonly machine: string | null;
  }>;
}

interface State {
  /** How many messages each session should have. */
  messages: Record<string, number>;
  /** The machine you last typed in a waiting session on, and whether it went off since. */
  typedOn: Machine | null;
  typedOnWentOff: boolean;
}

const machineNames: ReadonlyArray<Machine> = ["station", "desktop", "laptop"];

const home = "/home/u";

const workerFolder = `${home}/.herdr/worktrees/upkeep/upkeep-agent-worker-aaaa1111`;

const initialMessages = {
  ses_coord: 2,
  ses_sub: 1,
  ses_worker: 1,
  ses_solo: 1,
  ses_far: 1,
} satisfies Record<string, number>;

/** How many messages a session starts with. */
const expectedOf = (id: string): number =>
  Object.entries(initialMessages).find(([key]) => key === id)?.[1] ?? 1;

const isMachine = Schema.is(Schema.Literals(machineNames));

/** A machine by the name the code under test gives it, if it's one of ours. */
const machineOf = (app: App, name: string): FakeMachine | undefined =>
  isMachine(name) ? app.machines[name] : undefined;

const json = (status: number, body?: Schema.Json) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const decoder = new TextDecoder();

/** What OpenCode's import route is sent. */
const ImportBody = Schema.Struct({
  info: Schema.Struct({
    id: Schema.String,
    parentID: Schema.NullOr(Schema.String),
    agent: Schema.String,
    title: Schema.String,
    location: Schema.Struct({ directory: Schema.String }),
    time: Schema.Struct({
      created: Schema.Number,
      updated: Schema.Number,
      archived: Schema.optionalKey(Schema.Number),
    }),
    metadata: Schema.Struct({
      upkeep: Schema.Struct({
        machine: Schema.String,
        machines: Schema.String,
      }),
    }),
  }),
  messages: Schema.Array(Schema.Struct({ id: Schema.String })),
  location: Schema.Struct({ directory: Schema.String }),
});

const decodeImportBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(ImportBody),
);

const decodePatchBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ archived: Schema.optional(Schema.Boolean) }),
  ),
);

const decodeSyntheticBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      resume: Schema.optional(Schema.Boolean),
      text: Schema.String,
    }),
  ),
);

const decodePackInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Channel.PackInput),
);

const decodeUnpackInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Channel.UnpackInput),
);

/** One machine's OpenCode as its HTTP API answers, over `fake`. */
const fakeClient = (app: App, name: Machine) =>
  HttpClient.make((request, url) =>
    Effect.sync(() => {
      const machine = app.machines[name];
      const path = url.pathname;
      const params = url.searchParams;

      const text = Predicate.isTagged(request.body, "Uint8Array")
        ? decoder.decode(request.body.body)
        : "{}";

      const answer = (status: number, value?: Schema.Json) =>
        HttpClientResponse.fromWeb(request, json(status, value));

      const tick = () => (app.now.value += 1);

      if (request.method === "GET" && path === "/api/session/active")
        return answer(200, {
          data: Object.fromEntries(
            machine.sessions
              .values()
              .filter((each) => each.active)
              .map((each) => [each.info.id, { type: "busy" }])
              .toArray(),
          ),
        });

      if (request.method === "GET" && path === "/api/session") {
        const parent = params.get("parentID");

        const listed = [...machine.sessions.values()].filter((each) =>
          parent !== null
            ? each.info.parentID === parent
            : params.get("archived") === "false"
              ? each.info.time.archived === undefined
              : true,
        );

        return answer(200, {
          data: listed.map((each) => each.info),
          cursor: {},
        });
      }

      if (
        request.method === "POST" &&
        path === "/api/experimental/session/import"
      ) {
        const { info, location, messages } = decodeImportBody(text);

        if (machine.sessions.has(info.id))
          return answer(409, {
            error: "ConflictError",
            message: `Session already exists: ${info.id}`,
          });

        if (info.parentID !== null && !machine.sessions.has(info.parentID))
          return answer(404, { error: "SessionNotFoundError" });

        const imported: FakeSession = {
          info: { ...info, location: { directory: location.directory } },
          messages: messages.map((each) => each.id),
          active: false,
          handoffs: [],
        };

        machine.sessions.set(info.id, imported);

        return answer(200, { data: imported.info });
      }

      const exported = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(
        path,
      );

      if (request.method === "GET" && exported !== null) {
        const found = machine.sessions.get(
          decodeURIComponent(exported[1] ?? ""),
        );

        return found === undefined
          ? answer(404, { error: "SessionNotFoundError" })
          : answer(200, {
              data: {
                info: found.info,
                messages: found.messages.map((id) => ({ id })),
              },
            });
      }

      const one = /^\/api\/session\/([^/]+)(\/[a-z]+)?$/.exec(path);

      const found =
        one === null
          ? undefined
          : machine.sessions.get(decodeURIComponent(one[1] ?? ""));

      const rest = one?.[2] ?? "";

      if (one === null || found === undefined)
        return answer(404, { error: "SessionNotFoundError" });

      if (request.method === "GET" && rest === "")
        return answer(200, { data: found.info });

      if (request.method === "DELETE" && rest === "") {
        machine.sessions.delete(found.info.id);

        return answer(204);
      }

      if (request.method === "PATCH" && rest === "") {
        if (decodePatchBody(text).archived === true)
          found.info.time.archived = tick();

        return answer(204);
      }

      if (request.method === "POST" && rest === "/interrupt") {
        const interrupted = found.active;

        found.active = false;

        return answer(200, { interrupted });
      }

      if (request.method === "POST" && rest === "/synthetic") {
        const synthetic = decodeSyntheticBody(text);

        found.handoffs.push({
          resume: synthetic.resume === true,
          text: synthetic.text,
        });
        found.messages.push(`handoff-${found.handoffs.length}`);
        found.info.time.updated = tick();

        return answer(200, { data: {} });
      }

      return answer(404, { error: "NotFound" });
    }),
  ).pipe(
    // As a real machine's client is, its base given
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://opencode.test")),
    HttpClient.filterStatusOk,
  );

/** A machine's Upkeep worker packing and unpacking checkouts. */
const fakeCall =
  (app: App) =>
  (name: string, op: string, body: string): Effect.Effect<string, MoveStep> =>
    Effect.suspend(() => {
      const machine = machineOf(app, name);

      if (machine === undefined || !machine.online)
        return Effect.fail(
          new MoveStep({ machine: name, message: `${name} is offline` }),
        );

      if (op === "pack") {
        const { directory } = decodePackInput(body);

        if (!directory.includes("worktrees"))
          return Effect.succeed(
            JSON.stringify({
              ok: Channel.CheckoutPack.cases.Plain.make({
                relative:
                  directory === home ? "" : directory.slice(home.length + 1),
              }),
            }),
          );

        const files = machine.dirty.get(directory) ?? 0;

        return Effect.succeed(
          JSON.stringify({
            ok: Channel.CheckoutPack.cases.Git.make({
              repo: "timmo001/upkeep",
              subdirectory: "",
              folder: directory.split("/").at(-1) ?? "",
              branch: "upkeep/worker-aaaa1111",
              head: "abc1234def",
              commits: 1,
              bundle: "YnVuZGxl",
              files,
              patch: files > 0 ? "cGF0Y2g=" : null,
            }),
          }),
        );
      }

      if (op === "unpack") {
        const { pack, move } = decodeUnpackInput(body);

        if (Predicate.isTagged(pack, "Plain"))
          return Effect.succeed(
            JSON.stringify({
              ok: {
                directory: pack.relative ? `${home}/${pack.relative}` : home,
                branch: null,
                note: null,
              },
            }),
          );

        // A fresh worktree of its own for each checkout the move carries
        const directory = `${home}/.herdr/worktrees/upkeep/${pack.folder.slice(0, 26)}-${move.slice(3, 8)}`;

        machine.dirty.set(directory, pack.files);

        return Effect.succeed(
          JSON.stringify({
            ok: { directory, branch: pack.branch, note: null },
          }),
        );
      }

      return Effect.succeed(JSON.stringify({ failed: `No ${op}` }));
    });

const session = (
  id: string,
  options: {
    readonly parentID?: string;
    readonly agent?: string;
    readonly directory?: string;
    readonly active?: boolean;
    readonly machine?: Machine;
  } = {},
): FakeSession => ({
  info: {
    id,
    parentID: options.parentID ?? null,
    agent: options.agent ?? "build",
    title: id,
    location: { directory: options.directory ?? home },
    time: { created: 1, updated: 1 },
    metadata: {
      upkeep: {
        machine: options.machine ?? "station",
        machines: options.machine ?? "station",
      },
    },
  },
  messages: Array.from(
    { length: expectedOf(id) },
    (_, index) => `${id}-${index}`,
  ),
  active: options.active ?? false,
  handoffs: [],
});

const openApp = async (): Promise<App> => {
  const store = await openStore(Layer.empty);

  const station: FakeMachine = {
    online: true,
    sessions: new Map([
      ["ses_coord", session("ses_coord", { agent: "coordinator" })],
      ["ses_sub", session("ses_sub", { parentID: "ses_coord" })],
      [
        "ses_worker",
        session("ses_worker", { directory: workerFolder, active: true }),
      ],
      ["ses_solo", session("ses_solo")],
    ]),
    dirty: new Map([[workerFolder, 2]]),
  };

  const desktop: FakeMachine = {
    online: true,
    sessions: new Map([
      [
        "ses_far",
        session("ses_far", {
          directory: `${home}/.herdr/worktrees/upkeep/upkeep-agent-worker-bbbb2222`,
          machine: "desktop",
        }),
      ],
    ]),
    dirty: new Map(),
  };

  const laptop: FakeMachine = {
    online: true,
    sessions: new Map(),
    dirty: new Map(),
  };

  const app: App = {
    ...store,
    machines: { station, desktop, laptop },
    held: new Map(),
    moves: null,
    lastMoves: [],
  };

  const machines: MoveMachines = {
    local: "station",
    online: Effect.sync(() =>
      machineNames.filter((name) => app.machines[name].online),
    ),
    targets: Effect.succeed(machineNames),
    opencode: (name) =>
      Effect.suspend(() => {
        const machine = machineOf(app, name);

        return machine?.online === true && isMachine(name)
          ? Effect.succeed(openCodeOver(name, fakeClient(app, name)))
          : Effect.fail(
              new MoveStep({ machine: name, message: `${name} is offline` }),
            );
      }),
    call: fakeCall(app),
    // A move runs to where it waits or ends before the step does
    fork: (work) => work,
  };

  const exit = await runOn(
    app,
    Effect.gen(function* () {
      const tasks = yield* Store;

      yield* tasks.addTask({
        title: "The coordinator's work",
        state: "working",
        summary: null,
        links: [
          { kind: "session", ref: "ses_coord", machine: null },
          { kind: "session", ref: "ses_worker", machine: null },
          { kind: "session", ref: "ses_far", machine: "desktop" },
          // A pane worker on Station, which never moves
          { kind: "pane", ref: "w1:p2", machine: null },
        ],
      });

      return yield* make(machines, {
        put: (id, value) => Effect.sync(() => void app.held.set(id, value)),
        get: (id) => Effect.sync(() => Option.fromNullishOr(app.held.get(id))),
        remove: (id) => Effect.sync(() => void app.held.delete(id)),
      });
    }),
  );

  if (Exit.isFailure(exit)) throw new Error("Couldn't make Moves");

  app.moves = exit.value;

  return app;
};

const service = (app: App) => {
  if (app.moves === null) throw new Error("No Moves yet");

  return app.moves;
};

/** Where a session's live copy is, if it has one. */
const liveOn = (app: App, id: string): Machine | undefined =>
  machineNames.find((name) => {
    const found = app.machines[name].sessions.get(id);

    return found !== undefined && found.info.time.archived === undefined;
  });

const perform = async (app: App, a: Act): Promise<Reply> => {
  const moves = service(app);

  switch (a.op) {
    case "touch": {
      // You type in a session that waits to move, read as it stood at rest
      const waiting = app.lastMoves.find(
        (each) =>
          each.state === "waiting" &&
          each.sessions.includes("ses_coord") &&
          machineOf(app, each.to)?.online !== true,
      );

      const at = liveOn(app, "ses_coord");

      const found =
        at === undefined
          ? undefined
          : app.machines[at].sessions.get("ses_coord");

      if (
        waiting === undefined ||
        found === undefined ||
        machineOf(app, waiting.from)?.online !== true
      )
        return { touched: false };

      found.messages.push(`typed-${found.messages.length}`);
      found.info.time.updated = app.now.value += 1;

      return { touched: true };
    }

    case "power": {
      app.machines[a.machine].online = a.online;

      // As a machine's channel connecting does
      if (a.online) await runOn(app, moves.reconcile);

      return { powered: true };
    }

    case "cancel": {
      const waiting = app.lastMoves.find((each) => each.state === "waiting");

      if (waiting === undefined) return { cancelled: false };

      const exit = await runOn(app, moves.cancel(waiting.id));

      return { cancelled: Exit.isSuccess(exit) };
    }

    case "move": {
      const from = liveOn(app, a.session);

      if (from === undefined) return { started: 0, refused: "nowhere" };

      // A machine can go off or on, or the session land elsewhere, in the
      // same step, so where it was before and after both count
      const onlineBefore = app.machines[from].online;

      const exit = await runOn(
        app,
        moves.start({
          session: a.session,
          ...(a.named && { from }),
          to: a.to,
        }),
      );

      if (a.named)
        return Exit.isSuccess(exit)
          ? { started: 1, refused: null }
          : { started: 0, refused: String(Cause.squash(exit.cause)) };

      // Without a machine named, it moves from the one with the live copy,
      // and is refused for being nowhere only when that one is off
      if (Exit.isSuccess(exit))
        return {
          started: 1,
          refused: null,
          foundFrom:
            exit.value.from === from ||
            exit.value.from === liveOn(app, a.session),
        };

      const refused = String(Cause.squash(exit.cause));
      const onlineAfter = app.machines[from].online;

      return {
        started: 0,
        refused,
        foundFrom: refused.includes("isn't on a machine that's online")
          ? !onlineBefore || !onlineAfter
          : // Never an archived copy, which only a wrong machine has
            !refused.includes("is archived"),
      };
    }

    case "moveAll": {
      const exit = await runOn(
        app,
        moves.startAll({ from: a.from, to: "station" }),
      );

      return Exit.isSuccess(exit)
        ? { started: exit.value.length, refused: null }
        : { started: 0, refused: "refused" };
    }
  }
};

const observe = async (app: App): Promise<Snap> => {
  const exit = await runOn(
    app,
    Effect.gen(function* () {
      const listed = yield* service(app).list;
      const tasks = yield* (yield* Store).tasks(false);

      return { listed, tasks };
    }),
  );

  if (Exit.isFailure(exit)) throw new Error("Couldn't observe the moves");

  app.lastMoves = exit.value.listed.moves;

  const sessions: Record<string, Array<SessionView>> = {};

  for (const name of machineNames)
    for (const each of app.machines[name].sessions.values()) {
      const upkeep = each.info.metadata.upkeep;

      (sessions[each.info.id] ??= []).push({
        machine: name,
        archived: each.info.time.archived !== undefined,
        directory: each.info.location.directory,
        messages: each.messages.filter((id) => !id.startsWith("handoff-"))
          .length,
        handoffs: each.handoffs.map((handoff) => handoff.resume),
        handoffNamesPane:
          each.handoffs.length === 0
            ? null
            : each.handoffs.some(
                (handoff) =>
                  handoff.text.includes('pane: "w1:p2"') &&
                  handoff.text.includes('machine: "station"'),
              ),
        placement: upkeep.machine,
      });
    }

  const task: Domain.Task | undefined = exit.value.tasks[0];

  return {
    online: {
      station: app.machines.station.online,
      desktop: app.machines.desktop.online,
      laptop: app.machines.laptop.online,
    },
    sessions,
    moves: exit.value.listed.moves.map((each) => ({
      state: each.state,
      from: each.from,
      to: each.to,
      sessions: each.sessions,
      message: each.message,
    })),
    links: (task?.links ?? []).map((link) => ({
      ref: link.ref,
      machine: link.machine,
    })),
  };
};

const moves = host<App, Act, Reply, Snap>({
  open: openApp,
  act: perform,
  observe,
  close: (app) => app.runtime.dispose(),
});

/** An original that changed after its copy landed, left unarchived for you. */
const keptOriginal = (snap: Snap, id: string, each: SessionView) =>
  snap.moves.some(
    (move) =>
      move.state === "done" &&
      move.from === each.machine &&
      move.sessions.includes(id) &&
      move.message?.includes("left there unarchived") === true,
  );

/** Where a session works now: its live copy that isn't an original left behind. */
const current = (snap: Snap, id: string) =>
  live(snap, id).find(
    (each) =>
      !keptOriginal(snap, id, each) &&
      !snap.moves.some(
        (move) =>
          move.state === "landed" &&
          move.from === each.machine &&
          move.sessions.includes(id),
      ),
  );

/** A session's unarchived copies, an original whose move has landed elsewhere last. */
const live = (snap: Snap, id: string) =>
  (snap.sessions[id] ?? [])
    .filter((each) => !each.archived)
    .toSorted(
      (a, b) =>
        Number(
          snap.moves.some(
            (move) =>
              move.state === "landed" &&
              move.from === a.machine &&
              move.sessions.includes(id),
          ),
        ) -
        Number(
          snap.moves.some(
            (move) =>
              move.state === "landed" &&
              move.from === b.machine &&
              move.sessions.includes(id),
          ),
        ),
    );

export default test<Act, State, { moves: typeof moves }>({
  id: "session-moves",
  maxSteps: 16,
  concurrency: 2,
  hosts: { moves },
  state: () => ({
    messages: { ...initialMessages },
    typedOn: null,
    typedOnWentOff: false,
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.moves;
    const out: Array<Choice<Act>> = [];

    // Two copies left for you to choose between end what's moved here
    if (
      snap?.moves.some(
        (move) => move.message?.includes("left there unarchived") === true,
      ) === true
    )
      return [choice<Act>({ op: "power", machine: "laptop", online: true })];

    for (const to of machineNames)
      for (const named of [true, false]) {
        out.push(
          choice<Act>({ op: "move", session: "ses_coord", to, named }, 3),
        );
        out.push(choice<Act>({ op: "move", session: "ses_worker", to, named }));
      }

    for (const machine of ["desktop", "laptop"] as const)
      out.push(
        choice<Act>(
          { op: "power", machine, online: !(snap?.online[machine] ?? true) },
          2,
        ),
      );

    out.push(choice<Act>({ op: "moveAll", from: "laptop" }));

    if (snap?.moves.some((each) => each.state === "waiting") === true) {
      out.push(choice<Act>({ op: "cancel" }));
      out.push(choice<Act>({ op: "touch" }, 2));
    }

    return out;
  },
  act(w, a) {
    if (a.op === "power" && !a.online && a.machine === w.state.typedOn)
      w.state.typedOnWentOff = true;

    w.hosts.moves.send(a);
  },
  reply(w, sent, reply) {
    // A move that doesn't say where from finds the machine with the live copy
    if (Predicate.hasProperty(reply, "foundFrom"))
      assert(
        reply.foundFrom === true,
        "move-finds-its-machine",
        JSON.stringify({ sent: sent.action, reply }),
      );

    if (
      sent.action.op === "touch" &&
      Predicate.hasProperty(reply, "touched") &&
      reply.touched === true
    ) {
      w.state.messages["ses_coord"] = (w.state.messages["ses_coord"] ?? 0) + 1;
      w.state.typedOn =
        current(w.snapshots.moves, "ses_coord")?.machine ?? null;
      w.state.typedOnWentOff = false;
    }
  },
  check(w) {
    const snap = w.snapshots.moves;

    const online = (machine: string) =>
      isMachine(machine) ? snap.online[machine] : false;

    for (const id of Object.keys(initialMessages)) {
      // An original whose move landed while its machine was off stays till it's back
      const awaiting = (each: SessionView) =>
        !online(each.machine) &&
        snap.moves.some(
          (move) =>
            move.state === "landed" &&
            move.from === each.machine &&
            move.sessions.includes(id),
        );

      const copies = live(snap, id).filter(
        (each) => !awaiting(each) && !keptOriginal(snap, id, each),
      );

      // Every session has one live copy, never none or two
      expect(copies.length, "one-live-copy").toEqual(1);

      const [copy] = copies;

      if (copy === undefined) continue;

      // Nothing said in a session is lost on the way, typed while it waited
      // included: an original that changed after its copy landed is kept
      expect(
        Math.max(...live(snap, id).map((each) => each.messages)),
        "no-message-lost",
      ).toEqual(w.state.messages[id] ?? 0);

      // A move hands each copy off once at most, and a subagent never
      assert(
        copy.handoffs.length <= 1,
        "one-handoff",
        `${id} on ${copy.machine} got ${JSON.stringify(copy.handoffs)}`,
      );

      if (id === "ses_sub")
        expect(copy.handoffs, "no-handoff-to-subagents").toEqual([]);

      // The moved session carries on by itself
      if (id === "ses_coord" && copy.handoffs.length === 1)
        expect(copy.handoffs[0], "coordinator-carries-on").toEqual(true);

      // A moved coordinator is told the pane worker stayed on Station, and how to reach it
      if (id === "ses_coord" && copy.handoffNamesPane !== null)
        expect(copy.handoffNamesPane, "handoff-names-pane-left-behind").toEqual(
          true,
        );

      // Its placement follows it
      expect(copy.placement, "placement-follows").toEqual(copy.machine);
    }

    // A subagent stays with the session that started it
    expect(current(snap, "ses_sub")?.machine, "subagent-with-parent").toEqual(
      current(snap, "ses_coord")?.machine,
    );

    // The worker's uncommitted changes go wherever it does
    const worker = current(snap, "ses_worker");

    if (worker !== undefined) {
      const files = w.apps.moves.machines[worker.machine].dirty.get(
        worker.directory,
      );

      assert(
        files === 2,
        "changes-carried",
        `${worker.machine} ${worker.directory}: ${String(files)} ${JSON.stringify(machineNames.map((name) => [...w.apps.moves.machines[name].dirty]))}`,
      );
    }

    for (const move of snap.moves) {
      // An original is only left for you when its machine was off as the
      // copy landed: otherwise the copy is taken again with what you typed
      if (move.message?.includes("left there unarchived") === true)
        assert(
          w.state.typedOnWentOff,
          "kept-only-when-its-machine-was-off",
          JSON.stringify(move),
        );

      // Nothing is left half-way, fails, or waits without a machine to wait on
      assert(
        move.state !== "moving",
        "nothing-left-moving",
        JSON.stringify(move),
      );
      assert(move.state !== "failed", "no-failed-moves", JSON.stringify(move));

      if (move.state === "waiting")
        assert(
          !online(move.to) || !online(move.from),
          "waits-for-a-machine",
          JSON.stringify(snap.moves),
        );

      if (move.state === "landed")
        assert(
          !online(move.from),
          "landed-waits-for-its-originals",
          JSON.stringify(move),
        );
    }

    // Each link reads against the coordinator's machine: none when it's on it
    const coordinatorAt = current(snap, "ses_coord")?.machine;

    for (const link of snap.links) {
      // The pane worker never moves off Station, wherever its coordinator goes
      if (link.ref === "w1:p2") {
        if (coordinatorAt !== undefined)
          expect(
            link.machine ?? coordinatorAt,
            "pane-link-stays-on-station",
          ).toEqual("station");

        continue;
      }

      const at = current(snap, link.ref)?.machine;

      if (at === undefined || coordinatorAt === undefined) continue;

      assert(
        (link.machine ?? coordinatorAt) === at,
        `link-follows-${link.ref}`,
        `${link.ref} is on ${at}, linked ${String(link.machine)} with the coordinator on ${coordinatorAt}: ${JSON.stringify({ moves: snap.moves, coord: snap.sessions["ses_coord"], worker: snap.sessions[link.ref] })}`,
      );
    }
  },
});
