/**
 * The host's front door over a real Bun server on a spare port, with the
 * real services behind it: a missing or unknown token is refused as a typed
 * `Unauthorized` through every service's `layerRemote`, over HTTP and over
 * the dashboard's one socket, which carries many streams at once, the backup download
 * route answers before the dashboard's catch-all, `held.answer` only credits
 * an answer to the surface the token belongs to, and each service's handlers
 * refuse the scopes that may not call them. Runs is built here as the binary
 * builds it, over the worker channel and the work-time calendar, and a
 * worker dialling the channel with a real WebSocket calls the host's group
 * through the handlers its connection is served with. An Inbox reply a
 * worker reads reaches a coordinator's session through the real Sessions,
 * which stores the wake while that session's machine is away.
 */
import { expect, test } from "bun:test";
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import * as Automations from "@upkeep/api/automations/Rpc";
import { Service as AutomationsService } from "@upkeep/api/automations/Service";
import * as Checks from "@upkeep/api/checks/Rpc";
import { Ran, StartCheck } from "@upkeep/api/checks/Schema";
import { Service as ChecksService } from "@upkeep/api/checks/Service";
import * as Coordinators from "@upkeep/api/coordinators/Rpc";
import { Service as CoordinatorsService } from "@upkeep/api/coordinators/Service";
import * as GitHub from "@upkeep/api/github/Rpc";
import { NewShepherdEvent, TokenRequest } from "@upkeep/api/github/Schema";
import { Service as GitHubService } from "@upkeep/api/github/Service";
import * as Held from "@upkeep/api/held/Rpc";
import { MarkSent } from "@upkeep/api/held/Schema";
import { Service as HeldService } from "@upkeep/api/held/Service";
import * as Inbox from "@upkeep/api/inbox/Rpc";
import { IncomingReply, Routed } from "@upkeep/api/inbox/Schema";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import {
  AutomationId,
  CoordinatorId,
  type HeldId,
  MachineId,
  RepoSlug,
  RequestId,
  RunId,
  SessionId,
  WikiPath,
  WorkId,
} from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Rpc";
import { Service as InfraService } from "@upkeep/api/infra/Service";
import * as Live from "@upkeep/api/live/Rpc";
import { Service as LiveService } from "@upkeep/api/live/Service";
import * as Log from "@upkeep/api/log/Rpc";
import { Service as LogService } from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Rpc";
import { Hello } from "@upkeep/api/machines/Schema";
import { Service as MachinesService } from "@upkeep/api/machines/Service";
import * as Notifier from "@upkeep/api/notifier/Rpc";
import { Subscription } from "@upkeep/api/notifier/Schema";
import { Service as NotifierService } from "@upkeep/api/notifier/Service";
import * as Requests from "@upkeep/api/requests/Rpc";
import { Message } from "@upkeep/api/requests/Schema";
import {
  maxAttachmentBytes,
  RequestFile,
  requestFilesPath,
} from "@upkeep/api/files";
import { Service as RequestsService } from "@upkeep/api/requests/Service";
import {
  authHeader,
  bearer,
  bearerProtocol,
  channelPath,
  clientVersionHeader,
  movePackPath,
  pairingPaths,
  protocol,
  rpcPath,
  rpcSocketPath,
  rpcSocketProtocol,
  serverVersionHeader,
  toolCallHeader,
} from "@upkeep/api/protocol";
import { openLink } from "@upkeep/api/mux";
import { unauthorized } from "@upkeep/api/remote";
import * as Runs from "@upkeep/api/runs/Rpc";
import { Fired, NewPark, type Queue } from "@upkeep/api/runs/Schema";
import { Service as RunsService } from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Rpc";
import { Service as SessionsService } from "@upkeep/api/sessions/Service";
import * as Wiki from "@upkeep/api/wiki/Rpc";
import { Service as WikiService } from "@upkeep/api/wiki/Service";
import * as Work from "@upkeep/api/work/Rpc";
import { ClaimForRun } from "@upkeep/api/work/Schema";
import { Service as WorkService } from "@upkeep/api/work/Service";
import { Service as QueueService } from "@upkeep/api/work/Queue";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
  Stream,
  Struct,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
} from "effect/http";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { SqlClient } from "effect/sql";
import { pullRequestsPath } from "@upkeep/api/pull-requests";
import { repositoriesPath } from "@upkeep/api/repositories";
import { catchUpPath, commitsPath } from "@upkeep/api/sidebar";
import { backupsPath } from "../backups/Http.ts";
import * as GitHubConfig from "../github/config.ts";
import { pullFace } from "../held/pull-face.ts";
import { seenOf } from "@upkeep/api/held/pull";
import { requestEventsPath, requestsPath } from "../requests/Http.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import { ownTokenPath } from "../tokens/Http.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { DashboardFiles } from "./DashboardFiles.ts";
import * as Guard from "./guard.ts";
import * as Host from "./Host.ts";
import { ServerRpcs } from "@upkeep/api/server";
import * as Services from "./services.ts";

const files = Layer.succeed(
  DashboardFiles,
  new Map([["index.html", "<!doctype html><title>Upkeep</title>"]]),
);

/** The version the test server runs, so a dashboard naming another is behind it. */
const running = "0.87.0.r10.gabc1234";

/** The host as the binary serves it, over a store in `stateDir`. */
const server = (stateDir: string) =>
  Host.layer.pipe(
    Layer.provide(files),
    Layer.provide(Layer.succeed(Guard.RunningVersion, running)),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layerRandom),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(
      Config.layerTest({ stateDir, wikiDir: `${stateDir}/wiki` }),
    ),
    Layer.provideMerge(BunHttpServer.layerTest),
  );

/** What a call over HTTP adds to the dashboard's own: the build version it names, when it names one, whether it says it's from one of the plugin's tools, and where the statuses answered are recorded. */
interface HttpCall {
  readonly version?: string;
  readonly tool?: boolean;
  readonly statuses?: Array<number>;
}

const fromTool: HttpCall = { tool: true };

/** Every landed service's `layerRemote`, calling the server at `server` with `token`, over HTTP or the dashboard's socket. */
const remote = (
  server: string,
  token: string | undefined,
  transport: "http" | "socket" = "http",
  call: HttpCall = {},
) =>
  Layer.mergeAll(
    Automations.layerRemote,
    Checks.layerRemote,
    Coordinators.layerRemote,
    GitHub.layerRemote,
    Held.layerRemote,
    Inbox.layerRemote,
    Infra.layerRemote,
    Live.layerRemote,
    Log.layerRemote,
    Machines.layerRemote,
    Notifier.layerRemote,
    Requests.layerRemote,
    Runs.layerRemote,
    Sessions.layerRemote,
    Wiki.layerRemote,
    Work.layerRemote,
  ).pipe(
    Layer.provide(
      transport === "socket"
        ? RpcClient.layerProtocolSocket().pipe(
            Layer.provide(
              Socket.layerWebSocket(
                new URL(rpcSocketPath, server.replace(/^http/, "ws")).href,
                {
                  protocols:
                    token === undefined
                      ? [rpcSocketProtocol]
                      : [rpcSocketProtocol, bearerProtocol(token)],
                },
              ),
            ),
            Layer.provide(Socket.layerWebSocketConstructorGlobal),
            Layer.provide(RpcSerialization.layerJson),
          )
        : RpcClient.layerProtocolHttp({
            url: new URL(rpcPath, server).href,
            transformClient: (client) =>
              client.pipe(
                HttpClient.mapRequest((request) =>
                  request.pipe(
                    token === undefined
                      ? (each) => each
                      : HttpClientRequest.bearerToken(token),
                    call.version === undefined
                      ? (each) => each
                      : HttpClientRequest.setHeader(
                          clientVersionHeader,
                          call.version,
                        ),
                    call.tool === true
                      ? HttpClientRequest.setHeader(toolCallHeader, "1")
                      : (each) => each,
                  ),
                ),
                HttpClient.tap((response) =>
                  Effect.sync(() => {
                    call.statuses?.push(response.status);
                  }),
                ),
              ),
          }).pipe(
            Layer.provide(RpcSerialization.layerNdjson),
            Layer.provide(FetchHttpClient.layer),
          ),
    ),
  );

type Remote = Layer.Success<ReturnType<typeof remote>>;

/** How a remote call ended: `ok`, `Unauthorized: <message>`, or anything else. */
const outcome = <A, E>(
  effect: Effect.Effect<A, E, Remote>,
  token?: string,
  transport: "http" | "socket" = "http",
  call?: HttpCall,
) =>
  HttpServer.addressFormattedWith((server) =>
    effect.pipe(
      Effect.provide(remote(server, token, transport, call)),
      Effect.exit,
    ),
  ).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit)
        ? "ok"
        : Option.match(unauthorized(exit.cause), {
            onNone: () => `other: ${Cause.pretty(exit.cause)}`,
            onSome: (error) => `Unauthorized: ${error.message}`,
          }),
    ),
  );

/** What a remote call answered with, which has to succeed. */
const outcomeValue = <A, E>(
  effect: Effect.Effect<A, E, Remote>,
  token: string,
) =>
  HttpServer.addressFormattedWith((server) =>
    effect.pipe(Effect.provide(remote(server, token, "http"))),
  );

/** `held.escalate`, which only agents call, so no dashboard service carries it; as the plugin's tool unless told otherwise. */
const escalate = (
  held: HeldId,
  session: SessionId,
  token: string,
  call: HttpCall = fromTool,
) =>
  HttpServer.addressFormattedWith((server) =>
    RpcClient.make(ServerRpcs).pipe(
      Effect.flatMap((client) =>
        client["held.escalate"]({ held, session, reason: "Not sure" }),
      ),
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolHttp({
          url: new URL(rpcPath, server).href,
          transformClient: HttpClient.mapRequest((request) =>
            request.pipe(
              HttpClientRequest.bearerToken(token),
              call.tool === true
                ? HttpClientRequest.setHeader(toolCallHeader, "1")
                : (each) => each,
            ),
          ),
        }).pipe(
          Layer.provide(RpcSerialization.layerNdjson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.exit,
    ),
  ).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit) ? "ok" : Cause.pretty(exit.cause),
    ),
  );

/** Like `outcome`, but a call that gets past the scope check says so, whatever the service then answers. */
const pastScope = <A, E>(effect: Effect.Effect<A, E, Remote>, token?: string) =>
  outcome(effect, token).pipe(
    Effect.map((result) =>
      result.startsWith("Unauthorized") ? result : "past the scope check",
    ),
  );

const get = (path: string, token?: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(path);

    const response = yield* http.execute(
      token === undefined
        ? request
        : request.pipe(HttpClientRequest.bearerToken(token)),
    );

    return {
      status: response.status,
      text: yield* response.text,
    };
  });

const start = Schema.decodeUnknownSync(StartCheck)({
  key: "host-test",
  repo: "timmo001/upkeep",
  commit: "0123456789abcdef0123456789abcdef01234567",
  name: "mise run test",
  kind: "test",
  speed: "full",
  inputs: "lock-1",
  ran: Ran.cases.Run.make({ run: RunId.make("run_host") }),
});

const sent = Schema.decodeUnknownSync(MarkSent);

const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeFile = Schema.decodeUnknownEffect(RequestFile);
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(Message));

const claim = Schema.decodeUnknownSync(ClaimForRun)({
  repo: "timmo001/upkeep",
  branch: "fix",
  run: "run_1",
  machine: "other",
});

/** A by-hand run of `noop`, said to come from the CLI. */
const byHand: Queue = {
  automation: AutomationId.make("noop"),
  fired: Fired.cases.ByHand.make({ by: "cli" }),
};

/** A by-hand run of a machine's `first-party` stage. */
const firstParty = (machine: string, by: "cli" | "session"): Queue => ({
  automation: AutomationId.make(`machine-${machine}-first-party`),
  fired: Fired.cases.ByHand.make({ by }),
});

const park = Schema.decodeUnknownSync(NewPark)({
  repo: "timmo001/upkeep",
  reason: "host test",
});

/** An Upkeep event no automation in the test store listens for. */
const emit = Effect.flatMap(RunsService, (runs) =>
  runs.emit({ event: "release.found" }),
);

const hello = Schema.decodeUnknownSync(Hello)({
  machine: "box",
  protocol,
  version: "0.0.0",
  instance: "host-test",
  capabilities: { os: "linux", arch: "x64", runners: [], tools: [], steps: [] },
});

const tokenFor = Schema.decodeUnknownSync(TokenRequest)({
  repo: "timmo001/upkeep",
  use: "read",
});

const shepherd = { repo: RepoSlug.make("timmo001/upkeep"), number: 7 };

const shepherdNote = Schema.decodeUnknownSync(NewShepherdEvent)({
  key: "host-test",
  repo: "timmo001/upkeep",
  number: 7,
  kind: "noticed",
  text: "From the host test",
});

const subscription = Schema.decodeUnknownSync(Subscription)({
  endpoint: "https://push.example/host-test",
  keys: { p256dh: "key", auth: "auth" },
  label: "Host test",
});

/** A coordinator's session on another machine than the worker token's `box`. */
const linked = SessionId.make("ses_host_test");

const link = Effect.flatMap(SessionsService, (sessions) =>
  sessions.link({
    session: linked,
    coordinator: CoordinatorId.make("general"),
    role: "coordinator",
    machine: MachineId.make("other"),
    runner: "headless",
    directory: "/work",
  }),
);

const linkBuilder = Effect.flatMap(SessionsService, (sessions) =>
  sessions.link({
    session: linked,
    coordinator: CoordinatorId.make("general"),
    role: "builder",
    machine: MachineId.make("other"),
    runner: "headless",
    directory: "/work",
  }),
);

const observe = Effect.flatMap(SessionsService, (sessions) =>
  sessions.observe({ session: linked, state: "idle" }),
);

const snapshot = Effect.flatMap(LiveService, (live) => live.snapshot({}));

/** A reply read on `door`, into a thread the server hasn't seen. */
const replyOn = (door: string) =>
  Schema.decodeUnknownSync(IncomingReply)({
    door,
    thread: "thr_host",
    message: `msg_host_${door}`,
    text: "From the host test",
    answers: {},
    at: "2026-12-19T12:00:00.000Z",
  });

const ingest = (door: string) =>
  Effect.flatMap(InboxService, (inbox) => inbox.ingest(replyOn(door)));

const wikiPath = WikiPath.make("coordinators/upkeep");

/** Upkeep's own coordinator page, which its brief always carries. */
const upkeepPage = [
  "---",
  "title: Upkeep",
  "---",
  "# Upkeep",
  "",
  "The Upkeep coordinator.",
  "",
  "## Decisions",
  "",
  "### Rebuild from scratch",
  "",
  "Kind: design decision, set by him on 2026-12-18",
  "Says: Rebuild it as one system.",
  "",
].join("\n");

const wikiCall = <A, E>(
  use: (wiki: WikiService["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(WikiService, use);

const proposal = {
  path: wikiPath,
  kind: "fix",
  text: "Says: Rebuild it as one system.",
  why: "From the host test",
  by: { coordinator: CoordinatorId.make("upkeep") },
} as const;

/** Runs `body` against a server over a fresh state folder, with `wiki`'s pages in its wiki folder. */
const run = <A, E>(
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof server>>>,
  wiki: Record<string, string> = {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        for (const [path, text] of Object.entries(wiki)) {
          const file = `${stateDir}/wiki/${path}.md`;

          yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), {
            recursive: true,
          });
          yield* fs.writeFileString(file, text);
        }

        return yield* body.pipe(Effect.provide(server(stateDir)));
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

/** Issues a token of each scope in process, as `upkeep token issue` would. */
const tokens = Effect.gen(function* () {
  const infra = yield* InfraService;

  const issue = (scope: "dashboard" | "cli" | "plugin") =>
    infra
      .issueToken({ name: scope, scope })
      .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

  const worker = yield* infra.issueToken({
    name: "worker",
    scope: "worker",
    machine: MachineId.make("box"),
  });

  return {
    dashboard: yield* issue("dashboard"),
    cli: yield* issue("cli"),
    plugin: yield* issue("plugin"),
    worker: Redacted.value(worker.secret),
  };
});

test("a missing or unknown token is refused as Unauthorized through layerRemote", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;
      const list = Effect.flatMap(WorkService, (work) => work.projects());
      const read = Effect.flatMap(LogService, (log) => log.read({ limit: 5 }));

      return {
        none: yield* outcome(list),
        unknown: yield* outcome(read, "upk_nothing"),
        known: yield* outcome(list, dashboard),
      };
    }),
  );

  expect(result).toEqual({
    none: "Unauthorized: Missing bearer token",
    unknown: "Unauthorized: Unknown token",
    known: "ok",
  });
});

