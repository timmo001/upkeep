/** An answer for the rest of a script, through the real Held layer: its limits. */
import { expect, test } from "bun:test";
import {
  InvalidAnswer,
  scriptChoice,
  type NewHeld,
} from "@upkeep/api/held/Schema";
import { Service } from "@upkeep/api/held/Service";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import { Effect, Layer, Struct } from "effect";
import { TestClock } from "effect/testing";
import { recording } from "../log/testing.ts";
import { layerSql } from "./Sql.ts";
import { beneath, layer } from "./testing.ts";
import type { NewEntry } from "@upkeep/api/log/Schema";

const coordinator = CoordinatorId.make("general");
const session = SessionId.make("ses_one");

type Asked = Parameters<Service["Service"]["asked"]>[0];

let requests = 0;

/** A call of `gh.pr_close` from a running script. */
const call = (number: number, extra: Partial<Asked> = {}): Asked => ({
  request: `per_${++requests}`,
  session,
  machine: MachineId.make("desk"),
  action: `gh.write pr_close timmo001/app#${number}`,
  resources: [`gh_pr_close timmo001/app#${number}`],
  input: { repo: "timmo001/app", number },
  call: "call_one",
  scriptTool: "gh.pr_close",
  ...extra,
});

const keyOf = (asked: Asked) => `permission:${asked.session}:${asked.request}`;

const holdCard = (asked: Asked, extra: Partial<NewHeld> = {}) =>
  Service.use((held) =>
    held.hold({
      key: keyOf(asked),
      kind: "permission",
      coordinator,
      title: `Allow ${asked.request}`,
      summary: "",
      choices: [],
      about: { session },
      permission: {
        id: asked.request,
        sentence: "Do it",
        tool: "gh.pr_close",
        code: "",
        language: "js",
        scripts: [{ language: "js", code: "loop()", label: "Script (1 line)" }],
        sessionTitle: "Work",
        machine: "desk",
        action: asked.action,
        resources: asked.resources,
      },
      ...extra,
    }),
  );

const ask = (asked: Asked) =>
  Service.use((held) => held.asked(asked)).pipe(
    Effect.andThen(holdCard(asked)),
  );

const allow = (held: Parameters<typeof holdIds>[0]) =>
  Service.use((service) =>
    service.answer({
      held: held.id,
      choice: scriptChoice,
      from: "dashboard",
    }),
  );

const holdIds = (held: {
  readonly id: Parameters<Service["Service"]["get"]>[0]["held"];
  readonly choices: ReadonlyArray<{ readonly id: string }>;
}) => held.choices.map((choice) => choice.id);

const covered = (asked: Asked) =>
  Service.use((held) => held.asked(asked)).pipe(
    Effect.map((outcome) => outcome.standing),
  );

const run = <A, E>(
  body: Effect.Effect<A, E, Service>,
  entries: Array<NewEntry> = [],
) =>
  Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(layer(entries)),
      Effect.provide(TestClock.layer()),
    ),
  );

test("the answer covers the same tool in the same script, and nothing else", async () => {
  const result = await run(
    Effect.gen(function* () {
      const first = yield* ask(call(1));

      yield* allow(first);

      const later = call(2);
      const same = yield* covered(later);
      const held = yield* Service;

      return {
        first,
        same,
        others: yield* Effect.forEach(
          [
            // Only the user's: a comment in their name goes with it
            call(3, {
              input: { repo: "timmo001/app", number: 3, comment: "No" },
            }),
            // Another tool, and another script
            call(3, {
              action: "gh.write pr_ready timmo001/app#3",
              resources: ["gh_pr_ready timmo001/app#3"],
              scriptTool: "gh.pr_ready",
            }),
            call(3, { call: "call_two" }),
            // No longer running, or nothing of it read: the worker sends none
            Struct.omit(call(3), ["scriptTool"]),
            Struct.omit(call(3), ["input"]),
          ],
          covered,
        ),
        records: yield* held.records({}),
        standing: yield* held.standing(),
        later,
      };
    }),
  );

  expect(holdIds(result.first)).toContain(scriptChoice);
  expect(result.same).toBe(`script:${result.first.id}`);
  expect(result.others).toEqual(result.others.map(() => undefined));
  expect(result.standing).toEqual([]);
  expect(
    result.records.filter((line) => line.request === result.later.request)
      .length,
  ).toBeGreaterThan(0);
});

test("cards from calls side by side are settled with it, and one asked before it leaves none", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const first = yield* ask(call(1));
      const beside = yield* ask(call(2));

      // Its script was cut on the card, so it doesn't offer the answer
      const unread = call(3);

      yield* held.asked(unread);

      const cut = yield* holdCard(unread, {
        permission: {
          id: unread.request,
          sentence: "Do it",
          tool: "ha-bridge.call_action",
          code: "",
          language: "js",
          sessionTitle: "Work",
          machine: "desk",
          truncated: "Cut",
          action: unread.action,
          resources: unread.resources,
        },
      });

      const gap = call(4);

      yield* held.asked(gap);

      yield* allow(first);

      return {
        beside: yield* held.get({ held: beside.id }),
        cut: yield* held.get({ held: cut.id }),
        gap: yield* holdCard(gap),
      };
    }),
    entries,
  );

  expect(result.beside.state).toBe("answered");
  expect(result.cut.state).toBe("open");
  expect(result.gap.state).toBe("answered");
  expect(
    entries.filter((entry) => entry.text.includes("answered")),
  ).toHaveLength(1);
});

test("only the user's own answer gives it", async () => {
  const errors = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const card = yield* ask(call(1));
      const by = { name: "General", session };

      return yield* Effect.forEach(
        [
          { from: "cli" as const },
          { from: "opencode" as const },
          { from: "session" as const, recordedBy: by },
          { from: "dashboard" as const, decidedBy: by },
        ],
        (who) =>
          held
            .answer({ held: card.id, choice: scriptChoice, ...who })
            .pipe(Effect.flip),
      );
    }),
  );

  for (const error of errors) expect(error).toBeInstanceOf(InvalidAnswer);
});

test("a restarted server asks again", async () => {
  const again = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = layerSql.pipe(Layer.provide(recording([])));

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* allow(yield* ask(call(1)));
          }).pipe(Effect.provide(server, { local: true })),
        );

        return yield* covered(call(2)).pipe(
          Effect.provide(server, { local: true }),
        );
      }),
    ).pipe(Effect.provide(beneath()), Effect.provide(TestClock.layer())),
  );

  expect(again).toBeUndefined();
});
