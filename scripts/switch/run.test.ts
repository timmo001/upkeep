/**
 * The runbook's runner and its steps: a step whose check passes is skipped, a
 * step that ran must pass its check afterwards, a failed step stops the run
 * and a rerun resumes there, and a dry run of the real steps prints every
 * command and runs none. The steps that touch machines are driven through the
 * dry run, not through fakes; only the waits are driven over a fake machine
 * whose sleeps return at once, to show they poll and stop where they should.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { coordinatorsLive, handoversOf } from "./08-coordinators.ts";
import { importsThatAreOn } from "./09-bring-back.ts";
import { integrityOk } from "./03-backup.ts";
import { importStore, unbalanced } from "./05-import.ts";
import { inOrder, updateMachines } from "./07-machines.ts";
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
  type Ran,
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

/** A live context over a fake machine: each command is answered by `answer`, and sleeps are recorded, never waited. */
const live = (
  answer: (shown: string) => Ran,
  config: Config = placeholderConfig,
) => {
  const calls: Array<string> = [];
  const sleeps: Array<number> = [];

  const ctx = makeContext({
    dry: false,
    config,
    facts: {},
    say: () => {},
    exec: async (argv) => {
      const shown = argv.join(" ");

      calls.push(shown);

      return answer(shown);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  return { ctx, calls, sleeps };
};

const ok = (stdout = ""): Ran => ({ code: 0, stdout });

const listed = (ids: ReadonlyArray<string>) =>
  ok(JSON.stringify(ids.map((id) => ({ id, connected: true }))));

const everyMachine = placeholderConfig.machines.map((machine) => machine.id);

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

  test("the rollback prints its seven steps and runs nothing", async () => {
    const { lines, outcome } = await dryRun(rollbackSteps);

    expect(outcome.failed).toBeUndefined();
    expect(outcome.ran).toHaveLength(7);
    expect(lines.some((text) => text.includes("reset --hard pre-switch"))).toBe(
      true,
    );
  });

  test("step 5 updates the server's binary after stopping it and before the import", async () => {
    const { lines } = await dryRun([importStore]);

    const stop = lines.indexOf(
      "   $ [server] systemctl --user stop upkeep-server.service",
    );
    const update = lines.indexOf('   $ [server] "<update command>"');
    const imported = lines.findIndex((text) => text.includes(" import "));

    expect(stop).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(stop);
    expect(imported).toBeGreaterThan(update);
  });

  test("the workers are restarted, not started, in the cut and the rollback", async () => {
    for (const steps of [cut, rollbackSteps]) {
      const { lines } = await dryRun(steps);

      expect(lines).toContain(
        "   $ [desktop] systemctl --user restart upkeep-worker.service",
      );
      expect(
        lines.some((text) =>
          text.includes("--user start upkeep-worker.service"),
        ),
      ).toBe(false);
    }
  });

  test("the rollback waits for the reverted package before it updates the server", async () => {
    const { lines } = await dryRun(rollbackSteps);

    const asked = lines.findIndex((text) =>
      text.includes("<commands.revertPackageCheck>"),
    );
    const update = lines.indexOf('   $ [server] "<update command>"');

    expect(asked).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(asked);
  });

  test("no private value is in the placeholders", async () => {
    const { lines } = await dryRun(cut);

    expect(lines.join("\n")).not.toMatch(
      /\/home\/|\.ts\.net|\b\d{1,3}(\.\d{1,3}){3}\b/,
    );
  });
});

describe("the waits, over a fake machine that never sleeps", () => {
  const rollbackStep = (id: string) => {
    const found = rollbackSteps.find((step) => step.id.startsWith(id));

    if (found === undefined) throw new Error(`no rollback step ${id}`);

    return found;
  };

  test("step 7 always pulls and builds the plugin, and updates only a binary that isn't on the protocol", async () => {
    const { ctx, calls } = live((shown) => {
      if (shown.endsWith(" upkeep ops"))
        return ok(
          shown.startsWith("ssh <laptop>") ? "protocol 14\n" : "protocol 15\n",
        );

      if (shown.endsWith(" upkeep machines list")) return listed(everyMachine);

      return ok();
    });

    await updateMachines.action(ctx);

    for (const id of everyMachine) {
      expect(calls).toContain(
        `ssh <${id}> git -C <${id} plugin checkout> pull --ff-only`,
      );
      expect(calls).toContain(
        `ssh <${id}> mise -C <${id} plugin checkout> run build`,
      );
      expect(calls).toContain(
        `ssh <${id}> systemctl --user restart upkeep-worker.service`,
      );
    }

    expect(calls.filter((shown) => shown.endsWith("<update command>"))).toEqual(
      ["ssh <laptop> <update command>"],
    );
  });

  test("step 7 waits for every machine to connect, every two seconds", async () => {
    let asked = 0;

    const { ctx, sleeps } = live((shown) => {
      if (shown.endsWith(" upkeep ops")) return ok("protocol 15\n");

      if (shown.endsWith(" upkeep machines list")) {
        asked += 1;

        return listed(asked < 3 ? ["server"] : everyMachine);
      }

      return ok();
    });

    await updateMachines.action(ctx);

    expect(asked).toBe(3);
    expect(sleeps).toEqual([2000, 2000]);
    expect((await updateMachines.check(ctx)).done).toBe(true);
  });

  test("step 7's wait is bounded to 30 seconds, and its check then says who's missing", async () => {
    let asked = 0;

    const { ctx, sleeps } = live((shown) => {
      if (shown.endsWith(" upkeep ops")) return ok("protocol 15\n");

      if (shown.endsWith(" upkeep machines list")) {
        asked += 1;

        return listed(["server"]);
      }

      return ok();
    });

    await updateMachines.action(ctx);

    expect(asked).toBe(15);
    expect(sleeps).toHaveLength(14);
    expect(sleeps.every((ms) => ms === 2000)).toBe(true);
    expect(await updateMachines.check(ctx)).toEqual(
      notDone("nas isn't listed as connected"),
    );
  });

  test("the rollback waits for the reverted package to be published", async () => {
    let asked = 0;

    const { ctx, sleeps } = live(
      (shown) => {
        if (shown === "package-check") {
          asked += 1;

          return { code: asked < 3 ? 1 : 0, stdout: "" };
        }

        return ok();
      },
      {
        ...placeholderConfig,
        commands: { revertPackageCheck: ["package-check"] },
      },
    );

    const step = rollbackStep("r4-published");

    expect((await step.check(ctx)).done).toBe(false);

    await step.action(ctx);

    expect(sleeps).toEqual([30000]);
    expect((await step.check(ctx)).done).toBe(true);
  });
});

describe("the helpers", () => {
  test("the backup's integrity check passes only on one row that says ok", () => {
    expect(integrityOk('[{"integrity_check":"ok"}]')).toBe(true);
    expect(integrityOk('[{"integrity_check":"broken"}]')).toBe(false);
    expect(
      integrityOk(
        JSON.stringify([
          { integrity_check: "*** in database main ***" },
          { integrity_check: "Page 5 is never used" },
        ]),
      ),
    ).toBe(false);
    expect(
      integrityOk('[{"integrity_check":"ok"},{"integrity_check":"ok"}]'),
    ).toBe(false);
    expect(integrityOk('[{"integrity_check":"ok","extra":"ok"}]')).toBe(false);
    expect(integrityOk("ok")).toBe(false);
    expect(integrityOk("[]")).toBe(false);
  });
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
