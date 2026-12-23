/**
 * Property tests of the pure placement rule over generated machines and
 * requests: an answer is never a disconnected machine, one that doesn't take
 * that kind of work, or one missing the runner, a tool or the step; a Herdr
 * runner goes to the `herdrHome` machine whenever it's a candidate; among
 * the rest the most lanes win; there's an answer whenever there's a
 * candidate; and the answer doesn't depend on the order the machines came in.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MachineId } from "@upkeep/api/ids";
import { Machine, type PlaceRequest } from "@upkeep/api/machines/Schema";
import { Schema, type Types } from "effect";
import { place } from "./place.ts";

const decodeMachine = Schema.decodeUnknownSync(Machine);

const ids = ["a", "b", "c", "d", "e"] as const;
const tools = ["gh", "hc", "plannotator"] as const;
const steps = ["ci", "deps", "review"] as const;

const runnerSets = [
  [],
  ["headless"],
  ["herdr"],
  ["headless", "herdr"],
] as const;

const subsets = <const T extends string>(items: ReadonlyArray<T>) =>
  gen.array(gen.constantFrom(...items), { maxLength: items.length });

const machineSpec = gen.record({
  id: gen.constantFrom(...ids),
  connected: gen.bool(),
  lanes: gen.int({ min: 0, max: 4 }),
  takesRuns: gen.bool(),
  takesSessions: gen.bool(),
  herdrHome: gen.bool(),
  runners: gen.constantFrom(...runnerSets),
  tools: subsets(tools),
  steps: subsets(steps),
});

interface Spec {
  readonly id: string;
  readonly connected: boolean;
  readonly lanes: number;
  readonly takesRuns: boolean;
  readonly takesSessions: boolean;
  readonly herdrHome: boolean;
  readonly runners: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<string>;
}

const fleet = gen.array(machineSpec, { maxLength: 6 });

const request = gen.record({
  kind: gen.constantFrom("run", "session"),
  step: gen.option(gen.constantFrom(...steps)),
  runner: gen.option(gen.constantFrom("headless", "herdr")),
  tools: subsets(tools),
  machine: gen.option(gen.constantFrom(...ids)),
});

const decodeMachineId = Schema.decodeUnknownSync(MachineId);

const asRequest = (raw: {
  readonly kind: "run" | "session";
  readonly step: string | null | undefined;
  readonly runner: "headless" | "herdr" | null | undefined;
  readonly tools: ReadonlyArray<string>;
  readonly machine: string | null | undefined;
}): PlaceRequest => {
  const fields: Types.Mutable<PlaceRequest> = {
    kind: raw.kind,
    tools: raw.tools,
  };

  if (raw.step != null) fields.step = raw.step;

  if (raw.runner != null) fields.runner = raw.runner;

  if (raw.machine != null) fields.machine = decodeMachineId(raw.machine);

  return fields;
};

const asMachines = (specs: ReadonlyArray<Spec>): ReadonlyArray<Machine> => {
  const seen = new Set<string>();

  return specs.flatMap((spec) => {
    if (seen.has(spec.id)) return [];

    seen.add(spec.id);

    return [
      decodeMachine({
        id: spec.id,
        version: "1",
        protocol: 15,
        capabilities: {
          os: "linux",
          arch: "x64",
          runners: spec.runners,
          tools: spec.tools,
          steps: spec.steps,
        },
        placement: {
          lanes: spec.lanes,
          takesRuns: spec.takesRuns,
          takesSessions: spec.takesSessions,
          herdrHome: spec.herdrHome,
        },
        connected: spec.connected,
        lastSeen: "2026-12-18T12:00:00.000Z",
        startedAt: "2026-12-18T12:00:00.000Z",
      }),
    ];
  });
};

/** The rule restated from the spec, as a filter, independent of `place`. */
const candidates = (req: PlaceRequest, machines: ReadonlyArray<Machine>) =>
  machines.filter(
    (m) =>
      m.connected &&
      (req.machine === undefined || m.id === req.machine) &&
      (req.kind === "run"
        ? m.placement.takesRuns
        : m.placement.takesSessions) &&
      (req.runner === undefined ||
        m.capabilities.runners.includes(req.runner)) &&
      (req.tools ?? []).every((tool) => m.capabilities.tools.includes(tool)) &&
      (req.step === undefined ||
        m.capabilities.steps.length === 0 ||
        m.capabilities.steps.includes(req.step)),
  );

