/**
 * Property tests of the pure placement rule over generated machines and
 * requests: an answer is never a disconnected machine, one that doesn't take
 * that kind of work, or one missing the runner, a tool or the step; a Herdr
 * runner goes to the `herdrHome` machine whenever it's a candidate; among
 * the rest the most lanes win; there's an answer whenever there's a
 * candidate; and the answer doesn't depend on the order the machines came in.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MachineId } from "@upkeep/api/ids";
import { defaultLoadLimits } from "@upkeep/api/infra/Schema";
import { Machine, type PlaceRequest } from "@upkeep/api/machines/Schema";
import { Schema, Struct, type Types } from "effect";
import { Choice, place, placeWithReason } from "./place.ts";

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
        ? req.machine !== undefined || m.placement.takesRuns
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
  "a wish never lands on a held machine while another it may go to has room, and a need lands nowhere else",
  property(fleet, request, list, list, (specs, raw, names, busy) => {
    const full = new Set<string>(busy);

    const machines = asMachines(specs).map((each) =>
      full.has(each.id)
        ? Object.assign({}, each, { hold: "battery" as const })
        : each,
    );

    const prefer = [...new Set(names)].map((name) => decodeMachineId(name));
    const wish = decodeMachineId(raw.machine ?? "a");

    const req = Object.assign(
      asRequest({ ...raw, kind: "session", runner: "headless", machine: null }),
      { prefer, wish },
    );

    const open = candidates(req, machines)
      .map((m) => m.id)
      .filter((id) => (id === wish || prefer.includes(id)) && !full.has(id));

    const placed = place(req, machines);

    if (open.includes(wish)) expect(placed).toBe(wish);
    else if (open.length === 0) expect(placed).toBeUndefined();
    else expect(open).toContain(placed ?? wish);

    const need = place(Object.assign({}, req, { prefer: [wish] }), machines);

    expect(need).toBe(open.includes(wish) ? wish : undefined);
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

/** A connected machine with two lanes; with `memory` it reports its load. */
const machine = (
  id: string,
  {
    memory,
    processor,
    inUse,
    state = "calm",
    hold,
  }: {
    readonly memory?: number;
    readonly processor?: number;
    readonly inUse?: boolean;
    readonly state?: "calm" | "full" | "stressed";
    readonly hold?: "battery";
  } = {},
): Machine =>
  decodeMachine({
    id,
    version: "1",
    protocol: 32,
    capabilities: {
      os: "linux",
      arch: "x64",
      runners: ["headless"],
      tools: [],
      steps: [],
    },
    placement: {
      lanes: 2,
      takesRuns: true,
      takesSessions: true,
      herdrHome: false,
    },
    connected: true,
    lastSeen: "2026-12-18T12:00:00.000Z",
    startedAt: "2026-12-18T12:00:00.000Z",
    ...(hold !== undefined && { hold }),
    ...(memory !== undefined && {
      load: {
        state,
        since: "2026-12-18T12:00:00.000Z",
        reading: {
          at: "2026-12-18T12:00:00.000Z",
          memory: { used: memory, total: 100 },
          swap: { used: 0, total: 100 },
          loadAverage: 1,
          threads: 10,
          ...(processor !== undefined && { processor }),
          ...(inUse !== undefined && { inUse }),
        },
      },
    }),
  });

const listedOn = (...names: ReadonlyArray<string>): PlaceRequest => ({
  kind: "session",
  prefer: names.map((name) => decodeMachineId(name)),
});

const counted = (entries: Record<string, number>) =>
  new Map(
    Object.entries(entries).map(([id, count]) => [decodeMachineId(id), count]),
  );

test("a full or held machine is passed over for the next on the list; all of them is busy, and none capable is none", () => {
  const full = machine("a", { memory: 90, state: "full" });
  const held = machine("b", { memory: 10, hold: "battery" });
  const free = machine("c", { memory: 50 });

  expect(place(listedOn("a", "b", "c"), [full, held, free])).toBe(free.id);
  expect(placeWithReason(listedOn("a", "b"), [full, held, free])).toEqual(
    Choice.Busy(),
  );
  expect(placeWithReason(listedOn("d"), [full, held, free])).toEqual(
    Choice.None(),
  );

  // A named machine takes it however loaded
  for (const named of [full, held])
    expect(
      place({ kind: "session", machine: named.id }, [full, held, free]),
    ).toBe(named.id);
});

test("without a list the most room wins, and a machine that reports its load before one that doesn't", () => {
  const any: PlaceRequest = { kind: "session" };
  const roomy = machine("c", { memory: 20 });
  const tight = machine("b", { memory: 60 });
  const silent = machine("a");

  expect(place(any, [silent, tight, roomy])).toBe(roomy.id);
  expect(place(any, [silent, tight])).toBe(tight.id);
  expect(place(any, [silent])).toBe(silent.id);

  // Those at work are in the reading; one just given is 15 points of room
  const closer = machine("b", { memory: 30 });

  expect(place(any, [closer, roomy], counted({ c: 3 }))).toBe(roomy.id);
  expect(place(any, [closer, roomy], new Map(), counted({ c: 1 }))).toBe(
    closer.id,
  );

  // In use, its limits are 10 points lower and the load's room smaller
  const used = machine("a", { memory: 20, inUse: true });

  const limits = Struct.assign(defaultLoadLimits, {
    machines: { [used.id]: { inUse: { memory: 65, processorWaiting: 15 } } },
  });

  expect(place(any, [used, tight, roomy], new Map(), new Map(), limits)).toBe(
    roomy.id,
  );
});

test("sessions just given to a machine spread the next ones, and cap a burst on the first of a list", () => {
  const first = machine("a", { memory: 10 });
  const second = machine("b", { memory: 10 });

  const given = (request: PlaceRequest, reserved: Record<string, number>) =>
    place(request, [first, second], new Map(), counted(reserved));

  expect(given({ kind: "session" }, {})).toBe(first.id);
  expect(given({ kind: "session" }, { a: 1 })).toBe(second.id);
  // One given leaves it a session's room short, so the list no longer decides
  expect(given(listedOn("a", "b"), { a: 1 })).toBe(second.id);
  expect(given(listedOn("a", "b"), { b: 2 })).toBe(first.id);
  expect(
    placeWithReason(listedOn("a"), [first], new Map(), counted({ a: 2 })),
  ).toEqual(Choice.Busy());

  // Someone at it changes nothing: as many at once as its lanes
  const used = machine("a", { memory: 10, inUse: true });
  const one = counted({ a: 1 });

  expect(place(listedOn("a"), [used], new Map(), one)).toBe(used.id);

  // With limits of its own for that, one at a time
  expect(
    placeWithReason(
      listedOn("a"),
      [used],
      new Map(),
      one,
      Struct.assign(defaultLoadLimits, {
        machines: { [used.id]: { inUse: {} } },
      }),
    ),
  ).toEqual(Choice.Busy());
});

test("the most room wins over a list's order, which decides between close ones, and a busier processor has less", () => {
  const busy = machine("a", { memory: 30, processor: 73 });
  const idle = machine("b", { memory: 30, processor: 19 });
  const near = machine("c", { memory: 30, processor: 30 });

  expect(place(listedOn("a", "b"), [busy, idle])).toBe(idle.id);
  expect(place(listedOn("c", "b"), [idle, near])).toBe(near.id);
});
