/**
 * A Tear model of the CLI's calls against the real server layers over an
 * in-memory store, reached over HTTP the way the binary reaches them. Seeded
 * appends to the Log go through the CLI's own `run`, which fills a `key`,
 * over a link that drops: a request that never arrives, or a response lost
 * after the server applied it, a few times (within the retries) or on every
 * attempt (past them); two overlapping calls sharing a key; and reads. It
 * checks that however the link fails and however calls overlap, a change is
 * applied at most once per key: a call that returns left exactly one row, a
 * call that gave up left one only if a request ever arrived, and no row
 * appears that no call asked for.
 *
 * The server is on a socket, so its clock is the real one; randomness is
 * Effect's, seeded per call, so a replay draws the same keys.
 */
/* oxlint-disable anti-slop/no-conditional-empty-object-spread, anti-slop-effect/no-manual-tag-comparison -- the model builds plain-data calls and reads the link's failures by tag */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import {
  Duration,
  Effect,
  Layer,
  ManagedRuntime,
  Predicate,
  Random,
  Redacted,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpServer,
} from "effect/http";
import { type Api, layer as apiLayer } from "./client.ts";
import { run } from "./ops/run.ts";
import { find } from "./ops/table.ts";

type Drop = "none" | "request" | "response";

type Act =
  | { op: "append"; drop: Drop; times: number }
  | { op: "overlap"; drop: Drop; times: number }
  | { op: "read" };

interface Reply {
  readonly ok: boolean;
  /** Rows of this call's text the server holds after it. */
  readonly rows: number;
  /** Which entry the call wrote, `-1` for a read. */
  readonly n: number;
}

const isReply = Schema.is(
  Schema.Struct({ ok: Schema.Boolean, rows: Schema.Int, n: Schema.Int }),
);

interface Snap {
  readonly counts: Readonly<Record<string, number>>;
}

interface State {
  /** The rows each text may have: a range, since a call that gave up may or may not have arrived. */
  readonly expected: Record<string, { min: number; max: number }>;
}

const retries = 3;

const serverLayer = Host.layer.pipe(
  Layer.provide(DashboardFiles.fromBundle({})),
  Layer.provideMerge(Services.layer),
  Layer.provide(GitHubConfig.layerTest()),
  Layer.provide(Secrets.layerRandom),
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
  Layer.provideMerge(BunHttpServer.layerTest),
  Layer.provide(BunServices.layer),
);

type ServerServices = Layer.Success<typeof serverLayer>;

interface Fault {
  drop: Drop;
  remaining: number;
}

interface App {
  readonly server: ManagedRuntime.ManagedRuntime<ServerServices, unknown>;
  readonly api: ManagedRuntime.ManagedRuntime<Api, unknown>;
  readonly seed: string;
  readonly calls: { n: number; entries: number };
  /** The faults to apply, by the entry text a request carries. */
  readonly faults: Map<string, Fault>;
}

const text = (n: number) => `entry ${n}`;

const operation = (tag: string) => {
  const op = find(tag);

  if (op === undefined) throw new Error(`No ${tag}`);

  return op;
};

const entry = (n: number, key?: string) => ({
  kind: "system",
  text: text(n),
  notable: true,
  level: "info",
  ...(key === undefined ? {} : { key }),
});

const entryPattern = /entry \d+/;

/** The entry text in a request's body, if it carries one. */
const entryOf = (request: { readonly body: unknown }) => {
  const body = Predicate.hasProperty(request.body, "body")
    ? request.body.body
    : undefined;

  return body instanceof Uint8Array
    ? entryPattern.exec(new TextDecoder().decode(body))?.[0]
    : undefined;
};

