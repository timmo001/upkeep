/**
 * The agent port over W2's real client and its in-memory OpenCode: a session
 * is made, prompted and read back, archiving sets it archived, a session the
 * service doesn't have is `gone`, and a service that's down is `unavailable`
 * and not `available`.
 */
import { BunServices } from "@effect/platform-bun";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "@upkeep/opencode-client/testing";
import { SessionId } from "@upkeep/api/ids";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import { layer, OpenCodeAccess } from "./OpenCodeAccess.ts";

/**
 * Runs `use` with the port over the real client and a fresh in-memory
 * OpenCode, registered in a temporary folder. The client reads its
 * registration on each call, so the test's config is merged into the
 * context the calls run in, not only into the client's construction.
 */
const withAccess = <A, E>(
  use: (fake: FakeOpenCode) => Effect.Effect<A, E, OpenCodeAccess>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "w3-access-",
        });

        const fake = new FakeOpenCode();

        register(root);

        return yield* use(fake).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(layerClient(fake)),
              Layer.provideMerge(layerPlatform(root)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

test("a session is made, prompted, read back and archived through W2's client", async () => {
  const result = await withAccess((fake) =>
    Effect.gen(function* () {
      const access = yield* OpenCodeAccess;

      const { id } = yield* access.create({
        title: "Agent",
        directory: "/work",
        model: { providerID: "p", modelID: "m" },
        metadata: { upkeep: { key: "k" } },
      });

      yield* access.prompt(id, "Go");
      fake.write(id, "assistant", "Done.\n```outcome\n{}\n```");
      yield* access.wait(id);

      const quiet = yield* access.asking(id);

      fake.ask(id);

      const asking = yield* access.asking(id);
      const text = yield* access.lastAssistantText(id);

      yield* access.archive(id);

      return {
        asking: [quiet, asking],
        text,
        prompts: fake.prompts.map((each) => each.text),
        archived: fake.sessions.get(id)?.archived,
        available: yield* access.available(),
      };
    }),
  );

  expect(result).toEqual({
    asking: [false, true],
    text: "Done.\n```outcome\n{}\n```",
    prompts: ["Go"],
    archived: true,
    available: true,
  });
});

test("a permission on a subagent's subagent is the session's too, until that one is archived", async () => {
  const result = await withAccess((fake) =>
    Effect.gen(function* () {
      const access = yield* OpenCodeAccess;

      const seed = (parentID?: string) =>
        fake.seed({
          title: "Agent",
          directory: "/work",
          metadata: {},
          ...(parentID !== undefined && { parentID }),
        });

      const top = seed();
      const child = seed(top.id);
      const grandchild = seed(child.id);
      const id = SessionId.make(top.id);

      const quiet = yield* access.asking(id);

      fake.ask(grandchild.id);

      const asking = yield* access.asking(id);

      grandchild.archived = true;

      return [quiet, asking, yield* access.asking(id)];
    }),
  );

  expect(result).toEqual([false, true, false]);
});

// As OpenCode 2.7.0 writes them with no sign-in: no reply, only the turn's end
const noRoute = {
  type: "provider.no-route",
  message: "Model unavailable: github-copilot/claude-opus-5.5",
};

/** `lastTurn` over these messages, oldest first. */
const lastTurnOf = (
  written: ReadonlyArray<{
    readonly type: "assistant" | "user" | "idle";
    readonly error?: { readonly type: string; readonly message: string };
  }>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const access = yield* OpenCodeAccess;

        return yield* access.lastTurn(SessionId.make("ses_turns"));
      }).pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(
              Layer.mock(OpenCode, {
                messages: () =>
                  Effect.succeed({
                    messages: written
                      .map((message, n) => ({
                        ...message,
                        id: `msg_${n}`,
                        time: { created: n },
                      }))
                      .toReversed(),
                  }),
              }),
            ),
          ),
        ),
      ),
    ),
  );

test("a turn that failed before any reply is a failed turn, and one stopped isn't", async () => {
  const user = { type: "user" } as const;
  const reply = { type: "assistant" } as const;
  const done = { type: "idle" } as const;
  const failed = { type: "idle", error: noRoute } as const;
  const said = { type: "provider.unknown", message: "Claude broke" };

  expect(await lastTurnOf([user, failed])).toEqual({
    id: "msg_1",
    failed: noRoute.message,
  });
  // An older good turn isn't the answer
  expect(await lastTurnOf([user, reply, done, user, failed])).toEqual({
    id: "msg_4",
    failed: noRoute.message,
  });
  // Nor is the part of this one that went well before it failed
  expect(await lastTurnOf([user, reply, failed])).toMatchObject({
    failed: noRoute.message,
  });
  // A reply that says it failed stays the turn, with its end written after
  expect(
    await lastTurnOf([
      user,
      { type: "assistant", error: said },
      { type: "idle", error: said },
    ]),
  ).toEqual({ id: "msg_1", failed: said.message });
  // Stopped: no error on the end
  expect(await lastTurnOf([user, reply, done, user, done])).toEqual({
    id: "msg_1",
  });
});

test("a missing session is gone, and a service that's down is unavailable", async () => {
  const result = await withAccess((fake) =>
    Effect.gen(function* () {
      const access = yield* OpenCodeAccess;

      const gone = yield* access
        .lastAssistantText(SessionId.make("ses_missing"))
        .pipe(Effect.flip);

      fake.down();

      const down = yield* access
        .prompt(SessionId.make("ses_missing"), "Hi")
        .pipe(Effect.flip);

      return {
        gone: gone.kind,
        down: down.kind,
        available: yield* access.available(),
      };
    }),
  );

  expect(result).toEqual({
    gone: "gone",
    down: "unavailable",
    available: false,
  });
});
