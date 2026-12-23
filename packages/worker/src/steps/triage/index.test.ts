/**
 * The `triage` step over Triage's two live misses, `upkeep-worker.service
 * failed (exit-code)` (ongoing, 581 events, worth 0.95) and `No space left on
 * device` on station (new, no score yet), on the real Runs, Coordinators, Held
 * and step state over `:memory:` and a stand-in Triage server: who is chosen
 * and when, where each is routed, that each is sent on once and only while no
 * fix of it is open, and that Try it sends and keeps nothing.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the definition is spelt as plain JSON and decoded through the real schema by definitionOf */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { RepoSlug } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall, type StepContext, type StepInput } from "@upkeep/api/steps";
import {
  definitionOf,
  Fixture,
  layer as runsLayer,
} from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Layer, Schema, Struct } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { layerOf } from "../../runtime/Config.ts";
import {
  automationId,
  claimedRun,
  coordinatorId,
  machineId,
  makeCurrent,
  runId,
} from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { layer as trackedLayer } from "../../runtime/Tracked.ts";
import { step } from "./index.ts";
import { connectionRefused, type Listed } from "./fixture.ts";

const worker = "39ac5bfd99f48f5d";
const disk = "bbcb82c3a85bb147";

interface Issue {
  id: string;
  fingerprint: string;
  title: string;
  kind: string;
  lastSeen: number;
  count: number;
  state: string;
  worth?: number;
  label?: string;
  hosts: ReadonlyArray<string>;
}

/** The two issues as Triage listed them, with a noise-labelled and a low-scored one beside them. */
const initial = (): Array<Issue> => [
  {
    id: worker,
    fingerprint: "unit|upkeep-worker.service|exit-code",
    title: "upkeep-worker.service failed (exit-code)",
    kind: "UnitFailure",
    lastSeen: 1797713369235,
    count: 581,
    state: "ongoing",
    worth: 0.9456,
    hosts: ["mobile", "nas", "station"],
  },
  {
    id: disk,
    fingerprint:
      "log|systemd|<id>: Failed to add watch: No space left on device",
    title: "systemd: Failed to add watch: No space left on device",
    kind: "LogError",
    lastSeen: 1797667842217,
    count: 84,
    state: "new",
    hosts: ["station"],
  },
  {
    id: "noise",
    fingerprint: "log|bluetoothd|a",
    title: "bluetoothd: a",
    kind: "LogError",
    lastSeen: 1797700000000,
    count: 9,
    state: "new",
    worth: 0.97,
    label: "noise",
    hosts: ["tower"],
  },
  {
    id: "unsure",
    fingerprint: "log|cupsd|b",
    title: "cupsd: b",
    kind: "LogError",
    lastSeen: 1797710000000,
    count: 2,
    state: "regressed",
    worth: 0.3,
    hosts: ["tower"],
  },
];

const issues: Array<Issue> = [];

const server = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(issues), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  ),
);

const automation = "triage-watch";

const layer = Layer.mergeAll(
  stepStateLayer,
  trackedLayer,
  layerOf({
    settings: {
      triage: {
        url: "http://triage.test",
        token: "secret",
        hosts: { tower: "box-desktop", mobile: "box-laptop" },
      },
    },
  }),
  server,
).pipe(Layer.provideMerge(runLogLayer), Layer.provideMerge(runsLayer()));

const input: StepInput<"triage"> = StepCall.cases.triage.make({});

const context = (
  hold: boolean,
  over: Partial<StepContext> = {},
): StepContext => ({
  run: runId("run_1"),
  automation: automationId(automation),
  coordinator: coordinatorId("general"),
  machine: machineId("worker-a"),
  bindings: {},
  hold,
  ...over,
});

const current = makeCurrent(
  claimedRun({ id: "run_1", automation, leaseUntil: 0 }),
  "triage",
);

