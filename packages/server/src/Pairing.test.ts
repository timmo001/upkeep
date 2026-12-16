/**
 * Tests for one-time pairing codes: Crockford normalisation, 5-minute expiry,
 * atomic single use, 10-failure lockout, slug collision suffixes, and public
 * URL vs request origin fallback.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Layer, Option, Redacted, Result } from "effect";
import { TestClock } from "effect/testing";
import {
  Pairing,
  codeTtlMs,
  maxFailedAttempts,
  normalizeCode,
  slugifyDeviceName,
} from "./Pairing";
import { Store } from "./Store";
import { Tokens } from "./Tokens";

const makeLayer = (publicUrl: Option.Option<string> = Option.none()) => {
  const storeLayer = Store.layerFile(":memory:");
  const tokensLayer = Tokens.layer.pipe(Layer.provideMerge(storeLayer));

  const pairingLayer = Pairing.layer(publicUrl).pipe(
    Layer.provideMerge(tokensLayer),
  );

  return Layer.mergeAll(pairingLayer, TestClock.layer()).pipe(
    Layer.provide(BunServices.layer),
  );
};

test("normalizeCode handles case, dashes, spaces, O/I/L lookalikes", () => {
  expect(normalizeCode("abco-il10")).toBe("ABC01110");
  expect(normalizeCode("  abcd efgh  ")).toBe("ABCDEFGH");
});

test("slugifyDeviceName normalises names and falls back to phone", () => {
  expect(slugifyDeviceName("Pixel 9 Pro")).toBe("pixel-9-pro");
  expect(slugifyDeviceName("  !!!  ")).toBe("phone");
  expect(slugifyDeviceName(undefined)).toBe("phone");
  expect(slugifyDeviceName("A".repeat(80)).length).toBe(63);
});

test("code uses publicUrl with trailing slashes stripped, or falls back to request origin", async () => {
  const withPublic = await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;

      return yield* pairing.code("http://127.0.0.1:7272");
    }).pipe(
      Effect.provide(makeLayer(Option.some("https://upkeep.example.com///"))),
    ),
  );

  expect(withPublic.code).toMatch(
    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
  );
  expect(withPublic.link).toContain("https://upkeep.example.com/pair#");
  expect(withPublic.link).toContain(withPublic.code);

  const withFallback = await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;

      return yield* pairing.code("https://proxy.example.net/");
    }).pipe(Effect.provide(makeLayer(Option.none()))),
  );

  expect(withFallback.link).toContain("https://proxy.example.net/pair#");
});

test("code expires after 5 minutes", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;
      const made = yield* pairing.code("https://upkeep.example.com");

      yield* TestClock.adjust(`${codeTtlMs + 1} millis`);

      return yield* pairing
        .redeem({ code: made.code, name: "Pixel 9" })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(makeLayer())),
  );

  expect(result._tag).toBe("PairingRefused");
});

test("code is consumed atomically on first use and issues a valid admin token", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;
      const tokens = yield* Tokens;
      const made = yield* pairing.code("https://upkeep.example.com");

      const first = yield* pairing.redeem({
        code: made.code.toLowerCase().replace("-", " "),
        name: "Pixel 9",
      });

      expect(first.name).toBe("pixel-9");
      expect(first.service).toEqual({ id: "upkeep", name: "Upkeep" });

      const who = yield* tokens.authenticate(
        "admin",
        Redacted.make(first.token),
      );

      expect(Option.getOrUndefined(who)).toBe("pixel-9");

      const second = yield* pairing
        .redeem({ code: made.code, name: "Pixel 9" })
        .pipe(Effect.flip);

      expect(second._tag).toBe("PairingRefused");
    }).pipe(Effect.provide(makeLayer())),
  );
});

test("concurrent redeems of the same code only succeed once", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;
      const made = yield* pairing.code("https://upkeep.example.com");

      const results = yield* Effect.all(
        Array.from({ length: 5 }, (_, index) =>
          pairing
            .redeem({ code: made.code, name: `Phone ${index}` })
            .pipe(Effect.result),
        ),
        { concurrency: "unbounded" },
      );

      const successes = results.filter(Result.isSuccess);
      const failures = results.filter(Result.isFailure);

      expect(successes.length).toBe(1);
      expect(failures.length).toBe(4);
    }).pipe(Effect.provide(makeLayer())),
  );
});

test("10 failed attempts within 5 minutes clear all open codes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;
      const open1 = yield* pairing.code("https://upkeep.example.com");
      const open2 = yield* pairing.code("https://upkeep.example.com");

      for (let attempt = 0; attempt < maxFailedAttempts; attempt += 1) {
        const refused = yield* pairing
          .redeem({ code: "0000-0000", name: "Guesser" })
          .pipe(Effect.flip);

        expect(refused._tag).toBe("PairingRefused");
      }

      const firstRefused = yield* pairing
        .redeem({ code: open1.code, name: "Phone" })
        .pipe(Effect.flip);

      const secondRefused = yield* pairing
        .redeem({ code: open2.code, name: "Phone" })
        .pipe(Effect.flip);

      expect(firstRefused._tag).toBe("PairingRefused");
      expect(secondRefused._tag).toBe("PairingRefused");
    }).pipe(Effect.provide(makeLayer())),
  );
});

test("colliding device names receive -2, -3 suffixes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const pairing = yield* Pairing;

      const c1 = yield* pairing.code("https://upkeep.example.com");
      const r1 = yield* pairing.redeem({ code: c1.code, name: "Pixel 9" });

      const c2 = yield* pairing.code("https://upkeep.example.com");
      const r2 = yield* pairing.redeem({ code: c2.code, name: "Pixel 9" });

      const c3 = yield* pairing.code("https://upkeep.example.com");
      const r3 = yield* pairing.redeem({ code: c3.code, name: "Pixel 9" });

      expect(r1.name).toBe("pixel-9");
      expect(r2.name).toBe("pixel-9-2");
      expect(r3.name).toBe("pixel-9-3");
    }).pipe(Effect.provide(makeLayer())),
  );
});
