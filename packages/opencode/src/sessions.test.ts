/**
 * The plugin's reaction to OpenCode's session events, against a stand-in for
 * the binary: a coordinator session this process didn't see created still gets
 * its brief after a compaction, a session Upkeep's worker started isn't linked
 * again, the server's role beats the metadata's, a session is linked only from
 * the machine's own OpenCode, and a step waits for the link or brief still under
 * way for its session. Also when the plugin counts the binary as usable.
 */
/* oxlint-disable anti-slop/no-unsafe-dictionary-type -- the stand-in binary answers each operation with whatever JSON the test gives it */
/* oxlint-disable timmo-effect/prefer-platform-services -- the service check reads a real state folder, outside Effect */
import { expect, test } from "bun:test";
import { Deferred, Effect, Result } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protocol } from "./protocol";
import { isOwnService } from "./service";
import { type Manifest, usable } from "./upkeep";
import { make, type Call } from "./sessions";

const where = { machine: "station", runner: "headless" } as const;
const mine = Effect.succeed(true);
const here = () => Effect.succeed(true);

const coordinator = {
  role: "coordinator",
  owner: { coordinator: "upkeep" },
};

const brief = {
  coordinator: { id: "upkeep", name: "Upkeep" },
  openWork: [],
  text: "# Upkeep (upkeep)\n\nUpkeep brief: you are Upkeep's coordinator.",
};

/** A binary that answers each `<service>.<op>` as given, and records what it was asked. */
const binary =
  (
    answers: Readonly<Record<string, unknown>>,
    calls: Array<string> = [],
  ): Call =>
  (service, op) => {
    calls.push(`${service}.${op}`);

    const answer = answers[`${service}.${op}`];

    return answer === undefined
      ? Effect.fail({ message: `No ${service}.${op}` })
      : Effect.succeed(answer);
  };

test("a coordinator session this process never saw created still gets its brief after a compaction", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary({ "sessions.get": coordinator, "coordinators.brief": brief }, calls),
    where,
    mine,
    here,
  );

  await Effect.runPromise(sessions.onCompacted("ses_old"));

  expect(calls).toEqual(["sessions.get", "coordinators.brief"]);
  expect(sessions.drain("ses_old")[0]).toContain("Upkeep brief");
});

test("a copy of the plugin for another folder leaves the brief to the session's own", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary({ "sessions.get": coordinator, "coordinators.brief": brief }, calls),
    where,
    mine,
    () => Effect.succeed(false),
  );

  await Effect.runPromise(sessions.onCompacted("ses_elsewhere"));

  expect(calls).toEqual([]);
  expect(sessions.drain("ses_elsewhere")).toEqual([]);
});

test("a session the server says isn't a coordinator's gets no brief", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary(
      {
        "sessions.get": { role: "builder", owner: { coordinator: "upkeep" } },
        "coordinators.brief": brief,
      },
      calls,
    ),
    where,
    mine,
    here,
  );

  await Effect.runPromise(sessions.onCompacted("ses_worker"));

  expect(calls).toEqual(["sessions.get"]);
  expect(sessions.drain("ses_worker")).toEqual([]);
});

test("the server's role beats the metadata's when it can be read", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary(
      {
        "sessions.link": { role: "builder", owner: { coordinator: "upkeep" } },
        "sessions.get": { role: "builder", owner: { coordinator: "upkeep" } },
        "coordinators.brief": brief,
      },
      calls,
    ),
    where,
    mine,
    here,
  );

  await Effect.runPromise(
    sessions.onCreated({
      sessionID: "ses_1",
      directory: "/work",
      metadata: { upkeep: { role: "coordinator", coordinator: "upkeep" } },
    }),
  );

  await Effect.runPromise(sessions.onCompacted("ses_1"));

  expect(calls).not.toContain("coordinators.brief");
});

test("the metadata stands in only for an answer that can't be read", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary(
      { "sessions.link": "unreadable", "coordinators.brief": brief },
      calls,
    ),
    where,
    mine,
    here,
  );

  await Effect.runPromise(
    sessions.onCreated({
      sessionID: "ses_1",
      directory: "/work",
      metadata: { upkeep: { role: "coordinator", coordinator: "upkeep" } },
    }),
  );

  await Effect.runPromise(sessions.onCompacted("ses_1"));

  expect(calls).toEqual(["sessions.link", "coordinators.brief"]);
});

test.each([
  ["a run", { run: "run_1" }],
  ["a key", { key: "k_1" }],
  ["an ask", { ask: "ask_1" }],
])(
  "a session the worker started with %s isn't linked again",
  async (_name, marking) => {
    const calls: Array<string> = [];
    const sessions = make(binary({}, calls), where, mine, here);

    await Effect.runPromise(
      sessions.onCreated({
        sessionID: "ses_run",
        directory: "/work",
        metadata: { upkeep: { role: "builder", ...marking } },
      }),
    );

    expect(calls).toEqual([]);
    expect(sessions.drain("ses_run")).toEqual([]);
  },
);

test("a session Upkeep didn't start is linked", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary(
      { "sessions.link": { role: "builder", owner: coordinator.owner } },
      calls,
    ),
    where,
    mine,
    here,
  );

  await Effect.runPromise(
    sessions.onCreated({ sessionID: "ses_new", directory: "/work" }),
  );

  expect(calls).toEqual(["sessions.link"]);
});