/** Triage's issues, the machines Machines holds, and the one definition that fires on `triage.found` by repo. The one repository followed owns none of the issues: the remits name theirs. */
const setup = Effect.gen(function* () {
  issues.splice(0, issues.length, ...initial());

  const infra = yield* Infra.Service;

  yield* infra.setSettings(
    Struct.assign(yield* infra.settings(), {
      repos: [RepoSlug.make("acme/unrelated")],
    }),
  );

  const fixture = yield* Fixture;
  const coordinators = yield* Coordinators;

  yield* fixture.put(
    definitionOf({
      id: automation,
      coordinator: "by-repo",
      triggers: [{ _tag: "Upkeep", event: "triage.found" }],
      steps: [
        { _tag: "triage" },
        {
          _tag: "agent",
          role: "investigator",
          prompt: "Fix it",
          output: "change",
        },
      ],
    }),
  );

  const machines = (yield* coordinators.list()).find(
    (each) => each.id === "machines",
  );

  // Upkeep's machines, as Machines names them; Triage calls them by host
  for (const id of ["box-desktop", "box-station", "nas", "box-laptop"])
    yield* fixture.connect(id);

  if (machines !== undefined)
    yield* coordinators.update({
      coordinator: machines.id,
      remit: { ...machines.remit, machines: [machineId("box-station")] },
    });
});

/** A check, then an act on what it found, as the executor does. */
const look = (hold: boolean, over: Partial<StepContext> = {}) =>
  Effect.gen(function* () {
    const found = yield* step.check(input, context(hold, over));
    const outcome = yield* step.act(found, input, context(hold, over));

    return { found, outcome };
  });

const repoOf = Schema.decodeUnknownSync(RepoSlug);

const session = <A, E>(
  body: Effect.Effect<A, E, Layer.Success<typeof layer> | CurrentRun>,
) =>
  Effect.runPromise(
    setup.pipe(
      Effect.andThen(body),
      Effect.provideService(CurrentRun, current),
      Effect.provide(layer),
      Effect.orDie,
    ),
  );

const idsOf = (found: ReadonlyArray<{ readonly key: string }>) =>
  found.map((each) => each.key.split(":")[1]);

test("the first sweep takes the worker unit by its score, to the repository its unit is named after, and leaves the unscored, the noise and the unsure", async () => {
  const { found } = await session(look(true));

  expect(idsOf(found)).toEqual([worker]);
  expect(found[0]?.repo).toBe(repoOf("timmo001/upkeep"));
  expect(found[0]?.data).toMatchObject({
    id: worker,
    state: "ongoing",
    coordinator: "upkeep",
  });
});

test("the disk issue waits for Triage's score, then goes to Machines by its host, or by the host-issues topic when no remit holds the host", async () => {
  const scored = await session(
    Effect.gen(function* () {
      const before = yield* step.check(input, context(true));

      const target = issues.find((each) => each.id === disk);

      if (target !== undefined) target.worth = 0.91;

      const after = yield* step.check(input, context(true));

      const coordinators = yield* Coordinators;

      const machines = (yield* coordinators.list()).find(
        (each) => each.id === "machines",
      );

      if (machines !== undefined)
        yield* coordinators.update({
          coordinator: machines.id,
          remit: { ...machines.remit, machines: [] },
        });

      const topic = yield* step.check(input, context(true));

      return { before, after, topic };
    }),
  );

  expect(idsOf(scored.before)).not.toContain(disk);
  expect(idsOf(scored.after)).toContain(disk);

  const placed = (found: typeof scored.after) =>
    found.find((each) => each.key.startsWith(`triage:${disk}`));

  expect(placed(scored.after)?.repo).toBeUndefined();
  expect(placed(scored.after)?.data).toMatchObject({ coordinator: "machines" });
  expect(placed(scored.topic)?.data).toMatchObject({ coordinator: "machines" });
});

