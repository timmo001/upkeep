import { expect, test } from "bun:test";
import { spoken } from "./spoken.ts";

test("a reply is led by the person's name once, never twice", () => {
  expect(spoken("Paul", "Kestrel is back up.")).toBe(
    "Paul, Kestrel is back up.",
  );
  expect(spoken("Paul", "Paul, Kestrel is back up.")).toBe(
    "Paul, Kestrel is back up.",
  );
  expect(spoken("Paul", "Hi Paul, Kestrel is back up.")).toBe(
    "Hi Paul, Kestrel is back up.",
  );
  expect(spoken("Paul", "paul: it's fixed")).toBe("paul: it's fixed");
  expect(spoken("Paul", "Pauline said it's fixed")).toBe(
    "Paul, Pauline said it's fixed",
  );
  expect(spoken("Paul", "It's fixed now, and I told Paul's phone too")).toBe(
    "Paul, It's fixed now, and I told Paul's phone too",
  );
});
