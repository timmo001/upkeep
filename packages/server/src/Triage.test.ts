/**
 * Triage's matches for an assist go into a VM and can reach a public comment,
 * so no machine's name may survive in them.
 */
import { expect, test } from "bun:test";
import { maskMachines, upkeepsOwn } from "./Triage";

test("Upkeep's own failures are left out of an assist's matches, your machines' kept", () => {
  // As a search for system-bridge found them in triage
  expect(
    upkeepsOwn({
      title:
        "upkeep-ci: timmo001/system-bridge: ConsumersFailed: Couldn't get CI green on timmo001/system-bridge",
      hosts: ["upkeep"],
    }),
  ).toBe(true);
  expect(
    upkeepsOwn({ title: "upkeep-bump: timmo001/system-bridge", hosts: [] }),
  ).toBe(true);
  expect(
    upkeepsOwn({
      title: "system-bridge.service failed (exit-code)",
      hosts: ["workbench"],
    }),
  ).toBe(false);
});

const match = (
  hosts: ReadonlyArray<string>,
  messages: ReadonlyArray<string>,
) => ({
  title: "system-bridge crashed with SIGSEGV on workbench",
  kind: "Crash",
  state: "ongoing",
  count: 4,
  firstSeen: 1,
  lastSeen: 2,
  hosts,
  messages,
});

test("each machine's name becomes the same machine N throughout one answer", () => {
  const masked = maskMachines([
    match(
      ["workbench", "studio"],
      ["segfault in backend on workbench", "Studio lost its network"],
    ),
    match(["studio"], ["studio again"]),
  ]);

  const text = JSON.stringify(masked);

  expect(text).not.toMatch(/workbench|studio/i);
  expect(masked[0]?.title).toBe(
    "system-bridge crashed with SIGSEGV on machine 1",
  );
  expect(masked[0]?.messages).toEqual([
    "segfault in backend on machine 1",
    "machine 2 lost its network",
  ]);
  expect(masked[1]?.messages).toEqual(["machine 2 again"]);
  expect(masked.map(({ machines }) => machines)).toEqual([2, 1]);
});

test("only whole names are replaced, so a short one leaves other words alone", () => {
  const masked = maskMachines([
    match(["box", "toolbox"], ["toolbox and box, not a boxer"]),
  ]);

  expect(masked[0]?.messages).toEqual(["machine 2 and machine 1, not a boxer"]);
});
