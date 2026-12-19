/**
 * The runbook's runner and its steps: a step whose check passes is skipped, a
 * step that ran must pass its check afterwards, a failed step stops the run
 * and a rerun resumes there, and a dry run of the real steps prints every
 * command and runs none. The steps that touch machines are driven through the
 * dry run, not through fakes.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { coordinatorsLive, handoversOf } from "./08-coordinators.ts";
import { importsThatAreOn } from "./09-bring-back.ts";
import { unbalanced } from "./05-import.ts";
import { inOrder } from "./07-machines.ts";
import { rollbackSteps } from "./rollback.ts";
import {
  cut,
  fileStore,
  makeContext,
  runSteps,
  type State,
  type Store,
} from "./run.ts";
import {
  type Check,
  type Config,
  type Step,
  StepFailed,
  fill,
  isDone,
  notDone,
  parseConfig,
  placeholderConfig,
} from "./step.ts";

const memory = (initial: State = { steps: {}, facts: {} }) => {
  let state = initial;

  const store: Store = {
    load: async () => state,
    save: async (next) => {
      state = next;
    },
  };

  return { store, saved: () => state };
};

const refuse = async () => {
  throw new Error("a dry run must not run a command");
};

const context = (dry: boolean, lines: Array<string> = []) =>
  makeContext({
    dry,
    config: placeholderConfig,
    facts: {},
    say: (text) => lines.push(text),
    exec: refuse,
  });

/** A step whose work is a flag in a world the test holds. */
const flagStep = (
  id: string,
  world: Record<string, boolean>,
  calls: Array<string>,
  options: { readonly fails?: boolean; readonly noEffect?: boolean } = {},
): Step => ({
  id,
  title: id,
  check: async (): Promise<Check> =>
    world[id] === true ? isDone("flag set") : notDone("flag not set"),
  action: async () => {
    calls.push(id);

    if (options.fails === true) throw new StepFailed(`${id} failed`);

    if (options.noEffect !== true) world[id] = true;
  },
});

