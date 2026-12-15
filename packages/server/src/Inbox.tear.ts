/**
 * A Tear model of the server's way into paired Plannotator Inboxes, the real
 * `Inbox` over the real store in memory, with each Inbox's door faked at
 * `fetch`: one answers, one never answers (as a machine that's away on the
 * tailnet leaves a connection hanging), and one refuses at once. Reads and
 * writes go to each while the answering one can be taken down. It checks that
 * every call answers within a second, so none holds one of a browser's few
 * connections while a door times out; that a door whose line isn't online is
 * never asked; that the answering one is read while it's up and not once it's
 * down; and that each Inbox's changes go out on the server's own changes, for
 * the dashboard to hear without a stream of its own.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { BunServices } from "@effect/platform-bun";
import type { Api, Domain } from "@upkeep/api";
import {
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  PlatformError,
  PubSub,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { Inbox } from "./Inbox";
import { Store } from "./Store";

/** Door 0 answers until it's taken down, 1 never answers, 2 refuses. */
const doors = [0, 1, 2] as const;

type Door = (typeof doors)[number];

type Mode = "up" | "hanging" | "refusing";

const pairingOf = (door: Door) => `ibx_${door}`;

type Act =
  | { op: "read"; door: Door; n: number }
  | { op: "write"; door: Door; n: number }
  | { op: "down" };

type Reply = { op: "read" | "write"; ok: boolean; ms: number } | { op: "down" };

const decodeCall = Schema.decodeUnknownOption(
  Schema.Struct({ ok: Schema.Boolean, ms: Schema.Number }),
);

interface Snap {
  readonly states: Readonly<Record<string, Api.InboxPairing["state"]>>;
  /** Each door's requests other than its event line, by door. */
  readonly asked: ReadonlyArray<ReadonlyArray<string>>;
  readonly changes: ReadonlyArray<Domain.StateChange>;
}

interface State {
  seq: number;
  /** When door 0 was taken down, by the sequence number it had then. */
  downAt: number | null;
  /** The sequence number once taking door 0 down had finished. */
  downDoneAt: number | null;
}

interface InboxApp {
  readonly runtime: ManagedRuntime.ManagedRuntime<Inbox, unknown>;
  readonly stores: ManagedRuntime.ManagedRuntime<Store, unknown>;
  readonly modes: Array<Mode>;
  readonly asked: Array<Array<string>>;
  readonly lines: Array<ReadableStreamDefaultController<Uint8Array> | null>;
  readonly changes: Array<Domain.StateChange>;
}

/** A door's `fetch`, as each mode answers it. */
const fakeFetch = (
  app: Pick<InboxApp, "modes" | "asked" | "lines">,
): typeof fetch =>
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const door = Number(url.hostname.replace(/^door(\d+)\..*$/, "$1"));
      const events = url.pathname.endsWith("/events");

      if (!events) app.asked[door]?.push(url.pathname);

      switch (app.modes[door]) {
        case "up": {
          if (!events) return Response.json({ sections: [] });

          const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
              app.lines[door] = controller;
            },
          });

          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }

        case "hanging":
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;

            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });

        default:
          throw new TypeError("Connection refused");
      }
    },
    { preconnect: fetch.preconnect },
  );

/** No `plannotator` here, so the server's machine has no Inbox of its own. */
const noPlannotator = ChildProcessSpawner.make(() =>
  Effect.fail(
    PlatformError.badArgument({
      module: "ChildProcess",
      method: "spawn",
      description: "plannotator isn't installed",
    }),
  ),
);

const states = async (app: InboxApp) => {
  const exit = await app.runtime.runPromiseExit(
    Effect.flatMap(Inbox, (inbox) => inbox.pairings),
  );

  return Object.fromEntries(
    (Exit.isSuccess(exit) ? exit.value : []).map((each) => [
      each.id,
      each.state,
    ]),
  );
};

