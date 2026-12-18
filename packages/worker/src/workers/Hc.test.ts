/**
 * How Upkeep finds another machine among those hc has added, by name
 * ignoring case or else by SSH host, and refuses a missing, doubled or
 * disconnected one in words a person can act on; and that a session on the
 * worker's own machine never goes looking.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Hc } from "@upkeep/api";
import { elsewhere } from "../jobs/launch";
import { hcMachineFor } from "./Hc";
import { WorkerFailed } from "./Panes";

/** Made-up machines: a name, and the host its SSH target names. */
const names = ["box", "lab", "den", "attic"] as const;

const addedGen = gen
  .record({
    name: gen.constantFrom("Box", "LAB", "den", "lab-two", "x-box"),
    host: gen.constantFrom("box", "lab", "den", "shed"),
    user: gen.option(gen.constantFrom("me", "root")),
    domain: gen.option(gen.constantFrom(".lan", ".example.internal")),
    port: gen.option(gen.constantFrom(22, 2222)),
    scheme: gen.bool(),
    state: gen.constantFrom(
      "connected",
      "connected",
      "connecting",
      "needs_login",
      "unreachable",
    ),
  })
  .map((one) => ({
    host: one.host,
    entry: {
      name: one.name,
      target: `${one.scheme ? "ssh://" : ""}${one.user === null ? "" : `${one.user}@`}${one.host}${one.domain ?? ""}${one.port === null ? "" : `:${one.port}`}`,
      host: `${one.host}-core`,
      state: one.state,
    },
  }));

const casings = {
  lower: (name: string) => name,
  upper: (name: string) => name.toUpperCase(),
  title: (name: string) => `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`,
};

type Casing = keyof typeof casings;

const casingGen = gen.constantFrom<Casing>("lower", "upper", "title");

/** Why a lookup failed, or null when it found a machine. */
const failureOf = (found: Hc.Machine | WorkerFailed) =>
  found instanceof WorkerFailed ? found.message : null;

propTest(
  "a machine is found by its name ignoring case, else by its SSH host, and only when it's connected",
  property(
    gen.array(addedGen, { minLength: 0, maxLength: 5 }),
    gen.constantFrom(...names),
    casingGen,
    (drawn, name, how) => {
      const added: Array<Hc.Machine> = drawn.map((one) => one.entry);
      const asked = casings[how](name);

      // What should match, worked out from how each entry was made
      const byName = added.filter((each) => each.name.toLowerCase() === name);
      const byHost = added.filter((_, index) => drawn[index]?.host === name);
      const [one, ...others] = byName.length > 0 ? byName : byHost;

      const found = hcMachineFor(asked, added);
      const failure = failureOf(found);

      if (one === undefined) {
        expect(failure).toContain(asked);
        expect(failure).toContain("hc machine add");

        return;
      }

      if (others.length > 0) {
        expect(failure).toContain("more than one");

        return;
      }

      if (one.state === "needs_login") {
        expect(failure).toContain(`hc machine login ${one.name}`);

        return;
      }

      if (one.state !== "connected") {
        expect(failure).toContain(asked);
        expect(failure).toContain(one.state);

        return;
      }

      // hc gets its own name for the machine, never Upkeep's
      expect(failure).toBeNull();
      expect(found).toEqual(one);
    },
  ),
);

propTest(
  "a session on the worker's own machine opens here, whatever the case of its name",
  property(
    gen.constantFrom(...names),
    casingGen,
    gen.option(gen.constantFrom(...names, "")),
    casingGen,
    (worker, workerCase, machine, machineCase) => {
      const given = machine === null ? null : casings[machineCase](machine);
      const other = elsewhere(casings[workerCase](worker), given);

      // Only another machine is looked up in hc; this one never is
      expect(other).toBe(
        machine === null || machine === "" || machine === worker ? null : given,
      );
    },
  ),
);

test("hc's own name wins over another machine's host", () => {
  const hosted = {
    name: "other",
    target: "me@box.lan",
    host: "box",
    state: "connected",
  };

  const named = {
    name: "Box",
    target: "me@elsewhere.lan",
    host: "elsewhere",
    state: "connected",
  };

  expect(hcMachineFor("box", [hosted, named])).toEqual(named);
});