test("the queue puts work by what the server holds, names a coordinator's line and isn't a worker's to read", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { cli, plugin, worker } = yield* tokens;
      const coordinator = CoordinatorId.make("general");

      // The coordinator's session on `other`, idle
      yield* link;
      yield* observe;

      const http = <A, E>(token: string, effect: Effect.Effect<A, E, Remote>) =>
        HttpServer.addressFormattedWith((server) =>
          effect.pipe(Effect.provide(remote(server, token))),
        );

      const make = (title: string) =>
        http(
          cli,
          Effect.flatMap(WorkService, (work) =>
            work.create({
              kind: "task",
              title,
              stages: [],
              coordinator,
              state: "todo",
            }),
          ),
        );

      const first = yield* make("first");
      const second = yield* make("second");

      // As the plugin sends it, with the session it was called from
      yield* http(
        plugin,
        Effect.flatMap(WorkService, (work) =>
          work.update({
            work: first.id,
            patch: {
              status: { text: "Waiting for the beta" },
              place: { to: "top" },
            },
            session: linked,
          }),
        ),
      );

      const read = Effect.flatMap(QueueService, (queue) => queue.queue());
      const queue = yield* http(cli, read);

      return {
        first: first.id,
        second: second.id,
        rows: queue.rows.map((row) => ({
          work: row.work.id,
          group: row.group,
          place: row.work.place,
          saidBy: row.saidBy,
        })),
        inbox: queue.inbox,
        worker: yield* outcome(read, worker),
      };
    }),
  );

  expect(result.rows).toEqual([
    {
      work: result.first,
      group: "queued",
      place: { rank: 1, by: "coordinator" },
      saidBy: CoordinatorId.make("general"),
    },
    {
      work: result.second,
      group: "queued",
      place: { rank: 2, by: "coordinator" },
      saidBy: undefined,
    },
  ]);
  expect(result.inbox).toBe("unknown");
  expect(result.worker).toStartWith("Unauthorized");
});

test("a line isn't written by another coordinator or by a token with no session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { cli, plugin, worker } = yield* tokens;

      // General's coordinator session
      yield* link;
      yield* observe;

      const http = <A, E>(token: string, effect: Effect.Effect<A, E, Remote>) =>
        HttpServer.addressFormattedWith((server) =>
          effect.pipe(Effect.provide(remote(server, token))),
        );

      const made = yield* http(
        cli,
        Effect.flatMap(WorkService, (work) =>
          work.create({
            kind: "task",
            title: "theirs",
            stages: [],
            coordinator: CoordinatorId.make("upkeep"),
          }),
        ),
      );

      const write = (session?: SessionId) =>
        Effect.flatMap(WorkService, (work) =>
          work.update({
            work: made.id,
            patch: { status: { text: "Mine now" } },
            ...(session !== undefined && { session }),
          }),
        );

      const refused = [
        yield* outcome(write(linked), plugin),
        yield* outcome(write(), plugin),
        yield* outcome(write(), worker),
      ];

      const kept = yield* http(
        cli,
        Effect.flatMap(WorkService, (work) => work.get({ work: made.id })),
      );

      return { refused, status: kept.status };
    }),
  );

  for (const each of result.refused)
    expect(each).toStartWith("Unauthorized: Only the user");

  expect(result.status).toBeUndefined();
});

test("a light user's request wakes General, its reply comes back, and no other light token reads it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { plugin, dashboard, worker } = yield* tokens;
      const infra = yield* InfraService;
      const general = CoordinatorId.make("general");
      const session = SessionId.make("ses_general_host");

      const sam = yield* infra.issueToken({ name: "Sam", scope: "light" });
      const alex = yield* infra.issueToken({ name: "Alex", scope: "light" });
      const theirs = Redacted.value(sam.secret);

      // `box` is known but away, so a wake for General's session is stored
      yield* viaChannel(worker, (client) => client["machines.hello"](hello));
      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session,
          coordinator: general,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );
      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: general, session }),
      );

      const list = (thread?: string) =>
        Effect.flatMap(RequestsService, (requests) =>
          requests.list(thread === undefined ? {} : { thread }),
        );

      const as = <A, E>(token: string, call: Effect.Effect<A, E, Remote>) =>
        HttpServer.addressFormattedWith((address) =>
          call.pipe(Effect.provide(remote(address, token))),
        );

      const sent = yield* as(
        theirs,
        Effect.flatMap(RequestsService, (requests) =>
          requests.send({ text: "Kestrel is down" }),
        ),
      );

      const wakes = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{
            readonly message: string;
          }>`SELECT message FROM session_wakes WHERE session = ${session}
            ORDER BY rowid`,
      );

      const woken = yield* wakes;

      const replied = yield* as(
        plugin,
        Effect.flatMap(RequestsService, (requests) =>
          requests.reply({
            request: sent.id,
            text: "It's back",
            suggestions: ["Thanks", "It's down again"],
          }),
        ),
      );

      const before = {
        woken: woken.map(({ message }) =>
          [`Request: ${sent.id}`, "From: Sam", "> Kestrel is down"].every(
            (part) => message.includes(part),
          ),
        ),
        own: (yield* as(theirs, list())).map((each) => ({
          text: each.text,
          suggestions: each.suggestions,
        })),
        admin: (yield* as(dashboard, list(sam.token.id))).length,
        another: yield* as(Redacted.value(alex.secret), list()),
        peeking: yield* outcome(
          list(sam.token.id),
          Redacted.value(alex.secret),
        ),
        replying: yield* outcome(
          Effect.flatMap(RequestsService, (requests) =>
            requests.reply({ request: sent.id, text: "Not me" }),
          ),
          theirs,
        ),
        announced: replied.announced,
      };

      // The stream is the thread as it is until it starts from scratch
      const reading = yield* Deferred.make<void>();

      const followed = yield* as(
        theirs,
        Effect.flatMap(RequestsService, (requests) =>
          requests.changes({}).pipe(
            Stream.tap(() => Deferred.succeed(reading, undefined)),
            Stream.runCollect,
          ),
        ),
      ).pipe(Effect.forkChild);

      yield* Deferred.await(reading);
      yield* as(
        theirs,
        Effect.flatMap(RequestsService, (requests) => requests.fresh()),
      );

      const streamed = (yield* Fiber.join(followed)).length;

      const cleared = {
        own: yield* as(theirs, list()),
        admin: yield* as(dashboard, list(sam.token.id)),
        replayed: yield* as(
          theirs,
          Effect.flatMap(RequestsService, (requests) =>
            requests
              .changes({})
              .pipe(Stream.timeout("200 millis"), Stream.runCollect),
          ),
        ),
        kept: (yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`SELECT id FROM requests WHERE thread = ${sam.token.id}`,
        )).length,
      };

      yield* as(
        theirs,
        Effect.flatMap(RequestsService, (requests) =>
          requests.send({ text: "Do it again" }),
        ),
      );

      const next = (yield* wakes).at(-1)?.message ?? "";

      return {
        ...before,
        streamed,
        cleared,
        startedFresh:
          next.includes("This is a fresh conversation") &&
          !next.includes("Kestrel is down"),
      };
    }),
  );

  expect(result).toEqual({
    woken: [true],
    own: [
      { text: "Kestrel is down", suggestions: undefined },
      { text: "It's back", suggestions: ["Thanks", "It's down again"] },
    ],
    admin: 2,
    another: [],
    peeking: "Unauthorized: A light token reads only its own thread",
    replying: "Unauthorized: A light token can't do this",
    announced: "no-person",
    streamed: 2,
    cleared: { own: [], admin: [], replayed: [], kept: 2 },
    startedFresh: true,
  });
});

test("the speakers' HTTP routes take a light token, refuse every other scope and none, and stream a reply that names its request", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { plugin, worker } = yield* tokens;
      const infra = yield* InfraService;
      const general = CoordinatorId.make("general");
      const session = SessionId.make("ses_general_host");

      const speakers = yield* infra.issueToken({
        name: "Home speakers",
        scope: "light",
      });

      const token = Redacted.value(speakers.secret);

      // `box` is known but away, so a wake for General's session is stored
      yield* viaChannel(worker, (client) => client["machines.hello"](hello));
      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session,
          coordinator: general,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );
      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: general, session }),
      );

      const post = (body: { text: string; satellite: string }, as?: string) =>
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;

          const response = yield* http.execute(
            HttpClientRequest.post(requestsPath).pipe(
              HttpClientRequest.bodyJsonUnsafe(body),
              as === undefined
                ? (each) => each
                : HttpClientRequest.bearerToken(as),
            ),
          );

          return {
            status: response.status,
            message: Option.getOrUndefined(decodeMessage(yield* response.json)),
          };
        });

      const spoken = (text: string) => ({
        text,
        satellite: "assist_satellite.kitchen",
        area: "Kitchen",
        conversation: "talk_1",
      });

      const refused = {
        send: [
          (yield* post(spoken("No token"))).status,
          (yield* post(spoken("Plugin"), plugin)).status,
          (yield* post(spoken("Worker"), worker)).status,
          (yield* post({ text: "Bad", satellite: "light.kitchen" }, token))
            .status,
        ],
        events: [
          (yield* get(requestEventsPath)).status,
          (yield* get(requestEventsPath, plugin)).status,
        ],
      };

      const before = yield* post(spoken("Before the stream"), token);

      /** The first `count` events of the stream at `path`, once it's open. */
      const follow = (path: string, count: number) =>
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;

          const response = yield* http.execute(
            HttpClientRequest.get(path).pipe(
              HttpClientRequest.bearerToken(token),
            ),
          );

          return yield* response.stream.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.filter((line) => line.startsWith("data: ")),
            Stream.mapEffect((line) => decodeEvent(line.slice(6))),
            Stream.take(count),
            Stream.runCollect,
            Effect.forkChild,
          );
        });

      const live = yield* follow(requestEventsPath, 2);
      const sent = yield* post(spoken("What's the weather?"), token);
      const request = sent.message?.id ?? RequestId.make("req_none");

      yield* HttpServer.addressFormattedWith((address) =>
        Effect.flatMap(RequestsService, (requests) =>
          requests.reply({ request, text: "Dry all day" }),
        ).pipe(Effect.provide(remote(address, plugin))),
      );

      const streamed = yield* Fiber.join(live);

      const after = yield* Fiber.join(
        yield* follow(
          `${requestEventsPath}?after=${before.message?.id ?? ""}`,
          2,
        ),
      );

      return {
        refused,
        sent,
        streamed: streamed.map((each) => [each.text, each.replyTo]),
        after: after.map((each) => each.text),
      };
    }),
  );

  expect(result.refused).toEqual({
    send: [401, 403, 403, 400],
    events: [401, 403],
  });
  expect(result.sent.status).toBe(200);
  expect(result.sent.message).toMatchObject({
    from: "person",
    text: "What's the weather?",
    satellite: "assist_satellite.kitchen",
    area: "Kitchen",
    conversation: "talk_1",
  });
  expect(result.streamed).toEqual([
    ["What's the weather?", undefined],
    ["Dry all day", result.sent.message?.id],
  ]);
  expect(result.after).toEqual(["What's the weather?", "Dry all day"]);
});

test("a home-assistant token takes only the plain routes that name it, and can revoke itself", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;
      const infra = yield* InfraService;
      const http = yield* HttpClient.HttpClient;

      const issue = (name: string, scope: "home-assistant" | "light") =>
        infra
          .issueToken({ name, scope })
          .pipe(Effect.map((issued) => Redacted.value(issued.secret)));

      const home = yield* issue("Home Assistant", "home-assistant");
      const sam = yield* issue("Sam", "light");

      const status = (
        request: HttpClientRequest.HttpClientRequest,
        token: string,
      ) =>
        http
          .execute(request.pipe(HttpClientRequest.bearerToken(token)))
          .pipe(Effect.map((response) => response.status));

      const { get, post, put } = HttpClientRequest;
      const revoke = HttpClientRequest.delete(ownTokenPath);

      const unlisted = yield* Effect.forEach(
        [
          post(pairingPaths.start),
          get(`${backupsPath}/bak_1`),
          get(repositoriesPath),
          get(pullRequestsPath),
          get(commitsPath),
          get(catchUpPath),
          get(movePackPath("mov_1")),
          put(movePackPath("mov_1")),
          get(channelPath),
          post(requestFilesPath),
          get(`${requestFilesPath}/file_1`),
        ],
        (request) =>
          status(request, home).pipe(
            Effect.map((code) => [request.method, request.url, code] as const),
          ),
      );

      return {
        unlisted,
        dashboard: yield* status(revoke, dashboard),
        light: yield* status(revoke, sam),
        own: yield* status(revoke, home),
        again: yield* status(revoke, home),
        after: yield* status(get(requestEventsPath), home),
        left: (yield* infra.tokens()).map((token) => token.name),
      };
    }),
  );

  expect(
    result.unlisted.filter(([, , code]) => code !== 401 && code !== 403),
  ).toEqual([]);
  expect(result.dashboard).toBe(403);
  expect(result.light).toBe(204);
  expect(result.own).toBe(204);
  expect(result.again).toBe(401);
  expect(result.after).toBe(401);
  expect(result.left).not.toContain("Home Assistant");
  expect(result.left).not.toContain("Sam");
});

test("a worker records media only for its own machine's sessions, and no light token reads it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { worker } = yield* tokens;
      const infra = yield* InfraService;
      const sessions = yield* SessionsService;
      const sam = yield* infra.issueToken({ name: "Sam", scope: "light" });

      yield* viaChannel(worker, (client) => client["machines.hello"](hello));

      const linked = (id: string, machine: string) =>
        sessions.link({
          session: SessionId.make(id),
          machine: MachineId.make(machine),
          runner: "headless",
          directory: "/work",
        });

      const own = yield* linked("ses_media_own", "box");
      const other = yield* linked("ses_media_other", "elsewhere");

      const http = yield* HttpClient.HttpClient;

      const uploaded = yield* http.execute(
        HttpClientRequest.post(`${requestFilesPath}?name=shot.png`).pipe(
          HttpClientRequest.bodyUint8Array(
            Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
            "image/png",
          ),
          HttpClientRequest.bearerToken(worker),
        ),
      );

      const file = yield* decodeFile(yield* uploaded.json);

      const record = (session: SessionId) =>
        viaChannel(worker, (client) =>
          client["sessions.recordMedia"]({
            session,
            message: "msg_1",
            media: [{ path: "/tmp/shot.png", status: "kept", file: file.id }],
          }),
        ).pipe(
          Effect.as("recorded"),
          Effect.catchCause(() => Effect.succeed("refused")),
        );

      const read = (as: string) =>
        http
          .execute(
            HttpClientRequest.get(`${requestFilesPath}/${file.id}`).pipe(
              HttpClientRequest.bearerToken(as),
            ),
          )
          .pipe(Effect.map(({ status }) => status));

      return {
        other: yield* record(other.id),
        own: yield* record(own.id),
        light: yield* read(Redacted.value(sam.secret)),
        worker: yield* read(worker),
      };
    }),
  );

  expect(result).toEqual({
    other: "refused",
    own: "recorded",
    light: 404,
    worker: 200,
  });
});

