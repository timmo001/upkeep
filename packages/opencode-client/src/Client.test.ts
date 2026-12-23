/**
 * The client's pure parts as properties: a session's path escapes any id and
 * parses back to the same id as one segment, lenient decoding ignores extra
 * fields and refuses a missing required one, the event stream's frames are
 * kept only for their own session (or every one, asked for none), and an
 * assistant message's text is its text parts joined.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Effect, Exit, Option, Schema } from "effect";
import { expect, test } from "bun:test";
import { eventOf, sessionPath, textOfParts } from "./Client.ts";
import * as Wire from "./Schema.ts";

test("wait outlasts Bun's idle timeout with one request", async () => {
  // oxlint-disable-next-line timmo-effect/prefer-platform-services -- the timeout is read as a process starts, so the test needs one of its own, outside any Effect
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/waitFixture.ts`],
    {
      // No registration of this machine's own is ever in reach
      env: {
        ...process.env,
        XDG_STATE_HOME: "/nonexistent",
        BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );

  expect(await new Response(child.stdout).text()).toContain("asked 1");
  expect(await child.exited).toBe(0);
}, 60_000);

const id = gen.string({ minLength: 1, maxLength: 24 });

const tail = gen.constantFrom("prompt", "permission", "reply");

propTest(
  "a session's path escapes any id and parses back to it as one segment",
  property(id, gen.array(id, { maxLength: 3 }), (session, rest, cx) => {
    cx.collect(/[/?#%.]/.test(session) ? "tricky" : "plain");

    const path = sessionPath(session, ...rest);
    const url = new URL(`http://127.0.0.1:1${path}`);
    const segments = url.pathname.split("/").slice(1);

    expect(url.search).toBe("");
    expect(url.hash).toBe("");
    expect(segments.length).toBe(3 + rest.length);
    expect(segments.slice(0, 2)).toEqual(["api", "session"]);
    expect(decodeURIComponent(segments[2] ?? "")).toBe(session);

    for (const [index, part] of rest.entries())
      expect(decodeURIComponent(segments[3 + index] ?? "")).toBe(part);
  }),
);

propTest(
  "a path's tail stays under the session whatever it is called",
  property(id, tail, id, (session, step, permission) => {
    const url = new URL(
      `http://127.0.0.1:1${sessionPath(session, step, permission, "reply")}`,
    );

    expect(url.pathname.split("/")[2]).toBe("session");
    expect(url.pathname.split("/").length).toBe(7);
  }),
);

const extras = gen.record({
  one: gen.option(gen.string({ maxLength: 6 })),
  two: gen.option(gen.int({ min: 0, max: 9 })),
});

propTest(
  "decoding ignores fields it doesn't read",
  property(id, gen.string({ maxLength: 12 }), extras, (session, dir, more) => {
    const decoded = Schema.decodeUnknownSync(Wire.One)({
      data: {
        id: session,
        title: "t",
        location: { directory: dir, ...more },
        time: { created: 1, ...more },
        ...more,
      },
      ...more,
    });

    expect(decoded.data.id).toBe(session);
    expect(decoded.data.location.directory).toBe(dir);
  }),
);

propTest(
  "a session without an id or a directory is refused",
  property(id, gen.constantFrom("id", "location", "time"), (session, drop) => {
    const info = {
      id: session,
      location: { directory: "/d" },
      time: { created: 1 },
    };

    const kept = Object.fromEntries(
      Object.entries(info).filter(([key]) => key !== drop),
    );

    expect(
      Exit.isFailure(
        Effect.runSyncExit(
          Schema.decodeUnknownEffect(Wire.One)({ data: kept }),
        ),
      ),
    ).toBe(true);
  }),
);

propTest(
  "an event frame is kept only for its own session",
  property(
    id,
    id,
    gen.constantFrom("session.idle", "permission.asked"),
    (mine, other, type) => {
      const frame = (session: string) =>
        JSON.stringify({ id: "e", type, data: { sessionID: session } });

      expect(Option.isSome(eventOf(frame(mine), mine))).toBe(true);
      expect(Option.isSome(eventOf(frame(other), mine))).toBe(other === mine);
      expect(Option.isSome(eventOf(frame(other), undefined))).toBe(true);
      expect(Option.isNone(eventOf("not json", mine))).toBe(true);
    },
  ),
);

const parts = gen.array(
  gen.record({
    kind: gen.constantFrom("text", "reasoning", "tool"),
    text: gen.string({ maxLength: 8 }),
  }),
  { maxLength: 6 },
);

propTest(
  "an assistant message's text is its text parts joined by newlines",
  property(parts, (list) => {
    const content = list.map((part) => ({ type: part.kind, text: part.text }));

    expect(textOfParts(content)).toBe(
      list
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join("\n"),
    );
  }),
);
