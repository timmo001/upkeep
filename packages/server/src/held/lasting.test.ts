/**
 * Properties of permission answers through the real Held layer, given in any
 * order and at once: a Deny never becomes a lasting yes, what's the user's alone
 * gets none, and a saved answer that can't be read stops nothing else.
 *
 * Who may answer, and how often a coordinator is woken, are the handlers' rules
 * and aren't covered here.
 */
import { afterAll, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Service } from "@upkeep/api/held/Service";
import { CoordinatorId, MachineId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { harness } from "./testing.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId)("general");
const session = Schema.decodeUnknownSync(SessionId)("ses_one");
const machine = Schema.decodeUnknownSync(MachineId)("desk");
const repository = Schema.decodeUnknownSync(RepoSlug)("timmo001/app");
const project = "/home/someone/repos/app";

/** One card for each, so a saved answer is traced to its card by the line. */
const lines = [
  "git status",
  "mise run check",
  "ha-bridge homeassistant restart",
];

const theirs = 2;

const asking = (command: string, request: string) => ({
  request,
  session,
  machine,
  directory: project,
  root: project,
  repository,
  pushRepository: repository,
  action: "shell",
  resources: [command],
  command,
  workdir: project,
});

const answer = gen.record({
  card: gen.int({ min: 0, max: lines.length - 1 }),
  choice: gen.constantFrom(
    "allow-once",
    "deny",
    "allow-exact",
    "allow-project",
    "allow-everywhere",
  ),
  from: gen.constantFrom("dashboard" as const, "inbox" as const),
});

/** One store for every case: each asks under new ids and starts with nothing saved. */
const runtime = ManagedRuntime.make(harness([]));

let cases = 0;

afterAll(() => runtime.dispose());

propTest(
  "a Deny never becomes a lasting yes, in any order of answers",
  { maxRuns: 60, timeout: 60_000 },
  property(
    // Each round's answers arrive together
    gen.array(gen.array(answer, { minLength: 1, maxLength: 3 }), {
      minLength: 1,
      maxLength: 5,
    }),
    gen.bool(),
    (rounds, unreadable, cx) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const held = yield* Service;
          const sql = yield* SqlClient.SqlClient;
          const run = ++cases;

          yield* sql`DELETE FROM standing_answers`;

          const cards = yield* Effect.forEach(lines, (line, index) =>
            held.asked(asking(line, `per_${run}_${index}`)).pipe(
              Effect.andThen(
                held.hold({
                  key: `permission:${session}:per_${run}_${index}`,
                  kind: "permission",
                  coordinator,
                  title: "Allow it",
                  summary: "",
                  choices: [],
                  about: { session },
                }),
              ),
              Effect.map(({ id }) => ({ id, line })),
            ),
          );

          for (const round of rounds)
            yield* Effect.forEach(
              round,
              ({ card, choice, from }) =>
                // A late or unoffered answer is refused, which is fine
                Effect.forEach(cards.slice(card, card + 1), ({ id }) =>
                  held.answer({ held: id, choice, from }).pipe(Effect.ignore),
                ),
              { concurrency: "unbounded", discard: true },
            );

          const saved = yield* held.standing();
          let denials = 0;

          for (const [index, { id, line }] of cards.entries()) {
            const { answer: stood } = yield* held.get({ held: id });
            const denied = (stood?.picked ?? stood?.choice) === "deny";

            if (denied) denials++;

            if (!denied && index !== theirs) continue;

            const after = yield* held.asked(
              asking(line, `again_${run}_${index}`),
            );

            expect({
              line,
              saved: saved.filter((each) => each.held === id),
              covered: after.standing,
            }).toEqual({ line, saved: [], covered: undefined });
          }

          cx.collect(saved.length > 0 ? "saved" : "nothing saved");
          cx.collect(denials > 0 ? "denied" : "none denied");

          const [first] = saved;

          if (!unreadable || first === undefined) return;

          // A late, wider answer saves a second row for its card
          yield* sql`UPDATE standing_answers SET repos = '7' WHERE held = ${first.held}`;

          // The others still list and cover, and the broken ones cover nothing
          expect(
            (yield* held.standing()).map((each) => each.id).toSorted(),
          ).toEqual(
            saved
              .flatMap((each) => (each.held === first.held ? [] : [each.id]))
              .toSorted(),
          );

          for (const [index, { id, line }] of cards.entries()) {
            if (!saved.some((each) => each.held === id)) continue;

            const again = yield* held.asked(
              asking(line, `later_${run}_${index}`),
            );

            expect(again.standing === undefined).toBe(id === first.held);
          }
        }).pipe(Effect.scoped),
      ),
  )
    .cover("saved", 10)
    .cover("denied", 10),
);
