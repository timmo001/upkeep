/**
 * Which failures are the machine's, from what mise and GitHub print: a tool
 * mise couldn't install that the repository doesn't list, or a request refused
 * without a token.
 */
import { expect, test } from "bun:test";
import { faultLine, onMachine, withFault } from "./faults.ts";

const failed = `mise ERROR Failed to install npm:prettier@3.0.0: aube install failed
mise ERROR Version: 2026.12.23 linux-x64
mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information`;

test("a tool mise couldn't install is the machine's unless the repository lists it", () => {
  expect(onMachine(`checks failed: ${failed}`, ["bun"])).toBe(true);
  expect(onMachine(failed, ["prettier"])).toBe(false);
  expect(onMachine(failed, ["npm:prettier"])).toBe(false);
});

test("a refused request is the machine's, and another failure isn't", () => {
  expect(
    onMachine(
      "HTTP status client error (403 Forbidden) for url (https://api.github.com/repos/a/b)",
      [],
    ),
  ).toBe(true);
  expect(onMachine("API rate limit exceeded for 192.0.2.1.", [])).toBe(true);
  expect(onMachine("2 tests failed", [])).toBe(false);
});

test("the line naming a fault is kept where output is cut short", () => {
  const output = `${failed}\n${"noise\n".repeat(200)}`;

  expect(withFault(output, output.slice(-100))).toStartWith(
    faultLine(output) ?? "",
  );
  expect(withFault("2 tests failed", "failed")).toBe("failed");
});