propTest(
  "an answer is always a connected machine that can take the request",
  property(fleet, request, (specs, raw) => {
    const machines = asMachines(specs);
    const req = asRequest(raw);
    const chosen = place(req, machines);

    if (chosen === undefined) return;

    expect(candidates(req, machines).map((m) => m.id)).toContain(chosen);
  }),
);

propTest(
  "there is an answer whenever there is a candidate, and none otherwise",
  property(fleet, request, (specs, raw) => {
    const machines = asMachines(specs);
    const req = asRequest(raw);

    expect(place(req, machines) === undefined).toBe(
      candidates(req, machines).length === 0,
    );
  }),
);

propTest(
  "a Herdr runner goes to the herdrHome machine whenever it is a candidate",
  property(fleet, request, (specs, raw) => {
    const machines = asMachines(specs);
    const req = asRequest({ ...raw, runner: "herdr" });
    const home = candidates(req, machines).filter((m) => m.placement.herdrHome);
    const chosen = place(req, machines);

    if (home.length === 0) return;

    expect(home.some((m) => m.id === chosen)).toBe(true);
  }),
);

propTest(
  "otherwise the most lanes win, and the lowest id breaks a tie",
  property(fleet, request, (specs, raw) => {
    const machines = asMachines(specs);
    const req = asRequest(raw);
    const pool = candidates(req, machines);

    const preferred =
      req.runner === "herdr" && pool.some((m) => m.placement.herdrHome)
        ? pool.filter((m) => m.placement.herdrHome)
        : pool;

    const best = Math.max(...preferred.map((m) => m.placement.lanes));

    const expected = preferred
      .filter((m) => m.placement.lanes === best)
      .map((m) => m.id)
      .toSorted()[0];

    expect(place(req, machines)).toBe(expected);
  }),
);

propTest(
  "the answer doesn't depend on the order the machines came in",
  property(fleet, request, (specs, raw) => {
    const machines = asMachines(specs);
    const req = asRequest(raw);

    expect(place(req, machines.toReversed())).toBe(place(req, machines));
    expect(place(req, machines)).toBe(place(req, machines));
  }),
);

const list = gen.array(gen.constantFrom(...ids), {
  minLength: 1,
  maxLength: 4,
});

propTest(
  "a list is followed in its order, and a machine off it is never used unless named",
  property(fleet, request, list, (specs, raw, names) => {
    const machines = asMachines(specs);
    const prefer = [...new Set(names)].map((name) => decodeMachineId(name));

    const req = Object.assign(asRequest({ ...raw, runner: "headless" }), {
      prefer,
    });

    const pool = candidates(req, machines).map((m) => m.id);

    // A named machine is the only candidate, on the list or not
    expect(place(req, machines)).toBe(
      req.machine === undefined
        ? prefer.find((id) => pool.includes(id))
        : pool[0],
    );
  }),
);

propTest(
  "without a list, among equal lanes the fewest live sessions win",
  property(fleet, request, list, (specs, raw, busy) => {
    const machines = asMachines(specs.map((spec) => ({ ...spec, lanes: 2 })));
    const req = asRequest({ ...raw, runner: "headless" });
    const live = new Map<MachineId, number>();

    for (const name of busy) {
      const id = decodeMachineId(name);

      live.set(id, (live.get(id) ?? 0) + 1);
    }

    const expected = candidates(req, machines)
      .map((m) => m.id)
      .toSorted(
        (a, b) => (live.get(a) ?? 0) - (live.get(b) ?? 0) || a.localeCompare(b),
      )[0];

    expect(place(req, machines, live)).toBe(expected);
  }),
);
