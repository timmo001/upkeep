/**
 * Tokens over a real store: issued once and shown once, verified by hash,
 * dead the moment they're revoked, with `last_used` written at most once a
 * minute, and a worker's caller passing the machine check for its own
 * machine only.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import { MachineId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { DateTime, Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Headers } from "effect/http";
import { TestClock } from "effect/testing";
import { layerMemory } from "../settings/testing.ts";
import { authorize } from "./Authenticated.ts";
import { sha256HexText } from "./hash.ts";
import { requireMachine, requireScope } from "./scope.ts";

const machine = Schema.decodeUnknownSync(MachineId);

const run = <A, E>(
  effect: Effect.Effect<A, E, Infra.Service | SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layerMemory), Effect.provide(TestClock.layer())),
  );

test("a token is issued with a secret shown once, verified, then dead once revoked", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;

      const issued = yield* infra.issueToken({ name: "laptop", scope: "cli" });
      const secret = Redacted.value(issued.secret);

      const caller = yield* infra.verify({ secret: issued.secret });
      const listed = yield* infra.tokens();

      const stored = yield* sql<{
        readonly secret_hash: string;
      }>`SELECT secret_hash FROM tokens`;

      yield* infra.revokeToken({ id: issued.token.id });

      return {
        issued,
        secret,
        caller,
        listed,
        stored,
        hash: yield* sha256HexText(secret),
        afterRevoke: yield* infra
          .verify({ secret: issued.secret })
          .pipe(Effect.flip),
        revokeAgain: yield* infra
          .revokeToken({ id: issued.token.id })
          .pipe(Effect.flip),
        wrong: yield* infra
          .verify({ secret: Redacted.make("upk_nothing") })
          .pipe(Effect.flip),
      };
    }),
  );

  expect(outcome.secret).toMatch(/^upk_[A-Za-z0-9_-]{43}$/);
  expect(outcome.caller).toEqual({
    token: outcome.issued.token.id,
    scope: "cli",
  });
  expect(outcome.listed.map((token) => token.id)).toEqual([
    outcome.issued.token.id,
  ]);
  expect(JSON.stringify(outcome.listed)).not.toContain(outcome.secret);
  expect(outcome.stored).toEqual([{ secret_hash: outcome.hash }]);
  expect(outcome.afterRevoke._tag).toBe("Unauthorized");
  expect(outcome.afterRevoke).toMatchObject({ message: "Unknown token" });
  expect(outcome.revokeAgain._tag).toBe("TokenNotFound");
  expect(outcome.revokeAgain).toMatchObject({ id: outcome.issued.token.id });
  expect(outcome.wrong._tag).toBe("Unauthorized");
});

test("tokens list newest first", async () => {
  const names = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      yield* infra.issueToken({ name: "first", scope: "dashboard" });
      yield* TestClock.adjust("1 second");
      yield* infra.issueToken({ name: "second", scope: "plugin" });

      return (yield* infra.tokens()).map((token) => token.name);
    }),
  );

  expect(names).toEqual(["second", "first"]);
});

test("last_used is written at most once a minute", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const issued = yield* infra.issueToken({
        name: "dash",
        scope: "dashboard",
      });

      const lastUsed = Effect.map(infra.tokens(), (tokens) =>
        tokens[0]?.lastUsed === undefined
          ? undefined
          : DateTime.toEpochMillis(tokens[0].lastUsed),
      );

      const never = yield* lastUsed;

      yield* infra.verify({ secret: issued.secret });
      const first = yield* lastUsed;

      yield* TestClock.adjust("30 seconds");
      yield* infra.verify({ secret: issued.secret });
      const within = yield* lastUsed;

      yield* TestClock.adjust("31 seconds");
      yield* infra.verify({ secret: issued.secret });
      const after = yield* lastUsed;

      return { never, first, within, after };
    }),
  );

  expect(seen.never).toBeUndefined();
  expect(seen.first).toBe(0);
  expect(seen.within).toBe(0);
  expect(seen.after).toBe(61_000);
});

test("a worker token names its machine and passes requireMachine for that machine only", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const worker = yield* infra.issueToken({
        name: "station",
        scope: "worker",
        machine: machine("station"),
      });

      const dashboard = yield* infra.issueToken({
        name: "dash",
        scope: "dashboard",
      });

      const workerCaller = yield* infra.verify({ secret: worker.secret });
      const dashboardCaller = yield* infra.verify({ secret: dashboard.secret });

      const as = <A, E>(
        caller: typeof workerCaller,
        effect: Effect.Effect<A, E, CurrentCaller>,
      ) => Effect.flip(Effect.provideService(effect, CurrentCaller, caller));

      return {
        worker,
        workerCaller,
        own: yield* requireMachine(machine("station")).pipe(
          Effect.provideService(CurrentCaller, workerCaller),
        ),
        other: yield* as(workerCaller, requireMachine(machine("laptop"))),
        notWorker: yield* as(
          dashboardCaller,
          requireMachine(machine("station")),
        ),
        scoped: yield* as(workerCaller, requireScope("dashboard", "cli")),
        allowed: yield* requireScope("worker").pipe(
          Effect.provideService(CurrentCaller, workerCaller),
        ),
      };
    }),
  );

  expect<string | undefined>(outcome.worker.token.machine).toBe("station");
  expect<object>(outcome.workerCaller).toEqual({
    token: outcome.worker.token.id,
    scope: "worker",
    machine: "station",
  });
  expect<string | undefined>(outcome.own.machine).toBe("station");
  expect(outcome.other._tag).toBe("Unauthorized");
  expect(outcome.notWorker._tag).toBe("Unauthorized");
  expect(outcome.scoped._tag).toBe("Unauthorized");
  expect(outcome.allowed.scope).toBe("worker");
});

test("an HTTP request is authorised by its bearer token and the scopes asked for", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const dashboard = yield* infra.issueToken({
        name: "dash",
        scope: "dashboard",
      });

      const plugin = yield* infra.issueToken({ name: "plug", scope: "plugin" });

      const headers = (secret: string) =>
        Headers.fromInput({ authorization: `Bearer ${secret}` });

      return {
        ok: yield* authorize(
          headers(Redacted.value(dashboard.secret)),
          "dashboard",
        ),
        wrongScope: yield* Effect.flip(
          authorize(headers(Redacted.value(plugin.secret)), "dashboard"),
        ),
        none: yield* Effect.flip(authorize(Headers.empty, "dashboard")),
      };
    }),
  );

  expect(outcome.ok.scope).toBe("dashboard");
  expect(outcome.wrongScope._tag).toBe("Unauthorized");
  expect(outcome.none._tag).toBe("Unauthorized");
  expect(outcome.none).toMatchObject({ message: "Missing bearer token" });
});

test("a home-assistant token is taken only where a route names it, and never becomes another", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const issued = yield* infra.issueToken({
        name: "Home Assistant",
        scope: "home-assistant",
      });

      const headers = Headers.fromInput({
        authorization: `Bearer ${Redacted.value(issued.secret)}`,
      });

      return {
        unnamed: yield* Effect.flip(
          authorize(headers, "dashboard", "cli", "plugin", "worker"),
        ),
        named: yield* authorize(headers, "home-assistant"),
        full: yield* Effect.flip(
          infra.setTokenScope({ id: issued.token.id, scope: "dashboard" }),
        ),
        light: yield* Effect.flip(
          infra.setTokenScope({ id: issued.token.id, scope: "light" }),
        ),
        listed: yield* infra.tokens(),
      };
    }),
  );

  expect(outcome.unnamed._tag).toBe("Unauthorized");
  expect(outcome.named.scope).toBe("home-assistant");
  expect(outcome.full._tag).toBe("TokenNotFound");
  expect(outcome.light._tag).toBe("TokenNotFound");
  expect(outcome.listed.map((token) => token.scope)).toEqual([
    "home-assistant",
  ]);
});
