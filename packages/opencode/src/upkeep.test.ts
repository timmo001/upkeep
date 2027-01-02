/**
 * What a tool call hands the binary: a message to a coordinator, an answer
 * recorded for him or a pull-back of a held item carries the session it was
 * called from, over any the agent gave, and no other tool does; and the input
 * goes over standard input, so one over 128 KiB (a whole wiki page) isn't an
 * argument too long for the binary to start with.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test stands in for the binary with a script on disk */
import { Tool } from "@opencode/schema/tool";
import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, callTool, inputOf, loadManifest } from "./upkeep";

const folders: Array<string> = [];
const bin = process.env.UPKEEP_BIN;

afterEach(() => {
  if (bin === undefined) delete process.env.UPKEEP_BIN;
  else process.env.UPKEEP_BIN = bin;

  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

test("a 300 KB input reaches the binary on standard input, where as an argument it would fail with E2BIG", async () => {
  const folder = mkdtempSync(join(tmpdir(), "upkeep-call-"));
  const file = join(folder, "upkeep");

  folders.push(folder);
  writeFileSync(file, "#!/bin/sh\nwc -c\n");
  chmodSync(file, 0o755);
  process.env.UPKEEP_BIN = file;

  const input = { path: "sources/big", text: "x".repeat(300_000) };

  expect(await Effect.runPromise(call("wiki", "propose", input))).toBe(
    JSON.stringify(input).length,
  );
});

test("a binary that never prints its manifest is given up on after 30 seconds, so the folder opens", async () => {
  const folder = mkdtempSync(join(tmpdir(), "upkeep-call-"));
  const file = join(folder, "upkeep");

  folders.push(folder);
  writeFileSync(file, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(file, 0o755);
  process.env.UPKEEP_BIN = file;

  const failed = await Effect.runPromise(
    Effect.gen(function* () {
      const loading = yield* Effect.forkChild(Effect.flip(loadManifest));

      yield* TestClock.adjust("30 seconds");

      return yield* Fiber.join(loading);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(failed.message).toBe("upkeep ops --json gave no answer in 30 seconds");
});

test("only the binary the plugin runs for a call is told it's a tool's, not the shells beside it", async () => {
  const folder = mkdtempSync(join(tmpdir(), "upkeep-call-"));
  const file = join(folder, "upkeep");

  folders.push(folder);
  writeFileSync(file, '#!/bin/sh\nprintf \'"%s"\' "$UPKEEP_TOOL_CALL"\n');
  chmodSync(file, 0o755);
  process.env.UPKEEP_BIN = file;

  expect(await Effect.runPromise(call("held", "answer", null))).toBe("1");
  expect(process.env.UPKEEP_TOOL_CALL).toBeUndefined();
});

test("a binary that doesn't know a reply's suggestions still sends the reply, without them; another refusal stands", async () => {
  const sent: Array<object | null> = [];

  const older: typeof call = (_service, _op, input) =>
    Effect.suspend(() => {
      sent.push(input);

      return input !== null && "suggestions" in input
        ? Effect.fail(
            new Tool.Error({
              message: 'requests.reply takes no field "suggestions" here',
            }),
          )
        : Effect.succeed("sent");
    });

  const input = { request: "req_1", text: "Done", suggestions: ["Thanks"] };

  expect(
    await Effect.runPromise(callTool("requests", "reply", input, older)),
  ).toBe("sent");
  expect(sent).toEqual([input, { request: "req_1", text: "Done" }]);

  const gone = await Effect.runPromise(
    callTool("requests", "reply", input, () =>
      Effect.fail(new Tool.Error({ message: "RequestNotFound" })),
    ).pipe(Effect.flip),
  );

  expect(gone.message).toBe("RequestNotFound");
});

test("a binary that doesn't know the end of a session's by and reason still ends it, without them; another tool's by is never left out", async () => {
  const sent: Array<object | null> = [];

  const older: typeof call = (_service, _op, input) =>
    Effect.suspend(() => {
      sent.push(input);

      return input !== null && "by" in input
        ? Effect.fail(
            new Tool.Error({
              message:
                'sessions.end takes no fields "by", "reason" here, so nothing was sent',
            }),
          )
        : Effect.succeed("sent");
    });

  const input = { session: "ses_other", by: "ses_mine", reason: "Done" };
  const token = async () => "upk_plugin";

  expect(
    await Effect.runPromise(callTool("sessions", "end", input, older, token)),
  ).toBe("sent");
  expect(sent).toEqual([input, { session: "ses_other" }]);

  for (const [service, op, plugin] of [
    ["held", "withdraw", token],
    ["work", "update", token],
    // the machine's own pairing, which could be recorded as the user
    ["sessions", "end", async () => undefined],
  ] as const) {
    sent.length = 0;

    await Effect.runPromise(
      callTool(service, op, input, older, plugin).pipe(Effect.flip),
    );
    expect(sent).toEqual([input]);
  }
});

const send = { tag: "coordinators.send", empty: false, fixed: {} };

test("a pull-back of a held item is stamped with the calling session and by system, over the agent's own", () => {
  expect(
    inputOf(
      { tag: "held.withdraw", empty: false, fixed: { by: "system" } },
      { held: "held_1", reason: "Done", by: "him", session: "ses_other" },
      "ses_mine",
    ),
  ).toEqual({
    held: "held_1",
    reason: "Done",
    by: "system",
    session: "ses_mine",
  });
});

test("a message to a coordinator is stamped with the calling session, over the agent's own", () => {
  expect(
    inputOf(
      send,
      { kind: "fyi", from: "kestrel", to: "kestrel", session: "ses_other" },
      "ses_mine",
    ),
  ).toEqual({
    kind: "fyi",
    from: "kestrel",
    to: "kestrel",
    session: "ses_mine",
  });
});

test("the end of a session is stamped with the calling session as who ends it, over the agent's own, and ends the one asked for", () => {
  expect(
    inputOf(
      { tag: "sessions.end", empty: false, fixed: {} },
      { session: "ses_target", by: "ses_other" },
      "ses_caller",
    ),
  ).toEqual({ session: "ses_target", by: "ses_caller" });
});

test("an answer recorded for him is stamped with the calling session and from session", () => {
  const answer = {
    tag: "held.answer",
    empty: false,
    fixed: { from: "session" },
  };

  expect(
    inputOf(answer, { held: "held_1", from: "dashboard" }, "ses_mine"),
  ).toEqual({
    held: "held_1",
    from: "session",
    session: "ses_mine",
  });
});

test("another tool gets the agent's input and its fixed fields, and no session", () => {
  const create = { tag: "work.create", empty: false, fixed: {} };

  expect(inputOf(create, { title: "A task" }, "ses_mine")).toEqual({
    title: "A task",
  });
  expect(inputOf({ ...create, empty: true }, {}, "ses_mine")).toBeNull();
});

test("a change to work carries the calling session, whatever the agent said", () => {
  const update = { tag: "work.update", empty: false, fixed: {} };

  expect(
    inputOf(update, { work: "work_1", session: "ses_other" }, "ses_mine"),
  ).toEqual({ work: "work_1", session: "ses_mine" });
});
