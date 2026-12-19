/**
 * The GitHub App's private key as the environment gives it: the PEM as it is,
 * with escaped newlines, or in base64 all read as PEM once, and each signs the
 * App's JWT. A key that can't sign is held as one failure on Machines at
 * start, saying why and never anything of the key. The key is a throwaway
 * made here.
 */
import { generateKeyPairSync, verify } from "node:crypto";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import { layer as heldLayer } from "../held/testing.ts";
import { GitHubConfig, layer as configLayer } from "./config.ts";
import { layerStartCheck, signAppJwt } from "./Tokens.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

const forms = {
  "a PEM with real newlines": privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString(),
  "a PEM with escaped newlines": privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString()
    .trim()
    .replaceAll("\n", "\\n"),
  "a PEM in base64": Buffer.from(
    privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  ).toString("base64"),
  "a PEM on one line with spaces for its newlines": privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString()
    .trim()
    .replaceAll("\n", " "),
};

const garbage = "not-a-key-ZmFrZQ==";

const configFor = (key: string | undefined) => {
  const env: Record<string, string> = {};

  if (key !== undefined) {
    env["UPKEEP_GITHUB_APP_ID"] = "1234";
    env["UPKEEP_GITHUB_APP_PRIVATE_KEY"] = key;
  }

  return configLayer.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
};

for (const [name, key] of Object.entries(forms))
  test(`${name} signs the App's JWT`, async () => {
    const jwt = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* GitHubConfig;

        if (Option.isNone(config.app)) return yield* Effect.die("No App");

        return Redacted.value(yield* signAppJwt(config.app.value));
      }).pipe(Effect.provide(configFor(key))),
    );

    const [header = "", payload = "", signature = ""] = jwt.split(".");

    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

const started = (key: string | undefined) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Held).list({ kinds: ["failure"] });
    }).pipe(
      Effect.provide(
        layerStartCheck.pipe(
          Layer.provideMerge(heldLayer()),
          Layer.provide(configFor(key)),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

test("a key that can't sign is held as one failure on Machines at start, without the key in it", async () => {
  const items = await started(garbage);

  expect(items).toHaveLength(1);
  expect(items[0]?.coordinator).toBe(CoordinatorId.make("machines"));
  expect(items[0]?.title.startsWith("GitHub App key can't sign: ")).toBe(true);
  expect(JSON.stringify(items)).not.toContain(garbage);
  expect(JSON.stringify(items)).not.toContain("ZmFrZQ");
});

for (const [name, key] of Object.entries(forms))
  test(`${name} starts clean, with nothing held`, async () => {
    expect(await started(key)).toEqual([]);
  });

test("a server without an App has nothing to check at start", async () => {
  expect(await started(undefined)).toEqual([]);
});

test("a repeated bad start leaves one failure open, a start that signs withdraws it and nothing else on Machines, and a later incident opens a new one", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const held = yield* Held;
      const good = forms["a PEM with real newlines"];

      const start = (key: string) =>
        Layer.build(layerStartCheck.pipe(Layer.provide(configFor(key)))).pipe(
          Effect.scoped,
          Effect.provideService(Held, held),
        );

      const open = held.list({ kinds: ["failure"], states: ["open"] });

      const other = yield* held.hold({
        kind: "failure",
        coordinator: CoordinatorId.make("machines"),
        title: "Something else on Machines",
        summary: "",
        choices: [],
        about: { subject: "other" },
      });

      yield* start(garbage);

      const first = yield* open;

      yield* start(garbage);

      const repeated = yield* open;

      yield* start(good);

      const recovered = yield* open;

      yield* start(garbage);

      const later = yield* open;

      return { other, first, repeated, recovered, later };
    }).pipe(Effect.provide(heldLayer()), Effect.provide(TestClock.layer())),
  );

  const keyed = (
    items: ReadonlyArray<{ readonly about: { readonly subject?: string } }>,
  ) => items.filter((item) => item.about.subject === "github-app-key");

  expect(keyed(result.first)).toHaveLength(1);
  expect(keyed(result.repeated)).toHaveLength(1);
  expect(keyed(result.repeated)[0]).not.toEqual(keyed(result.first)[0]);
  expect(result.repeated).toHaveLength(2);
  expect(result.recovered.map((item) => item.id)).toEqual([result.other.id]);
  expect(keyed(result.later)).toHaveLength(1);
  expect(result.later).toHaveLength(2);
});