test("attached files are read back only by their sender and the server's own callers, go with a request, and are gone with their token", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard, plugin, worker } = yield* tokens;
      const infra = yield* InfraService;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      const general = CoordinatorId.make("general");
      const session = SessionId.make("ses_general_host");

      const sam = yield* infra.issueToken({ name: "Sam", scope: "light" });
      const alex = yield* infra.issueToken({ name: "Alex", scope: "light" });
      const theirs = Redacted.value(sam.secret);
      const another = Redacted.value(alex.secret);

      // `box` is known but away, so a wake for General's session is stored
      yield* viaChannel(worker, (client) => client["machines.hello"](hello));
      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session,
          coordinator: general,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );
      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: general, session }),
      );

      const post = (
        path: string,
        as: string,
        body: (
          request: HttpClientRequest.HttpClientRequest,
        ) => HttpClientRequest.HttpClientRequest,
      ) =>
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;

          const response = yield* http.execute(
            HttpClientRequest.post(path).pipe(
              body,
              HttpClientRequest.bearerToken(as),
            ),
          );

          return { status: response.status, body: yield* response.json };
        });

      // A PNG's first bytes, so what says it's one is kept as one
      const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

      const svg = new TextEncoder().encode("<svg/>");

      const upload = (
        as: string,
        name: string,
        mime: string,
        body: Uint8Array = mime === "image/png" ? png : svg,
      ) =>
        post(
          `${requestFilesPath}?name=${encodeURIComponent(name)}`,
          as,
          HttpClientRequest.bodyUint8Array(body, mime),
        );

      const fileOf = (uploaded: { readonly body: unknown }) =>
        decodeFile(uploaded.body);

      const picture = yield* fileOf(
        yield* upload(theirs, "bin day.png", "image/png"),
      );

      const drawing = yield* fileOf(
        yield* upload(theirs, "plan – <1>.svg", "image/svg+xml"),
      );

      const read = (id: string, as: string) =>
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;

          const response = yield* http.execute(
            HttpClientRequest.get(`${requestFilesPath}/${id}`).pipe(
              HttpClientRequest.bearerToken(as),
            ),
          );

          return {
            status: response.status,
            type: response.headers["content-type"],
            sniff: response.headers["x-content-type-options"],
            disposition: response.headers["content-disposition"],
            text: yield* response.text,
          };
        });

      const send = (as: string, text: string, files: ReadonlyArray<string>) =>
        post(
          requestsPath,
          as,
          HttpClientRequest.bodyJsonUnsafe({ text, files }),
        );

      const taken = (yield* send(another, "Mine now", [picture.id])).status;
      const empty = (yield* send(theirs, "  ", [])).status;
      const sent = yield* send(theirs, "", [picture.id, drawing.id]);

      const wakes = yield* Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{ readonly files: string | null }>`SELECT files FROM session_wakes
            WHERE session = ${session}`,
      );

      const before = {
        picture: yield* read(picture.id, theirs),
        drawing: yield* read(drawing.id, theirs),
        readers: [
          (yield* read(picture.id, another)).status,
          (yield* read(picture.id, plugin)).status,
          (yield* read(picture.id, dashboard)).status,
          (yield* read(picture.id, worker)).status,
          (yield* read(picture.id, "upk_nothing")).status,
          (yield* read("file_..%2F..%2Fupkeep.db", dashboard)).status,
        ],
        uploads: [
          (yield* upload(
            theirs,
            "big.bin",
            "",
            new Uint8Array(maxAttachmentBytes + 1),
          )).status,
          (yield* upload(
            theirs,
            "full.bin",
            "",
            new Uint8Array(maxAttachmentBytes),
          )).status,
        ],
      };

      // The user's files are shared by their devices and closed to a light one
      const phone = Redacted.value(
        (yield* infra.issueToken({ name: "Phone", scope: "dashboard" })).secret,
      );

      const mine = yield* fileOf(
        yield* upload(dashboard, "mine.png", "image/png"),
      );

      const note = yield* fileOf(
        yield* upload(dashboard, "note.png", "image/png"),
      );

      const shared = {
        readers: [
          (yield* read(mine.id, phone)).status,
          (yield* read(mine.id, theirs)).status,
          (yield* read(mine.id, another)).status,
        ],
        lightSend: (yield* send(theirs, "Mine now", [mine.id])).status,
        otherDeviceSend: (yield* send(phone, "", [mine.id])).status,
        // The chat's box claims them too, from whichever device sends
        said: yield* HttpServer.addressFormattedWith((address) =>
          Effect.flatMap(SessionsService, (sessions) =>
            sessions.say({
              key: "shared-file",
              session,
              text: "Look",
              files: [note.id],
            }),
          ).pipe(
            Effect.provide(remote(address, phone)),
            Effect.as("said"),
            Effect.catch((error) => Effect.succeed(error._tag)),
          ),
        ),
      };

      // A reply's file is the plugin's own until the reply takes it
      const clip = yield* fileOf(
        yield* upload(plugin, "door.png", "image/png"),
      );

      const mislabelled = yield* fileOf(
        yield* upload(theirs, "page.png", "image/png", svg),
      );

      const asked = Option.getOrThrow(decodeMessage(sent.body)).id;

      const openers = Effect.forEach([theirs, another, dashboard], (as) =>
        Effect.map(read(clip.id, as), ({ status }) => status),
      );

      const requesting = <A, E>(
        token: string,
        call: (requests: RequestsService["Service"]) => Effect.Effect<A, E>,
      ) =>
        HttpServer.addressFormattedWith((address) =>
          Effect.flatMap(RequestsService, call).pipe(
            Effect.provide(remote(address, token)),
          ),
        );

      const reply = (files: ReadonlyArray<string>) =>
        requesting(plugin, (requests) =>
          requests.reply({ request: asked, text: "", files }),
        ).pipe(
          Effect.as("sent"),
          Effect.catch((error) => Effect.succeed(error._tag)),
        );

      const listed = requesting(theirs, (requests) => requests.list({}));

      const replied = {
        unbound: yield* openers,
        lightClaims: (yield* send(theirs, "Mine now", [clip.id])).status,
        refused: yield* reply([clip.id, "file_00000000000000000000000000"]),
        nothing: [(yield* listed).length, yield* openers],
        sent: yield* reply([clip.id]),
        bound: yield* openers,
        shown: (yield* listed)
          .at(-1)
          ?.files?.map((file) => file.id === clip.id),
        again: yield* reply([clip.id]),
      };

      yield* requesting(theirs, (requests) => requests.fresh());

      const cleared = yield* openers;
      const served = (yield* read(mislabelled.id, dashboard)).type;

      const folder = `${stateDir}/requests`;
      const onDisk = (yield* fs.readDirectory(folder)).length;
      const mode = Number((yield* fs.stat(`${folder}/${picture.id}`)).mode);

      yield* HttpServer.addressFormattedWith((address) =>
        Effect.flatMap(InfraService, (remoteInfra) =>
          remoteInfra.revokeToken({ id: sam.token.id }),
        ).pipe(Effect.provide(remote(address, dashboard))),
      );

      return {
        taken,
        empty,
        sent: sent.status,
        message: Option.getOrUndefined(decodeMessage(sent.body)),
        woken: wakes.map((wake) => wake.files),
        ids: [picture.id, drawing.id],
        kept: [mine.id, note.id],
        shared,
        replied,
        cleared,
        served,
        ...before,
        mode: mode & 0o777,
        onDisk,
        left: yield* fs.readDirectory(folder),
        gone: (yield* read(picture.id, dashboard)).status,
      };
    }),
  );

  expect(result.taken).toBe(404);
  expect(result.empty).toBe(400);
  expect(result.sent).toBe(200);
  expect(result.message?.files?.map((file) => file.name)).toEqual([
    "bin day.png",
    "plan – <1>.svg",
  ]);
  expect(result.woken).toEqual([JSON.stringify(result.ids)]);
  expect(result.picture).toMatchObject({
    status: 200,
    type: "image/png",
    sniff: "nosniff",
  });
  expect(result.picture.disposition).toBeUndefined();
  expect(result.drawing).toMatchObject({
    status: 200,
    type: "application/octet-stream",
    sniff: "nosniff",
    disposition:
      "attachment; filename=\"plan _ <1>.svg\"; filename*=UTF-8''plan%20%E2%80%93%20%3C1%3E.svg",
  });
  expect(result.readers).toEqual([404, 200, 200, 200, 401, 404]);
  expect(result.uploads).toEqual([413, 200]);
  expect(result.shared).toEqual({
    readers: [200, 404, 404],
    lightSend: 404,
    otherDeviceSend: 200,
    // Past the claim, with only the away machine to stop it
    said: "NoRunner",
  });
  expect(result.replied).toEqual({
    unbound: [404, 404, 200],
    lightClaims: 404,
    refused: "NotDelivered",
    nothing: [1, [404, 404, 200]],
    sent: "sent",
    bound: [200, 404, 200],
    shown: [true],
    again: "NotDelivered",
  });
  expect(result.cleared).toEqual([404, 404, 200]);
  // Claimed as a picture, its bytes say otherwise
  expect(result.served).toBe("application/octet-stream");
  expect(result.mode).toBe(0o600);
  expect(result.onDisk).toBe(7);
  // Revoking a light token takes its files and leaves the user's
  expect(result.left.toSorted()).toEqual(result.kept.toSorted());
  expect(result.gone).toBe(404);
});

test("the dashboard's socket takes its token as a subprotocol and carries many streams at once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;
      const held = yield* HeldService;
      const list = Effect.flatMap(WorkService, (work) => work.projects());
      const read = Effect.flatMap(LogService, (log) => log.read({ limit: 5 }));

      // More streams than a browser opens HTTP/1.1 connections, all on the
      // one socket, each taking the first item held once they're open
      const streams = Effect.gen(function* () {
        const remoteHeld = yield* HeldService;

        const followers = yield* Effect.forEach(Array.from({ length: 8 }), () =>
          remoteHeld
            .changes()
            .pipe(
              Stream.take(1),
              Stream.runCount,
              Effect.forkChild({ startImmediately: true }),
            ),
        );

        const holding = held
          .hold({
            kind: "decision",
            coordinator: CoordinatorId.make("general"),
            title: "Over the socket",
            summary: "Held while the streams are open",
            choices: [],
            about: {},
          })
          .pipe(Effect.repeat(Schedule.spaced("50 millis")));

        return yield* Effect.raceFirst(
          Fiber.joinAll(followers),
          Effect.andThen(holding, Effect.never),
        );
      });

      return {
        none: yield* outcome(list, undefined, "socket"),
        unknown: yield* outcome(read, "upk_nothing", "socket"),
        known: yield* outcome(list, dashboard, "socket"),
        streams: yield* HttpServer.addressFormattedWith((server) =>
          streams.pipe(Effect.provide(remote(server, dashboard, "socket"))),
        ),
      };
    }),
  );

  expect(result).toEqual({
    none: "Unauthorized: Missing bearer token",
    unknown: "Unauthorized: Unknown token",
    known: "ok",
    streams: [1, 1, 1, 1, 1, 1, 1, 1],
  });
});

/** How a real WebSocket dial offering `protocols` went: `open <answered protocol>`, or `refused`. `query` is added to the socket's address. */
const dial = (protocols: ReadonlyArray<string>, query = "") =>
  HttpServer.addressFormattedWith((server) =>
    Effect.callback<string>((resume) => {
      const socket = new WebSocket(
        new URL(`${rpcSocketPath}${query}`, server.replace(/^http/, "ws")).href,
        [...protocols],
      );

      socket.addEventListener("open", () => {
        resume(Effect.succeed(`open ${socket.protocol}`));
        socket.close();
      });
      socket.addEventListener("error", () => resume(Effect.succeed("refused")));
    }),
  );

test("the dashboard's socket takes only an upgrade that offers upkeep.rpc first, so the 101 never echoes a token", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;

      return {
        plainGet: (yield* get(rpcSocketPath, dashboard)).status,
        tokenOnly: yield* dial([bearerProtocol(dashboard)]),
        tokenFirst: yield* dial([bearerProtocol(dashboard), rpcSocketProtocol]),
        nothingOffered: yield* dial([]),
        rpcFirst: yield* dial([rpcSocketProtocol, bearerProtocol(dashboard)]),
      };
    }),
  );

  expect(result).toEqual({
    plainGet: 400,
    tokenOnly: "refused",
    tokenFirst: "refused",
    nothingOffered: "refused",
    rpcFirst: `open ${rpcSocketProtocol}`,
  });
});

/** A call to `path` with the token, naming `version` the way the dashboard does when there is one. */
const callNamed = (path: string, token: string, version?: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const request = HttpClientRequest.post(path).pipe(
      HttpClientRequest.bearerToken(token),
      version === undefined
        ? (each) => each
        : HttpClientRequest.setHeader(clientVersionHeader, version),
    );

    const response = yield* http.execute(request);

    return {
      status: response.status,
      served: response.headers[serverVersionHeader],
      body: yield* response.text,
    };
  });

test("a dashboard on another version than the server is refused with a 426 at the RPC route and the socket, and a CLI or worker that names none never is", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard, cli, worker } = yield* tokens;
      const behind = "0.86.0.r9.gdef5678";

      const refused = yield* callNamed(rpcPath, dashboard, behind);

      return {
        refused: { ...refused, body: JSON.parse(refused.body) },
        current: (yield* callNamed(rpcPath, dashboard, running)).status,
        cli: (yield* callNamed(rpcPath, cli)).status,
        worker: (yield* callNamed(rpcPath, worker)).status,
        dev: (yield* callNamed(rpcPath, dashboard, "dev")).status,
        answered: (yield* callNamed(rpcPath, dashboard)).served,
        socketBehind: yield* dial(
          [rpcSocketProtocol, bearerProtocol(dashboard)],
          `?${clientVersionHeader}=${behind}`,
        ),
        socketCurrent: yield* dial(
          [rpcSocketProtocol, bearerProtocol(dashboard)],
          `?${clientVersionHeader}=${running}`,
        ),
        socketNamingNone: yield* dial([
          rpcSocketProtocol,
          bearerProtocol(dashboard),
        ]),
      };
    }),
  );

  expect(result.refused).toEqual({
    status: 426,
    served: running,
    body: {
      error: "This dashboard is on another version than the server",
      version: running,
    },
  });

  expect(result.current).not.toBe(426);
  expect(result.cli).not.toBe(426);
  expect(result.worker).not.toBe(426);
  expect(result.dev).not.toBe(426);
  expect(result.answered).toBe(running);
  expect(result.socketBehind).toBe("refused");
  expect(result.socketCurrent).toBe(`open ${rpcSocketProtocol}`);
  expect(result.socketNamingNone).toBe(`open ${rpcSocketProtocol}`);
});

test("a real RpcClient over HTTP is refused with a 426 when it names another build, and a swapped build matches the package of its commit", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;
      const list = Effect.flatMap(WorkService, (work) => work.projects());

      const named = (version?: string) =>
        Effect.gen(function* () {
          const statuses: Array<number> = [];

          const ended = yield* outcome(list, dashboard, "http", {
            ...(version !== undefined && { version }),
            statuses,
          });

          return { ended, statuses };
        });

      return {
        behind: yield* named("0.86.0.r9.gdef5678"),
        ahead: yield* named("0.88.0.r11.g1234567"),
        current: yield* named(running),
        swappedOfThisCommit: yield* named("0.0.0.r1.gabc1234-swap"),
        swappedOfAnother: yield* named("0.0.0.r1.gdef5678-swap"),
        namingNone: yield* named(),
        health: JSON.parse((yield* get("/api/health")).text),
      };
    }),
  );

  expect(result.behind.statuses).toEqual([426]);
  expect(result.ahead.statuses).toEqual([426]);
  expect(result.swappedOfAnother.statuses).toEqual([426]);
  expect(result.current).toEqual({ ended: "ok", statuses: [200] });
  expect(result.swappedOfThisCommit).toEqual({ ended: "ok", statuses: [200] });
  expect(result.namingNone).toEqual({ ended: "ok", statuses: [200] });
  expect(result.health).toEqual({
    version: running,
    protocol,
    id: expect.stringMatching(/^srv_/),
  });
});

test("a backup download matches its own route before the dashboard's catch-all", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { dashboard } = yield* tokens;

      const backup = yield* Effect.flatMap(InfraService, (infra) =>
        infra.backup(),
      );

      const download = yield* get(`${backupsPath}/${backup.id}`, dashboard);

      return {
        download: [download.status, download.text.slice(0, 15)],
        noToken: (yield* get(`${backupsPath}/${backup.id}`)).status,
        page: (yield* get("/")).status,
        missing: (yield* get("/no-such-file")).status,
      };
    }),
  );

  expect(result).toEqual({
    download: [200, "SQLite format 3"],
    noToken: 401,
    page: 200,
    missing: 404,
  });
});

test("the worker channel takes only a worker's WebSocket upgrade", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      return {
        noToken: (yield* get(channelPath)).status,
        dashboard: (yield* get(channelPath, scoped.dashboard)).status,
        workerWithoutUpgrade: (yield* get(channelPath, scoped.worker)).status,
      };
    }),
  );

  expect(result).toEqual({
    noToken: 401,
    dashboard: 401,
    workerWithoutUpgrade: 400,
  });
});

const webSocketConstructor = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => Reflect.construct(globalThis.WebSocket, [url, options]),
);

/**
 * Dials the host's channel as a worker with `token`, through the real mux,
 * and hands `use` a client for the host's own group over it, as the worker
 * calls the server.
 */
