/**
 * The relay against an in-memory OpenCode and Held's real `layerSql`: a
 * permission is held on the first pass that sees it, and one whose withdraw
 * failed stays held, and is withdrawn on a later
 * pass instead of being forgotten with an open item left behind; an event on
 * OpenCode's stream brings a pass of its own (events that come together
 * share one), and passes never overlap; and an
 * answer seen by two passes at once is replied to OpenCode once. A session
 * the server doesn't know yet is looked at again while its own time says it's
 * live, whether or not it's marked, and cost the server one look and OpenCode
 * nothing: many old ones are left alone, restart or not, until one is updated
 * or runs again. A child keeps its own title. A turn OpenCode's restart cut off
 * is nudged once (and the server isn't told it went idle), and a nudge that
 * fails wakes the owning coordinator. A session is only called idle on a
 * reading of its own, with a transcript that shows its turn is over. A linked session OpenCode doesn't list
 * ends on its 404, never while OpenCode can't be reached, and a server that
 * can't list the linked ones doesn't stop a pass.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Service as HeldService } from "@upkeep/api/held/Service";
import { limitedKinds } from "@upkeep/api/held/limited";
import { UserGitHub } from "@upkeep/server/github/UserGitHub";
import { trustOf } from "@upkeep/server/held/trust";
import { Repositories } from "@upkeep/server/repositories/Repositories";
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import { approveLine } from "@upkeep/api/held/pull";
import { CoordinatorId, type HeldId, SessionId } from "@upkeep/api/ids";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { Session } from "@upkeep/api/sessions/Schema";
import { Service as SessionsService } from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  FakeOpenCode,
  type FakeSession,
} from "@upkeep/opencode-client/testing";
import {
  Clock,
  Duration,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { endingWait } from "./Permissions.ts";
import {
  layer,
  machine,
  newRecording,
  type Recording,
  start,
} from "./testing.ts";
import {
  gather,
  learnWithin,
  lookAgainEvery,
  make,
  nudgeText,
} from "./Watcher.ts";
import { stoppedText } from "./watch.ts";

const replyRoute = "POST api/session/:id/permission/:id/reply";
const permissionRoute = "GET api/session/:id/permission";
const formRoute = "GET api/session/:id/form";

let root = "";
let fake = new FakeOpenCode();

/** The fake's session times are counters, so a test says when a session was last updated, in ms of the test clock. */
const updatedAt = <S extends FakeSession>(session: S, ms: number): S =>
  Object.assign(session, { created: ms });