test("a link nothing else places carries its folder's repository; one with a parent, work or coordinator, or in no checkout, doesn't", async () => {
  const sent: Array<object | null> = [];

  const sessions = make(
    (_service, _op, input) =>
      Effect.sync(() => {
        sent.push(input);
      }),
    where,
    mine,
    here,
    (directory) =>
      Effect.succeed(
        directory === "/work/printbed" ? "timmo001/printbed" : undefined,
      ),
  );

  await Effect.runPromise(
    Effect.forEach(
      [
        { sessionID: "ses_checkout", directory: "/work/printbed" },
        { sessionID: "ses_scratch", directory: "/tmp/scratch" },
        {
          sessionID: "ses_child",
          directory: "/work/printbed",
          parentID: "ses_checkout",
        },
      ],
      sessions.onCreated,
      { discard: true },
    ),
  );

  expect(sent).toMatchObject([
    { session: "ses_checkout", repo: "timmo001/printbed" },
    { session: "ses_scratch" },
    { session: "ses_child", parent: "ses_checkout" },
  ]);
  expect(sent[1]).not.toHaveProperty("repo");
  expect(sent[2]).not.toHaveProperty("repo");
});

test("a binary that doesn't know `repo` still links the session, without it", async () => {
  const sent: Array<object | null> = [];

  const sessions = make(
    (_service, _op, input) =>
      Effect.suspend(() => {
        sent.push(input);

        return input !== null && "repo" in input
          ? Effect.fail({ message: 'sessions.link takes no field "repo" here' })
          : Effect.succeed({ role: "builder", owner: coordinator.owner });
      }),
    where,
    mine,
    here,
    () => Effect.succeed("timmo001/printbed"),
  );

  await Effect.runPromise(
    sessions.onCreated({ sessionID: "ses_behind", directory: "/work" }),
  );

  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toHaveProperty("repo");
  expect(sessions.drain("ses_behind")).toEqual([]);
});

test("a Home Assistant conversation or AI task isn't linked", async () => {
  const calls: Array<string> = [];
  const sessions = make(binary({}, calls), where, mine, here);

  await Effect.runPromise(
    sessions.onCreated({
      sessionID: "ses_assist",
      directory: "/work",
      title: "Home Assistant: Claude",
    }),
  );

  expect(calls).toEqual([]);
  expect(sessions.drain("ses_assist")).toEqual([]);
});

test("a started coordinator session keeps its brief without a link", async () => {
  const calls: Array<string> = [];

  const sessions = make(
    binary({ "coordinators.brief": brief }, calls),
    where,
    mine,
    here,
  );

  await Effect.runPromise(
    sessions.onCreated({
      sessionID: "ses_coord",
      directory: "/work",
      metadata: {
        upkeep: { role: "coordinator", coordinator: "upkeep", run: "run_1" },
      },
    }),
  );

  await Effect.runPromise(sessions.onCompacted("ses_coord"));

  expect(calls).toEqual(["coordinators.brief"]);
});

/** A state folder, and the check against it for a process with pid 42. */
const serviceState = async () => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-service-"));
  const file = join(state, "opencode", "service.json");

  return {
    write: (text: string) => Bun.write(file, text),
    own: Effect.promise(() => isOwnService({ XDG_STATE_HOME: state }, 42)),
    remove: () => rm(state, { recursive: true, force: true }),
  };
};

const created = { sessionID: "ses_1", directory: "/work" };

test.each([
  ["names another process", JSON.stringify({ pid: 43 }), []],
  ["is half written", '{"pid":4', []],
  ["names this process", JSON.stringify({ pid: 42 }), ["sessions.link"]],
])(
  "a session is linked only from the machine's own OpenCode: service.json %s",
  async (_, text, linked) => {
    const calls: Array<string> = [];
    const service = await serviceState();

    await service.write(text);
    await Effect.runPromise(
      make(binary({}, calls), where, service.own, here).onCreated(created),
    );
    await service.remove();

    expect(calls).toEqual(linked);
  },
);

test("a step waits for the link still under way for its session, then has its notice", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        let settled = false;

        const sessions = make(
          () =>
            Deferred.await(gate).pipe(
              Effect.andThen(Effect.fail({ message: "no server" })),
            ),
          where,
          mine,
          here,
        );

        yield* Effect.forkScoped(
          sessions.onCreated({ sessionID: "ses_1", directory: "/work" }),
        );

        yield* Effect.sleep("20 millis");

        yield* Effect.forkScoped(
          sessions.settled("ses_1").pipe(
            Effect.andThen(
              Effect.sync(() => {
                settled = true;
              }),
            ),
          ),
        );

        yield* Effect.sleep("20 millis");

        expect(settled).toBe(false);
        expect(sessions.drain("ses_1")).toEqual([]);

        yield* Deferred.succeed(gate, undefined);
        yield* sessions.settled("ses_1");

        expect(sessions.drain("ses_1")[0]).toContain("couldn't link");
      }),
    ),
  );
});

test("a session with nothing under way doesn't wait", async () => {
  const sessions = make(binary({}), where, mine, here);

  await Effect.runPromise(sessions.settled("ses_idle"));
});

const manifest = (protocol: number): Manifest => ({
  version: "1.0.0",
  protocol,
  tools: [],
});

test("a manifest on this protocol is usable, and another's is a notice", async () => {
  const ok = usable(Result.succeed(manifest(protocol)));
  const off = usable(Result.succeed(manifest(protocol - 1)));

  expect(Result.isSuccess(ok)).toBe(true);
  expect(Result.isFailure(off) && off.failure).toContain(
    `protocol ${protocol - 1}`,
  );
});

test("no binary is a notice", async () => {
  const none = usable(Result.fail({ message: "spawn upkeep ENOENT" }));

  expect(Result.isFailure(none) && none.failure).toContain("ENOENT");
});
