/**
 * Which sign-ins can approve what's opened in the user's name: none an agent's
 * token made, raised or made through another, and the older ones only once the
 * user has said which are theirs.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import type { IssuedToken, TokenScope } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Effect, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { layerMemory } from "../settings/testing.ts";

const run = <A, E>(
  effect: Effect.Effect<A, E, Infra.Service | SqlClient.SqlClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(layerMemory)));

/** Calls as the holder of that token. */
const as =
  ({ token }: IssuedToken) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CurrentCaller, {
        token: token.id,
        scope: token.scope,
      }),
    );

const issue = (name: string, scope: Exclude<TokenScope, "worker">) =>
  Effect.flatMap(Infra.Service, (infra) => infra.issueToken({ name, scope }));

const standing = (issued: IssuedToken) =>
  Effect.flatMap(Infra.Service, (infra) => as(issued)(infra.whoami()));

test("a new server's first sign-in is claimed once, and only it", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const first = yield* issue("desktop", "dashboard");
      // Anyone on the server's host can mint more: they never count
      const later = yield* issue("later", "dashboard");
      const before = yield* standing(first);

      const picked = yield* as(first)(
        infra.claimTokens({ ids: [first.token.id, later.token.id] }),
      );

      return {
        before,
        picked: picked.map((token) => token.name),
        after: yield* standing(first),
        later: yield* standing(later),
        again: yield* as(first)(
          infra.claimTokens({ ids: [first.token.id] }),
        ).pipe(Effect.flip),
      };
    }),
  );

  expect(outcome.before).toMatchObject({
    approves: false,
    claims: true,
    reopened: false,
  });
  expect(outcome.picked).toEqual(["desktop"]);
  expect(outcome.after).toMatchObject({ approves: true, claims: false });
  expect(outcome.later).toMatchObject({ approves: false, claims: false });
  expect(outcome.again.message).toContain("said already");
});

test("what an agent's token makes, raises or starts a pairing for never counts", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const mine = yield* issue("phone", "dashboard");
      yield* as(mine)(infra.claimTokens({ ids: [mine.token.id] }));

      const plugin = yield* as(mine)(issue("plugin", "plugin"));
      const forged = yield* as(plugin)(issue("forged", "dashboard"));
      const second = yield* as(forged)(issue("second", "dashboard"));

      const paired = yield* infra.startPairing({ scope: "dashboard" }).pipe(
        as(plugin),
        Effect.flatMap(({ code }) =>
          as(mine)(infra.completePairing({ code, name: "paired" })),
        ),
      );

      const light = yield* as(mine)(issue("light", "light"));

      const raised = yield* as(plugin)(
        infra.setTokenScope({ id: light.token.id, scope: "dashboard" }),
      );

      return {
        forged: yield* standing(forged),
        second: yield* standing(second),
        paired: yield* standing(paired),
        raised,
        counted: yield* as(forged)(
          infra.countToken({ id: second.token.id }),
        ).pipe(Effect.flip),
        claimed: yield* as(forged)(
          infra.claimTokens({ ids: [forged.token.id] }),
        ).pipe(Effect.flip),
      };
    }),
  );

  expect(outcome.forged).toMatchObject({ approves: false, claims: false });
  expect(outcome.second).toMatchObject({ approves: false });
  expect(outcome.paired).toMatchObject({ approves: false });
  expect(outcome.raised.approves).toBe(false);
  expect(outcome.counted.message).toContain("Only a sign-in that counts");
  expect(outcome.claimed.message).toContain("said already");
});

test("a sign-in that counts makes others that do, and can make one count", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;
      const phone = yield* issue("phone", "dashboard");
      const laptop = yield* issue("laptop", "dashboard");
      const tablet = yield* issue("tablet", "dashboard");

      // From before who made a token was kept
      yield* sql`UPDATE tokens SET approves = NULL`;
      yield* as(laptop)(infra.claimTokens({ ids: [phone.token.id] }));

      const made = yield* as(phone)(issue("made", "dashboard"));

      const paired = yield* infra.startPairing({ scope: "dashboard" }).pipe(
        as(phone),
        Effect.flatMap(({ code }) =>
          infra.completePairing({ code, name: "paired" }),
        ),
      );

      const before = yield* standing(tablet);
      yield* as(phone)(infra.countToken({ id: tablet.token.id }));

      return {
        made: yield* standing(made),
        paired: yield* standing(paired),
        laptop: yield* standing(laptop),
        before,
        tablet: yield* standing(tablet),
      };
    }),
  );

  expect(outcome.made.approves).toBe(true);
  expect(outcome.paired.approves).toBe(true);
  expect(outcome.laptop).toMatchObject({ approves: false, claims: false });
  expect(outcome.before.approves).toBe(false);
  expect(outcome.tablet.approves).toBe(true);
});