test("each chosen issue becomes a run of its own coordinator, once: the repository's for the worker unit, Machines for the disk, and nothing again on the next poll", async () => {
  const result = await session(
    Effect.gen(function* () {
      const target = issues.find((each) => each.id === disk);

      if (target !== undefined) target.worth = 0.91;

      const first = yield* look(false);
      const runs = yield* Runs;
      const queued = yield* runs.list({ automation: automationId(automation) });
      const second = yield* look(false);

      return { first, queued, second: second.found };
    }),
  );

  expect(idsOf(result.first.found)).toHaveLength(2);
  expect(idsOf(result.first.found)).toContain(disk);
  expect(idsOf(result.first.found)).toContain(worker);
  expect(result.first.outcome.agent).toBe(false);
  expect(result.first.outcome.findings).toEqual([]);

  const owners = new Map(
    result.queued.map((run) => [
      Schema.decodeUnknownSync(
        Schema.Struct({
          issue: Schema.Struct({ id: Schema.String }),
        }),
      )(run.bindings.payload).issue.id,
      run.coordinator,
    ]),
  );

  expect(owners.get(worker)).toBe(coordinatorId("upkeep"));
  expect(owners.get(disk)).toBe(coordinatorId("machines"));
  expect(result.second).toEqual([]);
});

test("a regressed issue isn't sent again while a run for its fix is open, and is once that run is gone", async () => {
  const result = await session(
    Effect.gen(function* () {
      const runs = yield* Runs;
      const first = yield* look(false);

      const fix = (yield* runs.list({
        automation: automationId(automation),
      })).find((run) => run.bindings.repo === "timmo001/upkeep");

      if (fix === undefined) return yield* Effect.die("no run for the worker");

      // The run of the issue's own event records itself as its fix
      yield* look(false, { run: fix.id, bindings: fix.bindings });

      const target = issues.find((each) => each.id === worker);

      if (target !== undefined) {
        target.state = "regressed";
        target.lastSeen += 1000;
      }

      const open = yield* step.check(input, context(false));

      yield* runs.cancel({ run: fix.id });

      const closed = yield* step.check(input, context(false));

      return { first: first.found, open, closed };
    }),
  );

  expect(idsOf(result.first)).toContain(worker);
  expect(idsOf(result.open)).not.toContain(worker);
  expect(idsOf(result.closed)).toContain(worker);
});

test("ongoing issues wait for the next day's sweep, while a new one is picked up at once", async () => {
  const result = await session(
    Effect.gen(function* () {
      yield* step.check(input, context(false));

      const quiet = yield* step.check(input, context(false));

      yield* TestClock.adjust("25 hours");

      const swept = yield* step.check(input, context(true));

      return { quiet, swept };
    }),
  );

  expect(idsOf(result.quiet)).toEqual([]);
  expect(idsOf(result.swept)).toEqual([worker]);
});

const listed = (each: Listed): Issue => ({
  id: each.id,
  fingerprint: each.fingerprint,
  state: each.state,
  lastSeen: each.lastSeen,
  count: each.count,
  ...(each.worth !== undefined && { worth: each.worth }),
  title: each.fingerprint.replace("log|", ""),
  kind: "LogError",
  hosts: [...each.hosts],
});

const scored = (
  id: string,
  fingerprint: string,
  hosts: ReadonlyArray<string>,
): Issue => ({
  id,
  fingerprint,
  title: fingerprint.replace("log|", ""),
  kind: "LogError",
  lastSeen: 1797719000000,
  count: 3,
  state: "new",
  worth: 0.9,
  hosts,
});