const viaChannel = <A, E>(
  token: string,
  use: (
    client: RpcClient.FromGroup<
      typeof ServerRpcs,
      RpcClientError.RpcClientError
    >,
  ) => Effect.Effect<A, E>,
) =>
  HttpServer.addressFormattedWith((base) =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = new URL(channelPath, base.replace(/^http/, "ws")).href;
        const make = yield* Socket.WebSocketConstructor;

        const socket = yield* Socket.fromWebSocket(
          Effect.acquireRelease(
            Effect.sync(() =>
              make(url, { headers: { [authHeader]: bearer(token) } }),
            ),
            (ws) => Effect.sync(() => ws.close(1000)),
          ),
          { disableReconnects: true },
        );

        const link = yield* openLink(socket, "W");

        const context = yield* Layer.build(
          RpcClient.layerProtocolSocket({
            retryPolicy: Schedule.recurs(0),
          }).pipe(
            Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
            Layer.provide(RpcSerialization.layerJson),
          ),
        );

        const client = yield* RpcClient.make(ServerRpcs).pipe(
          Effect.provideContext(context),
        );

        return yield* use(client);
      }),
    ).pipe(Effect.provide(webSocketConstructor)),
  );

const failure = (error: { readonly _tag: string; readonly message: string }) =>
  `${error._tag}: ${error.message}`;

test("a worker's channel serves the host's group with its own login: hello, then Runs", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      return yield* viaChannel(scoped.worker, (client) =>
        Effect.gen(function* () {
          const welcome = yield* client["machines.hello"](hello);

          const claimed = yield* client["runs.claim"]({
            machine: MachineId.make("box"),
            lanes: 1,
          });

          const forOther = yield* client["runs.claim"]({
            machine: MachineId.make("other"),
            lanes: 1,
          }).pipe(Effect.flip);

          const emitted = yield* client["runs.emit"]({
            event: "release.found",
          });

          return {
            welcome: String(welcome.machine),
            claimed,
            forOther: failure(forOther),
            emitted,
          };
        }),
      );
    }),
  );

  expect(result).toEqual({
    welcome: "box",
    claimed: [],
    forOther: "Unauthorized: This token is for another machine than other",
    emitted: [],
  });
});

const leaseTest = [
  "---",
  "id: lease-test",
  "title: Lease test",
  "description: A by-hand run to hold a lease on.",
  "coordinator: general",
  "enabled: true",
  "when: any-time",
  "coalesce: none",
  "triggers:",
  "  - by-hand: {}",
  "steps:",
  "  - machine-stages:",
  "      stage: clean",
  "      machine: lease-test-nowhere",
  "---",
  "",
  "Gives the host test a run.",
  "",
].join("\n");

test("a worker starts a session only for a run it holds a live lease on, on its own machine, owned by that run's coordinator, and ends only a session of such a run there", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { worker } = yield* tokens;
      const box = MachineId.make("box");

      yield* viaChannel(worker, (client) => client["machines.hello"](hello));

      const queue = Effect.flatMap(RunsService, (runs) =>
        runs.queue({
          automation: AutomationId.make("lease-test"),
          fired: Fired.cases.ByHand.make({ by: "cli" }),
        }),
      );

      const held = (yield* queue).run;
      const waiting = (yield* queue).run;

      const claimed = yield* Effect.flatMap(RunsService, (runs) =>
        runs.claim({ machine: box, lanes: 1 }),
      );

      const startFor = (
        run: RunId | undefined,
        extra: {
          machine?: MachineId;
          role?: "builder" | "coordinator";
          parent?: SessionId;
          work?: WorkId;
        } = {},
      ) => {
        const base = {
          title: "From an agent step",
          role: extra.role ?? "builder",
          why: "Host test",
          prompt: "Hello",
          machine: extra.machine ?? box,
          runner: "headless",
          directory: "/work",
        } as const;

        const withRun = run === undefined ? base : { ...base, run };

        const withParent =
          extra.parent === undefined
            ? withRun
            : { ...withRun, parent: extra.parent };

        const spec =
          extra.work === undefined
            ? withParent
            : { ...withParent, work: extra.work };

        return outcome(
          Effect.flatMap(SessionsService, (sessions) => sessions.start(spec)),
          worker,
        );
      };

      const endOf = (session: SessionId) =>
        outcome(
          Effect.flatMap(SessionsService, (sessions) =>
            sessions.end({ session }),
          ),
          worker,
        );

      const onBox = SessionId.make("ses_box_host");

      /** A session on `box` that `run` started. */
      const startedBy = (session: SessionId, run: RunId | undefined) =>
        Effect.gen(function* () {
          yield* Effect.flatMap(SessionsService, (sessions) =>
            sessions.link({
              session,
              machine: box,
              runner: "headless",
              directory: "/work",
            }),
          );

          yield* Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`UPDATE sessions SET owner_run = ${run ?? null},
                owner = json_set(owner, '$.run', ${run ?? null}) WHERE id = ${session}`,
          );
        });

      const ofHeld = SessionId.make("ses_box_held_run");
      const ofWaiting = SessionId.make("ses_box_waiting_run");

      yield* link;

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: onBox,
          coordinator: CoordinatorId.make("general"),
          role: "coordinator",
          machine: box,
          runner: "headless",
          directory: "/work",
        }),
      );

      yield* startedBy(ofHeld, held?.id);
      yield* startedBy(ofWaiting, waiting?.id);

      const before = {
        claimed: claimed.map((each) => each.id === held?.id),
        noRun: yield* startFor(undefined),
        elsewhere: yield* startFor(held?.id, {
          machine: MachineId.make("other"),
        }),
        coordinator: yield* startFor(held?.id, { role: "coordinator" }),
        unknownRun: yield* startFor(RunId.make("run_unknown")),
        notLeased: yield* startFor(waiting?.id),
        parent: yield* startFor(held?.id, { parent: linked }),
        work: yield* startFor(held?.id, { work: WorkId.make("work_other") }),
        leased: (yield* startFor(held?.id)).startsWith("Unauthorized")
          ? "refused"
          : "past the scope check",
        endAnotherMachine: yield* endOf(linked),
        endNoRun: yield* endOf(onBox),
        endOtherRun: yield* endOf(ofWaiting),
        endHeldRun: (yield* endOf(ofHeld)).startsWith("Unauthorized")
          ? "refused"
          : "past the scope check",
      };

      yield* Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql`UPDATE runs SET lease_until = ${new Date(0).toISOString()} WHERE id = ${held?.id}`,
      );

      return {
        ...before,
        lapsedStart: yield* startFor(held?.id),
        lapsedEnd: yield* endOf(ofHeld),
      };
    }),
    { "automations/lease-test": leaseTest },
  );

  expect(result).toEqual({
    claimed: [true],
    noRun:
      "Unauthorized: A worker starts a session only for a run, on its own machine",
    elsewhere: "Unauthorized: This token is for another machine than other",
    coordinator: "Unauthorized: A worker can't start a coordinator session",
    unknownRun: "Unauthorized: Run run_unknown isn't there to start one for",
    notLeased: expect.stringContaining(
      "Unauthorized: This machine doesn't hold the lease on run_",
    ),
    parent:
      "Unauthorized: A worker's session belongs to its run's coordinator, so it can't name a parent or work",
    work: "Unauthorized: A worker's session belongs to its run's coordinator, so it can't name a parent or work",
    leased: "past the scope check",
    endAnotherMachine:
      "Unauthorized: This token is for another machine than other",
    endNoRun: "Unauthorized: A worker ends only a session a run started",
    endOtherRun: expect.stringContaining(
      "Unauthorized: This machine doesn't hold the lease on run_",
    ),
    endHeldRun: "past the scope check",
    lapsedStart: expect.stringMatching(
      /^Unauthorized: The lease on run_\w+ lapsed$/,
    ),
    lapsedEnd: expect.stringMatching(
      /^Unauthorized: The lease on run_\w+ lapsed$/,
    ),
  });
});

test("an Inbox reply on a worker's door is routed through the real Sessions, and a repeat is a duplicate", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { worker } = yield* tokens;
      const general = CoordinatorId.make("general");
      const session = SessionId.make("ses_general_host");

      // `box` is known but away, so a wake for its session is stored for it
      yield* viaChannel(worker, (client) => client["machines.hello"](hello));

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session,
          coordinator: general,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );

      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: general, session }),
      );

      const routed = HttpServer.addressFormattedWith((server) =>
        ingest("box").pipe(Effect.provide(remote(server, worker))),
      );

      const first = yield* routed;
      const again = yield* routed;

      const stored = yield* Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{
            readonly reason: string;
            readonly message: string;
          }>`SELECT reason, message FROM session_wakes WHERE session = ${session}`,
      );

      return { first, again: again._tag, stored };
    }),
  );

  expect(result).toEqual({
    first: Routed.cases.Coordinator.make({
      coordinator: CoordinatorId.make("general"),
    }),
    again: "Duplicate",
    stored: [
      {
        reason: "reply",
        message:
          "Plannotator Inbox reply (thread_id: thr_host, reply_to: msg_host_box)\n\nFrom the host test",
      },
    ],
  });
});

test("held.answer credits only the token's own surface, and only writers hold and send, while the dashboard may withdraw", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      const item = yield* Effect.flatMap(HeldService, (held) =>
        held.hold({
          kind: "decision",
          coordinator: CoordinatorId.make("general"),
          title: "Ship it?",
          summary: "",
          recommendation: "yes",
          choices: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          about: {},
        }),
      );

      const other = yield* Effect.flatMap(HeldService, (held) =>
        held.hold({
          kind: "failure",
          coordinator: CoordinatorId.make("general"),
          title: "Nothing to choose",
          summary: "",
          choices: [],
          about: {},
        }),
      );

      const answer = (
        from: "dashboard" | "inbox" | "session" | "cli",
        on: typeof item = item,
      ) =>
        Effect.flatMap(HeldService, (held) =>
          held.answer({ held: on.id, from, choice: "yes" }),
        );

      const another = yield* Effect.flatMap(HeldService, (held) =>
        held.hold({
          kind: "decision",
          coordinator: CoordinatorId.make("general"),
          title: "Ship it too?",
          summary: "",
          recommendation: "yes",
          choices: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          about: {},
        }),
      );

      const withHeld = <A, E>(
        f: (held: HeldService["Service"]) => Effect.Effect<A, E>,
      ) => Effect.flatMap(HeldService, f);

      return {
        dashboardAsInbox: yield* outcome(answer("inbox"), scoped.dashboard),
        cliAsDashboard: yield* outcome(answer("dashboard"), scoped.cli),
        pluginAsCli: yield* outcome(answer("cli"), scoped.plugin),
        dashboardAsSession: yield* outcome(answer("session"), scoped.dashboard),
        workerAsSession: yield* outcome(answer("session"), scoped.worker),
        workerAsDashboard: yield* outcome(answer("dashboard"), scoped.worker),
        workerAsCli: yield* outcome(answer("cli", another), scoped.worker),
        dashboardHolds: yield* outcome(
          withHeld((held) =>
            held.hold({
              kind: "failure",
              coordinator: CoordinatorId.make("general"),
              title: "From the page",
              summary: "",
              choices: [],
              about: {},
            }),
          ),
          scoped.dashboard,
        ),
        dashboardWithdraws: yield* outcome(
          withHeld((held) => held.withdraw({ held: other.id, by: "him" })),
          scoped.dashboard,
        ),
        dashboardSends: yield* outcome(
          withHeld((held) =>
            held.markSent(
              sent({ held: item.id, thread: "thr_1", message: "msg_1" }),
            ),
          ),
          scoped.dashboard,
        ),
        cliAsCli: yield* outcome(answer("cli"), scoped.cli),
      };
    }),
  );

  expect(result).toEqual({
    dashboardAsInbox: "Unauthorized: A dashboard token can't answer as inbox",
    cliAsDashboard: "Unauthorized: A cli token can't answer as dashboard",
    pluginAsCli: "Unauthorized: A plugin token can't answer as cli",
    dashboardAsSession:
      "Unauthorized: A dashboard token can't answer as session",
    workerAsSession: "Unauthorized: A worker token can't answer as session",
    workerAsDashboard: "Unauthorized: A worker token can't answer as dashboard",
    workerAsCli: "ok",
    dashboardHolds: "Unauthorized: A dashboard token can't do this",
    dashboardWithdraws: "ok",
    dashboardSends: "Unauthorized: A dashboard token can't do this",
    cliAsCli: "ok",
  });
});

test("a pull request is approved only by a sign-in that counts, and no agent's token can make one count", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      // The first dashboard token of a new server is one the user can claim
      const mine = (yield* Effect.flatMap(InfraService, (infra) =>
        infra.tokens(),
      )).filter((token) => token.name === "dashboard");

      const repo = RepoSlug.make("timmo001/upkeep");

      const card = {
        repo,
        headRepo: repo,
        branch: "feature",
        base: "main",
        title: "A change",
        body: "",
        draft: false,
        boxes: [],
        shepherd: false,
        hidden: {
          comments: [],
          template: false,
          invisible: [],
          mentions: [],
        },
      };

      const item = yield* Effect.flatMap(HeldService, (held) =>
        held.hold({
          kind: "review",
          coordinator: CoordinatorId.make("general"),
          ...pullFace(card),
          about: { repo },
          detail: {
            repo,
            branch: card.branch,
            base: card.base,
            commits: [],
            patch: "",
            diff: "",
            handler: "pull",
            pull: card,
          },
        }),
      );

      const approve = Effect.flatMap(HeldService, (held) =>
        held.answer({
          held: item.id,
          from: "dashboard",
          choice: "approve",
          seen: seenOf(card),
          ticked: [],
        }),
      );

      // As a list or an older dashboard would, without opening the card
      const unseen = (given: { seen?: string; ticked?: Array<number> }) =>
        Effect.flatMap(HeldService, (held) =>
          held.answer({
            held: item.id,
            from: "dashboard",
            choice: "approve",
            ...given,
          }),
        );

      const claim = Effect.flatMap(InfraService, (infra) =>
        Effect.forEach(mine, (token) => infra.claimTokens({ ids: [token.id] })),
      );

      const count = Effect.flatMap(InfraService, (infra) =>
        Effect.forEach(mine, (token) => infra.countToken({ id: token.id })),
      );

      return {
        before: yield* outcome(approve, scoped.dashboard),
        pluginClaims: yield* outcome(claim, scoped.plugin),
        cliCounts: yield* outcome(count, scoped.cli),
        claim: yield* outcome(claim, scoped.dashboard),
        bare: yield* outcome(unseen({}), scoped.dashboard),
        noBoxes: yield* outcome(
          unseen({ seen: seenOf(card) }),
          scoped.dashboard,
        ),
        another: yield* outcome(
          unseen({ seen: seenOf({ ...card, title: "Other" }), ticked: [] }),
          scoped.dashboard,
        ),
        after: yield* outcome(approve, scoped.dashboard),
      };
    }),
  );

  const open = expect.stringContaining("Open the card to approve this");

  expect(result).toEqual({
    before:
      "Unauthorized: This sign-in (“dashboard”) can't approve a pull request: it isn't one you've made or said is yours, so an agent could have made it. Say which sign-ins are yours, once, from here",
    pluginClaims: "Unauthorized: A plugin token can't do this",
    cliCounts: "Unauthorized: A cli token can't do this",
    claim: "ok",
    bare: open,
    noBoxes: open,
    another: open,
    after: "ok",
  });
});

