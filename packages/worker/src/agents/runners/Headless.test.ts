/**
 * What a session OpenCode already had is read as: one carrying the marking
 * takes its role, owner and title from it, and a child (a subagent), whose
 * metadata is its parent's copied, takes none of them.
 */
import { expect, test } from "bun:test";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Effect } from "effect";
import { existing } from "./Headless.ts";
import { machine } from "./testing.ts";

const info = (extra: Partial<Wire.SessionInfo>): Wire.SessionInfo => ({
  id: "ses_one",
  title: "Own title",
  location: { directory: "/d" },
  time: { created: Date.parse("2026-03-10T12:00:00Z") },
  metadata: {
    upkeep: { key: "k", role: "reviewer", title: "Parent's title" },
  },
  ...extra,
});

test("a session with the marking is read from it", async () => {
  const session = await Effect.runPromise(existing(info({}), machine, false));

  expect(session.role).toBe("reviewer");
  expect(session.title).toBe("Parent's title");
});

test("a child with its parent's marking copied is not read from it", async () => {
  const session = await Effect.runPromise(
    existing(info({ parentID: "ses_parent" }), machine, false),
  );

  expect(session.role).toBe("builder");
  expect(session.title).toBe("Own title");
});
