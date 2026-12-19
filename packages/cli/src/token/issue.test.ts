/**
 * `upkeep token issue` over an empty state folder: the secret it makes is one
 * the server's own verify accepts, with the scope asked for, from the same
 * store; a second run makes a different token; and a worker or plugin scope
 * is refused before anything is written, and so is an empty name. The
 * command's own layer runs with `UPKEEP_STATE_DIR` as its only setting.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import * as Tokens from "@upkeep/server/tokens/Tokens";
import { ConfigProvider, Effect, FileSystem, Layer, Redacted } from "effect";
import { issueFirst, layer } from "./issue.ts";

const inFolder = <A, E>(
  body: (
    stateDir: string,
  ) => Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | Secrets.Secrets | Config.ServerConfig
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const stateDir = `${root}/state`;

        return yield* body(stateDir).pipe(
          Effect.provide(
            Layer.merge(Config.layerTest({ stateDir }), Secrets.layer),
          ),
        );
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

const verify = (secret: string) =>
  Effect.gen(function* () {
    const tokens = yield* Tokens.make;

    return yield* tokens.verify({ secret: Redacted.make(secret) });
  }).pipe(Effect.provide(Store.layer), Effect.provide(Secrets.layer));

test("a first token verifies over the same store with the scope asked for, and a second differs", async () => {
  const result = await inFolder(() =>
    Effect.gen(function* () {
      const first = yield* issueFirst({ scope: "cli", name: "first" });
      const second = yield* issueFirst({ scope: "dashboard", name: "second" });

      const firstCaller = yield* verify(Redacted.value(first.secret));
      const secondCaller = yield* verify(Redacted.value(second.secret));

      return {
        differ: Redacted.value(first.secret) !== Redacted.value(second.secret),
        scopes: [firstCaller.scope, secondCaller.scope],
        prefix: Redacted.value(first.secret).startsWith("upk_"),
      };
    }),
  );

  expect(result).toEqual({
    differ: true,
    scopes: ["cli", "dashboard"],
    prefix: true,
  });
}, 30_000);

test("the command issues with UPKEEP_STATE_DIR as its only setting", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = `${yield* fs.makeTempDirectoryScoped()}/state`;

        const onlyState = ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ UPKEEP_STATE_DIR: stateDir }),
        );

        const issued = yield* issueFirst({ scope: "cli", name: "state" }).pipe(
          Effect.provide(layer.pipe(Layer.provide(onlyState))),
        );

        const caller = yield* verify(Redacted.value(issued.secret)).pipe(
          Effect.provide(Config.layerTest({ stateDir })),
        );

        return caller.scope;
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(result).toBe("cli");
}, 30_000);

test("a worker or plugin scope is refused without writing anything", async () => {
  const result = await inFolder((stateDir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const worker = yield* Effect.flip(
        issueFirst({ scope: "worker", name: "nope" }),
      );

      const plugin = yield* Effect.flip(
        issueFirst({ scope: "plugin", name: "nope" }),
      );

      return {
        refused: [worker._tag, plugin._tag],
        stateDirMade: yield* fs.exists(stateDir),
      };
    }),
  );

  expect(result).toEqual({
    refused: ["ScopeRefused", "ScopeRefused"],
    stateDirMade: false,
  });
});

test("an empty or blank name is refused without writing anything", async () => {
  const result = await inFolder((stateDir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const empty = yield* Effect.flip(issueFirst({ scope: "cli", name: "" }));

      const blank = yield* Effect.flip(
        issueFirst({ scope: "cli", name: "  " }),
      );

      return {
        refused: [empty._tag, blank._tag],
        stateDirMade: yield* fs.exists(stateDir),
      };
    }),
  );

  expect(result).toEqual({
    refused: ["NameRefused", "NameRefused"],
    stateDirMade: false,
  });
});