describe("the runner", () => {
  test("a step whose check passes is skipped", async () => {
    const world = { a: true, b: false };
    const calls: Array<string> = [];

    const outcome = await runSteps(
      [flagStep("a", world, calls), flagStep("b", world, calls)],
      { ctx: context(false), store: memory().store },
    );

    expect(calls).toEqual(["b"]);
    expect(outcome.skipped).toEqual(["a"]);
    expect(outcome.ran).toEqual(["b"]);
    expect(outcome.failed).toBeUndefined();
  });

  test("a step that ran but doesn't pass its check stops the run", async () => {
    const world = { a: false, b: false };
    const calls: Array<string> = [];

    const outcome = await runSteps(
      [
        flagStep("a", world, calls, { noEffect: true }),
        flagStep("b", world, calls),
      ],
      { ctx: context(false), store: memory().store },
    );

    expect(outcome.failed?.id).toBe("a");
    expect(outcome.failed?.message).toContain("its check still says");
    expect(calls).toEqual(["a"]);
  });

  test("a failed step stops the run, and a rerun resumes there", async () => {
    const world = { a: false, b: false, c: false };
    const calls: Array<string> = [];
    const kept = memory();

    const first = await runSteps(
      [
        flagStep("a", world, calls),
        flagStep("b", world, calls, { fails: true }),
        flagStep("c", world, calls),
      ],
      { ctx: context(false), store: kept.store },
    );

    expect(first.failed).toEqual({ id: "b", message: "b failed" });
    expect(calls).toEqual(["a", "b"]);
    expect(Object.keys(kept.saved().steps)).toEqual(["a"]);

    calls.length = 0;

    const second = await runSteps(
      [
        flagStep("a", world, calls),
        flagStep("b", world, calls),
        flagStep("c", world, calls),
      ],
      { ctx: context(false), store: kept.store },
    );

    expect(second.failed).toBeUndefined();
    expect(second.skipped).toEqual(["a"]);
    expect(calls).toEqual(["b", "c"]);
  });

  test("what a step learned is kept for the next run", async () => {
    const kept = memory();

    const learns: Step = {
      id: "learn",
      title: "learn",
      check: async (ctx) =>
        ctx.facts["hash"] === "abc" ? isDone("known") : notDone("unknown"),
      action: async (ctx) => {
        ctx.facts["hash"] = "abc";
      },
    };

    await runSteps([learns], { ctx: context(false), store: kept.store });

    expect(kept.saved().facts).toEqual({ hash: "abc" });

    const again = context(false);
    const outcome = await runSteps([learns], { ctx: again, store: kept.store });

    expect(outcome.skipped).toEqual(["learn"]);
    expect(again.facts["hash"]).toBe("abc");
  });

  test("the state is a JSON file", async () => {
    const dir = await mkdtemp(`${tmpdir()}/upkeep-switch-`);

    try {
      const store = fileStore(`${dir}/nested/state.json`);

      expect(await store.load()).toEqual({ steps: {}, facts: {} });

      await store.save({ steps: { a: "now" }, facts: { k: "v" } });

      expect(await store.load()).toEqual({
        steps: { a: "now" },
        facts: { k: "v" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the steps in a dry run", () => {
  const dryRun = async (steps: ReadonlyArray<Step>) => {
    const lines: Array<string> = [];
    const kept = memory();

    const outcome = await runSteps(steps, {
      ctx: context(true, lines),
      store: kept.store,
    });

    return { lines, outcome, saved: kept.saved() };
  };

  test("the cut prints its nine steps in order and runs nothing", async () => {
    const { lines, outcome, saved } = await dryRun(cut);

    expect(outcome.failed).toBeUndefined();
    expect(outcome.ran).toEqual([
      "01-idle",
      "02-pause",
      "03-backup",
      "04-merge-release",
      "05-import",
      "06-land-wiki",
      "07-machines",
      "08-coordinators",
      "09-bring-back",
    ]);

    // Step one has nothing to run: it only asks, and fails a live run that isn't idle
    const headers = lines.filter((text) => text.startsWith("\n== "));

    expect(headers).toHaveLength(9);
    expect(lines.some((text) => text.startsWith("   $ "))).toBe(true);
    expect(saved).toEqual({ steps: {}, facts: {} });
  });

  test("a dry run of the cut shows the machines' commands through their prefix", async () => {
    const { lines } = await dryRun(cut);

    expect(lines).toContain(
      "   $ [server] systemctl --user stop upkeep-server.service",
    );
    expect(
      lines.filter((text) => text.includes("[desktop]")).length,
    ).toBeGreaterThan(0);
  });

  test("the rollback prints its six steps and runs nothing", async () => {
    const { lines, outcome } = await dryRun(rollbackSteps);

    expect(outcome.failed).toBeUndefined();
    expect(outcome.ran).toHaveLength(6);
    expect(lines.some((text) => text.includes("reset --hard pre-switch"))).toBe(
      true,
    );
  });

  test("no private value is in the placeholders", async () => {
    const { lines } = await dryRun(cut);

    expect(lines.join("\n")).not.toMatch(
      /\/home\/|\.ts\.net|\b\d{1,3}(\.\d{1,3}){3}\b/,
    );
  });
});

describe("the helpers", () => {
  test("the configuration is checked", () => {
    expect(() => parseConfig(null)).toThrow(StepFailed);
    expect(() => parseConfig({})).toThrow(StepFailed);

    const machine = {
      id: "machine-a",
      run: [],
      plugin: "/plugin",
      opencode: "opencode.service",
      update: ["true"],
    };

    const config: Config = parseConfig({
      upkeep: "/upkeep",
      slug: "owner/upkeep",
      wikiDir: "/wiki",
      stateDir: "/state",
      backupDir: "/backup",
      server: machine,
      nas: machine,
      machines: [machine, { ...machine, id: "machine-b", last: true }],
      overlay: "/overlay.json",
      commands: { idle: ["true"] },
    });

    expect(config.protocol).toBe(15);
    expect(config.commands.idle).toEqual(["true"]);
    expect(config.machines[1]?.last).toBe(true);
  });

  test("a command is filled with the paths the runbook chose", () => {
    expect(
      fill(["restore", "{backup}", "{unknown}"], { backup: "/b" }),
    ).toEqual(["restore", "/b", "{unknown}"]);
  });

  test("a ledger balances only when every table does", () => {
    const line = (table: string, rows: number, imported: number) => ({
      table,
      rows,
      imported,
      rolledUp: 0,
      exported: 0,
      dropped: 0,
    });

    expect(
      unbalanced(JSON.stringify([line("a", 3, 3), line("b", 0, 0)])),
    ).toEqual([]);
    expect(
      unbalanced(JSON.stringify([line("a", 3, 3), line("b", 4, 3)])),
    ).toEqual(["b (1)"]);
    expect(unbalanced("not json")).toBeUndefined();
    expect(unbalanced("[]")).toBeUndefined();
  });

  test("the machine marked last is updated last", () => {
    const machine = (id: string, last?: boolean) => ({
      id,
      run: [],
      plugin: "",
      opencode: "",
      update: [],
      ...(last === true ? { last } : {}),
    });

    expect(
      inOrder([
        machine("desktop", true),
        machine("laptop"),
        machine("nas"),
      ]).map((each) => each.id),
    ).toEqual(["laptop", "nas", "desktop"]);
  });

  test("the coordinators with a live session, the handovers and the imports that are on are read from the outputs", () => {
    expect(
      coordinatorsLive(
        JSON.stringify([
          { role: "coordinator", owner: { coordinator: "general" } },
          { role: "worker", owner: { coordinator: "upkeep" } },
        ]),
      ),
    ).toEqual(new Set(["general"]));

    expect(
      handoversOf(
        JSON.stringify({ handovers: { general: "carry on", upkeep: "" } }),
      ),
    ).toEqual(new Map([["general", "carry on"]]));

    expect(
      importsThatAreOn(
        JSON.stringify([
          { enabled: true, definition: { id: "a", source: "grok-build" } },
          { enabled: true, definition: { id: "b" } },
          { enabled: false, definition: { id: "c", source: "suggested" } },
        ]),
      ),
    ).toEqual(["a"]);
  });
});
