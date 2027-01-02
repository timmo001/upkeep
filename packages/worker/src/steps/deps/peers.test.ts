/**
 * `ruledOut` over a folder laid out as an install leaves it: a range an
 * installed package asks for leaves a version out only where the current one
 * was inside it.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real files, outside the function under test */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, type Schema } from "effect";
import { ruledOut } from "./peers.ts";

const update = (depName: string, to: string) => ({
  to,
  dependency: { datasource: "npm", depName, file: "docs/package.json" },
});

test("a version an installed package rules out is left out, unless that package moves too", async () => {
  const root = mkdtempSync(join(tmpdir(), "peers-"));

  const write = (file: string, value: Schema.Json) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), JSON.stringify(value));
  };

  try {
    write("docs/package.json", {
      dependencies: { adapter: "14.4.11", site: "2.3.2" },
    });
    write("docs/node_modules/adapter/package.json", { version: "14.4.11" });
    write("node_modules/site/package.json", {
      peerDependencies: { adapter: "^14.0.0" },
    });

    const ask = async (...updates: ReadonlyArray<ReturnType<typeof update>>) =>
      (
        await Effect.runPromise(
          ruledOut(root, updates).pipe(Effect.provide(BunServices.layer)),
        )
      ).map(({ update, by, range }) => [update.to, by, range]);

    expect(await ask(update("adapter", "15.0.0"))).toEqual([
      ["15.0.0", "site", "^14.0.0"],
    ]);
    expect(await ask(update("adapter", "14.5.0"))).toEqual([]);
    expect(
      await ask(update("adapter", "15.0.0"), update("site", "3.0.0")),
    ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
