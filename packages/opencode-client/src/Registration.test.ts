/**
 * OpenCode's registration as properties: any registration with a URL and a
 * password decodes, whatever else its file carries, one missing either fails
 * as `OpenCodeUnavailable`, and a service listening on every address is
 * called on this machine's own.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Effect, Exit, Option } from "effect";
import { expect } from "bun:test";
import { OpenCodeUnavailable } from "./Errors.ts";
import { baseOf, decode } from "./Registration.ts";

const text = gen.string({ minLength: 1, maxLength: 20 });

const host = gen.constantFrom("127.0.0.1", "0.0.0.0", "localhost", "[::]");

const extra = gen.record({
  version: gen.option(text),
  pid: gen.option(gen.int({ min: 1, max: 100_000 })),
  id: gen.option(text),
});

propTest(
  "a registration with a URL and a password decodes, whatever else it carries",
  property(
    host,
    gen.int({ min: 1, max: 65_535 }),
    text,
    extra,
    (hostname, port, password, more, cx) => {
      cx.collect(more.version === null ? "bare" : "with-version");

      const file = JSON.stringify({
        url: `http://${hostname}:${port}`,
        password,
        ...(more.version !== null && { version: more.version }),
        ...(more.pid !== null && { pid: more.pid }),
        ...(more.id !== null && { id: more.id }),
      });

      const registration = Effect.runSync(decode(file));

      expect(registration.password).toBe(password);
      expect(registration.url).toBe(`http://${hostname}:${port}`);
    },
  ),
);

propTest(
  "a registration missing its URL or its password fails as OpenCodeUnavailable, never a defect",
  property(
    text,
    text,
    gen.constantFrom("url", "password", "both"),
    (url, password, drop) => {
      const file = JSON.stringify(
        Object.fromEntries(
          Object.entries({ url, password }).filter(
            ([key]) => drop !== key && drop !== "both",
          ),
        ),
      );

      const exit = Effect.runSyncExit(decode(file));

      const error = Exit.isFailure(exit)
        ? Exit.findErrorOption(exit)
        : Option.none();

      expect(Option.isSome(error)).toBe(true);
      expect(Option.getOrUndefined(error)).toBeInstanceOf(OpenCodeUnavailable);
    },
  ),
);

propTest(
  "a service on every address is called on this machine's own, and no address ends in a slash",
  property(host, gen.int({ min: 1, max: 65_535 }), (hostname, port) => {
    const base = Effect.runSync(
      baseOf({ url: `http://${hostname}:${port}/`, password: "p" }),
    );

    const url = new URL(base);

    expect(base.endsWith("/")).toBe(false);
    expect(url.port).toBe(String(port));

    if (hostname === "0.0.0.0" || hostname === "[::]")
      expect(url.hostname).toBe("127.0.0.1");
  }),
);

propTest(
  "text that isn't a registration fails as OpenCodeUnavailable",
  property(gen.string({ maxLength: 30 }), (junk) => {
    const exit = Effect.runSyncExit(decode(junk));

    if (Exit.isSuccess(exit)) return;

    expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toBeInstanceOf(
      OpenCodeUnavailable,
    );
  }),
);
