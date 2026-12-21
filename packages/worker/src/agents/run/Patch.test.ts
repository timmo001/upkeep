/**
 * `storedPatch` cuts a change the way the server stores it, so a large one is
 * never sent whole: it comes out within the cap and marked partial, and a
 * change that fits is left as it is.
 */
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import { expect, test } from "bun:test";
import { storedPatch } from "./Patch.ts";

const mail = (name: string, size: number) =>
  [
    "From 0123456789012345678901234567890123456789 Mon Sep 17 00:00:00 2001",
    "Subject: [PATCH] Change",
    "",
    "---",
    `diff --git a/${name} b/${name}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${name}`,
    "@@ -0,0 +1 @@",
    `+${"x".repeat(size)}`,
    "",
  ].join("\n");

test("a patch that fits is kept whole and not marked partial", () => {
  const patch = mail("small.txt", 100);

  expect(storedPatch(patch)).toEqual({ patch });
});

test("a patch over the cap is cut to it and marked partial, with the file it dropped named", () => {
  const patch = `${mail("small.txt", 100)}${mail("big.txt", maxPatchBytes * 4)}`;
  const stored = storedPatch(patch);

  expect(stored.partial).toBe(true);
  expect(new TextEncoder().encode(stored.patch).length).toBeLessThanOrEqual(
    maxPatchBytes,
  );
  expect(stored.patch).toContain("diff --git a/big.txt b/big.txt");
  expect(stored.patch).toContain("Upkeep kept none of this file");
  expect(stored.patch).toContain("+xxxx");
});