/** A session whose turn has ended, so the relay can call it idle. */
const answered = <S extends FakeSession>(session: S): S => {
  fake.write(session.id, "assistant", "Done.");

  return session;
};

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/relay-test-`);
  fake = new FakeOpenCode();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Says what the newest finished step sent its model. */
const measured = (session: FakeSession, prompt: number) => {
  const step = session.messages.findLast(
    (message) =>
      message.type === "assistant" && message.completed !== undefined,
  );

  if (step === undefined) return;

  step.model = { providerID: "p", id: "m" };
  step.tokens = { input: 0, cache: { read: prompt, write: 0 } };
};

/** The one model `p/m`, with an input cap under its context window. */
const windowed = () => {
  fake.models = [
    {
      providerID: "p",
      modelID: "m",
      limit: { context: 200_000, input: 100_000 },
    },
  ];
};

/** The relay over a Held that can't be told of the first `endingFailures` endings. */
const open = (endingFailures: number) => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  let failures = endingFailures;

  const relay = Effect.gen(function* () {
    const real = yield* HeldService;

    const flaky = HeldService.of({
      ...real,
      settled: (input) =>
        failures-- > 0
          ? Effect.die("Held is unreachable")
          : real.settled(input),
    });

    return yield* make.pipe(Effect.provideService(HeldService, flaky));
  });

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);

  return { base, relay, session, recording };
};

const held = Effect.flatMap(HeldService, (service) =>
  service.list({
    kinds: ["permission"],
    states: ["open", "answered", "withdrawn"],
  }),
);

/** The relay over a Held whose `asked` answers as given. */
const hearing = (
  asked: (real: HeldService["Service"]) => HeldService["Service"]["asked"] = (
    real,
  ) => real.asked,
) => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));

  const relay = Effect.gen(function* () {
    const real = yield* HeldService;

    return yield* make.pipe(
      Effect.provideService(
        HeldService,
        HeldService.of({ ...real, asked: asked(real) }),
      ),
    );
  });

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);

  return { base, relay, session, recording };
};

test("a request a lasting answer covers is allowed once, with no card", async () => {
  const { base, relay, session } = hearing(
    () => () => Effect.succeed({ standing: "standing_1" }),
  );

  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");
  await base.runPromise(pass);

  expect(fake.replies.map((reply) => reply.decision)).toEqual(["once"]);
  expect(await base.runPromise(held)).toEqual([]);

  await base.dispose();
});

test("a request says where its checkout starts, from a session in a folder of it", async () => {
  const checkout = `${realpathSync(root)}/repo`;
  const asked: Array<[string | undefined, string | undefined]> = [];

  mkdirSync(`${checkout}/sub`, { recursive: true });
  execFileSync("git", ["init", "--quiet", checkout]);

  const { base, relay, recording } = hearing((real) => (input) => {
    asked.push([input.directory, input.root]);

    return real.asked(input);
  });

  const inside = fake.seed({
    title: "u",
    directory: `${checkout}/sub`,
    metadata: { upkeep: { key: "u", title: "u" } },
  });

  recording.known.add(inside.id);

  const { pass } = await base.runPromise(relay);

  fake.ask(inside.id, "Run ls");
  await base.runPromise(pass);

  expect(asked).toEqual([[`${checkout}/sub`, checkout]]);

  await base.dispose();
});

test("a request says where a push to origin goes only when it can go nowhere else", async () => {
  const checkout = `${realpathSync(root)}/pushes`;

  const git = (...args: Array<string>) =>
    execFileSync("git", ["-C", checkout, ...args]);

  const asked: Array<string | undefined> = [];

  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main", checkout]);
  git("remote", "add", "origin", "git@github.com:timmo001/app.git");

  const { base, relay, recording } = hearing((real) => (input) => {
    asked.push(input.pushRepository);

    return real.asked(input);
  });

  const inside = fake.seed({
    title: "u",
    directory: checkout,
    metadata: { upkeep: { key: "u", title: "u" } },
  });

  recording.known.add(inside.id);

  const { pass } = await base.runPromise(relay);

  const settings: ReadonlyArray<ReadonlyArray<readonly [string, string]>> = [
    [],
    [["remote.origin.pushurl", "https://github.com/timmo001/app.git"]],
    [["remote.origin.pushurl", "git@github.com:someone/else.git"]],
    [
      ["remote.origin.pushurl", "git@github.com:timmo001/app.git"],
      ["remote.origin.pushurl", "git@github.com:someone/else.git"],
    ],
    [["url.git@github.com:someone/.pushInsteadOf", "git@github.com:timmo001/"]],
    [["remote.origin.push", "+refs/heads/*:refs/heads/*"]],
    [["remote.origin.mirror", "true"]],
    [["remote.pushDefault", "upstream"]],
    [["branch.main.pushRemote", "upstream"]],
    [["branch.main.remote", "upstream"]],
  ];

  for (const [index, config] of settings.entries()) {
    for (const [key, value] of config) git("config", "--add", key, value);

    fake.ask(inside.id, `Run ${index}`);
    await base.runPromise(pass);

    for (const key of new Set(config.map(([key]) => key)))
      git("config", "--unset-all", key);
  }

  expect(asked).toEqual([
    "timmo001/app",
    "timmo001/app",
    "someone/else",
    undefined,
    "someone/app",
    ...settings.slice(5).map(() => undefined),
  ]);

  await base.dispose();
});

test("the server trusts a checkout by the repository Git says it pushes to", async () => {
  const checkout = `${realpathSync(root)}/trusted`;
  const asked: Array<string | undefined> = [];

  const git = (...args: Array<string>) =>
    execFileSync("git", ["-C", checkout, ...args]);

  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main", checkout]);
  git("remote", "add", "origin", "git@github.com:timmo001/app.git");

  const { base, relay, recording } = hearing((real) => (input) => {
    asked.push(input.pushRepository);

    return real.asked(input);
  });

  const inside = fake.seed({
    title: "v",
    directory: checkout,
    metadata: { upkeep: { key: "v", title: "v" } },
  });

  recording.known.add(inside.id);

  const { pass } = await base.runPromise(relay);

  fake.ask(inside.id, "Run git push");
  await base.runPromise(pass);
  await base.dispose();

  const [pushRepository] = asked;

  /** What the server makes of that repository, and so what a call gets. */
  const judged = async (
    listed: ReadonlyArray<string>,
    found: { readonly fork: boolean; readonly owner: string },
    call: {
      readonly action: string;
      readonly input?: { readonly repo: string; readonly runId: number };
    } = { action: "shell" },
  ) => {
    const trust = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitHub;

        return yield* trustOf(
          { ...call, pushRepository, command: "git push" },
          undefined,
        ).pipe(
          Effect.provideService(Repositories, {
            list: Effect.succeed(
              listed.map((slug) => ({
                name: "app",
                path: checkout,
                slug,
                aliases: [],
              })),
            ),
          }),
          Effect.provideService(UserGitHub, {
            available: Effect.succeed(true),
            login: Effect.succeed("Timmo001"),
            use: (run) => run(client).pipe(Effect.orDie),
          }),
        );
      }).pipe(
        Effect.provide(
          layerHttpClient({ token: Redacted.make("token") }).pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({
                        fork: found.fork,
                        owner: { login: found.owner },
                      }),
                    ),
                  ),
                ),
              ),
            ),
            Layer.provide(BunServices.layer),
          ),
        ),
      ),
    );

    return {
      ...trust,
      offered: limitedKinds({
        command: "git push origin main",
        resources: [],
        directory: checkout,
        repository: pushRepository,
        pushRepository,
        ...call,
        ...trust,
      }),
    };
  };

  const own = { fork: false, owner: "timmo001" };
  const push = ["shell git push"];

  expect(pushRepository).toBe("timmo001/app");
  expect(await judged([], own)).toEqual({
    tracked: false,
    originOwn: true,
    offered: push,
  });
  expect(await judged(["timmo001/app"], { ...own, fork: true })).toEqual({
    tracked: true,
    originOwn: false,
    offered: push,
  });

  for (const other of [
    { ...own, fork: true },
    { ...own, owner: "someone" },
  ])
    expect(await judged(["timmo001/other"], other)).toEqual({
      tracked: false,
      originOwn: false,
      offered: undefined,
    });

  // A run is stopped for a while only in the user's own repository
  const cancel = {
    action: "gh.write run_cancel timmo001/other",
    input: { repo: "timmo001/other", runId: 1 },
  };

  expect(await judged([], own, cancel)).toMatchObject({
    repoOwn: true,
    offered: ["tool gh.write run_cancel"],
  });
  expect(
    await judged(["timmo001/other"], { ...own, owner: "someone" }, cancel),
  ).toMatchObject({ offered: undefined });
});

test("limit 6: when Upkeep can't be asked, the prompt asks", async () => {
  const { base, relay, session } = hearing(
    () => () => Effect.die("Held is unreachable"),
  );

  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");
  await base.runPromise(pass);

  expect(fake.count(replyRoute)).toBe(0);
  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  await base.dispose();
});

test("a permission whose ending couldn't be told stays open and is told on a later pass", async () => {
  const { base, relay, session } = open(1);
  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");

  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  expect((await base.runPromise(held)).map((item) => item.urgent)).toEqual([
    true,
  ]);

  fake.dismiss(session.id);

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust(endingWait));
  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  await base.runPromise(pass);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "withdrawn",
  ]);

  await base.dispose();
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (condition: () => boolean) => {
  for (let waited = 0; waited < 2_000 && !condition(); waited += 10)
    await delay(10);
};

const listRoute = "GET api/session";

test("an event on OpenCode's stream brings a pass of its own, events that come together share one, and a permission is held when raised and withdrawn when answered in the session, with the timer never moving", async () => {
  const { base, relay, session } = open(0);
  const { watch } = await base.runPromise(relay);

  base.runFork(watch);

  await until(() => fake.subscribers() >= 1);
  await delay(50);

  // Opening the stream is a reason to look too
  await base.runPromise(TestClock.adjust(gather));
  await until(() => fake.count(listRoute) >= 1);

  const before = fake.count(listRoute);

  fake.ask(session.id, "Run ls");
  fake.emit(session.id, "session.idle");
  fake.emit(session.id, "session.idle");

  await delay(50);
  await base.runPromise(TestClock.adjust(gather));
  await until(() => fake.count(listRoute) > before);
  await delay(50);

  expect(fake.count(listRoute)).toBe(before + 1);
  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "open",
  ]);

  fake.dismiss(session.id);

  await delay(50);
  await base.runPromise(TestClock.adjust(gather));
  await until(() => fake.count(listRoute) > before + 1);
  await delay(50);

  // A moment for OpenCode to say how it ended, then another look
  await base.runPromise(TestClock.adjust(endingWait));
  fake.emit(session.id, "session.idle");
  await delay(50);
  await base.runPromise(TestClock.adjust(gather));
  await until(() => fake.count(listRoute) > before + 2);
  await delay(50);

  expect((await base.runPromise(held)).map((item) => item.state)).toEqual([
    "withdrawn",
  ]);

  await base.dispose();
});

test("a turn that fails on OpenCode's stream is reported to the server with its error, once, and any other event or a bad payload isn't", async () => {
  const { base, relay, session, recording } = open(0);
  const { watch } = await base.runPromise(relay);

  base.runFork(watch);

  await until(() => fake.subscribers() >= 1);
  await delay(50);

  fake.emit(session.id, "session.idle");
  fake.emit(session.id, "session.execution.failed", { error: "nonsense" });
  fake.emit(session.id, "session.execution.failed", {
    error: {
      type: "provider.quota",
      message: "You've hit your weekly limit",
      retryAfterMs: 5000,
    },
  });

  await until(() => recording.failed.length >= 1);
  await delay(50);

  expect(recording.failed).toEqual([
    {
      session: SessionId.make(session.id),
      type: "provider.quota",
      message: "You've hit your weekly limit",
      retryAfterMs: 5000,
    },
  ]);

  await base.dispose();
});

test("passes never overlap: a second asked for while one is inside Held waits for it and finds the permission held", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  let inside = 0;
  let most = 0;
  let holds = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));

  const { pass } = await base.runPromise(
    Effect.gen(function* () {
      const real = yield* HeldService;

      const slow = HeldService.of({
        ...real,
        hold: (input) =>
          Effect.gen(function* () {
            holds += 1;
            inside += 1;
            most = Math.max(most, inside);
            yield* Effect.promise(() => gate);
            inside -= 1;

            return yield* real.hold(input);
          }),
      });

      return yield* make.pipe(Effect.provideService(HeldService, slow));
    }),
  );

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);
  fake.ask(session.id, "Run ls");

  const both = base.runPromise(
    Effect.all([pass, pass], { concurrency: "unbounded" }),
  );

  await delay(100);

  expect(most).toBe(1);

  release();
  await both;

  expect(holds).toBe(1);
  expect(await base.runPromise(held)).toHaveLength(1);

  await base.dispose();
});

test("a session the server learns of after the first pass is observed on a later one, marked or not", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const started = updatedAt(
    answered(
      fake.seed({
        title: "Started",
        directory: "/d",
        metadata: { upkeep: { key: "k", title: "Started" } },
      }),
    ),
    start,
  );

  const linked = updatedAt(
    answered(fake.seed({ title: "Linked", directory: "/d", metadata: {} })),
    start,
  );

  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  recording.known.add(started.id);
  recording.known.add(linked.id);

  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(
    Object.fromEntries(
      recording.observed.map((each) => [each.session, each.title]),
    ),
  ).toEqual({ [started.id]: "Started", [linked.id]: "Linked" });

  await base.dispose();
});

test("a session the server still doesn't know after two minutes is looked at again every five", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const lost = updatedAt(
    answered(fake.seed({ title: "Lost", directory: "/d", metadata: {} })),
    start,
  );

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("3 minutes"));
  await base.runPromise(pass);

  recording.known.add(lost.id);

  await base.runPromise(TestClock.adjust("1 minute"));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  await base.runPromise(TestClock.adjust("4 minutes"));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(1);
  expect(`${recording.observed[0]?.session}`).toBe(lost.id);

  await base.dispose();
});

test("many old sessions the server doesn't know cost OpenCode nothing and the server one look each, restart or not", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const first = await base.runPromise(make);

  for (let n = 0; n < 30; n++)
    updatedAt(
      fake.seed({
        title: `Old ${n}`,
        directory: "/d",
        metadata: n % 2 === 0 ? { upkeep: { key: `k${n}` } } : {},
      }),
      start - Duration.toMillis(Duration.hours(3)),
    );

  await base.runPromise(first.pass);

  expect(recording.asked).toHaveLength(30);

  for (let n = 0; n < 4; n++) {
    await base.runPromise(TestClock.adjust("15 seconds"));
    await base.runPromise(first.pass);
  }

  await base.runPromise(TestClock.adjust("20 minutes"));
  await base.runPromise(first.pass);

  expect(recording.asked).toHaveLength(30);

  // A restarted worker looks once more, then leaves them alone again
  const second = await base.runPromise(make);

  for (let n = 0; n < 3; n++) {
    await base.runPromise(second.pass);
    await base.runPromise(TestClock.adjust("15 seconds"));
  }

  expect(recording.asked).toHaveLength(60);
  expect(fake.count(permissionRoute)).toBe(0);
  expect(fake.count(formRoute)).toBe(0);
  expect(recording.observed).toHaveLength(0);

  await base.dispose();
});

test("a fresh session is learnt among many old ones, and OpenCode is only asked about it", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  for (let n = 0; n < 30; n++)
    updatedAt(
      fake.seed({ title: `Old ${n}`, directory: "/d", metadata: {} }),
      start - Duration.toMillis(Duration.days(2)),
    );

  const fresh = updatedAt(
    answered(fake.seed({ title: "Fresh", directory: "/d", metadata: {} })),
    start,
  );

  await base.runPromise(pass);

  recording.known.add(fresh.id);

  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(recording.observed.map((each) => `${each.session}`)).toEqual([
    fresh.id,
  ]);
  expect(fake.count(permissionRoute)).toBe(1);
  expect(fake.count(formRoute)).toBe(1);

  await base.dispose();
});

test("an old session the server learned of is picked up once it is updated or runs again, not before", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);
  const old = Duration.toMillis(Duration.hours(3));

  const idle = updatedAt(
    answered(fake.seed({ title: "Idle", directory: "/d", metadata: {} })),
    start - old,
  );

  const busy = updatedAt(
    fake.seed({ title: "Busy", directory: "/d", metadata: {} }),
    start - old,
  );

  await base.runPromise(pass);

  recording.known.add(idle.id);
  recording.known.add(busy.id);

  await base.runPromise(TestClock.adjust("10 minutes"));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  updatedAt(idle, start + Duration.toMillis(Duration.minutes(10)));
  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(
    recording.observed.map((each) => [`${each.session}`, each.state]),
  ).toEqual([[idle.id, "idle"]]);

  busy.busy = true;
  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(
    recording.observed.map((each) => [`${each.session}`, each.state]),
  ).toEqual([
    [idle.id, "idle"],
    [busy.id, "running"],
  ]);

  await base.dispose();
});

test("a session's own time sets how long it's looked at every pass, not when the worker first saw it", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);
  const late = Duration.toMillis(lookAgainEvery) + 1;

  const session = updatedAt(
    answered(fake.seed({ title: "Late", directory: "/d", metadata: {} })),
    start - Duration.toMillis(learnWithin) + 20_000,
  );

  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(recording.asked).toHaveLength(2);

  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);
  await base.runPromise(TestClock.adjust("15 seconds"));
  await base.runPromise(pass);

  expect(recording.asked).toHaveLength(3);

  recording.known.add(session.id);

  await base.runPromise(TestClock.adjust(late));
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(1);

  await base.dispose();
});

test("a child keeps its own title and is observed with it, whatever marking it inherited", async () => {
  const { base, relay, session, recording } = open(0);
  const { pass } = await base.runPromise(relay);

  const child = fake.seed({
    title: "Look at the gate",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
    parentID: session.id,
  });

  recording.known.add(child.id);
  answered(child);

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(child.title).toBe("Look at the gate");
  expect(
    recording.observed
      .filter((each) => each.session === child.id)
      .map((each) => each.title),
  ).toEqual(["Look at the gate"]);

  await base.dispose();
});

test("a restarted worker knows which prompt an open item is for, from the item or from the last line an older one wrote", async () => {
  const { base, relay, session, recording } = open(0);

  const other = fake.seed({
    title: "u",
    directory: "/d",
    metadata: { upkeep: { key: "u", title: "u" } },
  });

  recording.known.add(other.id);

  const asked = fake.ask(session.id, "Run ls") ?? "";
  const older = fake.ask(other.id, "Run ls") ?? "";

  // Held without keys, so only reading the item ties it to its prompt
  await base.runPromise(
    Effect.gen(function* () {
      const service = yield* HeldService;

      const item = {
        kind: "permission",
        coordinator: CoordinatorId.make("general"),
        title: "t asks: Run ls",
        choices: [],
      } as const;

      yield* service.hold({
        ...item,
        summary: "ls",
        about: { session: SessionId.make(session.id) },
        permission: {
          id: asked,
          sentence: "Run `ls`",
          tool: "shell",
          code: "ls",
          language: "bash",
          sessionTitle: "t",
          machine: "station",
        },
      });

      yield* service.hold({
        ...item,
        summary: `bash ls\nPermission ${older}`,
        about: { session: SessionId.make(other.id) },
      });
    }),
  );

  const { pass } = await base.runPromise(relay);

  await base.runPromise(pass);

  expect((await base.runPromise(held)).length).toBe(2);

  await base.dispose();
});

test("a worker newer than its server still cards each request and relays its answer, after a restart too", async () => {
  const { base, session, recording } = hearing();

  // A server from before the records knows none of their operations
  const unknown = (tag: string) => Effect.die(`Unknown request tag: ${tag}`);

  const relay = Effect.gen(function* () {
    const real = yield* HeldService;

    return yield* make.pipe(
      Effect.provideService(
        HeldService,
        HeldService.of({
          ...real,
          asked: () => unknown("held.asked"),
          records: () => unknown("held.records"),
          settled: () => unknown("held.settled"),
        }),
      ),
    );
  });

  recording.known.add(session.id);

  const before = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");
  await base.runPromise(before.pass);

  const [item] = await base.runPromise(held);

  if (item === undefined) throw new Error("The permission wasn't held");

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      service.answer({
        held: item.id,
        choice: "allow-once",
        from: "dashboard",
      }),
    ),
  );

  // Restarted, so it knows the prompt only from the card
  const after = await base.runPromise(relay);

  await base.runPromise(after.pass);

  expect(fake.replies).toHaveLength(1);

  await base.dispose();
});

test("a denial always reaches the agent with words, as OpenCode ends the turn on one without", async () => {
  const { base, relay, session } = open(0);
  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");
  fake.ask(session.id, "Run pwd");

  await base.runPromise(pass);

  const items = await base.runPromise(held);

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      Effect.forEach(items, (item, index) =>
        service.answer({
          held: item.id,
          choice: "deny",
          from: "dashboard",
          ...(index === 0 && { text: "Use the read tool" }),
        }),
      ),
    ),
  );

  await base.runPromise(pass);

  const said = fake.replies.map((reply) => reply.message);

  expect(said).toHaveLength(2);
  expect(said).toEqual(
    expect.arrayContaining([
      "The user denied this.\nLeave that step out and carry on with the rest of your task.",
      "The user denied this: Use the read tool\nLeave that step out and carry on with the rest of your task.",
    ]),
  );

  await base.dispose();
});

test("an answer given while the worker was down is applied before the other sessions are looked at", async () => {
  const { base, relay, session, recording } = open(0);
  const before = await base.runPromise(relay);
  const other = fake.seed({ title: "u", directory: "/d", metadata: {} });

  recording.known.add(other.id);
  fake.ask(session.id, "Run ls");
  await base.runPromise(before.pass);

  const [item] = await base.runPromise(held);

  if (item === undefined) throw new Error("The permission wasn't held");

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      service.answer({
        held: item.id,
        choice: "allow-once",
        from: "dashboard",
      }),
    ),
  );

  const repliedBy: Array<number> = [];

  const after = await base.runPromise(
    Effect.gen(function* () {
      const real = yield* SessionsService;

      return yield* relay.pipe(
        Effect.provideService(
          SessionsService,
          SessionsService.of({
            ...real,
            ownerOf: (input) => {
              if (`${input.session}` === other.id)
                repliedBy.push(fake.replies.length);

              return real.ownerOf(input);
            },
          }),
        ),
      );
    }),
  );

  await base.runPromise(after.pass);

  expect(repliedBy).toEqual([1]);

  await base.dispose();
});

test("an answer two passes see at once is replied to OpenCode once", async () => {
  const { base, relay, session } = open(0);
  const { pass } = await base.runPromise(relay);

  fake.ask(session.id, "Run ls");

  await base.runPromise(pass);

  const [item] = await base.runPromise(held);

  if (item === undefined) throw new Error("The permission wasn't held");

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      service.answer({
        held: item.id,
        choice: "allow-once",
        from: "dashboard",
      }),
    ),
  );

  await base.runPromise(
    Effect.all([pass, pass, pass], { concurrency: "unbounded" }),
  );

  expect(fake.count(replyRoute)).toBe(1);
  expect(fake.replies).toHaveLength(1);

  await base.dispose();
});

const promptRoute = "POST api/session/:id/prompt";

/** A session Upkeep knows, running a turn, seen once by the relay. */
const running = async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);
  session.busy = true;

  await base.runPromise(pass);

  return { base, pass, session, recording };
};

const nudges = () =>
  fake.prompts.filter((prompt) => prompt.text === nudgeText).length;

test("a turn cut off by OpenCode going down and coming back is nudged once, and the server isn't told it went idle", async () => {
  const { base, pass, session, recording } = await running();

  fake.down();
  await base.runPromise(pass);
  fake.back();
  session.busy = false;

  await base.runPromise(pass);
  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(nudges()).toBe(1);
  expect(recording.observed.map((each) => each.state)).toEqual(["running"]);
  expect(recording.woken).toHaveLength(0);

  await base.dispose();
});

test("a service that restarted between two passes, under a new registration, nudges a turn it cut off", async () => {
  const { base, pass, session } = await running();

  writeFileSync(
    `${root}/state/opencode/service.json`,
    JSON.stringify({
      url: "http://127.0.0.1:4096",
      password: "secret",
      id: "two",
      pid: 2,
    }),
  );
  session.busy = false;

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(nudges()).toBe(1);

  await base.dispose();
});

test("a session waiting on a background command a restart stopped is told once", async () => {
  const { base, pass, session } = await running();

  fake.tool(session.id, "shell", "completed", {
    status: "running",
    shellID: "sh_lost",
  });

  // Both as just now, by the test's own clock
  const now = await base.runPromise(Clock.currentTimeMillis);

  Object.assign(session.messages.at(-1) ?? {}, { created: now });
  Object.assign(session, { created: now });
  session.busy = false;
  await base.runPromise(pass);

  writeFileSync(
    `${root}/state/opencode/service.json`,
    JSON.stringify({
      url: "http://127.0.0.1:4096",
      password: "secret",
      id: "three",
      pid: 3,
    }),
  );

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(
    fake.handoffs.filter((each) => each.session === session.id),
  ).toMatchObject([
    { resume: true, text: stoppedText({ id: "sh_lost", command: "" }) },
  ]);

  await base.dispose();
});

test("a turn that ends with no restart isn't nudged", async () => {
  const { base, pass, session, recording } = await running();

  session.busy = false;

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(nudges()).toBe(0);
  expect(recording.observed.map((each) => each.state)).toEqual([
    "running",
    "idle",
  ]);

  await base.dispose();
});

/** The relay over an OpenCode whose first `active` read, the pass's own, shows nothing running, as one taken before the turn started. */
const readEarly = Effect.gen(function* () {
  const real = yield* OpenCode;
  let reads = 0;

  return yield* make.pipe(
    Effect.provideService(
      OpenCode,
      OpenCode.of({
        ...real,
        active: () => (reads++ === 0 ? Effect.succeed([]) : real.active()),
      }),
    ),
  );
});

test("a session that started after the pass read which are active is called running, not idle", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(readEarly);

  // An earlier turn's answer is still the newest thing in its transcript
  const session = answered(
    fake.seed({ title: "t", directory: "/d", metadata: {} }),
  );

  recording.known.add(session.id);
  session.busy = true;

  await base.runPromise(pass);

  expect(recording.observed.map((each) => each.state)).toEqual(["running"]);

  await base.dispose();
});

test("a session never seen running is only idle once its transcript shows a finished turn", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);
  const session = fake.seed({ title: "t", directory: "/d", metadata: {} });

  recording.known.add(session.id);

  // Made, then prompted, then in a tool, with `active` showing none of it
  await base.runPromise(pass);
  fake.write(session.id, "user", "Do it");
  session.busy = false;
  await base.runPromise(pass);
  fake.tool(session.id, "shell", "running");
  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(0);

  answered(session);
  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(recording.observed.map((each) => each.state)).toEqual(["idle"]);

  await base.dispose();
});

test("a session seen running isn't idle while a tool in its transcript still runs", async () => {
  const { base, pass, session, recording } = await running();

  fake.tool(session.id, "shell", "running");
  session.busy = false;

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(recording.observed.map((each) => each.state)).toEqual(["running"]);

  session.messages.pop();
  answered(session);
  await base.runPromise(pass);

  expect(recording.observed.map((each) => each.state)).toEqual([
    "running",
    "idle",
  ]);

  await base.dispose();
});

test("a nudge that fails is reported to the server once, with what happened", async () => {
  const { base, pass, session, recording } = await running();

  fake.down();
  await base.runPromise(pass);
  fake.back();
  session.busy = false;
  fake.failNext(promptRoute);

  await base.runPromise(pass);
  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(fake.count(promptRoute)).toBe(1);
  expect(recording.unnudged).toHaveLength(1);
  expect(recording.unnudged[0]?.session).toBe(SessionId.make(session.id));
  expect(recording.unnudged[0]?.error).toContain("OpenCodeRejected");

  await base.dispose();
});

/** A running session whose script has made one call and is making no more. */
const scripted = async (status: "completed" | "running") => {
  const found = await running();

  fake.tool(found.session.id, "execute", "running", {
    toolCalls: [{ tool: "gh.api", status, input: {} }],
  });

  return found;
};

const later = (
  found: Awaited<ReturnType<typeof running>>,
  time: Duration.Input,
) =>
  found.base.runPromise(
    TestClock.adjust(time).pipe(Effect.andThen(found.pass)),
  );

test("a script that makes no new call for two minutes is reported, and once more if it stays", async () => {
  const found = await scripted("completed");

  await found.base.runPromise(found.pass);
  await later(found, "105 seconds");

  expect(found.recording.stuck).toEqual([]);

  await later(found, "15 seconds");
  await later(found, "15 seconds");
  await later(found, "15 seconds");

  expect(found.recording.stuck.map((each) => each.seen)).toEqual([
    "no new call for 2 minutes (the last was gh.api)",
    "no new call for 2 minutes (the last was gh.api)",
  ]);

  await found.base.dispose();
});

test("a report that doesn't get through isn't one of the two, and the script is found however much waits behind it", async () => {
  const found = await scripted("completed");

  await found.base.runPromise(found.pass);

  for (let waiting = 0; waiting < 7; waiting++)
    fake.write(found.session.id, "synthetic", `waiting ${waiting}`);

  found.recording.unheard = 1;
  await later(found, "2 minutes");

  expect(found.recording.stuck).toEqual([]);

  await later(found, "15 seconds");
  await later(found, "15 seconds");
  await later(found, "15 seconds");

  expect(found.recording.stuck).toHaveLength(2);

  await found.base.dispose();
});

test("a script with a call running, one asking permission and a session that isn't running are left alone", async () => {
  const calling = await scripted("running");

  await calling.base.runPromise(calling.pass);
  await later(calling, "5 minutes");

  const asking = await scripted("completed");

  await asking.base.runPromise(asking.pass);
  fake.ask(asking.session.id);
  await later(asking, "5 minutes");

  const idle = await scripted("completed");

  await idle.base.runPromise(idle.pass);
  idle.session.busy = false;
  await later(idle, "5 minutes");

  expect(
    [calling, asking, idle].map((each) => each.recording.stuck.length),
  ).toEqual([0, 0, 0]);

  await calling.base.dispose();
  await asking.base.dispose();
  await idle.base.dispose();
});

test("a script that ends, or asks, between being noticed and being stopped is left alone", async () => {
  for (const meanwhile of ["ends", "asks"] as const) {
    const recording = newRecording();
    const base = ManagedRuntime.make(layer(fake, root, recording));
    const session = fake.seed({ title: "t", directory: "/d", metadata: {} });
    // Set before the pass that finds it stuck, which reads permissions once,
    // and again just before reporting
    let reads = Number.NEGATIVE_INFINITY;

    const change = () => {
      if (meanwhile === "asks") return void fake.ask(session.id);

      fake.sessions.get(session.id)?.messages.pop();
    };

    const { pass } = await base.runPromise(
      Effect.gen(function* () {
        const real = yield* OpenCode;

        return yield* make.pipe(
          Effect.provideService(
            OpenCode,
            OpenCode.of({
              ...real,
              permissions: (id) =>
                Effect.suspend(() => {
                  if (id === session.id && ++reads === 2) change();

                  return real.permissions(id);
                }),
            }),
          ),
        );
      }),
    );

    recording.known.add(session.id);
    session.busy = true;
    fake.tool(session.id, "execute", "running", { toolCalls: [] });
    await base.runPromise(pass);
    reads = 0;
    await later({ base, pass, session, recording }, "2 minutes");

    expect([reads, recording.stuck]).toEqual([2, []]);

    await base.dispose();
  }
});

test("the tool it's running and the share of its window used reach the server on the pass that sees them, and clear when it idles", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);
  windowed();
  answered(session);
  measured(session, 40_000);
  session.busy = true;

  fake.tool(session.id, "shell", "running");

  await base.runPromise(pass);

  // A move under a step tells the server nothing; a tool change does
  measured(session, 42_000);
  await base.runPromise(pass);

  session.messages.pop();
  answered(session);
  measured(session, 50_000);
  session.busy = true;
  fake.tool(session.id, "edit", "running");
  await base.runPromise(pass);

  // It's idle: the tool clears, the percentage stays
  session.messages.pop();
  answered(session);

  await base.runPromise(pass);

  expect(
    recording.observed.map((each) => [
      each.state,
      each.activity,
      each.contextPct,
    ]),
  ).toEqual([
    ["running", "shell", 40],
    ["running", "edit", 50],
    ["idle", undefined, 50],
  ]);

  await base.dispose();
});

test("a turn that ends between passes leaves the real share of the window, and an idle session is read again only when its time moves", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  const messageReads = () =>
    [...fake.calls].reduce(
      (sum, [route, n]) => (route.endsWith("/message") ? sum + n : sum),
      0,
    );

  recording.known.add(session.id);
  windowed();
  session.busy = true;

  await base.runPromise(pass);

  // The turn measured its tokens and ended before the next pass
  answered(session);
  measured(session, 52_000);

  await base.runPromise(pass);

  expect(
    recording.observed.map((each) => [each.state, each.contextPct]),
  ).toEqual([
    ["running", undefined],
    ["idle", 52],
  ]);

  // Idle and untouched: no more reads
  const reads = messageReads();

  for (let n = 0; n < 3; n++) await base.runPromise(pass);

  expect(messageReads()).toBe(reads);

  // Its time moves (a turn that ran and ended between two passes): read once
  answered(session);
  measured(session, 70_000);

  await base.runPromise(pass);
  await base.runPromise(pass);

  expect(messageReads()).toBe(reads + 1);
  expect(recording.observed.at(-1)?.contextPct).toBe(70);
  // Asking OpenCode for the share holds up everything else it serves
  expect([...fake.calls.keys()].join()).not.toContain("usage");

  await base.dispose();
});

test("no window for the model leaves the share out, and only a completed compaction empties it to 0", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
  });

  recording.known.add(session.id);
  windowed();
  answered(session);
  measured(session, 40_000);
  // Switched since that step: the share is of the model it's on now
  session.model = { providerID: "p", id: "unknown" };
  session.busy = true;

  await base.runPromise(pass);

  expect(recording.observed).toHaveLength(1);
  expect(recording.observed[0]?.contextPct).toBeUndefined();
  expect(recording.observed[0]?.activity).toBeUndefined();

  const compacted = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "c", title: "t" } },
  });

  recording.known.add(compacted.id);
  answered(compacted);
  // Under `contextStep` from 0, so the emptied window has to get past it
  measured(compacted, 4_000);
  // Stopped before it counted any tokens, so the step before it stands
  answered(compacted);

  const compaction = (status: "running" | "failed") => {
    fake.write(compacted.id, "compaction", "What it was doing.");

    const message = compacted.messages.at(-1);

    if (message !== undefined) message.status = status;

    return message;
  };

  compaction("failed");
  const running = compaction("running");

  compacted.busy = true;

  await base.runPromise(pass);

  if (running !== undefined) running.status = "completed";

  await base.runPromise(pass);

  expect(
    recording.observed.map((each) => [each.state, each.contextPct]),
  ).toEqual([
    ["running", undefined],
    ["running", 4],
    ["running", 0],
  ]);

  await base.dispose();
});

test("a list of models that can't be read is asked for once, not by every session on every pass", async () => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  for (const key of ["a", "b"]) {
    const session = fake.seed({
      title: "t",
      directory: "/d",
      metadata: { upkeep: { key, title: "t" } },
    });

    recording.known.add(session.id);
    answered(session);
    measured(session, 40_000);
    session.busy = true;
  }

  fake.failNext("GET api/model", 10);

  for (let n = 0; n < 3; n++) await base.runPromise(pass);

  expect(fake.calls.get("GET api/model")).toBe(1);

  await base.dispose();
});

/** A session the server has running on this machine that OpenCode here doesn't have; one Upkeep started has the list it came from. */
const unlisted = (
  id: string,
  profile: string,
  startedAt: number,
  models?: ReadonlyArray<string>,
) =>
  Schema.decodeUnknownSync(Session)({
    id,
    title: "t",
    role: "builder",
    owner: { coordinator: "general" },
    why: "Linked from OpenCode",
    profile,
    ...(models !== undefined && { models }),
    machine,
    runner: "headless",
    directory: "/d",
    state: "running",
    startedAt: new Date(startedAt).toISOString(),
  });

const gone = start - Duration.toMillis(learnWithin) - 1000;

const serverHas = (...sessions: ReadonlyArray<Session>) => {
  const recording = newRecording();

  for (const session of sessions) {
    recording.listed.push(session);
    recording.known.add(session.id);
  }

  return recording;
};

const ends = (recording: Recording) =>
  recording.observed.map((each) => [`${each.session}`, each.state]);

test("a linked session OpenCode answers 404 for is ended, a new one at the next check", async () => {
  const recording = serverHas(
    unlisted("ses_gone", "unknown/unknown", gone),
    unlisted("ses_new", "github-copilot/claude-opus-5.5#high", start),
  );

  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  await base.runPromise(pass);

  expect(ends(recording)).toEqual([["ses_gone", "ended"]]);

  recording.listed.shift();
  await base.runPromise(TestClock.adjust(lookAgainEvery));
  await base.runPromise(pass);

  expect(ends(recording)).toEqual([
    ["ses_gone", "ended"],
    ["ses_new", "ended"],
  ]);

  await base.dispose();
});

test("a linked session isn't ended while OpenCode refuses connections", async () => {
  const recording = serverHas(unlisted("ses_gone", "unknown/unknown", gone));
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  fake.down();
  await base.runPromise(pass);

  expect(ends(recording)).toEqual([]);

  fake.back();
  await base.runPromise(pass);

  expect(ends(recording)).toEqual([["ses_gone", "ended"]]);

  await base.dispose();
});

test("one of Upkeep's own sessions OpenCode doesn't list is never asked about by the linked check", async () => {
  const recording = serverHas(unlisted("ses_worker", "p/m", gone, ["p/m"]));
  const base = ManagedRuntime.make(layer(fake, root, recording));
  const { pass } = await base.runPromise(make);

  await base.runPromise(pass);

  expect(recording.asked).toEqual([]);
  expect(ends(recording)).toEqual([]);

  await base.dispose();
});

test("a pass still observes a session OpenCode lists when sessions.list fails", async () => {
  const session = answered(
    fake.seed({ title: "t", directory: "/d", metadata: {} }),
  );

  const recording = newRecording();

  recording.known.add(session.id);

  const base = ManagedRuntime.make(layer(fake, root, recording));

  const { pass } = await base.runPromise(
    Effect.gen(function* () {
      const real = yield* SessionsService;

      return yield* make.pipe(
        Effect.provideService(
          SessionsService,
          SessionsService.of({
            ...real,
            list: () => Effect.die("The server is unreachable"),
          }),
        ),
      );
    }),
  );

  await base.runPromise(pass);

  expect(recording.observed.map((each) => `${each.session}`)).toEqual([
    session.id,
  ]);

  await base.dispose();
});

const sha = "a".repeat(40);
const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";

const opening = {
  v: 1,
  tool: "pr_create",
  repo: "o/r",
  headRepo: "o/r",
  branch: "change",
  headSha: sha,
  base: "main",
  title: "Add a change",
  body: `![shot](./shot.png)\n${"long ".repeat(1000)}secret-end`,
  draft: true,
  labels: ["bug", "docs"],
  assignees: [],
  attachments: [{ path: "./shot.png", alt: "shot", sha256: "f", size: 3 }],
  uploadRepository: "o/uploads",
};

/** GitHub's API as a card for an agent's own call reads it. */
const github = (
  answer: (path: string, accept: string) => Response | undefined,
) =>
  Layer.effect(
    GitHubAccess,
    Effect.map(GitHub, (client) =>
      GitHubAccess.of({
        client: () => Effect.succeed(client),
        asUser: () => Effect.succeed(client),
        token: () => Effect.succeed(Option.none()),
      }),
    ),
  ).pipe(
    Layer.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request, url) => {
              const response = answer(
                url.pathname,
                request.headers.accept ?? "",
              );

              // No answer at all: a GitHub that hangs
              return response === undefined
                ? Effect.never
                : Effect.succeed(HttpClientResponse.fromWeb(request, response));
            }),
          ),
        ),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

const compared = (diff: Response) => (path: string, accept: string) => {
  if (path === "/repos/o/r/pulls/7")
    return Response.json({
      number: 7,
      html_url: "https://github.com/o/r/pull/7",
      state: "open",
      title: "Old",
      body: "",
      created_at: "2026-01-01T00:00:00Z",
      head: { ref: "topic", sha, repo: { full_name: "me/r" } },
      base: { ref: "main" },
    });

  if (path !== `/repos/o/r/compare/main...${sha}`)
    return new Response("{}", { status: 404 });

  return accept.includes("diff")
    ? diff.clone()
    : Response.json({
        merge_base_commit: { sha: "b".repeat(40) },
        commits: [{ sha, commit: { message: "Add a change\n\nWhy" } }],
        files: [{ filename: "x", additions: 1, deletions: 1, patch: "@@" }],
      });
};

/** A relay that reads the given GitHub, with a way to run it until so many cards are held. */
const reading = (answer: Parameters<typeof github>[0]) => {
  const { base, session, recording } = hearing();

  const relay = base.runPromise(make.pipe(Effect.provide(github(answer))));

  const raise = (call: Schema.Json, tool = "pr_create") =>
    fake.raise(session.id, {
      action: `gh.write ${tool} o/r`,
      resources: [`gh_${tool} o/r`],
      metadata: { command: "the short preview", call },
    });

  const carded = async (count: number) => {
    const { cards } = await relay;

    return base.runPromise(
      Effect.raceFirst(
        cards.pipe(Effect.andThen(Effect.never)),
        Effect.gen(function* () {
          for (;;) {
            const items = yield* held;

            if (items.length >= count) return items;

            yield* Effect.promise(() => Bun.sleep(5));
          }
        }),
      ),
    );
  };

  const detail = (id: HeldId) =>
    base.runPromise(
      Effect.flatMap(HeldService, (service) => service.detail({ held: id })),
    );

  return { base, relay, session, recording, raise, carded, detail };
};

test("a direct pr_create is held with the whole pull request and GitHub's diff, none of its text in the prompt's words, and a card sent back gives the agent the user's words", async () => {
  const { base, relay, raise, carded, detail } = reading(
    compared(new Response(patch)),
  );

  const { pass } = await relay;

  raise(opening);
  await base.runPromise(pass);

  const [item] = await carded(1);

  if (item === undefined) throw new Error("The permission wasn't held");

  expect(item.permission).toMatchObject({ pull: true, required: true });
  expect(item.choices.map((choice) => choice.id)).toEqual([
    "allow-once",
    "deny",
  ]);
  expect(JSON.stringify(item)).not.toContain("secret-end");

  const kept = await detail(item.id);

  expect(kept).toMatchObject({
    patch,
    commits: [{ sha, subject: "Add a change" }],
    pull: {
      body: opening.body,
      commit: sha,
      mergeBase: "b".repeat(40),
      files: [{ path: "x", added: 1, removed: 1 }],
      call: { labels: ["bug", "docs"], uploadRepository: "o/uploads" },
    },
  });
  expect(kept?.pull?.call?.assignees).toBeUndefined();
  expect(kept?.pull && approveLine(kept.pull)).toBe(
    "Opens a pull request on o/r from change at aaaaaaaa, as a draft, with 2 labels and 1 attachment",
  );

  await base.runPromise(
    Effect.flatMap(HeldService, (service) =>
      service.answer({
        held: item.id,
        choice: "deny",
        from: "dashboard",
        text: "Say why",
        notes: [{ line: 2, text: "Too long" }],
      }),
    ),
  );
  await base.runPromise(pass);

  expect(fake.replies).toMatchObject([
    { decision: "reject", message: "Say why\n\n- The text, line 2: Too long" },
  ]);

  await base.dispose();
});

test("a direct pr_edit is held with before and after, claiming only what changes", async () => {
  const { base, relay, raise, carded, detail } = reading(
    compared(new Response(patch)),
  );

  const { pass } = await relay;

  raise(
    {
      v: 1,
      tool: "pr_edit",
      repo: "o/r",
      number: 7,
      before: { title: "Old", body: "", base: "main" },
      title: "New",
      base: "main",
      addLabels: [],
      removeReviewers: ["someone"],
    },
    "pr_edit",
  );
  await base.runPromise(pass);

  const [item] = await carded(1);

  if (item === undefined) throw new Error("The permission wasn't held");

  const kept = await detail(item.id);

  expect(kept?.pull).toMatchObject({
    number: 7,
    headRepo: "me/r",
    branch: "topic",
    title: "New",
    body: "",
    base: "main",
    before: { title: "Old", body: "", base: "main" },
  });
  expect(kept?.pull && approveLine(kept.pull)).toBe(
    "Edits o/r#7: changes the title and removes 1 reviewer",
  );

  await base.dispose();
});

for (const [name, diff, why] of [
  ["is over 2 MiB", new Response("x".repeat(maxPatchBytes + 1)), "over 2 MiB"],
  [
    "GitHub refuses",
    Response.json({ message: "too large" }, { status: 406 }),
    "too large",
  ],
] as const)
  test(`a diff that ${name} leaves the card held with the whole text and says why`, async () => {
    const { base, relay, raise, carded, detail } = reading(compared(diff));
    const { pass } = await relay;

    raise(opening);
    await base.runPromise(pass);

    const [item] = await carded(1);

    if (item === undefined) throw new Error("The permission wasn't held");

    const kept = await detail(item.id);

    expect(kept?.patch).toBe("");
    expect(kept?.commits).toHaveLength(1);
    expect(kept?.pull?.body).toBe(opening.body);
    expect(kept?.pull?.noDiff).toContain(why);

    await base.dispose();
  });

test("a GitHub that hangs holds up no other permission, and its card is held after 20 seconds without a diff", async () => {
  const { base, relay, session, raise, carded, detail } = reading(
    () => undefined,
  );

  const { pass, cards } = await relay;

  await base.runPromise(Effect.forkDetach(cards));
  raise(opening);
  await base.runPromise(pass);
  fake.ask(session.id, "Run ls");
  await base.runPromise(pass);

  expect(
    (await base.runPromise(held)).map((item) => item.permission?.pull),
  ).toEqual([undefined]);

  // The card's own timeout is set once its request is on the way
  await base.runPromise(
    Effect.andThen(
      Effect.promise(() => Bun.sleep(20)),
      TestClock.adjust("20 seconds"),
    ),
  );

  const items = await carded(2);
  const pull = items.find((item) => item.permission?.pull === true);

  if (pull === undefined) throw new Error("The pull request wasn't held");

  expect((await detail(pull.id))?.pull?.noDiff).toContain(
    "GitHub took longer than 20 seconds",
  );

  await base.dispose();
});

test("a call that doesn't decode gets the plain permission card", async () => {
  const { base, relay, raise } = reading(compared(new Response(patch)));
  const { pass } = await relay;

  raise({ ...opening, v: 2 });
  await base.runPromise(pass);

  const [item] = await base.runPromise(held);

  expect(item?.permission?.pull).toBeUndefined();
  expect(item?.permission?.code).toBe("the short preview");

  await base.dispose();
});

test("a server that refuses the pull request gets today's card, still only the user's, and one that can't be reached is tried with it again", async () => {
  const { base, session, recording } = hearing();
  const carried: Array<boolean> = [];

  const failures = [
    new Error("The server can't be reached"),
    new Unauthorized({ message: "Hand a pull request in as `pull`" }),
  ];

  const { pass, cards } = await base.runPromise(
    Effect.gen(function* () {
      const real = yield* HeldService;

      return yield* make.pipe(
        Effect.provideService(
          HeldService,
          HeldService.of({
            ...real,
            hold: (input) =>
              Effect.suspend(() => {
                carried.push(input.detail !== undefined);

                return input.detail === undefined
                  ? real.hold(input)
                  : Effect.die(failures.shift());
              }),
          }),
        ),
        Effect.provide(github(compared(new Response(patch)))),
      );
    }),
  );

  recording.known.add(session.id);
  await base.runPromise(Effect.forkDetach(cards));
  fake.raise(session.id, {
    action: "gh.write pr_create o/r",
    resources: ["gh_pr_create o/r"],
    metadata: { command: "the short preview", call: opening },
  });
  await base.runPromise(pass);

  const until = async (done: () => boolean) => {
    while (!done()) await Bun.sleep(5);
  };

  await until(() => carried.length === 1);
  await Bun.sleep(20);
  await base.runPromise(TestClock.adjust("15 seconds"));
  await until(() => carried.length === 3);

  const [item] = await base.runPromise(held);

  expect(carried).toEqual([true, true, false]);
  expect(item?.permission).toMatchObject({
    required: true,
    code: "the short preview",
  });
  expect(item?.permission?.pull).toBeUndefined();

  await base.dispose();
});
