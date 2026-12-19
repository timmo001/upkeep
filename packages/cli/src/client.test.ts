/**
 * The CLI's client for an address that isn't a URL: building it fails with
 * `ConnectionInvalid`, a typed error the command prints, rather than a
 * `TypeError` thrown while the layer is made.
 */
import { expect, test } from "bun:test";
import { Effect, Exit, Layer, Option, Redacted } from "effect";
import { ConnectionInvalid, layer } from "./client.ts";

const build = (server: string) =>
  Effect.runPromise(
    Effect.scoped(
      Layer.build(layer({ server, token: Redacted.make("upk_x") })),
    ).pipe(Effect.exit),
  );

test("an address that isn't a URL fails as ConnectionInvalid, not a throw", async () => {
  const exit = await build("not a url");

  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))
    : undefined;

  expect(failure).toBeInstanceOf(ConnectionInvalid);
  expect(failure?.message).toContain("not a url");
});

test("a server address builds", async () => {
  expect(Exit.isSuccess(await build("https://upkeep.example"))).toBe(true);
});
