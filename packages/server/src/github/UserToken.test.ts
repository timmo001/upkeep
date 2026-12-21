/**
 * The user's GitHub token and the client built for it: the environment's
 * token wins and `gh` is never asked; with none, `gh auth token` gives it
 * (trimmed, kept redacted), and a `gh` that fails, prints nothing or isn't
 * there gives none; a request GitHub refuses with a 401 reads `gh`'s login
 * again and goes once more with a new token, but not with the same one.
 */
import { expect, test } from "bun:test";
import { Gh } from "@timmo001/effect-gh/cli";
import { Effect, Layer, Option, Redacted, Ref, Schema, Stream } from "effect";
import { layerTest } from "./config.ts";
import { layer as userGitHub, UserGitHub } from "./UserGitHub.ts";
import { layer as userToken, UserToken } from "./UserToken.ts";
import { recordedHttp, type Reply, type Seen } from "./testing.ts";

interface GhState {
  /** What `gh auth token` prints; the command itself fails when it is `undefined`, as with no `gh` installed. */
  readonly stdout: string | undefined;
  readonly code: number;
}

const unused = () => Effect.die("unused");

const stub = (gh: Ref.Ref<GhState>, asked: Ref.Ref<number>) =>
  Layer.succeed(
    Gh,
    Gh.of({
      execute: () =>
        Effect.gen(function* () {
          yield* Ref.update(asked, (count) => count + 1);

          const { stdout, code } = yield* Ref.get(gh);

          if (stdout === undefined) return yield* Effect.die("no such command");

          return { stdout, stderr: "", exitCode: code };
        }),
      json: unused,
      stream: () => Stream.die("unused"),
      interactive: unused,
    }),
  );

const run = <A, E>(
  gh: GhState,
  env: string | undefined,
  use: (
    asked: Ref.Ref<number>,
    gh: Ref.Ref<GhState>,
  ) => Effect.Effect<A, E, UserToken | UserGitHub>,
  reply: (seen: Seen) => Reply = () => ({ status: 200, body: {} }),
  seen: Array<Seen> = [],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked = yield* Ref.make(0);
      const held = yield* Ref.make(gh);

      return yield* use(asked, held).pipe(
        Effect.provide(
          userGitHub.pipe(
            Layer.provideMerge(userToken),
            Layer.provide(stub(held, asked)),
            Layer.provide(recordedHttp(reply, seen)),
            Layer.provide(
              layerTest({
                ghLogin: true,
                userToken:
                  env === undefined
                    ? Option.none()
                    : Option.some(Redacted.make(env)),
              }),
            ),
          ),
        ),
      );
    }),
  );

const valueOf = (token: Option.Option<Redacted.Redacted>) =>
  Option.map(token, Redacted.value);

test("the environment's token is used and gh is never asked", async () => {
  const outcome = await run(
    { stdout: "from-gh\n", code: 0 },
    "from-env",
    (asked) =>
      Effect.gen(function* () {
        const tokens = yield* UserToken;
        const first = yield* tokens.get;
        const again = yield* tokens.reread;

        return {
          first: valueOf(first),
          again: valueOf(again),
          asked: yield* Ref.get(asked),
        };
      }),
  );

  expect(outcome).toEqual({
    first: Option.some("from-env"),
    again: Option.some("from-env"),
    asked: 0,
  });
});

test("without one, gh's login gives it, trimmed, and a gh that can't give one gives none", async () => {
  const outcome = await run(
    { stdout: "ghp_token\n", code: 0 },
    undefined,
    (asked, gh) =>
      Effect.gen(function* () {
        const tokens = yield* UserToken;
        const found = valueOf(yield* tokens.get);
        const text = String(yield* tokens.get);

        yield* Ref.set(gh, { stdout: "", code: 1 });
        const failed = valueOf(yield* tokens.reread);
        const kept = valueOf(yield* tokens.get);

        yield* Ref.set(gh, { stdout: undefined, code: 0 });
        const missing = valueOf(yield* tokens.reread);

        return {
          found,
          text,
          failed,
          kept,
          missing,
          asked: yield* Ref.get(asked),
        };
      }),
  );

  expect(outcome.found).toEqual(Option.some("ghp_token"));
  expect(outcome.text).not.toContain("ghp_token");
  expect(outcome.failed).toEqual(Option.none());
  expect(outcome.kept).toEqual(Option.none());
  expect(outcome.missing).toEqual(Option.none());
  expect(outcome.asked).toBe(3);
});

test("a 401 reads gh again and goes once more with a new token, not with the same one", async () => {
  const seen: Array<Seen> = [];
  const accepted = { token: "new" };

  const outcome = await run(
    { stdout: "old\n", code: 0 },
    undefined,
    (_asked, gh) =>
      Effect.gen(function* () {
        const github = yield* UserGitHub;

        // gh's login was refreshed after the server started
        yield* Ref.set(gh, { stdout: "new\n", code: 0 });

        const login = yield* github.login;
        const afterRetry = seen.map((call) => call.authorization);

        // Nothing is accepted now, and gh gives the same token again
        accepted.token = "none";
        seen.length = 0;

        const refused = yield* github
          .use((client) =>
            client.rest(
              { method: "GET", endpoint: "user/emails" },
              Schema.Json,
            ),
          )
          .pipe(Effect.flip);

        return {
          login,
          afterRetry,
          refused: refused._tag,
          message: refused.message,
          afterRefusal: seen.map((call) => call.authorization),
        };
      }),
    (call) =>
      call.authorization === `Bearer ${accepted.token}`
        ? { status: 200, body: { login: "me" } }
        : { status: 401, body: { message: "Bad credentials" } },
    seen,
  );

  expect(outcome).toEqual({
    login: "me",
    afterRetry: ["Bearer old", "Bearer new"],
    refused: "GitHubUnavailable",
    message: "GitHub answered 401: Bad credentials",
    afterRefusal: ["Bearer new"],
  });
});
