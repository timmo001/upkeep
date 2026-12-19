/**
 * Properties of the replay's plan: the events come out in the order they were
 * received, whatever order the file has them in, and each batch waits the
 * gap the original events had, with the first one waiting none.
 */
import { expect, test } from "bun:test";
import { field } from "./kit.ts";
import { batches, readEvents } from "./replay.ts";

const at = (seconds: number, delivery: string) =>
  JSON.stringify({
    delivery,
    receivedAt: new Date(Date.UTC(2026, 11, 14, 9, 0, seconds)).toISOString(),
  });

test("events are replayed in the order they were received, ties as written", () => {
  const events = readEvents(
    [at(30, "c"), at(0, "a"), at(30, "d"), at(10, "b")].join("\n"),
  );

  expect(events.map((each) => field(each.event, "delivery"))).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
});

test("batches keep the original spacing and never reorder", () => {
  const planned = batches(
    readEvents([at(0, "a"), at(0, "b"), at(10, "c"), at(70, "d")].join("\n")),
  );

  expect(planned.map((each) => each.after)).toEqual([0, 10_000, 60_000]);
  expect(planned.map((each) => each.events.length)).toEqual([2, 1, 1]);
});

test("an event with no receivedAt is refused with its line", () => {
  expect(() => readEvents(`${at(0, "a")}\n{"delivery":"b"}`)).toThrow("Line 2");
});