test("Triage's hosts are Upkeep's machines, and the Home Assistant host goes to the Home Assistant coordinator, as the live routes do", async () => {
  const found = await session(
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;

      const kestrel = (yield* coordinators.list()).find(
        (each) => each.id === "kestrel",
      );

      // A coordinator that holds the NAS, so the mapped id is what routes it
      if (kestrel !== undefined)
        yield* coordinators.update({
          coordinator: kestrel.id,
          remit: { ...kestrel.remit, machines: [machineId("nas")] },
        });

      issues.splice(
        0,
        issues.length,
        scored("on-station", "log|systemd|probe failed", ["station"]),
        scored("on-nas", "log|jellyfin|probe failed", ["nas"]),
        scored("on-desktop", "log|pipewire|probe failed", ["tower"]),
        scored("on-laptop", "log|bluez|probe failed", ["mobile"]),
      );

      const machines = yield* step.check(input, context(true));

      issues.splice(
        0,
        issues.length,
        scored(
          "on-home-assistant",
          "log|homeassistant.components.wled|No PONG received after <n> seconds",
          ["home-assistant"],
        ),
        scored("on-nobody", "log|cron|probe failed", ["unknown-host"]),
      );

      const others = yield* step.check(input, context(true));

      return [...machines, ...others];
    }),
  );

  const routed = new Map(
    found.map((each) => [
      String(each.key.split(":")[1]),
      Schema.decodeUnknownSync(
        Schema.Struct({
          coordinator: Schema.String,
          route: Schema.Struct({
            machine: Schema.optionalKey(Schema.String),
            topic: Schema.String,
          }),
        }),
      )(each.data),
    ]),
  );

  const of = (id: string) => routed.get(id);

  expect(of("on-station")).toEqual({
    coordinator: "machines",
    route: { machine: "box-station", topic: "host issues" },
  });

  expect(of("on-nas")).toEqual({
    coordinator: "kestrel",
    route: { machine: "nas", topic: "host issues" },
  });

  expect(of("on-desktop")).toEqual({
    coordinator: "machines",
    route: { machine: "box-desktop", topic: "host issues" },
  });

  expect(of("on-laptop")).toEqual({
    coordinator: "machines",
    route: { machine: "box-laptop", topic: "host issues" },
  });

  expect(of("on-home-assistant")).toEqual({
    coordinator: "home-assistant",
    route: { topic: "home assistant" },
  });

  expect(of("on-nobody")).toEqual({
    coordinator: "machines",
    route: { topic: "host issues" },
  });
});

test("today's Caddy connection refused flood is one run for the newest, and nothing more of its cause while that fix is open or after it was sent", async () => {
  const result = await session(
    Effect.gen(function* () {
      issues.splice(0, issues.length, ...connectionRefused.map(listed));

      const runs = yield* Runs;
      const first = yield* look(false);
      const sent = yield* runs.list({ automation: automationId(automation) });

      const fix = sent[0];

      if (fix === undefined) return yield* Effect.die("nothing was sent");

      // The run of the pick's own event records itself as its fix
      yield* look(false, { run: fix.id, bindings: fix.bindings });

      const [newest] = connectionRefused.slice(1, 2);

      if (newest === undefined) return yield* Effect.die("no fixture");

      issues.unshift({
        ...listed(newest),
        id: "newcomer",
        fingerprint: newest.fingerprint.replace("9ruaiwvbk", "zzzzzzzzz"),
        lastSeen: newest.lastSeen + 5000,
      });

      const open = yield* step.check(input, context(false));

      yield* runs.cancel({ run: fix.id });

      const closed = yield* step.check(input, context(false));

      return { first, sent, open, closed };
    }),
  );

  expect(idsOf(result.first.found)).toEqual(["c858b104dc2cf710"]);

  expect(result.first.found[0]?.data).toMatchObject({
    also: expect.arrayContaining([
      { id: "42b539773fb95234", lastSeen: 1797706515933 },
    ]),
  });

  expect(result.first.found[0]?.summary).toContain("42b539773fb95234");
  expect(result.sent).toHaveLength(1);
  expect(result.sent[0]?.coordinator).toBe(coordinatorId("machines"));
  expect(result.open).toEqual([]);

  // The twelve it carried were passed on with it, so only the newcomer is new
  expect(idsOf(result.closed)).toEqual(["newcomer"]);
});

test("a Try it run says where each would go and sends and keeps nothing", async () => {
  const result = await session(
    Effect.gen(function* () {
      const runs = yield* Runs;
      const held = yield* look(true);
      const again = yield* look(true);

      return {
        held,
        again,
        queued: yield* runs.list({ automation: automationId(automation) }),
      };
    }),
  );

  expect(idsOf(result.held.found)).toEqual([worker]);
  expect(idsOf(result.again.found)).toEqual([worker]);
  expect(result.held.outcome.summary).toContain("Would send");
  expect(result.held.outcome.summary).toContain("upkeep");
  expect(result.queued).toEqual([]);
});
