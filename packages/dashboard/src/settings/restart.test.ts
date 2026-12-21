import { expect, test } from "bun:test";
import { DateTime } from "effect";
import { restartText } from "./restart.ts";

const since = DateTime.makeUnsafe(5_000);

test("a connected machine reads as a pending restart, and an offline one, or one that says why it is stopping, as what it is doing", () => {
  expect(restartText({ installed: "2.0.0", since }, "1.0.0", true)).toBe(
    "Restart pending: installed 2.0.0, running 1.0.0",
  );

  expect(restartText({ since }, "1.0.0", true)).toBe(
    "Restart pending, running 1.0.0",
  );

  expect(restartText({ installed: "2.0.0", since }, "1.0.0", false)).toBe(
    "Restarting onto 2.0.0",
  );

  expect(restartText({ installed: "1.0.0", since }, "1.0.0", false)).toBe(
    "Restarting",
  );

  expect(restartText({ since }, "1.0.0", false)).toBe("Restarting");

  expect(restartText({ reason: "stopped", since }, "1.0.0", true)).toBe(
    "Stopped",
  );

  expect(restartText({ reason: "rebooting", since }, "1.0.0", false)).toBe(
    "Rebooting",
  );
});