const inboxHost = host<InboxApp, Act, Reply, Snap>({
  open: async () => {
    const stores = ManagedRuntime.make(
      Store.layerFile(":memory:").pipe(Layer.provide(BunServices.layer)),
    );

    const store = await stores.runPromise(
      Effect.gen(function* () {
        return yield* Store;
      }),
    );

    for (const door of doors)
      await stores.runPromise(
        store.saveInboxPairing({
          id: pairingOf(door),
          name: `door${door}`,
          door: `https://door${door}.example.ts.net:8443`,
          local: false,
          device: `dev_${door}`,
          token: `token_${door}`,
          createdAt: door,
        }),
      );

    const changes: Array<Domain.StateChange> = [];
    const heard = await stores.runPromise(Deferred.make<void>());

    stores.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* store.subscribe;

          yield* Deferred.succeed(heard, undefined);

          while (true) changes.push(yield* PubSub.take(subscription));
        }),
      ),
    );

    await stores.runPromise(Deferred.await(heard));

    const app: Omit<InboxApp, "runtime"> = {
      stores,
      modes: ["up", "hanging", "refusing"],
      asked: doors.map(() => []),
      lines: doors.map(() => null),
      changes,
    };

    const runtime = ManagedRuntime.make(
      Inbox.layer.pipe(
        Layer.provide([
          Layer.succeed(Store, store),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, noPlannotator),
          Layer.succeed(FetchHttpClient.Fetch, fakeFetch(app)),
        ]),
      ),
    );

    const opened: InboxApp = { ...app, runtime };

    // The answering door's line comes up before the first step
    for (let tries = 0; tries < 100; tries++) {
      if ((await states(opened))[pairingOf(0)] === "online") break;

      await Bun.sleep(10);
    }

    return opened;
  },
  act: async (app, a) => {
    if (a.op === "down") {
      app.modes[0] = "refusing";
      app.lines[0]?.error(new Error("The door went away"));

      return { op: "down" };
    }

    const started = performance.now();
    const pairing = pairingOf(a.door);

    const exit = await app.runtime.runPromiseExit(
      Effect.flatMap(Inbox, (inbox) =>
        a.op === "read"
          ? inbox.threads(pairing)
          : inbox.write(pairing, "/threads/msg_01/seen", {}),
      ),
    );

    return {
      op: a.op,
      ok: Exit.isSuccess(exit),
      ms: performance.now() - started,
    };
  },
  observe: async (app) => ({
    states: await states(app),
    asked: app.asked.map((each) => [...each]),
    changes: [...app.changes],
  }),
  close: async (app) => {
    await app.runtime.dispose();
    await app.stores.dispose();
  },
});

export default test<Act, State, { inbox: typeof inboxHost }>({
  id: "inbox-doors",
  maxSteps: 10,
  concurrency: 2,
  hosts: { inbox: inboxHost },
  state: () => ({ seq: 0, downAt: null, downDoneAt: null }),
  choices(w): Array<Choice<Act>> {
    const n = w.state.seq;

    return [
      ...doors.map((door) => choice<Act>({ op: "read", door, n }, 2)),
      ...doors.map((door) => choice<Act>({ op: "write", door, n }, 1)),
      ...(w.state.downAt === null ? [choice<Act>({ op: "down" }, 1)] : []),
    ];
  },
  act(w, a) {
    if (a.op === "down") w.state.downAt = w.state.seq;

    w.state.seq += 1;
    w.hosts.inbox.send(a);
  },
  reply(w, sent, raw) {
    const action = sent.action;

    if (action.op === "down") {
      w.state.downDoneAt = w.state.seq;

      return;
    }

    const reply = Option.getOrThrow(decodeCall(raw));

    assert(
      reply.ms < 1000,
      "answers-at-once",
      `${action.op} of door ${action.door} took ${Math.round(reply.ms)} ms`,
    );

    // Door 0 answers for as long as it's up, and not once it's down
    if (action.door === 0) {
      const { downAt, downDoneAt } = w.state;

      if (downAt === null) expect(reply.ok, "up-door-answers").toEqual(true);
      else if (downDoneAt !== null && downDoneAt <= action.n)
        expect(reply.ok, "down-door-refused").toEqual(false);
    } else {
      expect(reply.ok, "away-door-refused").toEqual(false);
    }
  },
  check(w) {
    const snap = w.snapshots.inbox;

    // A door that never came online is never asked for anything
    expect(snap.asked[1], "hanging-door-never-asked").toEqual([]);
    expect(snap.asked[2], "refusing-door-never-asked").toEqual([]);

    expect(snap.states[pairingOf(1)], "hanging-door-connecting").toEqual(
      "connecting",
    );

    if (w.state.downAt === null)
      expect(snap.states[pairingOf(0)], "up-door-online").toEqual("online");

    // Every Inbox change goes out on the server's changes, named by its Inbox
    for (const change of snap.changes)
      assert(
        change.topic === "plannotator" &&
          doors.some((door) => change.pairing === pairingOf(door)),
        "changes-name-their-inbox",
        JSON.stringify(change),
      );

    assert(
      snap.changes.some((change) => change.pairing === pairingOf(0)),
      "online-door-announced",
      JSON.stringify(snap.changes),
    );

    if (snap.states[pairingOf(0)] === "offline")
      assert(
        snap.changes.filter((change) => change.pairing === pairingOf(0))
          .length >= 2,
        "offline-door-announced",
        JSON.stringify(snap.changes),
      );
  },
});
