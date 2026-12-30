/**
 * Which sign-ins can approve what's opened in the user's name: none an agent's
 * token made, raised or made through another, and the older ones only once the
 * user has said which are theirs.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import type { IssuedToken, TokenScope } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Effect } from "effect";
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

  expect(outcome.before).toMatchObject({ approves: false, claims: true });
  expect(outcome.picked).toEqual(["desktop"]);
  expect(outcome.after).toMatchObject({ approves: true, claims: false });
  expect(outcome.later).toMatchObject({ approves: false, claims: false });
  expect(outcome.again.message).toContain("only once");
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
  expect(outcome.claimed.message).toContain("from before this was recorded");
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
