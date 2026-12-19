/**
 * The helpers the four dependency steps share: which repositories a park
 * leaves alone (a repository's own or one automation's, until it ends), and
 * that a rejected push, already retried once by `pushingOnce`, fails only its
 * repository and is never a reason to retry the whole step.
 */
import { expect, test } from "bun:test";
import { Park } from "@upkeep/api/runs/Schema";
import { AutomationId } from "@upkeep/api/ids";
import { Schema } from "effect";
import { PushRejected } from "../../checkouts/Checkouts.ts";
import { repoSlug } from "../../checkouts/testing.ts";
import { failureOf, unparked } from "./shared.ts";
import { openWorld } from "./testing.ts";

const decodePark = Schema.decodeUnknownSync(Park);
const automation = Schema.decodeUnknownSync(AutomationId);

const a = repoSlug("acme/a");
const b = repoSlug("acme/b");
const c = repoSlug("acme/c");
const d = repoSlug("acme/d");
const e = repoSlug("acme/e");

test("a repository's own park, or its park for this automation, leaves it out with a line in the log; another automation's and an ended one's don't", async () => {
  const world = openWorld();

  try {
    world.recording.parks.push(
      decodePark({
        repo: a,
        reason: "on hold",
        at: "2026-12-01T00:00:00.000Z",
      }),
      decodePark({
        repo: b,
        automation: "bump",
        reason: "bump is paused",
        at: "2026-12-01T00:00:00.000Z",
      }),
      decodePark({
        repo: c,
        automation: "deps",
        reason: "someone else's automation",
        at: "2026-12-01T00:00:00.000Z",
      }),
      decodePark({
        repo: d,
        reason: "ended",
        at: "2026-11-01T00:00:00.000Z",
        until: "2026-12-01T00:00:00.000Z",
      }),
      decodePark({
        repo: e,
        reason: "until next year",
        at: "2026-12-01T00:00:00.000Z",
        until: "2027-12-01T00:00:00.000Z",
      }),
    );

    const left = await world.run(
      unparked([a, b, c, d, e], automation("bump")),
      false,
    );

    expect(left).toEqual([c, d]);
    expect(world.recording.lines).toEqual([
      "info acme/a: skipped, parked: on hold",
      "info acme/b: skipped, parked: bump is paused",
      "info acme/e: skipped, parked: until next year",
    ]);
  } finally {
    await world.close();
  }
}, 60_000);

test("a rejected push fails its repository for good, whatever the reason, so one repository can't abort the sweep", () => {
  for (const reason of ["moved", "protected", "denied", "other"] as const) {
    const failed = failureOf(
      "bump",
      "acme/a",
    )(
      new PushRejected({
        repo: "acme/a",
        branch: "main",
        reason,
        message: "nope",
      }),
    );

    expect(failed.transient).toBe(false);
    expect(failed.message).toContain("rejected");
  }
});
