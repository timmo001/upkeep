/**
 * What bringing a session to the front asks of `hc` and `herdr-app`: hc's
 * machine for one of Upkeep's, the terminal that already holds a session,
 * and the exact `herdr-app do` arguments for focusing one terminal or
 * opening a new space, here or on another machine.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Option, Result } from "effect";
import {
  focusArgs,
  hcMachineFor,
  newSpaceArgs,
  outcomeOf,
  terminalOf,
} from "./focus.ts";
import { attachArgs } from "./Herdr.ts";

const added = [
  {
    name: "Laptop",
    host: "omarchy-xps",
    target: "me@omarchy-xps.local",
    state: "connected",
  },
  {
    name: "nas",
    host: "nas",
    target: "me@nas.lan:22",
    state: "unreachable",
    why: "no route",
  },
  {
    name: "box",
    host: "x",
    target: "ssh://me@vps.example.com",
    state: "needs_login",
  },
];

test("hc's machine is found by name ignoring case, then by host, and a refusal says why", () => {
  expect(Result.getOrUndefined(hcMachineFor("laptop", added))?.name).toBe(
    "Laptop",
  );

  expect(Result.getOrUndefined(hcMachineFor("omarchy-xps", added))?.name).toBe(
    "Laptop",
  );

  const text = (machine: string) =>
    Result.match(hcMachineFor(machine, added), {
      onFailure: (message) => message,
      onSuccess: () => "",
    });

  expect(text("nas")).toContain("unreachable: no route");
  expect(text("vps")).toContain("hc machine login box");
  expect(text("elsewhere")).toContain("hc machine add");

  expect(
    Result.match(
      hcMachineFor("a", [
        { name: "A", state: "connected" },
        { name: "a", state: "connected" },
      ]),
      { onFailure: (message) => message, onSuccess: () => "" },
    ),
  ).toContain("more than one machine");
});

propTest(
  "the terminal found for a session is a live one on that machine whose records hold it",
  property(
    gen.record({
      remote: gen.constantFrom(true, false),
      live: gen.constantFrom(true, false),
      holds: gen.constantFrom(true, false),
    }),
    ({ remote, live, holds }, cx) => {
      const on = remote ? "laptop/" : "";

      const terminals = [
        { address: "t1", state: "live", records: { ses_x: {} } },
        { address: "laptop/t2", state: "live", records: { ses_x: {} } },
        {
          address: `${on}t3`,
          state: live ? "live" : "finished",
          records: holds ? { ses_target: {} } : { ses_other: {} },
        },
      ];

      const found = Option.getOrUndefined(
        terminalOf(terminals, on, "ses_target"),
      );

      expect(found?.address).toBe(live && holds ? `${on}t3` : undefined);

      cx.collect(found === undefined ? "none" : "found");
    },
  ),
);

test("focusing a terminal and opening a space are the exact herdr-app calls", () => {
  expect(focusArgs("laptop/t7")).toEqual([
    "do",
    "agent.focus",
    '{"terminal":"laptop/t7"}',
  ]);

  const argv = attachArgs(
    ["opencode2", "--session", "{session}"],
    "ses_1",
    "/w",
  );

  expect(argv).toEqual(["opencode2", "--session", "ses_1"]);

  expect(
    newSpaceArgs({ title: "Fix it", folder: "/w", machine: null, argv }),
  ).toEqual([
    "do",
    "space.new",
    '{"name":"Fix it","folder":"/w","machine":"","focus":true,"argv":["opencode2","--session","ses_1"]}',
  ]);

  expect(
    JSON.parse(
      newSpaceArgs({
        title: "Fix it",
        folder: "/w",
        machine: "Laptop",
        argv,
      })[2] ?? "",
    ),
  ).toMatchObject({ machine: "Laptop", focus: true });
});

test("herdr-app's own error or unreadable output is the refusal, and an opened terminal is read", () => {
  expect(outcomeOf("")).toEqual({});
  expect(outcomeOf('{"error":"No window"}')).toEqual({ error: "No window" });
  expect(outcomeOf('{"terminal":"t4","space":"s"}')).toEqual({
    terminal: "t4",
  });
  expect(outcomeOf("boom")).toEqual({ error: "boom" });
});