test("held.withdraw: his Dismiss only without choices, an agent pulls back only with a reason from a live session of the item's coordinator, only a coordinator takes back an item with choices, the worker takes back its own machine's permissions, and by comes from the token", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const upkeep = CoordinatorId.make("upkeep");
      const box = MachineId.make("box");
      const lead = SessionId.make("ses_upkeep_lead");
      const builder = SessionId.make("ses_upkeep_builder");

      yield* link;

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: lead,
          coordinator: upkeep,
          role: "coordinator",
          machine: box,
          runner: "headless",
          directory: "/work",
        }),
      );

      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: upkeep, session: lead }),
      );

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: builder,
          parent: lead,
          role: "builder",
          machine: box,
          runner: "headless",
          directory: "/work",
        }),
      );

      const hold = (
        kind: "permission" | "decision" | "asks-you",
        title: string,
        about: { session?: SessionId } = {},
        coordinator = upkeep,
      ) =>
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            kind,
            coordinator,
            title,
            summary: "",
            ...(kind === "decision" && { recommendation: "yes" }),
            choices:
              kind === "decision"
                ? [
                    { id: "yes", label: "Yes" },
                    { id: "no", label: "No" },
                  ]
                : [],
            about,
          }),
        );

      const permission = yield* hold("permission", "Run rm", {
        session: builder,
      });

      const decision = yield* hold("decision", "Ship it?");
      const asks = yield* hold("asks-you", "Review requested");
      const forged = yield* hold("decision", "Forge test");
      const prompt = yield* hold("permission", "Run ls", { session: builder });

      const elsewhere = yield* hold(
        "permission",
        "Run cat",
        { session: linked },
        CoordinatorId.make("general"),
      );

      const withdraw = (
        input: {
          held: HeldId;
          by?: "him" | "system";
          reason?: string;
          session?: SessionId;
        },
        token: string,
      ) =>
        outcome(
          Effect.flatMap(HeldService, (held) => held.withdraw(input)),
          token,
        );

      const because = "The user said it's handled";

      const outcomes = {
        dashboardOnPermission: yield* withdraw(
          { held: permission.id },
          scoped.dashboard,
        ),
        noReason: yield* withdraw(
          { held: asks.id, session: builder },
          scoped.plugin,
        ),
        noSession: yield* withdraw(
          { held: asks.id, reason: because },
          scoped.plugin,
        ),
        unknownSession: yield* withdraw(
          { held: asks.id, reason: because, session: SessionId.make("ses_x") },
          scoped.plugin,
        ),
        otherCoordinator: yield* withdraw(
          { held: permission.id, reason: because, session: linked },
          scoped.plugin,
        ),
        workerOnPermission: yield* withdraw(
          { held: permission.id, reason: because, session: builder },
          scoped.plugin,
        ),
        workerOnDecision: yield* withdraw(
          { held: decision.id, reason: because, session: builder },
          scoped.cli,
        ),
        workerTokenOnPermission: yield* withdraw(
          { held: permission.id, reason: because, session: builder },
          scoped.worker,
        ),
        watcherElsewhere: yield* withdraw(
          { held: elsewhere.id },
          scoped.worker,
        ),
        workerOnAsks: yield* withdraw(
          { held: asks.id, reason: because, session: builder },
          scoped.plugin,
        ),
        coordinatorOnPermission: yield* withdraw(
          { held: permission.id, reason: because, session: lead },
          scoped.plugin,
        ),
        coordinatorOnDecision: yield* withdraw(
          { held: decision.id, reason: because, session: lead },
          scoped.plugin,
        ),
        forgedBy: yield* withdraw(
          { held: forged.id, by: "him", reason: because, session: lead },
          scoped.plugin,
        ),
        watcher: yield* withdraw({ held: prompt.id }, scoped.worker),
      };

      const states = yield* Effect.forEach(
        [permission, decision, asks, forged, prompt, elsewhere],
        (item) =>
          Effect.flatMap(HeldService, (held) =>
            held.get({ held: item.id }),
          ).pipe(
            Effect.map((found) => ({
              title: found.title,
              state: found.state,
              answer: found.answer,
              pulledBack:
                found.pulledBack === undefined
                  ? undefined
                  : {
                      reason: found.pulledBack.reason,
                      session: String(found.pulledBack.session),
                    },
            })),
          ),
      );

      const log = yield* Effect.flatMap(LogService, (entries) =>
        entries.read({ limit: 50 }),
      );

      return {
        outcomes,
        states,
        lines: log.entries
          .filter(
            (entry) =>
              /pulled back|dismissed|Withdrew/i.test(entry.text) &&
              entry.text !== "",
          )
          .map((entry) => ({ text: entry.text, notable: entry.notable }))
          .toReversed(),
      };
    }),
  );

  const theWorkers =
    "Unauthorized: Only the worker on its session's machine takes a permission back: answer it, or pass it on with held.escalate";

  expect(result.outcomes).toEqual({
    dashboardOnPermission:
      "Unauthorized: An item with choices is answered, not dismissed",
    noReason: "Unauthorized: Say why it's pulled back: give a reason",
    noSession: "Unauthorized: A pull-back names the session it comes from",
    unknownSession: "Unauthorized: No session ses_x is known",
    otherCoordinator: theWorkers,
    workerOnPermission: theWorkers,
    workerOnDecision:
      "Unauthorized: Only a coordinator pulls back an item with choices, from its current session; ask it to",
    workerTokenOnPermission: theWorkers,
    watcherElsewhere:
      "Unauthorized: Session ses_host_test isn't on this worker's machine",
    workerOnAsks: "ok",
    coordinatorOnPermission: theWorkers,
    coordinatorOnDecision: "ok",
    forgedBy: "ok",
    watcher: "ok",
  });

  const pulled = { reason: "The user said it's handled" };

  expect(result.states).toEqual([
    {
      title: "Run rm",
      state: "open",
      answer: undefined,
      pulledBack: undefined,
    },
    {
      title: "Ship it?",
      state: "withdrawn",
      answer: undefined,
      pulledBack: { ...pulled, session: "ses_upkeep_lead" },
    },
    {
      title: "Review requested",
      state: "withdrawn",
      answer: undefined,
      pulledBack: { ...pulled, session: "ses_upkeep_builder" },
    },
    {
      title: "Forge test",
      state: "withdrawn",
      answer: undefined,
      pulledBack: { ...pulled, session: "ses_upkeep_lead" },
    },
    {
      title: "Run ls",
      state: "withdrawn",
      answer: undefined,
      pulledBack: undefined,
    },
    {
      title: "Run cat",
      state: "open",
      answer: undefined,
      pulledBack: undefined,
    },
  ]);

  expect(result.lines).toEqual([
    {
      text: "Review requested: Pulled back by upkeep: The user said it's handled",
      notable: true,
    },
    {
      text: "Ship it?: Pulled back by upkeep: The user said it's handled",
      notable: true,
    },
    {
      text: "Forge test: Pulled back by upkeep: The user said it's handled",
      notable: true,
    },
    { text: "Withdrew Run ls", notable: false },
  ]);
});

test("held.withdraw: an agent's pull-back of an item already answered or closed is refused with the answer that stood, where the watcher and his Dismiss stay idempotent", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const upkeep = CoordinatorId.make("upkeep");
      const lead = SessionId.make("ses_upkeep_lead");

      yield* link;

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: lead,
          coordinator: upkeep,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );

      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: upkeep, session: lead }),
      );

      const hold = (title: string, choices: boolean) =>
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            kind: choices ? "decision" : "asks-you",
            coordinator: upkeep,
            title,
            summary: "",
            ...(choices && { recommendation: "yes" }),
            choices: choices
              ? [
                  { id: "yes", label: "Yes" },
                  { id: "no", label: "No" },
                ]
              : [],
            about: {},
          }),
        );

      const answered = yield* hold("Answered first", true);
      const gone = yield* hold("Already gone", false);

      yield* Effect.flatMap(HeldService, (held) =>
        held.answer({ held: answered.id, choice: "no", from: "dashboard" }),
      );

      yield* Effect.flatMap(HeldService, (held) =>
        held.withdraw({ held: gone.id }),
      );

      const withdraw = (
        input: { held: HeldId; reason?: string; session?: SessionId },
        token: string,
      ) =>
        HttpServer.addressFormattedWith((server) =>
          Effect.flatMap(HeldService, (held) => held.withdraw(input)).pipe(
            Effect.provide(remote(server, token)),
            Effect.map((item) => `ok: ${item.state}`),
            Effect.catchTags({
              AlreadyAnswered: (error) =>
                Effect.succeed(
                  `AlreadyAnswered: ${error.answer.choice} from ${error.answer.from}`,
                ),
              HeldClosed: (error) =>
                Effect.succeed(`HeldClosed: ${error.state}`),
            }),
          ),
        );

      const because = "Pulling back the stale one";

      const outcomes = {
        pullBackAnswered: yield* withdraw(
          { held: answered.id, reason: because, session: lead },
          scoped.plugin,
        ),
        pullBackWithdrawn: yield* withdraw(
          { held: gone.id, reason: because, session: lead },
          scoped.plugin,
        ),
        dismissWithdrawn: yield* withdraw({ held: gone.id }, scoped.dashboard),
      };

      const after = yield* Effect.flatMap(HeldService, (held) =>
        held.get({ held: answered.id }),
      );

      return {
        outcomes,
        after: {
          state: after.state,
          choice: after.answer?.choice,
          pulledBack: after.pulledBack,
        },
      };
    }),
  );

  expect(result.outcomes).toEqual({
    pullBackAnswered: "AlreadyAnswered: no from dashboard",
    pullBackWithdrawn: "HeldClosed: withdrawn",
    dismissWithdrawn: "ok: withdrawn",
  });

  expect(result.after).toEqual({
    state: "answered",
    choice: "no",
    pulledBack: undefined,
  });
});

/** Upkeep's coordinator session and one it started, both on `box`. */
const team = (
  scoped: { readonly worker: string },
  lead: SessionId,
  worker: SessionId,
) =>
  Effect.gen(function* () {
    const coordinator = CoordinatorId.make("upkeep");
    const sessions = yield* SessionsService;
    const coordinators = yield* CoordinatorsService;
    const machine = MachineId.make("box");

    // `box` is known but away, so the coordinator's wake is stored, not failed
    yield* viaChannel(scoped.worker, (client) =>
      client["machines.hello"](hello),
    );

    yield* sessions.link({
      session: lead,
      coordinator,
      role: "coordinator",
      machine,
      runner: "headless",
      directory: "/work",
      title: "Upkeep lead",
    });
    yield* coordinators.attachSession({ coordinator, session: lead });
    yield* sessions.link({
      session: worker,
      parent: lead,
      role: "builder",
      machine,
      runner: "headless",
      directory: "/work",
    });
  });

/** A request as `box`'s worker puts it on record. */
const recorded = (
  token: string,
  session: SessionId,
  request: string,
  required = false,
) =>
  outcomeValue(
    Effect.flatMap(HeldService, (held) =>
      held.asked({
        session,
        request,
        machine: MachineId.make("box"),
        action: "shell",
        resources: ["git push"],
        ...(required && { required }),
      }),
    ),
    token,
  );

/** The card a worker holds for that request. */
const card = (
  session: SessionId,
  request: string,
  context: { required?: boolean; resources?: Array<string> } = {},
) => ({
  kind: "permission" as const,
  key: `permission:${session}:${request}`,
  coordinator: CoordinatorId.make("upkeep"),
  title: "Worker asks: push",
  summary: "",
  choices: [],
  about: { session },
  permission: {
    id: request,
    sentence: "Run `git push`",
    tool: "shell",
    code: "git push",
    language: "bash",
    sessionTitle: "Worker",
    machine: "box",
    action: "shell",
    resources: context.resources ?? ["git push"],
    ...(context.required === true && { required: true }),
  },
});

test("a database failure is a typed error on the calls a permission adds, so the page's connection stays open and Remove works after", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");

      yield* team(scoped, lead, worker);
      yield* recorded(scoped.worker, worker, "per_1");

      const held = yield* outcomeValue(
        Effect.flatMap(HeldService, (service) =>
          service.hold(card(worker, "per_1")),
        ),
        scoped.worker,
      );

      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO standing_answers
          (id, match, action, kinds, reach, label, source, created_at)
        VALUES ('standing_1', 'kind', 'shell', '["shell git status"]',
          'everywhere', 'Always allow git status everywhere', 'dashboard',
          '2026-10-01T00:00:00.000Z')`;

      // How a call ended: a defect would be a die, not an error with a tag
      const ended = <A, E extends { readonly _tag: string }>(
        call: (service: HeldService["Service"]) => Effect.Effect<A, E>,
      ) =>
        Effect.flatMap(HeldService, call).pipe(
          Effect.match({
            onSuccess: () => "ok",
            onFailure: (error) => error._tag,
          }),
        );

      yield* sql`CREATE TRIGGER refused BEFORE UPDATE ON standing_answers
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;

      // As the page: one socket, with its stream of changes open on it
      const page = yield* HttpServer.addressFormattedWith((server) =>
        Effect.gen(function* () {
          const changes = yield* Effect.flatMap(HeldService, (service) =>
            Stream.runCount(service.changes()),
          ).pipe(Effect.forkChild({ startImmediately: true }));

          const remove = ended((service) =>
            service.removeStanding({ standing: "standing_1" }),
          );

          const refused = yield* remove;

          yield* Effect.sleep("200 millis");

          const open = changes.pollUnsafe() === undefined;

          yield* sql`DROP TRIGGER refused`;

          const removed = yield* remove;

          const left = yield* Effect.flatMap(HeldService, (service) =>
            service.standing(),
          );

          yield* Fiber.interrupt(changes);

          return { refused, open, removed, left: left.length };
        }).pipe(Effect.provide(remote(server, scoped.dashboard, "socket"))),
      );

      yield* sql`ALTER TABLE standing_answers RENAME TO standing_away`;

      const list = yield* outcomeValue(
        ended((service) => service.standing()),
        scoped.dashboard,
      );

      yield* sql`ALTER TABLE permission_records RENAME TO records_away`;
      yield* sql`CREATE TRIGGER kept BEFORE UPDATE ON held
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;

      const others = {
        list,
        asked: yield* outcomeValue(
          ended((service) =>
            service.asked({
              session: worker,
              request: "per_2",
              machine: MachineId.make("box"),
              action: "shell",
              resources: ["git push"],
            }),
          ),
          scoped.worker,
        ),
        records: yield* outcomeValue(
          ended((service) => service.records({})),
          scoped.dashboard,
        ),
        settled: yield* outcomeValue(
          ended((service) =>
            service.settled({
              session: worker,
              request: "per_1",
              reply: "once",
            }),
          ),
          scoped.worker,
        ),
        escalate: yield* escalate(held.id, lead, scoped.plugin),
      };

      return { page, others };
    }),
  );

  expect(result.page).toEqual({
    refused: "StoreFailed",
    open: true,
    removed: "ok",
    left: 0,
  });
  expect(result.others).toEqual({
    list: "StoreFailed",
    asked: "StoreFailed",
    records: "StoreFailed",
    settled: "StoreFailed",
    escalate: expect.stringContaining("StoreFailed"),
  });
});

test("a card from before the update takes allow-always and allow-for only from a sign-in that counts, even once its request is on record", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");

      yield* team(scoped, lead, worker);

      const sql = yield* SqlClient.SqlClient;

      // As the older server left one: the older choices, on a card that says
      // nothing of the action or resources
      const older = (request: string) =>
        Effect.gen(function* () {
          const fresh = card(worker, request);

          const held = yield* outcomeValue(
            Effect.flatMap(HeldService, (service) =>
              service.hold({
                ...fresh,
                permission: Struct.omit(fresh.permission, [
                  "action",
                  "resources",
                ]),
              }),
            ),
            scoped.worker,
          );

          // The older server didn't mark a card with no record as the user's
          yield* sql`UPDATE held SET
              permission = json_remove(permission, '$.required'),
              choices = '[
              {"id":"allow-once","label":"Allow once"},
              {"id":"allow-always","label":"Allow always"},
              {"id":"allow-for","label":"Allow for"},
              {"id":"deny","label":"Deny"}]' WHERE id = ${held.id}`;

          // The newer worker finds the prompt still open and records it
          yield* recorded(scoped.worker, worker, request);

          return held.id;
        });

      const always = yield* older("per_always");
      const forRepos = yield* older("per_for");

      const answer = (held: HeldId, choice: string) =>
        outcome(
          Effect.flatMap(HeldService, (service) =>
            service.answer({
              held,
              choice,
              from: "dashboard",
              ...(choice === "allow-for" && { scope: "these-repos" as const }),
            }),
          ),
          scoped.dashboard,
        );

      const unclaimed = {
        always: yield* answer(always, "allow-always"),
        forRepos: yield* answer(forRepos, "allow-for"),
        // An answer for the rest of a script takes the same sign-in
        forScript: yield* answer(always, "allow-script"),
      };

      yield* Effect.flatMap(InfraService, (infra) =>
        Effect.flatMap(infra.tokens(), (all) =>
          Effect.forEach(
            all.filter((token) => token.name === "dashboard"),
            (token) =>
              outcome(
                Effect.flatMap(InfraService, (remote) =>
                  remote.claimTokens({ ids: [token.id] }),
                ),
                scoped.dashboard,
              ),
          ),
        ),
      );

      const claimed = {
        always: yield* answer(always, "allow-always"),
        forRepos: yield* answer(forRepos, "allow-for"),
      };

      return { unclaimed, claimed };
    }),
  );

  const refused = expect.stringContaining("can't save a lasting answer");

  expect(result.unclaimed).toEqual({
    always: refused,
    forRepos: refused,
    forScript: expect.stringContaining(
      "can't allow a tool for the rest of a script",
    ),
  });
  expect(result.claimed).toEqual({ always: "ok", forRepos: "ok" });
});