test("only a sign-in that counts takes one that counts away", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const phone = yield* issue("phone", "dashboard");
      yield* as(phone)(infra.claimTokens({ ids: [phone.token.id] }));
      const laptop = yield* as(phone)(issue("laptop", "dashboard"));
      const forged = yield* issue("forged", "dashboard");
      const plugin = yield* as(phone)(issue("plugin", "plugin"));

      const refused = [];

      for (const agent of [forged, plugin]) {
        refused.push(
          yield* as(agent)(infra.revokeToken({ id: phone.token.id })).pipe(
            Effect.flip,
          ),
          yield* as(agent)(
            infra.setTokenScope({ id: phone.token.id, scope: "light" }),
          ).pipe(Effect.flip),
        );
      }

      // With no caller at all, as from inside the server
      refused.push(
        yield* infra.revokeToken({ id: phone.token.id }).pipe(Effect.flip),
      );

      const kept = yield* standing(phone);
      // Everything else goes as before
      yield* as(plugin)(infra.revokeToken({ id: forged.token.id }));
      yield* as(phone)(
        infra.setTokenScope({ id: laptop.token.id, scope: "light" }),
      );
      yield* as(phone)(infra.revokeToken({ id: laptop.token.id }));

      return {
        refused: refused.map((error) => error._tag),
        kept,
        left: (yield* infra.tokens()).map((token) => token.name).sort(),
      };
    }),
  );

  expect(outcome.refused).toEqual(Array(5).fill("Unauthorized"));
  expect(outcome.kept).toMatchObject({ scope: "dashboard", approves: true });
  expect(outcome.left).toEqual(["phone", "plugin"]);
});

test("no agent's token takes away a sign-in that may be the user's", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;
      const phone = yield* issue("phone", "dashboard");
      const laptop = yield* issue("laptop", "dashboard");
      const plugin = yield* issue("plugin", "plugin");
      const cli = yield* issue("cli", "cli");
      const worker = yield* issue("worker", "plugin");

      yield* sql`UPDATE tokens SET scope = 'worker' WHERE id = ${worker.token.id}`;
      // From before who made a token was kept
      yield* sql`UPDATE tokens SET approves = NULL`;

      const agents = [
        as(plugin),
        as(cli),
        as(
          Struct.assign(worker, {
            token: Struct.assign(worker.token, { scope: "worker" as const }),
          }),
        ),
        <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      ];

      const tried = Effect.forEach(agents, (agent) =>
        Effect.all([
          agent(infra.revokeToken({ id: laptop.token.id })).pipe(Effect.flip),
          agent(
            infra.setTokenScope({ id: laptop.token.id, scope: "light" }),
          ).pipe(Effect.flip),
          // Raising what's dashboard already changes nothing about it
          agent(
            infra.setTokenScope({ id: laptop.token.id, scope: "dashboard" }),
          ),
        ]),
      );

      const older = yield* tried;
      const stillOlder = yield* standing(laptop);

      yield* as(phone)(infra.claimTokens({ ids: [laptop.token.id] }));
      const counting = yield* tried;
      const stillCounts = yield* standing(laptop);

      // Left out of the choice, it may still be the user's
      const unpicked = yield* as(plugin)(
        infra.revokeToken({ id: phone.token.id }),
      ).pipe(Effect.flip);

      // From one that counts, any can go
      yield* as(laptop)(infra.revokeToken({ id: phone.token.id }));

      return {
        refused: [...older, ...counting].flatMap(([revoked, lowered]) => [
          revoked._tag,
          lowered._tag,
        ]),
        stillOlder,
        stillCounts,
        unpicked: unpicked._tag,
        left: (yield* infra.tokens()).map((token) => token.name),
      };
    }),
  );

  expect(outcome.refused).toEqual(Array(16).fill("Unauthorized"));
  expect(outcome.stillOlder).toMatchObject({
    scope: "dashboard",
    claims: true,
  });
  expect(outcome.stillCounts).toMatchObject({ approves: true });
  expect(outcome.unpicked).toBe("Unauthorized");
  expect(outcome.left).not.toContain("phone");
});

test("before the first choice, an older sign-in can still remove another", async () => {
  const left = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;
      const phone = yield* issue("phone", "dashboard");
      const laptop = yield* issue("laptop", "dashboard");
      const tablet = yield* issue("tablet", "dashboard");
      yield* sql`UPDATE tokens SET approves = NULL`;

      yield* as(phone)(infra.revokeToken({ id: laptop.token.id }));
      yield* as(phone)(
        infra.setTokenScope({ id: tablet.token.id, scope: "light" }),
      );

      return (yield* infra.tokens()).map((token) => token.scope).sort();
    }),
  );

  expect(left).toEqual(["dashboard", "light"]);
});

test("once none counts, the choice opens again, once, from any dashboard sign-in", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const phone = yield* issue("phone", "dashboard");
      yield* as(phone)(infra.claimTokens({ ids: [phone.token.id] }));
      const browser = yield* issue("browser", "dashboard");
      const other = yield* issue("other", "dashboard");
      const closed = yield* standing(browser);

      // Signing out of the only one that counts
      yield* as(phone)(infra.revokeToken({ id: phone.token.id }));

      const open = yield* standing(browser);

      const picked = yield* as(browser)(
        infra.claimTokens({ ids: [browser.token.id] }),
      );

      return {
        closed,
        open,
        picked: picked.map((token) => token.name),
        after: yield* standing(browser),
        again: yield* as(other)(
          infra.claimTokens({ ids: [other.token.id] }),
        ).pipe(Effect.flip),
        other: yield* standing(other),
      };
    }),
  );

  expect(outcome.closed).toMatchObject({ approves: false, claims: false });
  expect(outcome.open).toMatchObject({
    approves: false,
    claims: true,
    reopened: true,
  });
  expect(outcome.picked).toEqual(["browser"]);
  expect(outcome.after).toMatchObject({ approves: true, claims: false });
  expect(outcome.again.message).toContain("already");
  expect(outcome.other).toMatchObject({ approves: false, claims: false });
});