const model = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const server = ManagedRuntime.make(serverLayer);

    const base = await server.runPromise(
      HttpServer.addressFormattedWith(Effect.succeed),
    );

    const issued = await server.runPromise(
      Effect.flatMap(Infra, (infra) =>
        infra.issueToken({ name: "model", scope: "cli" }),
      ),
    );

    const faults = new Map<string, Fault>();

    const flaky = (client: HttpClient.HttpClient) =>
      HttpClient.transform(client, (response, request) =>
        Effect.suspend(() => {
          const which = entryOf(request);
          const fault = which === undefined ? undefined : faults.get(which);

          if (fault === undefined || fault.remaining <= 0) return response;

          fault.remaining -= 1;

          const lost = Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "The link dropped",
              }),
            }),
          );

          // A lost response is lost after the server has answered it in full
          return fault.drop === "request"
            ? lost
            : Effect.flatMap(response, (each) =>
                Effect.flatMap(each.text, () => lost),
              );
        }),
      );

    const api = ManagedRuntime.make(
      apiLayer({
        server: base,
        token: Redacted.make(Redacted.value(issued.secret)),
        http: Layer.effect(
          HttpClient.HttpClient,
          Effect.map(HttpClient.HttpClient, flaky),
        ).pipe(Layer.provide(FetchHttpClient.layer)),
      }),
    );

    return {
      server,
      api,
      seed: ctx.seed.toString(),
      calls: { n: 0, entries: 0 },
      faults,
    };
  },
  act: async (app, a) => {
    const seeded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`));

    const options = { retries, delay: Duration.zero };

    const rowsOf = (n: number) =>
      app.server.runPromise(
        Effect.flatMap(Log, (log) => log.read({ limit: 200 })).pipe(
          Effect.map(
            (page) =>
              page.entries.filter((each) => each.text === text(n)).length,
          ),
        ),
      );

    if (a.op === "read") {
      const exit = await app.api.runPromiseExit(
        seeded(run(operation("log.read"), { limit: 50 }, options)),
      );

      return { ok: exit._tag === "Success", rows: 0, n: -1 };
    }

    const n = app.calls.entries++;

    app.faults.set(text(n), { drop: a.drop, remaining: a.times });

    if (a.op === "append") {
      const exit = await app.api.runPromiseExit(
        seeded(run(operation("log.append"), entry(n), options)),
      );

      return { ok: exit._tag === "Success", rows: await rowsOf(n), n };
    }

    // Two calls at once with one key: the server applies it once
    const key = `overlap-${n}`;

    const exits = await Promise.all([
      app.api.runPromiseExit(
        seeded(run(operation("log.append"), entry(n, key), options)),
      ),
      app.api.runPromiseExit(
        seeded(run(operation("log.append"), entry(n, key), options)),
      ),
    ]);

    return {
      ok: exits.every((exit) => exit._tag === "Success"),
      rows: await rowsOf(n),
      n,
    };
  },
  observe: (app) =>
    app.server.runPromise(
      Effect.flatMap(Log, (log) => log.read({ limit: 200 })).pipe(
        Effect.map((page) => {
          const counts: Record<string, number> = {};

          for (const each of page.entries)
            if (each.text.startsWith("entry "))
              counts[each.text] = (counts[each.text] ?? 0) + 1;

          return { counts };
        }),
      ),
    ),
  close: async (app) => {
    await app.api.dispose();
    await app.server.dispose();
  },
});

const drops: ReadonlyArray<readonly [Drop, number]> = [
  ["none", 0],
  ["response", 1],
  ["response", 2],
  ["request", 1],
  ["request", 3],
  // Past the retries: the call gives up
  ["response", 9],
  ["request", 9],
];

export default test<Act, State, { server: typeof model }>({
  id: "cli",
  maxSteps: 12,
  concurrency: 2,
  hosts: { server: model },
  state: () => ({ expected: {} }),
  choices(): Choice<Act>[] {
    return [
      ...drops.map(([drop, times]) =>
        choice<Act>({ op: "append", drop, times }, 2),
      ),
      ...drops.map(([drop, times]) =>
        choice<Act>({ op: "overlap", drop, times }),
      ),
      choice<Act>({ op: "read" }),
    ];
  },
  act(w, a) {
    w.hosts.server.send(a);
  },
  reply(w, sent, answer) {
    const a = sent.action;

    if (!isReply(answer)) return;

    const reply = answer;

    if (a.op === "read") {
      assert(reply.ok, "read-succeeds", "log.read through the CLI failed");

      return;
    }

    // Every attempt dropped: the call gives up. A lost response was still
    // applied by the server; a request that never arrived wasn't.
    const gaveUp = a.drop !== "none" && a.times > retries;

    const range =
      !gaveUp || a.drop === "response"
        ? { min: 1, max: 1 }
        : { min: 0, max: 0 };

    w.state.expected[text(reply.n)] = range;

    assert(
      reply.ok === !gaveUp,
      "a-call-fails-only-past-its-retries",
      `${a.op} ${a.drop} x${a.times} ok=${reply.ok}`,
    );

    assert(
      reply.rows >= range.min && reply.rows <= range.max,
      "applied-once-per-key",
      `${a.op} ${a.drop} x${a.times} left ${reply.rows} rows of ${text(reply.n)}, expected ${range.min} to ${range.max}`,
    );
  },
  check(w) {
    const counts = w.snapshots.server.counts;

    for (const [textOf, range] of Object.entries(w.state.expected)) {
      const rows = counts[textOf] ?? 0;

      assert(
        rows >= range.min && rows <= range.max,
        "rows-match-what-was-asked",
        `${textOf} has ${rows} rows, expected ${range.min} to ${range.max}`,
      );
    }

    for (const textOf of Object.keys(counts))
      expect(
        textOf in w.state.expected,
        `a-row-was-asked-for:${textOf}`,
      ).toEqual(true);
  },
});