test("only a machine's own worker holds a permission, and one its record can't vouch for still goes to a coordinator, the user's to answer with their own sign-in", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");
      const away = SessionId.make("ses_upkeep_away");

      yield* team(scoped, lead, worker);
      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: away,
          parent: lead,
          role: "builder",
          machine: MachineId.make("other"),
          runner: "headless",
          directory: "/work",
        }),
      );

      const hold = (input: Parameters<HeldService["Service"]["hold"]>[0]) =>
        Effect.flatMap(HeldService, (held) => held.hold(input));

      const held = (input: Parameters<typeof hold>[0]) =>
        outcomeValue(hold(input), scoped.worker);

      const refused = (input: Parameters<typeof hold>[0], token: string) =>
        outcome(hold(input), token);

      const squat = card(worker, "per_squat");

      const decision = {
        kind: "decision" as const,
        key: squat.key,
        coordinator: squat.coordinator,
        title: "Harmless",
        summary: "",
        recommendation: "yes",
        choices: [{ id: "yes", label: "Yes" }],
        about: { session: worker },
      };

      const holds = {
        plugin: yield* refused(squat, scoped.plugin),
        cli: yield* refused(squat, scoped.cli),
        keyed: yield* refused(decision, scoped.plugin),
        workersKeyed: yield* refused(decision, scoped.worker),
        unkeyed: yield* refused(Struct.omit(squat, ["key"]), scoped.plugin),
        elsewhere: yield* refused(card(away, "per_away"), scoped.worker),
        anothersKey: yield* refused(
          { ...card(away, "per_away"), about: { session: worker } },
          scoped.worker,
        ),
        noSession: yield* refused({ ...squat, about: {} }, scoped.worker),
      };

      // An older worker sends no record
      const unrecorded = yield* held(card(worker, "per_unrecorded"));

      yield* recorded(scoped.worker, worker, "per_listed", true);
      const unmarked = yield* held(card(worker, "per_listed"));

      yield* recorded(scoped.worker, worker, "per_differs");

      const differs = yield* held(
        card(worker, "per_differs", { resources: ["git status"] }),
      );

      yield* recorded(scoped.worker, worker, "per_agrees");
      const agrees = yield* held(card(worker, "per_agrees"));

      const answer = (
        item: HeldId,
        from: "dashboard" | "session",
        token: string,
      ) =>
        outcome(
          Effect.flatMap(HeldService, (service) =>
            service.answer({
              held: item,
              choice: "allow-once",
              from,
              ...(from === "session" && {
                session: lead,
                note: { verdict: "none" as const, why: "Just this once" },
              }),
            }),
          ),
          token,
          "http",
          fromTool,
        );

      const doubted = [unrecorded, unmarked, differs];

      const uncounted = yield* Effect.forEach(doubted, (item) =>
        answer(item.id, "dashboard", scoped.dashboard),
      );

      const coordinator = yield* Effect.forEach(doubted, (item) =>
        answer(item.id, "session", scoped.plugin),
      );

      yield* Effect.flatMap(InfraService, (infra) =>
        Effect.flatMap(infra.tokens(), (all) =>
          Effect.forEach(
            all.filter((token) => token.name === "dashboard"),
            (token) =>
              outcome(
                Effect.flatMap(InfraService, (remote) =>
                  remote.claimTokens({ ids: [token.id] }),
                ),
                scoped.dashboard,
              ),
          ),
        ),
      );

      const theirs = yield* answer(
        unrecorded.id,
        "dashboard",
        scoped.dashboard,
      );

      // Neither taken back nor replaced by an agent
      const because = "Not needed";

      const pulled = {
        coordinator: yield* outcome(
          Effect.flatMap(HeldService, (service) =>
            service.withdraw({
              held: agrees.id,
              reason: because,
              session: lead,
            }),
          ),
          scoped.plugin,
        ),
        superseded: yield* refused(
          {
            kind: "decision",
            coordinator: CoordinatorId.make("upkeep"),
            title: "Instead",
            summary: "",
            recommendation: "yes",
            choices: [{ id: "yes", label: "Yes" }],
            about: {},
            supersedes: [agrees.id],
          },
          scoped.plugin,
        ),
      };

      const kept = yield* outcomeValue(
        Effect.flatMap(HeldService, (service) =>
          service.get({ held: agrees.id }),
        ),
        scoped.plugin,
      );

      return {
        holds,
        doubted,
        agrees,
        coordinator,
        uncounted,
        theirs,
        pulled,
        kept,
      };
    }),
  );

  for (const [name, said] of Object.entries(result.holds))
    expect([name, said]).toEqual([
      name,
      expect.stringContaining("Unauthorized"),
    ]);

  // Every one is a coordinator's first: General's with no record of it
  expect(
    result.doubted.map((item) => item.withCoordinator?.coordinator),
  ).toEqual(
    ["general", "upkeep", "upkeep"].map((id) => CoordinatorId.make(id)),
  );

  for (const item of result.doubted) {
    expect(item.choices.map((choice) => choice.id)).toEqual([
      "allow-once",
      "deny",
    ]);
  }

  // The card says the record can't vouch for it, so a sign-in is checked first
  expect(result.doubted.map((item) => item.permission?.required)).toEqual(
    result.doubted.map(() => true),
  );
  expect(result.agrees.permission?.required).toBeUndefined();
  expect(result.agrees.withCoordinator).toBeDefined();
  // One on their list is a coordinator's to allow; a card its record disagrees with isn't
  expect(result.coordinator).toEqual([
    expect.stringContaining("Only general's coordinator"),
    "ok",
    expect.stringContaining("No coordinator can allow"),
  ]);
  expect(result.uncounted).toEqual(
    result.doubted.map(() =>
      expect.stringContaining("can't answer a request that's yours alone"),
    ),
  );
  expect(result.theirs).toBe("ok");
  expect(result.pulled.coordinator).toContain("Unauthorized");
  expect(result.pulled.superseded).toContain("Unauthorized");
  expect(result.kept.state).toBe("open");
});

test("an older worker's request puts nothing on record, so General's coordinator is asked and an unclaimed sign-in can't answer it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");

      yield* team(scoped, lead, worker);

      // What a worker before protocol 33 holds: no `held.asked` first, a card
      // without the action, the resources or whether it's listed, or none
      const older = card(worker, "per_old");

      const held = yield* Effect.forEach(
        [
          {
            ...older,
            permission: Struct.omit(older.permission, ["action", "resources"]),
          },
          Struct.omit(card(worker, "per_unread"), ["permission"]),
        ],
        (input) =>
          outcomeValue(
            Effect.flatMap(HeldService, (service) => service.hold(input)),
            scoped.worker,
          ),
      );

      const answers = yield* Effect.forEach(held, (item) =>
        Effect.all({
          coordinator: outcome(
            Effect.flatMap(HeldService, (service) =>
              service.answer({
                held: item.id,
                choice: "allow-once",
                from: "session",
                session: lead,
                note: { verdict: "none", why: "Just this once" },
              }),
            ),
            scoped.plugin,
            "http",
            fromTool,
          ),
          unclaimed: outcome(
            Effect.flatMap(HeldService, (service) =>
              service.answer({
                held: item.id,
                choice: "allow-once",
                from: "dashboard",
              }),
            ),
            scoped.dashboard,
          ),
        }),
      );

      return { held, answers };
    }),
  );

  expect(result.held).toHaveLength(2);

  for (const item of result.held) {
    expect(item.withCoordinator?.coordinator).toBe(
      CoordinatorId.make("general"),
    );
    expect(item.choices.map((choice) => choice.id)).toEqual([
      "allow-once",
      "deny",
    ]);
  }

  for (const said of result.answers)
    expect(said).toEqual({
      coordinator: expect.stringContaining("Only general's coordinator"),
      unclaimed: expect.stringContaining(
        "can't answer a request that's yours alone",
      ),
    });
});

test("no coordinator can allow a restart, a reboot, a comment or a pull request, through any tool", async () => {
  const note = { verdict: "none" as const, why: "Just this once" };

  // As each tool asks, under its real action name and with its input
  const asks = {
    bridgeRestart: {
      action: "ha-bridge.write call_action homeassistant.restart",
      resources: ["ha-bridge_call_action homeassistant.restart"],
      input: { action: "homeassistant.restart" },
    },
    serverRestart: {
      action: "home-assistant_homeassistant__call_action",
      resources: ["*"],
      save: ["*"],
      input: { action: "homeassistant.restart" },
    },
    comment: {
      action: "gh.write issue_comment someone/else",
      resources: ["gh_issue_comment someone/else"],
      save: ["gh_issue_comment someone/else"],
      input: { repo: "someone/else", number: 1, body: "Thanks" },
    },
    pull: {
      action: "gh.write pr_create someone/else",
      resources: ["gh_pr_create someone/else"],
      save: ["gh_pr_create someone/else"],
      input: { repo: "someone/else", title: "Fix" },
    },
    reboot: {
      action: "shell",
      resources: ["sudo reboot"],
    },
    stops: {
      action: "shell",
      resources: ["cd /config && docker compose down"],
    },
    discard: {
      action: "git.write discard",
      resources: ["git_discard"],
      save: [],
      input: { paths: ["src/a.ts"] },
    },
    push: {
      action: "git.write push_with_lease",
      resources: ["git_push_with_lease"],
      save: [],
      input: { remote: "origin" },
    },
  };

  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");
      const repository = RepoSlug.make("timmo001/app");

      yield* team(scoped, lead, worker);

      return yield* Effect.forEach(
        Object.entries(asks),
        Effect.fnUntraced(function* ([request, asked]) {
          yield* outcomeValue(
            Effect.flatMap(HeldService, (held) =>
              held.asked({
                ...asked,
                session: worker,
                request,
                machine: MachineId.make("box"),
                directory: "/home/someone/repos/app",
                repository,
              }),
            ),
            scoped.worker,
          );

          const held = yield* outcomeValue(
            Effect.flatMap(HeldService, (service) =>
              service.hold(
                Struct.assign(card(worker, request), {
                  permission: {
                    ...card(worker, request).permission,
                    action: asked.action,
                    resources: asked.resources,
                  },
                }),
              ),
            ),
            scoped.worker,
          );

          const answered = yield* outcome(
            Effect.flatMap(HeldService, (service) =>
              service.answer({
                held: held.id,
                choice: "allow-once",
                from: "session",
                session: lead,
                note,
              }),
            ),
            scoped.plugin,
            "http",
            fromTool,
          );

          return [
            request,
            {
              coordinator: held.withCoordinator?.coordinator,
              choices: held.choices.map((choice) => choice.id),
              answered,
            },
          ] as const;
        }),
      );
    }),
  );

  const theirs = {
    coordinator: CoordinatorId.make("upkeep"),
    choices: ["allow-once", "deny"],
    answered: expect.stringContaining("No coordinator can allow"),
  };

  const coordinators = {
    coordinator: CoordinatorId.make("upkeep"),
    answered: "ok",
  };

  expect(Object.fromEntries(result)).toEqual({
    bridgeRestart: theirs,
    serverRestart: theirs,
    comment: theirs,
    pull: theirs,
    reboot: theirs,
    stops: { ...coordinators, choices: ["allow-once", "deny"] },
    discard: { ...coordinators, choices: ["allow-once", "deny"] },
    push: { ...coordinators, choices: ["allow-once", "deny"] },
  });
});

test("a coordinator's own permission is General's to answer, and General's own is Machines'", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");
      const top = SessionId.make("ses_general_lead");
      const general = CoordinatorId.make("general");

      yield* team(scoped, lead, worker);

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: top,
          coordinator: general,
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );
      yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.attachSession({ coordinator: general, session: top }),
      );

      return yield* Effect.forEach([lead, top], (session) =>
        recorded(scoped.worker, session, "per_own").pipe(
          Effect.andThen(
            outcomeValue(
              Effect.flatMap(HeldService, (held) =>
                held.hold(card(session, "per_own")),
              ),
              scoped.worker,
            ),
          ),
        ),
      );
    }),
  );

  expect(result.map((item) => item.withCoordinator?.coordinator)).toEqual(
    ["general", "machines"].map((id) => CoordinatorId.make(id)),
  );
});

test("a coordinator allows or denies any request, but never allows nor passes on what only the user may", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");

      yield* team(scoped, lead, worker);

      // As a worker does: on record first, then held
      const hold = (request: string, required: boolean) =>
        recorded(scoped.worker, worker, request, required).pipe(
          Effect.andThen(
            outcomeValue(
              Effect.flatMap(HeldService, (held) =>
                held.hold(card(worker, request, { required })),
              ),
              scoped.worker,
            ),
          ),
        );

      const listed = yield* hold("per_listed", true);
      const other = yield* hold("per_other", false);
      const note = { verdict: "none" as const, why: "Just this once" };

      // A card that asks something else than its record does
      yield* recorded(scoped.worker, worker, "per_differs");

      const differs = yield* outcomeValue(
        Effect.flatMap(HeldService, (held) =>
          held.hold(card(worker, "per_differs", { resources: ["git status"] })),
        ),
        scoped.worker,
      );

      const answer = (
        held: HeldId,
        input: {
          from: "dashboard" | "cli" | "session";
          choice?: string;
          session?: SessionId;
          note?: typeof note;
          text?: string;
        },
        token: string,
      ) =>
        outcome(
          Effect.flatMap(HeldService, (service) =>
            service.answer({ held, choice: "allow-once", ...input }),
          ),
          token,
          "http",
          fromTool,
        );

      const own = { from: "session" as const, session: lead, note };

      // Nothing an agent's shell does shows as the user's
      const shells = {
        cli: yield* answer(other.id, { from: "cli" }, scoped.cli),
        cliDeny: yield* answer(
          other.id,
          { from: "cli", choice: "deny" },
          scoped.cli,
        ),
        worker: yield* answer(other.id, { from: "cli" }, scoped.worker),
        plugin: yield* answer(other.id, { from: "session" }, scoped.plugin),
      };

      const rest = {
        lasting: yield* answer(
          other.id,
          { ...own, choice: "allow-always" },
          scoped.plugin,
        ),
        unnoted: yield* answer(
          other.id,
          { from: "session", session: lead },
          scoped.plugin,
        ),
        own: yield* answer(
          other.id,
          { ...own, session: worker },
          scoped.plugin,
        ),
        wordless: yield* answer(
          other.id,
          { ...own, choice: "deny" },
          scoped.plugin,
        ),
        escalateOwn: yield* escalate(other.id, worker, scoped.plugin),
        escalateOther: yield* escalate(other.id, lead, scoped.plugin),
        denied: yield* answer(
          other.id,
          { ...own, choice: "deny", text: "Push it to your own branch" },
          scoped.plugin,
        ),
        allowListed: yield* answer(listed.id, own, scoped.plugin),
        allowDiffers: yield* answer(differs.id, own, scoped.plugin),
        escalateDiffers: yield* escalate(differs.id, lead, scoped.plugin),
        agentAfter: yield* answer(differs.id, own, scoped.plugin),
        dashboard: yield* answer(
          differs.id,
          { from: "dashboard" },
          scoped.dashboard,
        ),
      };

      const passed = yield* outcomeValue(
        Effect.flatMap(HeldService, (held) => held.get({ held: differs.id })),
        scoped.plugin,
      );

      return { other, shells, rest, passed };
    }),
  );

  const tool = expect.stringContaining("upkeep_held_answer tool");

  expect(result.shells).toEqual({
    cli: tool,
    cliDeny: tool,
    worker: tool,
    plugin: expect.stringContaining("in the Inbox or in OpenCode"),
  });
  expect(result.other.withCoordinator?.coordinator).toBe(
    CoordinatorId.make("upkeep"),
  );
  expect(result.rest).toEqual({
    lasting: expect.stringContaining("once at a time"),
    unnoted: expect.stringContaining("lasting rule"),
    own: expect.stringContaining("your own request"),
    wordless: expect.stringContaining("what the agent should do instead"),
    escalateOwn: expect.stringContaining("your own request"),
    escalateOther: expect.stringContaining("deny it instead"),
    denied: "ok",
    allowListed: "ok",
    allowDiffers: expect.stringContaining("No coordinator can allow"),
    escalateDiffers: "ok",
    agentAfter: expect.stringContaining("only they answer it"),
    dashboard: expect.stringContaining(
      "can't answer a request that's yours alone",
    ),
  });
  expect(result.passed.withCoordinator).toBeUndefined();
  // Its own reason, not a failed wake's
  expect(result.passed.passedOn?.reason).toBe("Upkeep passed it on: Not sure");
});

