/**
 * Each way a permission request ends, as the record keeps it and as its card
 * closes: answered in Upkeep or in OpenCode itself, the session ended or
 * stopped, OpenCode reloaded; and a subagent's request, on record with no
 * card. The relay runs against an in-memory OpenCode and Held's real
 * `layerSql`.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Service as HeldService } from "@upkeep/api/held/Service";
import { HeldId } from "@upkeep/api/ids";
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import { Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { endingWait } from "./Permissions.ts";
import { layer, newRecording } from "./testing.ts";
import { make } from "./Watcher.ts";

let fake: FakeOpenCode;
let root: string;

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/upkeep-permissions-`);
  fake = new FakeOpenCode();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const open = async (parentID?: string) => {
  const recording = newRecording();
  const base = ManagedRuntime.make(layer(fake, root, recording));

  const session = fake.seed({
    title: "t",
    directory: "/d",
    metadata: { upkeep: { key: "k", title: "t" } },
    ...(parentID !== undefined && { parentID }),
  });

  recording.known.add(session.id);

  const relay = await base.runPromise(make);
  const held = Effect.map(HeldService, (service) => service);

  const ask = async () => {
    const request = fake.ask(session.id) ?? "";

    await base.runPromise(relay.pass);

    return request;
  };

  /** A pass, the wait for OpenCode to say how it ended, and another. */
  const settle = async () => {
    await base.runPromise(relay.pass);
    await base.runPromise(TestClock.adjust(endingWait));
    await base.runPromise(relay.pass);
  };

  const state = async () => {
    const service = await base.runPromise(held);

    const [cards, records] = await base.runPromise(
      Effect.all([
        service.list({ states: ["open", "answered", "withdrawn"] }),
        service.records({}),
      ]),
    );

    return { cards, records };
  };

  return { base, relay, session, ask, settle, state, held };
};

const lines = (records: ReadonlyArray<object>) =>
  records.map((record) => ({ ...record }));

test("a request that goes away with nothing said is recorded as unknown, not guessed", async () => {
  const { base, session, ask, settle, state } = await open();
  const request = await ask();

  fake.dismiss(session.id);
  await settle();

  const { cards, records } = await state();

  expect(cards).toMatchObject([{ state: "withdrawn" }]);
  expect(lines(records)).toMatchObject([
    { event: "asked", request, session: session.id, resources: ["ls"] },
    { event: "ended", request, endedBy: "unknown" },
  ]);

  await base.dispose();
});

test("OpenCode's reply wins: it answers the open card and the record says it came from OpenCode", async () => {
  const { base, relay, session, ask, settle, state } = await open();
  const request = await ask();

  fake.dismiss(session.id);
  await base.runPromise(
    relay.note({
      type: "permission.replied",
      data: { sessionID: session.id, requestID: request, reply: "once" },
    }),
  );
  await settle();

  const { cards, records } = await state();

  expect(cards).toMatchObject([
    { state: "answered", answer: { choice: "allow-once", from: "opencode" } },
  ]);
  expect(lines(records)[1]).toMatchObject({
    event: "answered",
    answer: "once",
    via: "opencode",
    answeredBy: "unknown",
  });

  await base.dispose();
});

test("an answer given in Upkeep is replied to OpenCode and recorded as the user's", async () => {
  const { base, ask, settle, state, held } = await open();
  await ask();

  const service = await base.runPromise(held);
  const [card] = (await state()).cards;

  await base.runPromise(
    Effect.orDie(
      service.answer({
        held: card?.id ?? HeldId.make(""),
        choice: "allow-once",
        from: "dashboard",
      }),
    ),
  );
  await settle();

  expect(fake.replies.map((reply) => reply.decision)).toEqual(["once"]);
  expect(lines((await state()).records)[1]).toMatchObject({
    event: "answered",
    answer: "once",
    via: "upkeep",
    answeredBy: "user",
  });

  await base.dispose();
});

for (const [name, end, endedBy] of [
  [
    "a session that ends with a request open",
    (id: string) => ({ type: "session.deleted", data: { sessionID: id } }),
    "session-ended",
  ],
  [
    "a turn stopped with a request open",
    (id: string) => ({
      type: "session.execution.interrupted",
      data: { sessionID: id },
    }),
    "stopped",
  ],
  [
    "a reload, which rejects what's open and then shuts the location down",
    () => ({ type: "location.shutdown", location: { directory: "/d" } }),
    "reloaded",
  ],
] as const)
  test(`${name} is recorded as ${endedBy}, and the card is withdrawn`, async () => {
    const { base, relay, session, ask, settle, state } = await open();
    const request = await ask();

    fake.dismiss(session.id);

    if (endedBy === "reloaded")
      await base.runPromise(
        relay.note({
          type: "permission.replied",
          data: { sessionID: session.id, requestID: request, reply: "reject" },
        }),
      );

    await base.runPromise(relay.note(end(session.id)));

    // OpenCode says a deletion first, then rejects what was open
    if (endedBy === "session-ended")
      await base.runPromise(
        relay.note({
          type: "permission.replied",
          data: { sessionID: session.id, requestID: request, reply: "reject" },
        }),
      );

    await settle();

    const { cards, records } = await state();

    expect(cards).toMatchObject([{ state: "withdrawn" }]);
    expect(lines(records)[1]).toMatchObject({ event: "ended", endedBy });
    expect(records[1]?.answer).toBeUndefined();

    await base.dispose();
  });

test("a subagent's request is on record with its parent, and its card names the agent it works for", async () => {
  const parent = fake.seed({
    title: "Fix the gate",
    directory: "/d",
    metadata: {},
  });

  const { base, ask, state } = await open(parent.id);
  const request = await ask();

  const { cards, records } = await state();

  expect(cards).toMatchObject([
    {
      state: "open",
      permission: { id: request, sessionTitle: "Subagent of Fix the gate" },
    },
  ]);
  expect(lines(records)).toMatchObject([
    { event: "asked", request, parent: parent.id },
  ]);

  await base.dispose();
});

test("a shell request's message is parsed into askedBy on both the record and the card", async () => {
  const { base, relay, session, state } = await open();

  const request =
    fake.raise(session.id, {
      action: "shell",
      resources: ["echo hi && $PY cmp.py"],
      message: "Asked by: $PY cmp.py\nReason: `$PY` can't be read",
    }) ?? "";

  await base.runPromise(relay.pass);

  const { cards, records } = await state();

  expect(cards).toMatchObject([
    {
      state: "open",
      permission: {
        id: request,
        askedBy: {
          parts: [{ part: "$PY cmp.py", reason: "`$PY` can't be read" }],
        },
      },
    },
  ]);
  expect(lines(records)).toMatchObject([
    {
      event: "asked",
      request,
      askedBy: {
        parts: [{ part: "$PY cmp.py", reason: "`$PY` can't be read" }],
      },
    },
  ]);

  await base.dispose();
});
