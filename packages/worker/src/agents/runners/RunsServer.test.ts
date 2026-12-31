/**
 * Two stand-in OpenCode servers, each with its own sessions, as two real ones
 * with a database each: what a run starts is on the runs server and followed
 * there, everything else stays on the user's, and a session neither can be
 * sure about is never called gone.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { RunSession } from "@upkeep/api/channel";
import { RunId, SessionId } from "@upkeep/api/ids";
import { StepCall } from "@upkeep/api/steps";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import {
  Cause,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { SessionRunner } from "../../runtime/Ports.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { OpenCodeAccess, layer as accessLayer } from "../run/OpenCodeAccess.ts";
import { Outages, layerOf as outagesLayer } from "../run/Outages.ts";
import { layer as plainLayer } from "../run/RunSettings.ts";
import { noteRun } from "./care.ts";
import { onRunsServer } from "./meta.ts";
import { layer as runnersLayer } from "./Runners.ts";
import { layerClient, layerCovered, layerRunsServer } from "./RunsServer.ts";
import { layer, newRecording } from "./testing.ts";

const decodeRun = Schema.decodeUnknownSync(RunSession);
const decodeRunId = Schema.decodeUnknownSync(RunId);
const decodeSession = Schema.decodeUnknownSync(SessionId);

const run = (key: string, id?: string) => {
  const input = decodeRun({
    key,
    spec: { title: key, role: "builder", why: "test", prompt: `go ${key}` },
    profile: "p/m#high",
  });

  return id === undefined
    ? input
    : { ...input, spec: { ...input.spec, run: decodeRunId(id) } };
};

let root = "";
let user = new FakeOpenCode("u");
let runs = new FakeOpenCode("r");

const register = (file: string, port: number) =>
  writeFileSync(
    file,
    JSON.stringify({ url: `http://127.0.0.1:${port}`, password: "secret" }),
  );

/** A worker over both servers; a second one is the first after a restart. */
const open = () => {
  const base = layer(user, root, newRecording());
  const registration = `${root}/runs.json`;

  register(registration, 2);

  const client = layerClient(registration).pipe(Layer.provide(runs.layer));
  const server = layerRunsServer(registration).pipe(Layer.provide(runs.layer));

  return ManagedRuntime.make(
    Layer.mergeAll(runnersLayer, accessLayer).pipe(
      Layer.provideMerge(client),
      Layer.provideMerge(server),
      // The test's config stays in reach of each call, so no registration but
      // the test's own is ever read
      Layer.provideMerge(base),
    ),
  );
};

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/runs-server-test-`);
  user = new FakeOpenCode("u");
  runs = new FakeOpenCode("r");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const start = (input: typeof RunSession.Type) =>
  Effect.flatMap(SessionRunner, (runner) => runner.start(input));

const say = (key: string, session: SessionId) =>
  Effect.flatMap(SessionRunner, (runner) =>
    runner.message({ key, session, message: "more" }),
  );

const available = Effect.flatMap(OpenCodeAccess, (access) =>
  access.available(),
);

/** `waitOut` with GitHub up: whether a run would wait for OpenCode. */
const waitOut = (id: string, session?: SessionId) =>
  Effect.gen(function* () {
    const access = yield* OpenCodeAccess;

    const claimed = claimedRun({ id, leaseUntil: 0 });

    return yield* Effect.gen(function* () {
      const outages = yield* Outages;

      // Live, so that one that's waiting is given up on
      return yield* TestClock.withLive(
        outages
          .waitOut("test", session)
          .pipe(Effect.timeoutOption("100 millis")),
      );
    }).pipe(
      Effect.provide(
        outagesLayer({
          github: () => Effect.succeed(true),
          opencode: access.available(),
        }).pipe(
          Layer.provide(
            Layer.mock(RunLog, {
              info: () => Effect.void,
              warn: () => Effect.void,
            }),
          ),
        ),
      ),
      Effect.provideService(CurrentRun, makeCurrent(claimed, "agent")),
      Effect.map(Option.getOrElse(() => "waiting" as const)),
    );
  });

/** The calls a server got about one session or another, reads of one aside. */
const aboutSessions = (fake: FakeOpenCode) =>
  [...fake.calls.keys()].filter(
    (call) =>
      call.includes("api/session/:id") && call !== "GET api/session/:id",
  );

const prompted = (fake: FakeOpenCode) =>
  fake.prompts.map((each) => each.session);

/** The error's tag, or none when it succeeded. */
const failure = <A>(exit: Exit.Exit<A, { readonly _tag: string }>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find(Cause.isFailReason)?.error._tag
    : undefined;

test("a run's agent starts on the runs server, is found there again, and is followed there", async () => {
  const runtime = open();
  const session = await runtime.runPromise(start(run("k", "run_1")));

  expect(onRunsServer(runs.sessions.get(session.id)?.metadata)).toBe(true);

  // A retried start, after a restart of the worker, finds it by its key
  const restarted = open();
  const again = await restarted.runPromise(start(run("k", "run_1")));

  expect(again.id).toBe(session.id);
  expect(runs.sessions.size).toBe(1);

  await restarted.runPromise(
    Effect.gen(function* () {
      const runner = yield* SessionRunner;
      const access = yield* OpenCodeAccess;

      yield* say("msg_1", session.id);
      yield* access.prompt(session.id, "again");
      yield* runner.transcript({ session: session.id, limit: 10 });
      yield* access.asking(session.id);
      yield* access.wait(session.id).pipe(Effect.timeoutOption("10 millis"));
      yield* access.lastTurn(session.id);
      yield* runner.interrupt({ session: session.id });
      yield* runner.stop({ session: session.id });
    }),
  );

  expect(prompted(runs)).toEqual([session.id, session.id, session.id]);
  expect(runs.sessions.get(session.id)?.archived).toBe(true);
  expect(user.sessions.size).toBe(0);
  expect(aboutSessions(user)).toEqual([]);
  expect(user.prompts).toEqual([]);

  await runtime.dispose();
  await restarted.dispose();
});

test("every call about a session the runs server has reaches it, a subagent's too", async () => {
  const runtime = open();
  const metadata = { upkeep: { key: "k", server: "runs" } };
  const parent = runs.seed({ title: "t", directory: root, metadata });
  const child = runs.seed({ title: "t", directory: root, metadata });

  Object.assign(child, { parentID: parent.id });

  await runtime.runPromise(
    Effect.gen(function* () {
      const oc = yield* OpenCode;

      for (const { id } of [parent, child])
        yield* Effect.forEach(
          [
            oc.prompt(id, "hi"),
            oc.command(id, { name: "n", text: "", files: [] }),
            oc.inbox(id),
            oc.wait(id),
            oc.messages(id),
            oc.message(id, "msg_1"),
            oc.lastAssistantText(id),
            oc.permissions(id),
            oc.forms(id),
            oc.replyPermission(id, "per_1", "once"),
            oc.contextPct(id),
            oc.interrupt(id),
            oc.notice(id, "note", false),
            oc.update(id, { title: "new" }),
            oc.compact(id),
          ],
          (call) => call.pipe(Effect.timeout("10 millis"), Effect.ignore),
          { discard: true },
        );
    }),
  );

  expect(aboutSessions(user)).toEqual([]);
  expect(aboutSessions(runs).length).toBeGreaterThan(8);
  expect(prompted(runs)).toEqual([parent.id, child.id]);

  await runtime.dispose();
});

test("a coordinator's session, and machine care's, never depend on the runs server", async () => {
  noteRun({
    id: decodeRunId("run_care"),
    steps: [StepCall.cases["machine-stages"].make({ stage: "disk" })],
  });

  const runtime = open();

  runs.up = false;

  const coordinator = await runtime.runPromise(start(run("c")));
  const care = await runtime.runPromise(start(run("m", "run_care")));

  await runtime.runPromise(say("msg_1", coordinator.id));

  expect(prompted(user)).toEqual([coordinator.id, care.id, coordinator.id]);
  expect(runs.calls.has("GET api/session")).toBe(false);
  expect(runs.sessions.size).toBe(0);

  await runtime.dispose();
});

test("a run from before the switch still finishes on the user's server", async () => {
  const runtime = open();

  const before = user.seed({
    title: "t",
    directory: root,
    metadata: {
      upkeep: { key: "k", run: "run_1", role: "builder", title: "t", why: "w" },
    },
  });

  const session = await runtime.runPromise(start(run("k", "run_1")));

  expect<string>(session.id).toBe(before.id);

  await runtime.runPromise(say("msg_1", session.id));

  expect(prompted(user)).toEqual([before.id]);
  expect(runs.sessions.size).toBe(0);
  expect(runs.prompts).toEqual([]);

  await runtime.dispose();
});

test("with the runs server away, a run waits, isn't called gone and gets no second agent", async () => {
  const runtime = open();
  const session = await runtime.runPromise(start(run("k", "run_1")));

  expect(await runtime.runPromise(available)).toBe(true);

  runs.up = false;

  const restarted = open();

  for (const worker of [runtime, restarted]) {
    const said = await worker.runPromiseExit(say("msg_1", session.id));

    expect(failure(said)).toBe("RunnerFailed");
    expect(await worker.runPromise(available)).toBe(false);
  }

  for (const key of ["k", "new"])
    expect(
      failure(await restarted.runPromiseExit(start(run(key, "run_1")))),
    ).toBe("RunnerFailed");

  expect(runs.sessions.size).toBe(1);
  expect(user.sessions.size).toBe(0);
  expect(user.prompts).toEqual([]);

  await runtime.dispose();
  await restarted.dispose();
});

test("a run waits only for the server it uses", async () => {
  noteRun({
    id: decodeRunId("run_care"),
    steps: [StepCall.cases["machine-stages"].make({ stage: "disk" })],
  });

  const runtime = open();
  const theirs = await runtime.runPromise(start(run("k", "run_1")));

  const mine = decodeSession(
    user.seed({ title: "t", directory: root, metadata: {} }).id,
  );

  runs.up = false;

  // From before the switch, and machine care's own start
  expect(await runtime.runPromise(waitOut("run_1", mine))).toBe("up");
  expect(await runtime.runPromise(waitOut("run_care"))).toBe("up");
  expect(await runtime.runPromise(waitOut("run_1", theirs.id))).toBe("waiting");
  expect(await runtime.runPromise(waitOut("run_1"))).toBe("waiting");

  runs.up = true;
  user.up = false;

  expect(await runtime.runPromise(waitOut("run_1", theirs.id))).toBe("up");
  // A start looks for its key on both
  expect(await runtime.runPromise(waitOut("run_1"))).toBe("waiting");

  await runtime.dispose();
});

test("a session found on the runs server isn't called idle when it can't be asked", async () => {
  const runtime = open();

  await runtime.runPromise(start(run("k", "run_1")));

  const restarted = open();

  // Its list answers, then what's busy doesn't
  runs.failNext("GET api/session/:id");

  expect(
    failure(await restarted.runPromiseExit(start(run("k", "run_1")))),
  ).toBe("RunnerFailed");
  expect(runs.sessions.size).toBe(1);

  await runtime.dispose();
  await restarted.dispose();
});

test("the sessions listed are both servers', and the user's while the runs server is away", async () => {
  const runtime = open();
  const theirs = await runtime.runPromise(start(run("k", "run_1")));
  const mine = await runtime.runPromise(start(run("c")));

  const listed = Effect.flatMap(SessionRunner, (runner) => runner.sessions());

  expect(await runtime.runPromise(listed)).toEqual([mine.id, theirs.id]);

  runs.up = false;

  expect(await runtime.runPromise(listed)).toEqual([mine.id]);

  await runtime.dispose();
});

test("with the user's server away, a run under way isn't disturbed, and nothing is called gone", async () => {
  const runtime = open();
  const session = await runtime.runPromise(start(run("k", "run_1")));

  user.up = false;

  const restarted = open();

  await runtime.runPromise(say("msg_1", session.id));
  await restarted.runPromise(say("msg_2", session.id));

  expect(prompted(runs)).toEqual([session.id, session.id, session.id]);

  // Only the user's server could have this one
  const unknown = await restarted.runPromiseExit(
    say("msg_3", decodeSession("ses_theirs")),
  );

  expect(failure(unknown)).toBe("RunnerFailed");

  user.up = true;

  const nowhere = await restarted.runPromiseExit(
    say("msg_4", decodeSession("ses_theirs")),
  );

  expect(failure(nowhere)).toBe("NotRunningHere");

  await runtime.dispose();
  await restarted.dispose();
});

test("built beside the user's own covering client, the routed one is its own", async () => {
  const base = layer(user, root, newRecording());
  const registration = `${root}/runs.json`;

  register(registration, 2);

  // One HTTP client for both, as the worker has: the address says which
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      (url.port === "2" ? runs : user).client.execute(request),
    ),
  );

  const create = Effect.gen(function* () {
    const oc = yield* OpenCode;

    yield* oc.create({
      title: "t",
      directory: root,
      model: { providerID: "p", modelID: "m" },
      metadata: { upkeep: { ask: true, run: "run_1" } },
    });
  });

  const plain = Layer.effectDiscard(create).pipe(Layer.provide(plainLayer));

  const routed = Layer.effectDiscard(create).pipe(
    Layer.provide(layerCovered(registration)),
  );

  const runtime = ManagedRuntime.make(
    Layer.merge(plain, routed).pipe(
      Layer.provide(http),
      Layer.provideMerge(base),
    ),
  );

  await runtime.runPromise(Effect.void);

  expect(user.sessions.size).toBe(1);
  expect(runs.sessions.size).toBe(1);

  await runtime.dispose();
});