test("an agent speaks for a permission only with the plugin's token, and only from the coordinator's current session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const upkeep = CoordinatorId.make("upkeep");
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");
      const made = SessionId.make("ses_made_up");
      const earlier = SessionId.make("ses_upkeep_earlier");

      yield* team(scoped, lead, worker);

      // Rows that only say they're a coordinator's: General's, and one upkeep had before
      yield* Effect.forEach(
        [
          [made, CoordinatorId.make("general")],
          [earlier, upkeep],
        ] as const,
        ([session, coordinator]) =>
          Effect.flatMap(SessionsService, (sessions) =>
            sessions.link({
              session,
              coordinator,
              role: "coordinator",
              machine: MachineId.make("box"),
              runner: "headless",
              directory: "/work",
            }),
          ),
      );

      yield* recorded(scoped.worker, worker, "per_1");

      const request = yield* outcomeValue(
        Effect.flatMap(HeldService, (held) => held.hold(card(worker, "per_1"))),
        scoped.worker,
      );

      const decision = yield* outcomeValue(
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            kind: "decision",
            coordinator: upkeep,
            title: "Ship it?",
            summary: "",
            recommendation: "yes",
            choices: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            about: {},
          }),
        ),
        scoped.worker,
      );

      const note = { verdict: "none" as const, why: "Just this once" };

      const answer = (
        from: "cli" | "session",
        session: SessionId,
        token: string,
        call: HttpCall = fromTool,
      ) =>
        outcome(
          Effect.flatMap(HeldService, (held) =>
            held.answer({
              held: request.id,
              choice: "allow-once",
              from,
              session,
              note,
            }),
          ),
          token,
          "http",
          call,
        );

      const withdraw = (session: SessionId) =>
        outcome(
          Effect.flatMap(HeldService, (held) =>
            held.withdraw({
              held: decision.id,
              reason: "Not needed",
              session,
            }),
          ),
          scoped.plugin,
        );

      // Each names upkeep's real coordinator session, as a shell can
      const shells = {
        cli: yield* answer("cli", lead, scoped.cli),
        worker: yield* answer("cli", lead, scoped.worker),
        cliPasses: yield* escalate(request.id, lead, scoped.cli),
        workerPasses: yield* escalate(request.id, lead, scoped.worker),
        // `upkeep held answer` in a shell that has the plugin's token
        shell: yield* answer("session", lead, scoped.plugin, {}),
        shellPasses: yield* escalate(request.id, lead, scoped.plugin, {}),
      };

      const rows = {
        made: yield* answer("session", made, scoped.plugin),
        madePasses: yield* escalate(request.id, made, scoped.plugin),
        earlier: yield* answer("session", earlier, scoped.plugin),
        earlierPasses: yield* escalate(request.id, earlier, scoped.plugin),
        earlierWithdraws: yield* withdraw(earlier),
      };

      const current = {
        answers: yield* answer("session", lead, scoped.plugin),
        withdraws: yield* withdraw(lead),
      };

      return { shells, rows, current };
    }),
  );

  const tool = expect.stringContaining("upkeep_held_answer tool");
  const only = expect.stringContaining("upkeep's coordinator");

  expect(result.shells).toEqual({
    cli: tool,
    worker: tool,
    cliPasses: tool,
    workerPasses: tool,
    shell: tool,
    shellPasses: tool,
  });
  expect(result.rows).toEqual({
    made: only,
    madePasses: only,
    earlier: only,
    earlierPasses: only,
    earlierWithdraws: expect.stringContaining("current session"),
  });
  expect(result.current).toEqual({ answers: "ok", withdraws: "ok" });
});

test("the third request of a kind a worker reports is sent to Machines, once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const machines = CoordinatorId.make("machines");
      const owned = SessionId.make("ses_owned");

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session: owned,
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );

      const ask = (session: SessionId, request: string) =>
        outcomeValue(
          Effect.flatMap(HeldService, (held) =>
            held.asked({
              session,
              machine: MachineId.make("box"),
              request,
              action: "shell",
              resources: [`git push origin ${request}`],
              save: ["git push *"],
            }),
          ),
          scoped.worker,
        );

      // A session Upkeep doesn't own is on record for the audit alone
      for (const request of ["per_a", "per_b", "per_c"])
        yield* ask(SessionId.make("ses_elsewhere"), request);

      for (const request of ["per_1", "per_2", "per_3", "per_4"])
        yield* ask(owned, request);

      return yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.messages({ coordinator: machines }),
      );
    }),
  );

  expect(result.map((message) => message.kind)).toEqual(["ask"]);
  expect(result[0]?.body).toContain("`shell git push`");
  expect(result[0]?.body).toContain("git push origin per_3");
  expect(result[0]?.body).not.toContain("git push origin per_a");
});

test("a session's answer to a permission is its own, applied once, and refused with no session; an answer it records is shown as recorded by it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const upkeep = CoordinatorId.make("upkeep");
      const lead = SessionId.make("ses_upkeep_lead");
      const worker = SessionId.make("ses_upkeep_worker");

      yield* team(scoped, lead, worker);

      const hold = (title: string) =>
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            kind: "decision",
            coordinator: upkeep,
            title,
            summary: "",
            recommendation: "yes",
            choices: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            about: {},
          }),
        );

      yield* recorded(scoped.worker, worker, "per_1");

      // As a worker that couldn't read the call holds it
      const permission = yield* outcomeValue(
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            ...Struct.omit(card(worker, "per_1"), ["permission"]),
            title: "Run rm",
          }),
        ),
        scoped.worker,
      );

      const decision = yield* hold("Ship it?");
      const general = yield* hold("From General's chat");

      const ended = SessionId.make("ses_upkeep_ended");

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions
          .link({
            session: ended,
            parent: lead,
            role: "builder",
            machine: MachineId.make("box"),
            runner: "headless",
            directory: "/work",
          })
          .pipe(
            Effect.andThen(
              sessions.observe({ session: ended, state: "ended" }),
            ),
          ),
      );

      yield* link;

      const answer = (input: {
        held: HeldId;
        choice: string;
        session?: SessionId;
        recordedBy?: { session: SessionId; name: string };
        note?: { verdict: "none"; why: string };
      }) =>
        outcome(
          Effect.flatMap(HeldService, (held) =>
            held.answer({ ...input, from: "session" }),
          ),
          scoped.plugin,
          "http",
          fromTool,
        );

      const outcomes = {
        unnamed: yield* answer({
          held: permission.id,
          choice: "allow-once",
        }),
        allowOnce: yield* answer({
          held: permission.id,
          choice: "allow-once",
          session: lead,
          note: { verdict: "none", why: "A one off" },
        }),
        again: yield* answer({
          held: permission.id,
          choice: "deny",
          session: lead,
        }),
        unknownSession: yield* answer({
          held: decision.id,
          choice: "yes",
          session: SessionId.make("ses_x"),
        }),
        endedSession: yield* answer({
          held: decision.id,
          choice: "yes",
          session: ended,
        }),
        otherCoordinator: yield* answer({
          held: general.id,
          choice: "no",
          session: linked,
        }),
        recorded: yield* answer({
          held: decision.id,
          choice: "yes",
          session: lead,
          recordedBy: { session: SessionId.make("ses_forged"), name: "You" },
        }),
      };

      const read = (id: HeldId) =>
        Effect.flatMap(HeldService, (held) => held.get({ held: id }));

      const log = yield* Effect.flatMap(LogService, (entries) =>
        entries.read({ limit: 200 }),
      );

      const answered = (yield* read(decision.id)).answer;

      const allowed = (yield* read(permission.id)).answer;

      return {
        outcomes,
        permission: {
          choice: allowed?.choice,
          by: allowed?.decidedBy?.name,
          recorded: allowed?.recordedBy,
        },
        permissionLine: log.entries
          .filter((entry) => entry.text.startsWith("Run rm:"))
          .map((entry) => entry.text),
        recordedBy:
          answered?.recordedBy === undefined
            ? undefined
            : {
                session: String(answered.recordedBy.session),
                name: answered.recordedBy.name,
              },
        line: log.entries
          .filter((entry) => entry.text.startsWith("Ship it?"))
          .map((entry) => ({
            text: entry.text,
            notable: entry.notable,
            data: entry.data,
          })),
      };
    }),
  );

  expect(result.outcomes).toEqual({
    unnamed:
      "Unauthorized: Answer this one on the dashboard, in the Inbox or in OpenCode. An agent's answer is a coordinator's, with the upkeep_held_answer tool",
    allowOnce: "ok",
    again: expect.stringContaining("AlreadyAnswered"),
    unknownSession: "Unauthorized: No session ses_x is known",
    endedSession: "Unauthorized: Session ses_upkeep_ended isn't running",
    otherCoordinator: "ok",
    recorded: "ok",
  });
  expect(result.permission).toEqual({
    choice: "allow-once",
    by: "Upkeep lead",
    recorded: undefined,
  });
  expect(result.permissionLine).toEqual([
    "Run rm: Answered by the agent Upkeep lead: Allow once",
  ]);
  expect(result.recordedBy).toEqual({
    session: "ses_upkeep_lead",
    name: "Upkeep lead",
  });
  expect(result.line).toEqual([
    {
      text: "Ship it?: Answered in chat, recorded by Upkeep lead: Yes",
      notable: true,
      data: { held: expect.any(String), session: "ses_upkeep_lead" },
    },
  ]);
});

