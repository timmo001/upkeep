/**
 * A pairing code completes once, into a token of the scope and machine it was
 * started for. A second completion, an unknown code, and one after 10
 * minutes all give `PairingExpired`, and expired codes are swept on the next
 * start.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { Duration, Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layerMemory } from "../settings/testing.ts";

const run = <A, E>(
  effect: Effect.Effect<A, E, Infra.Service | SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layerMemory), Effect.provide(TestClock.layer())),
  );

test("a code completes once, into a working token of its scope", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const pairing = yield* infra.startPairing({ scope: "cli" });

      const issued = yield* infra.completePairing({
        code: pairing.code,
        name: "phone",
      });

      const caller = yield* infra.verify({ secret: issued.secret });

      return {
        pairing,
        issued,
        caller,
        again: yield* Effect.flip(
          infra.completePairing({ code: pairing.code, name: "phone" }),
        ),
        unknown: yield* Effect.flip(
          infra.completePairing({ code: "NOSUCHCD", name: "phone" }),
        ),
      };
    }),
  );

  expect(outcome.pairing.code).toMatch(
    /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/,
  );
  expect(outcome.issued.token.name).toBe("phone");
  expect(outcome.issued.token.scope).toBe("cli");
  expect(Redacted.value(outcome.issued.secret)).toStartWith("upk_");
  expect(outcome.caller.scope).toBe("cli");
  expect(outcome.again._tag).toBe("PairingExpired");
  expect(outcome.again).toMatchObject({ code: outcome.pairing.code });
  expect(outcome.unknown._tag).toBe("PairingExpired");
});

test("a code typed with a dash, spaces and lower case redeems once", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const pairing = yield* infra.startPairing({ scope: "cli" });

      const typed =
        `  ${pairing.code.slice(0, 4)} - ${pairing.code.slice(4)} `.toLowerCase();

      const issued = yield* infra.completePairing({
        code: typed,
        name: "phone",
      });

      return {
        issued,
        again: yield* Effect.flip(
          infra.completePairing({ code: pairing.code, name: "phone" }),
        ),
      };
    }),
  );

  expect(outcome.issued.token.name).toBe("phone");
  expect(outcome.again._tag).toBe("PairingExpired");
});

test("a worker pairing keeps its machine", async () => {
  const caller = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const pairing = yield* infra.startPairing({
        scope: "worker",
        machine: Schema.decodeUnknownSync(MachineId)("station"),
      });

      const issued = yield* infra.completePairing({
        code: pairing.code,
        name: "station",
      });

      return yield* infra.verify({ secret: issued.secret });
    }),
  );

  expect(caller).toMatchObject({ scope: "worker", machine: "station" });
});

test("a code expires after 10 minutes and the next start sweeps it away", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;

      const early = yield* infra.startPairing({ scope: "dashboard" });
      const late = yield* infra.startPairing({ scope: "dashboard" });

      yield* TestClock.adjust(Duration.seconds(599));

      const justInTime = yield* infra.completePairing({
        code: early.code,
        name: "tablet",
      });

      yield* TestClock.adjust("1 second");

      const expired = yield* Effect.flip(
        infra.completePairing({ code: late.code, name: "tablet" }),
      );

      const rowsBefore = yield* sql<{
        readonly code: string;
      }>`SELECT code FROM pairings`;

      yield* infra.startPairing({ scope: "dashboard" });

      const rowsAfter = yield* sql<{
        readonly code: string;
      }>`SELECT code FROM pairings`;

      return { late, justInTime, expired, rowsBefore, rowsAfter };
    }),
  );

  expect(outcome.justInTime.token.scope).toBe("dashboard");
  expect(outcome.expired._tag).toBe("PairingExpired");
  expect(outcome.expired).toMatchObject({ code: outcome.late.code });
  expect(outcome.rowsBefore.map((row) => row.code)).toEqual([
    outcome.late.code,
  ]);
  expect(outcome.rowsAfter).toHaveLength(1);
  expect(outcome.rowsAfter.map((row) => row.code)).not.toContain(
    outcome.late.code,
  );
});

test("a code for a scope the device didn't name is refused and not used up", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const pairing = yield* infra.startPairing({
        scope: "home-assistant",
        name: "Home Assistant",
      });

      const complete = (scopes: ReadonlyArray<"light" | "home-assistant">) =>
        infra.completePairing({ code: pairing.code, name: "device", scopes });

      return {
        refused: yield* Effect.flip(complete(["light"])),
        listed: yield* infra.tokens(),
        issued: yield* complete(["home-assistant"]),
      };
    }),
  );

  expect(outcome.refused).toMatchObject({ scope: "home-assistant" });
  expect(outcome.refused._tag).toBe("PairingWrongKind");
  expect(outcome.listed).toEqual([]);
  expect(outcome.issued.token).toMatchObject({
    scope: "home-assistant",
    name: "Home Assistant",
  });
});