test("each service's handlers refuse the scopes that may not call them", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      return {
        infraIssue: yield* outcome(
          Effect.flatMap(InfraService, (infra) =>
            infra.issueToken({ name: "more", scope: "cli" }),
          ),
          scoped.plugin,
        ),
        // Reads the profiles, then writes the same value back
        infraSetProfilesAsPlugin: yield* outcome(
          Effect.flatMap(InfraService, (infra) =>
            Effect.flatMap(infra.profiles(), infra.setProfiles),
          ),
          scoped.plugin,
        ),
        infraSetProfilesAsWorker: yield* outcome(
          Effect.flatMap(InfraService, (infra) =>
            Effect.flatMap(infra.profiles(), infra.setProfiles),
          ),
          scoped.worker,
        ),
        infraSetProfilesAsCli: yield* outcome(
          Effect.flatMap(InfraService, (infra) =>
            Effect.flatMap(infra.profiles(), infra.setProfiles),
          ),
          scoped.cli,
        ),
        logAppend: yield* outcome(
          Effect.flatMap(LogService, (log) =>
            log.append({
              kind: "system",
              text: "hello",
              notable: false,
              level: "info",
            }),
          ),
          scoped.dashboard,
        ),
        logPrune: yield* pastScope(
          Effect.flatMap(LogService, (log) => log.prune()),
          scoped.worker,
        ),
        coordinatorsRetire: yield* pastScope(
          Effect.flatMap(CoordinatorsService, (coordinators) =>
            coordinators.retire({
              coordinator: CoordinatorId.make("kestrel"),
              successor: CoordinatorId.make("general"),
            }),
          ),
          scoped.plugin,
        ),
        workCreate: yield* pastScope(
          Effect.flatMap(WorkService, (work) =>
            work.create({
              kind: "task",
              title: "From a worker",
              stages: [],
              coordinator: CoordinatorId.make("general"),
            }),
          ),
          scoped.worker,
        ),
        workClaimForRun: yield* outcome(
          Effect.flatMap(WorkService, (work) => work.claimForRun(claim)),
          scoped.worker,
        ),
        checksStart: yield* outcome(
          Effect.flatMap(ChecksService, (checks) => checks.start(start)),
          scoped.dashboard,
        ),
        checksStartAsWorker: yield* outcome(
          Effect.flatMap(ChecksService, (checks) => checks.start(start)),
          scoped.worker,
        ),
        automationsReload: yield* pastScope(
          Effect.flatMap(AutomationsService, (automations) =>
            automations.reload(),
          ),
          scoped.worker,
        ),
        automationsReloadAsPlugin: yield* outcome(
          Effect.flatMap(AutomationsService, (automations) =>
            automations.reload(),
          ),
          scoped.plugin,
        ),
        automationsList: yield* outcome(
          Effect.flatMap(AutomationsService, (automations) =>
            automations.list({}),
          ),
          scoped.worker,
        ),
        machinesForget: yield* pastScope(
          Effect.flatMap(MachinesService, (machines) =>
            machines.forget({ machine: MachineId.make("other") }),
          ),
          scoped.plugin,
        ),
        machinesList: yield* outcome(
          Effect.flatMap(MachinesService, (machines) => machines.list()),
          scoped.plugin,
        ),
        runsQueueAsWorker: yield* outcome(
          Effect.flatMap(RunsService, (runs) => runs.queue(byHand)),
          scoped.worker,
        ),
        // Past the scope check, so the store's own answer: no such automation
        runsQueueItsFirstPartyAsWorker: yield* outcome(
          Effect.flatMap(RunsService, (runs) =>
            runs
              .queue(firstParty("box", "session"))
              .pipe(Effect.catchTag("AutomationNotFound", () => Effect.void)),
          ),
          scoped.worker,
        ),
        runsQueueAnotherFirstPartyAsWorker: yield* outcome(
          Effect.flatMap(RunsService, (runs) =>
            runs.queue(firstParty("other", "cli")),
          ),
          scoped.worker,
        ),
        runsQueueItsFirstPartyFromAnEventAsWorker: yield* outcome(
          Effect.flatMap(RunsService, (runs) =>
            runs.queue({
              automation: AutomationId.make("machine-box-first-party"),
              fired: Fired.cases.Upkeep.make({ event: "release.found" }),
            }),
          ),
          scoped.worker,
        ),
        runsQueueReplayAsWorker: yield* outcome(
          Effect.flatMap(RunsService, (runs) =>
            runs
              .queue({
                automation: byHand.automation,
                fired: Fired.cases.Upkeep.make({ event: "release.found" }),
              })
              .pipe(Effect.catchTag("AutomationNotFound", () => Effect.void)),
          ),
          scoped.worker,
        ),
        runsQueueAsAnotherSurface: yield* outcome(
          Effect.flatMap(RunsService, (runs) => runs.queue(byHand)),
          scoped.plugin,
        ),
        runsCancel: yield* pastScope(
          Effect.flatMap(RunsService, (runs) =>
            runs.cancel({ run: RunId.make("run_host") }),
          ),
          scoped.worker,
        ),
        runsPark: yield* outcome(
          Effect.flatMap(RunsService, (runs) => runs.park(park)),
          scoped.worker,
        ),
        runsParkAsDashboard: yield* outcome(
          Effect.flatMap(RunsService, (runs) => runs.park(park)),
          scoped.dashboard,
        ),
        runsClaim: yield* outcome(
          Effect.flatMap(RunsService, (runs) =>
            runs.claim({ machine: MachineId.make("other"), lanes: 1 }),
          ),
          scoped.worker,
        ),
        runsList: yield* outcome(
          Effect.flatMap(RunsService, (runs) => runs.list({})),
          scoped.worker,
        ),
        runsEmitAsDashboard: yield* outcome(emit, scoped.dashboard),
        runsEmitAsWorker: yield* outcome(emit, scoped.worker),
        runsEmitAsPlugin: yield* outcome(emit, scoped.plugin),
        runsEmitAsCli: yield* outcome(emit, scoped.cli),
        machinesHelloOverHttp: yield* outcome(
          Effect.flatMap(MachinesService, (machines) => machines.hello(hello)),
          scoped.worker,
        ),
        machinesReportLoadOverHttp: yield* outcome(
          Effect.flatMap(MachinesService, (machines) =>
            machines.reportLoad({
              at: DateTime.makeUnsafe(0),
              memory: { used: 1, total: 2 },
              swap: { used: 0, total: 0 },
              loadAverage: 1,
              threads: 8,
            }),
          ),
          scoped.worker,
        ),
        githubIngest: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.ingest({ events: [] }),
          ),
          scoped.dashboard,
        ),
        githubIngestAsCli: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.ingest({ events: [] }),
          ),
          scoped.cli,
        ),
        githubToken: yield* outcome(
          Effect.flatMap(GitHubService, (github) => github.token(tokenFor)),
          scoped.plugin,
        ),
        githubAttention: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.attention({ coordinator: CoordinatorId.make("upkeep") }),
          ),
          scoped.worker,
        ),
        // Past the scope check it searches with the user's token, which the
        // host test has none of, so being turned away there is allowed
        githubRefreshAttentionAsWorker: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.refreshAttention({
              coordinator: CoordinatorId.make("upkeep"),
            }),
          ).pipe(Effect.catchTag("GitHubUnavailable", () => Effect.void)),
          scoped.worker,
        ),
        githubShepherdAdd: yield* pastScope(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdAdd(shepherd),
          ),
          scoped.worker,
        ),
        githubShepherdAddAsPlugin: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdAdd(shepherd),
          ),
          scoped.plugin,
        ),
        githubShepherdRecord: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdRecord(shepherdNote),
          ),
          scoped.plugin,
        ),
        githubShepherdRecordAsWorker: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdRecord(shepherdNote),
          ),
          scoped.worker,
        ),
        // The sweep lets go of a merged pull request with `shepherdRemove`;
        // a worker token is a machine's CLI, so it may stop one by hand too
        githubShepherdStopAsWorker: yield* pastScope(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdStop(shepherd),
          ),
          scoped.worker,
        ),
        githubShepherdUpdateAsWorker: yield* outcome(
          Effect.flatMap(GitHubService, (github) =>
            github.shepherdUpdate({
              ...shepherd,
              state: "stopped",
              stopped: "Merged",
            }),
          ),
          scoped.worker,
        ),
        notifierNotify: yield* pastScope(
          Effect.flatMap(NotifierService, (notifier) =>
            notifier.notify({
              title: "Host test",
              body: "",
              urgent: false,
              active: false,
              key: "host-test",
            }),
          ),
          scoped.worker,
        ),
        notifierSubscribe: yield* outcome(
          Effect.flatMap(NotifierService, (notifier) =>
            notifier.subscribe(subscription),
          ),
          scoped.cli,
        ),
        notifierSubscribeAsDashboard: yield* outcome(
          Effect.flatMap(NotifierService, (notifier) =>
            notifier.subscribe(subscription),
          ),
          scoped.dashboard,
        ),
        notifierSetComputerAsPlugin: yield* outcome(
          Effect.flatMap(NotifierService, (notifier) =>
            notifier.setComputer({
              machine: MachineId.make("elsewhere"),
              on: false,
              categories: [],
            }),
          ),
          scoped.plugin,
        ),
        notifierSetComputer: yield* pastScope(
          Effect.flatMap(NotifierService, (notifier) =>
            notifier.setComputer({
              machine: MachineId.make("elsewhere"),
              on: false,
              categories: [],
            }),
          ),
          scoped.dashboard,
        ),
        notifierPublicKey: yield* outcome(
          Effect.flatMap(NotifierService, (notifier) => notifier.publicKey()),
          scoped.worker,
        ),
        sessionsLinkAsWorker: yield* pastScope(link, scoped.worker),
        sessionsLink: yield* outcome(linkBuilder, scoped.plugin),
        sessionsList: yield* outcome(
          Effect.flatMap(SessionsService, (sessions) => sessions.list({})),
          scoped.worker,
        ),
        sessionsStart: yield* outcome(
          Effect.flatMap(SessionsService, (sessions) =>
            sessions.start({
              title: "From a worker",
              role: "coordinator",
              why: "Host test",
              prompt: "Hello",
              coordinator: CoordinatorId.make("general"),
            }),
          ),
          scoped.worker,
        ),
        sessionsSay: yield* outcome(
          Effect.flatMap(SessionsService, (sessions) =>
            sessions.say({ key: "host-test", session: linked, text: "Hi" }),
          ),
          scoped.plugin,
        ),
        sessionsObserve: yield* outcome(observe, scoped.dashboard),
        sessionsObserveAnotherMachine: yield* outcome(observe, scoped.worker),
        liveSnapshot: yield* outcome(snapshot, scoped.worker),
        liveSnapshotAsPlugin: yield* outcome(snapshot, scoped.plugin),
        inboxDoors: yield* outcome(
          Effect.flatMap(InboxService, (inbox) => inbox.doors()),
          scoped.worker,
        ),
        inboxThreads: yield* outcome(
          Effect.flatMap(InboxService, (inbox) => inbox.threads({})),
          scoped.plugin,
        ),
        inboxSetPrimary: yield* pastScope(
          Effect.flatMap(InboxService, (inbox) =>
            inbox.setPrimary({ machine: MachineId.make("box") }),
          ),
          scoped.plugin,
        ),
        inboxSend: yield* pastScope(
          Effect.flatMap(InboxService, (inbox) =>
            inbox.send({ subject: "From a worker", body: "Hello" }),
          ),
          scoped.worker,
        ),
        inboxIngestAsDashboard: yield* outcome(ingest("box"), scoped.dashboard),
        inboxIngestAnotherDoor: yield* outcome(ingest("other"), scoped.worker),
        // Routed for real: an unknown thread with no session or work wakes
        // General through Sessions, which has no session for it
        inboxIngest: yield* outcome(ingest("box"), scoped.worker),
        wikiIndex: yield* outcome(
          wikiCall((wiki) => wiki.index()),
          scoped.worker,
        ),
        wikiBrief: yield* outcome(
          wikiCall((wiki) =>
            wiki.brief({ coordinator: CoordinatorId.make("upkeep") }),
          ),
          scoped.plugin,
        ),
        wikiPropose: yield* outcome(
          wikiCall((wiki) => wiki.propose(proposal)),
          scoped.dashboard,
        ),
        wikiStamp: yield* outcome(
          wikiCall((wiki) =>
            wiki.stamp({
              path: wikiPath,
              by: CoordinatorId.make("upkeep"),
            }),
          ),
          scoped.dashboard,
        ),
        wikiLand: yield* outcome(
          wikiCall((wiki) => wiki.land({ batch: 1 })),
          scoped.plugin,
        ),
        wikiReindex: yield* outcome(
          wikiCall((wiki) => wiki.reindex()),
          scoped.plugin,
        ),
        wikiReindexAsCli: yield* outcome(
          wikiCall((wiki) => wiki.reindex()),
          scoped.cli,
        ),
        wikiApprove: yield* pastScope(
          wikiCall((wiki) => wiki.approve({ proposal: "wpr_none" })),
          scoped.worker,
        ),
        wikiReject: yield* outcome(
          wikiCall((wiki) => wiki.reject({ proposal: "wpr_none" })),
          scoped.plugin,
        ),
      };
    }),
  );

  expect(result).toEqual({
    infraIssue: "ok",
    infraSetProfilesAsPlugin: "ok",
    infraSetProfilesAsWorker: "ok",
    infraSetProfilesAsCli: "ok",
    logAppend: "Unauthorized: A dashboard token can't do this",
    logPrune: "past the scope check",
    coordinatorsRetire: "past the scope check",
    workCreate: "past the scope check",
    workClaimForRun:
      "Unauthorized: This token is for another machine than other",
    checksStart: "Unauthorized: A dashboard token can't do this",
    checksStartAsWorker: "ok",
    automationsReload: "past the scope check",
    automationsReloadAsPlugin: "ok",
    automationsList: "ok",
    machinesForget: "past the scope check",
    machinesList: "ok",
    runsQueueAsWorker:
      "Unauthorized: A worker token can only queue a by-hand first-party update of its own machine, or replay the firing of a run that failed",
    runsQueueReplayAsWorker: "ok",
    runsQueueItsFirstPartyAsWorker: "ok",
    runsQueueAnotherFirstPartyAsWorker:
      "Unauthorized: A worker token can only queue a by-hand first-party update of its own machine, or replay the firing of a run that failed",
    runsQueueItsFirstPartyFromAnEventAsWorker:
      "Unauthorized: A worker token can only queue a by-hand first-party update of its own machine, or replay the firing of a run that failed",
    runsQueueAsAnotherSurface:
      "Unauthorized: A plugin token can only queue a by-hand run of its own",
    runsCancel: "past the scope check",
    runsPark: "ok",
    runsParkAsDashboard: "ok",
    runsClaim: "Unauthorized: This token is for another machine than other",
    runsList: "ok",
    runsEmitAsDashboard: "Unauthorized: A dashboard token can't do this",
    runsEmitAsWorker: "ok",
    runsEmitAsPlugin: "ok",
    runsEmitAsCli: "ok",
    machinesHelloOverHttp:
      "Unauthorized: A hello is only accepted on the worker channel",
    machinesReportLoadOverHttp:
      "Unauthorized: A load report is only accepted on the worker channel",
    githubIngest: "Unauthorized: A dashboard token can't do this",
    githubIngestAsCli: "ok",
    githubToken: "Unauthorized: A plugin token can't do this",
    githubAttention: "ok",
    githubRefreshAttentionAsWorker: "ok",
    githubShepherdAdd: "past the scope check",
    githubShepherdAddAsPlugin: "ok",
    githubShepherdRecord: "ok",
    githubShepherdRecordAsWorker: "ok",
    githubShepherdStopAsWorker: "past the scope check",
    githubShepherdUpdateAsWorker: "ok",
    notifierNotify: "past the scope check",
    notifierSubscribe: "Unauthorized: A cli token can't do this",
    notifierSubscribeAsDashboard: "ok",
    notifierSetComputerAsPlugin: "Unauthorized: A plugin token can't do this",
    notifierSetComputer: "past the scope check",
    notifierPublicKey: "ok",
    sessionsLinkAsWorker: "past the scope check",
    sessionsLink: "ok",
    sessionsList: "ok",
    sessionsStart:
      "Unauthorized: A worker starts a session only for a run, on its own machine",
    sessionsSay:
      "Unauthorized: Name the session this comes from: an agent's words and answers are shown as its own",
    sessionsObserve: "Unauthorized: A dashboard token can't do this",
    sessionsObserveAnotherMachine:
      "Unauthorized: This token is for another machine than other",
    liveSnapshot: "ok",
    liveSnapshotAsPlugin: "ok",
    inboxDoors: "ok",
    inboxThreads: "ok",
    inboxSetPrimary: "past the scope check",
    inboxSend: "past the scope check",
    inboxIngestAsDashboard: "Unauthorized: A dashboard token can't do this",
    inboxIngestAnotherDoor:
      "Unauthorized: This token is for another machine than other",
    inboxIngest: "ok",
    wikiIndex: "ok",
    wikiBrief: "ok",
    wikiPropose: "Unauthorized: A dashboard token can't do this",
    wikiStamp: "Unauthorized: A dashboard token can't do this",
    wikiLand: "ok",
    wikiReindex: "ok",
    wikiReindexAsCli: "ok",
    wikiApprove: "past the scope check",
    wikiReject:
      "Unauthorized: Name the session this comes from: an agent's words and answers are shown as its own",
  });
});

test("a brief with no worker to scan on still comes back, its repository marked unavailable and its work and text intact", async () => {
  const result = await run(
    Effect.gen(function* () {
      const created = yield* Effect.flatMap(WorkService, (work) =>
        work.create({
          kind: "task",
          title: "Brief the scan",
          stages: ["build"],
          coordinator: CoordinatorId.make("upkeep"),
          repos: [RepoSlug.make("timmo001/upkeep")],
        }),
      );

      const brief = yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.brief({ coordinator: CoordinatorId.make("upkeep") }),
      );

      return {
        work: brief.openWork.map((item) => item.id === created.id),
        repos: brief.repos.map((repo) => [repo.repo, repo.unavailable]),
        text: brief.text.includes(
          "### timmo001/upkeep\nscan unavailable: no worker is connected to scan on",
        ),
      };
    }),
  );

  expect(result).toEqual({
    work: [true],
    repos: [["timmo001/upkeep", "no worker is connected to scan on"]],
    text: true,
  });
});

test("a coordinator's brief carries the wiki's pages for it, through the real Wiki", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { worker } = yield* tokens;
      const upkeep = CoordinatorId.make("upkeep");

      const brief = yield* Effect.flatMap(CoordinatorsService, (coordinators) =>
        coordinators.brief({ coordinator: upkeep }),
      );

      const page = yield* HttpServer.addressFormattedWith((server) =>
        wikiCall((wiki) => wiki.page({ path: wikiPath })).pipe(
          Effect.provide(remote(server, worker)),
        ),
      );

      return {
        wiki: brief.wiki,
        title: page.entry.title,
        his: page.decisions.map((each) => [each.heading, each.his]),
      };
    }),
    { "coordinators/upkeep": upkeepPage },
  );

  expect(result).toEqual({
    wiki: [wikiPath],
    title: "Upkeep",
    his: [["Rebuild from scratch", true]],
  });
});

test("a pull request on a permission is taken only from its session's worker, and answered only from a sign-in that counts as the user's", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;
      const session = SessionId.make("ses_pull");
      const repo = RepoSlug.make("o/r");

      yield* Effect.flatMap(SessionsService, (sessions) =>
        sessions.link({
          session,
          coordinator: CoordinatorId.make("general"),
          role: "coordinator",
          machine: MachineId.make("box"),
          runner: "headless",
          directory: "/work",
        }),
      );

      const pull = {
        repo,
        headRepo: repo,
        branch: "change",
        base: "main",
        title: "Add a change",
        body: "Why",
        draft: false,
        boxes: [],
        shepherd: false,
        hidden: {
          comments: [],
          template: false,
          invisible: [],
          mentions: [],
        },
        call: {},
      };

      // What the worker records of each call, from a session whose folder is a
      // fork of the repository the call names
      const asked = (request: string, action: string) =>
        outcomeValue(
          Effect.flatMap(HeldService, (held) =>
            held.asked({
              session,
              request,
              machine: MachineId.make("box"),
              repository: RepoSlug.make("someone/r"),
              action: `gh.write ${action}`,
              resources: [`gh_${action}`],
            }),
          ),
          scoped.worker,
        );

      const hold = (request: string) =>
        Effect.flatMap(HeldService, (held) =>
          held.hold({
            key: `permission:${session}:${request}`,
            kind: "permission",
            coordinator: CoordinatorId.make("general"),
            title: "Open a pull request",
            summary: "",
            choices: [],
            about: { session },
            urgent: true,
            permission: {
              id: request,
              sentence: "Open a pull request on `o/r`",
              tool: "gh.pr_create",
              code: "await tools.gh.pr_create({});",
              language: "js",
              sessionTitle: "Build",
              machine: "box",
              repo: "someone/r",
            },
            detail: {
              repo,
              branch: "change",
              base: "main",
              commits: [],
              patch: "",
              pull,
            },
          }),
        );

      yield* asked("per_1", "pr_create o/r");
      yield* asked("per_2", "pr_create o/other");
      yield* asked("per_3", "pr_edit o/r");

      const fromDashboard = yield* outcome(hold("per_1"), scoped.dashboard);
      const fromPlugin = yield* outcome(hold("per_1"), scoped.plugin);
      const otherRepo = yield* outcome(hold("per_2"), scoped.worker);
      const otherTool = yield* outcome(hold("per_3"), scoped.worker);
      const noRecord = yield* outcome(hold("per_4"), scoped.worker);

      const item = yield* outcomeValue(hold("per_1"), scoped.worker);

      const answer = (from: "dashboard" | "cli" | "session") =>
        Effect.flatMap(HeldService, (held) =>
          held.answer({
            held: item.id,
            from,
            choice: "allow-once",
            seen: seenOf(pull),
            ...(from === "session" && { session }),
          }),
        );

      return {
        fromDashboard,
        fromPlugin,
        otherRepo,
        otherTool,
        noRecord,
        item,
        cli: yield* outcome(answer("cli"), scoped.cli),
        plugin: yield* outcome(answer("session"), scoped.plugin),
        unclaimed: yield* outcome(answer("dashboard"), scoped.dashboard),
      };
    }),
  );

  expect(result.fromDashboard).toStartWith("Unauthorized");
  expect(result.fromPlugin).toStartWith("Unauthorized");
  expect(result.otherRepo).toStartWith("Unauthorized");
  expect(result.otherTool).toStartWith("Unauthorized");
  expect(result.noRecord).toStartWith("Unauthorized");
  expect(result.item).toMatchObject({
    permission: { pull: true, required: true },
    about: { thread: "o/r: Add a change" },
  });
  expect(result.cli).toContain("A pull request is answered on the dashboard");
  expect(result.plugin).toContain("Only the user's own answer counts");
  expect(result.unclaimed).toStartWith("Unauthorized");
});

test("plugin and cli tokens can't link a coordinator session row", async () => {
  const result = await run(
    Effect.gen(function* () {
      const scoped = yield* tokens;

      const linkAs = (session: string, role: "coordinator" | "builder") =>
        Effect.flatMap(SessionsService, (sessions) =>
          sessions.link({
            session: SessionId.make(session),
            ...(role === "coordinator" && {
              coordinator: CoordinatorId.make("general"),
            }),
            role,
            machine: MachineId.make("box"),
            runner: "headless",
            directory: "/work",
          }),
        );

      return {
        pluginCoord: yield* outcome(
          linkAs("ses_fake_p", "coordinator"),
          scoped.plugin,
        ),
        cliCoord: yield* outcome(
          linkAs("ses_fake_c", "coordinator"),
          scoped.cli,
        ),
        pluginBuilder: yield* outcome(
          linkAs("ses_real_p", "builder"),
          scoped.plugin,
        ),
      };
    }),
  );

  expect(result.pluginCoord).toBe(
    "Unauthorized: A plugin token can't link a coordinator session",
  );
  expect(result.cliCoord).toBe(
    "Unauthorized: A cli token can't link a coordinator session",
  );
  expect(result.pluginBuilder).toBe("ok");
});
