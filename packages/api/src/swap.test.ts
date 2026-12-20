/**
 * Properties of a swapped build's pure decisions: the version it reports reads
 * back as swapped with its commit, a package's never does, a swap is handed
 * back to the package only when git says the package contains it, and a
 * protocol change names exactly the other machines it would refuse.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  buildOf,
  catchUpOf,
  CatchUp,
  checkoutOf,
  containmentOf,
  decodeState,
  dropIn,
  encodeState,
  isContained,
  isNamedFresh,
  keepFolders,
  PluginSync,
  pluginSyncOf,
  ProtocolCheck,
  protocolCheckOf,
  protocolOf,
  refusedMachines,
  sameSwap,
  swapPaths,
  swapVersion,
  unitNames,
  units,
  workerStepsOf,
  type SwapState,
} from "./swap.ts";

const hex = gen
  .array(gen.int({ min: 0, max: 15 }), { minLength: 40, maxLength: 40 })
  .map((digits) => digits.map((digit) => digit.toString(16)).join(""));

const state = (
  commit: string,
  previous?: string,
  swappedAt = "2026-12-19T22:00:00.000Z",
): SwapState => {
  const current = {
    commit,
    version: swapVersion("0.0.0", 1, commit),
    folder: `a-${commit.slice(0, 7)}`,
    protocol: 16,
    gitDir: "/repo/.git",
    swappedAt,
  };

  if (previous === undefined) return current;

  return {
    ...current,
    previous: {
      commit: previous,
      version: swapVersion("0.0.0", 0, previous),
      folder: `a-${previous.slice(0, 7)}`,
      protocol: 16,
    },
  };
};

propTest(
  "a swapped build's version reads back as swapped with its short commit",
  { maxRuns: 100 },
  property(hex, gen.int({ min: 0, max: 100_000 }), (commit, count) => {
    expect(buildOf(swapVersion("0.0.0", count, commit))).toEqual({
      commit: commit.slice(0, 7),
      swapped: true,
    });
  }),
);

propTest(
  "a package's version, with or without its release, never reads as swapped",
  { maxRuns: 100 },
  property(hex, gen.int({ min: 0, max: 100_000 }), (commit, count) => {
    const version = `0.0.0.r${count}.g${commit.slice(0, 7)}`;

    expect(buildOf(version)).toEqual({
      commit: commit.slice(0, 7),
      swapped: false,
    });
    expect(buildOf(`upkeep v${version}`)?.swapped).toBe(false);
    expect(buildOf(`${version}-1`)?.swapped).toBe(false);
  }),
);

propTest(
  "a version with no commit in it is no build",
  { maxRuns: 30 },
  property(
    gen.constantFrom("dev", "0.86.0", "v1.2.3", "stand-in", ""),
    (version) => {
      expect(buildOf(version)).toBeUndefined();
    },
  ),
);

propTest(
  "a swap is handed to the package only when it is an ancestor of it or patch-equivalent to it",
  { maxRuns: 100 },
  property(
    hex,
    hex,
    gen.constantFrom(0, 1, 128, undefined),
    gen.constantFrom("", "- a\n- b\n", "+ a\n- b\n", undefined),
    (commit, installed, ancestor, cherry) => {
      const containment = containmentOf(ancestor, cherry);

      const verdict = catchUpOf(
        state(commit),
        installed.slice(0, 7),
        containment,
      );

      const contained =
        ancestor === 0 || (cherry !== undefined && !cherry.includes("+"));

      expect(verdict._tag).toBe(contained ? "TakeOver" : "Keep");
      expect(isContained(containment)).toBe(contained);
      expect(catchUpOf(undefined, installed, containment)._tag).toBe("NoSwap");
    },
  ),
);

test("a kept swap says which test failed", () => {
  const why = (ancestor: number | undefined, cherry: string | undefined) => {
    const verdict = catchUpOf(
      state("a".repeat(40)),
      "bbbbbbb",
      containmentOf(ancestor, cherry),
    );

    return CatchUp.guards.Keep(verdict) ? verdict.why : "";
  };

  expect(why(1, "+ x\n- y\n+ z\n")).toContain(
    "isn't an ancestor, and 2 of its commits aren't patch-equivalent",
  );
  expect(why(1, undefined)).toContain("couldn't tell");
  expect(why(undefined, undefined)).toContain("couldn't tell");
});

propTest(
  "a package with no commit in its version leaves the swap in place",
  { maxRuns: 20 },
  property(hex, (commit) => {
    expect(
      catchUpOf(state(commit), undefined, containmentOf(0, undefined))._tag,
    ).toBe("Keep");
  }),
);

propTest(
  "the machines a protocol would refuse are the others on another protocol",
  { maxRuns: 100 },
  property(
    gen.int({ min: 1, max: 5 }),
    gen.array(
      gen.record({
        id: gen.constantFrom("a", "b", "c", "d"),
        protocol: gen.int({ min: 1, max: 5 }),
      }),
      { minLength: 0, maxLength: 6 },
    ),
    (next, machines) => {
      const refused = refusedMachines(next, "a", machines);

      expect(refused.includes("a")).toBe(false);

      for (const machine of machines) {
        if (machine.protocol === next && machine.id !== "a")
          expect(refused.includes(machine.id)).toBe(
            machines.some(
              (other) => other.id === machine.id && other.protocol !== next,
            ),
          );

        if (machine.id !== "a" && machine.protocol !== next)
          expect(refused).toContain(machine.id);
      }
    },
  ),
);

propTest(
  "a swap's state reads back as written, and keeps its own folder and the previous one",
  { maxRuns: 50 },
  property(hex, hex, (commit, previous) => {
    const written = state(commit, previous);

    expect(decodeState(encodeState(written))).toEqual(written);
    expect(keepFolders(written)).toEqual([
      written.folder,
      `a-${previous.slice(0, 7)}`,
    ]);
    expect(keepFolders(undefined)).toEqual([]);
  }),
);

propTest(
  "each unit's drop-in clears the package's ExecStart and runs the binary with its own command",
  { maxRuns: 20 },
  property(gen.constantFrom(...unitNames), (unit) => {
    const lines = dropIn(unit, "/lib/x/upkeep").split("\n");
    const start = lines.indexOf("ExecStart=");

    expect(lines[start + 1]).toBe(
      `ExecStart=/lib/x/upkeep ${units[unit].command}`,
    );
    expect(swapPaths("/home/me").dropIn(unit)).toBe(
      `/home/me/.config/systemd/user/${units[unit].name}.d/swap.conf`,
    );
  }),
);

propTest(
  "the live checkout is fast-forwarded only when it is clean, on main, behind the commit and the commit is on origin/main",
  { maxRuns: 100 },
  property(
    gen.constantFrom("main", "feature", ""),
    gen.bool(),
    hex,
    hex,
    gen.constantFrom(0, 1, 128, undefined),
    gen.constantFrom(0, 1, 128, undefined),
    (branch, dirty, head, commit, ancestor, published) => {
      const verdict = pluginSyncOf(
        { branch, dirty, head },
        commit,
        ancestor,
        published,
      );

      const movable = branch === "main" && !dirty && head !== commit;

      expect(PluginSync.guards.FastForward(verdict)).toBe(
        movable && ancestor === 0 && published === 0,
      );

      if (branch !== "main" || dirty)
        expect(PluginSync.guards.Leave(verdict)).toBe(true);

      if (movable && published !== 0)
        expect(PluginSync.guards.Leave(verdict)).toBe(true);

      expect(
        PluginSync.guards.Current(
          pluginSyncOf(
            { branch: "main", dirty: false, head },
            head,
            ancestor,
            published,
          ),
        ),
      ).toBe(true);
    },
  ),
);

propTest(
  "a checkout is never moved to a commit that isn't on origin/main, and says so",
  { maxRuns: 50 },
  property(
    hex,
    hex,
    gen.constantFrom(1, 128, undefined),
    (head, commit, published) => {
      const verdict = pluginSyncOf(
        { branch: "main", dirty: false, head },
        commit,
        0,
        published,
      );

      expect(PluginSync.guards.Leave(verdict)).toBe(head !== commit);

      if (PluginSync.guards.Leave(verdict))
        expect(verdict.why).toContain("origin/main");
    },
  ),
);

propTest(
  "a worker that is active is drained, and any other state is restarted, a failed one reset first",
  { maxRuns: 50 },
  property(
    gen.constantFrom(
      "active",
      "activating",
      "inactive",
      "failed",
      "deactivating",
      "reloading",
      "",
    ),
    (active) => {
      const steps = workerStepsOf(active);

      expect(steps.at(-1)?.[0]).toBe(
        active === "active" ? "reload" : "restart",
      );
      expect(steps.some((step) => step[0] === "reset-failed")).toBe(
        active !== "active",
      );
      expect(steps.every((step) => step.at(-1) === units.worker.name)).toBe(
        true,
      );
    },
  ),
);

propTest(
  "the protocol check passes only when both sides are known and equal; an unknown side is never a pass",
  { maxRuns: 100 },
  property(
    gen.constantFrom(14, 15, 16, undefined),
    gen.constantFrom(14, 15, 16, undefined),
    (next, live) => {
      const check = protocolCheckOf(next, live, "a", [
        { id: "a", protocol: 15 },
        { id: "b", protocol: 15 },
      ]);

      expect(ProtocolCheck.guards.Match(check)).toBe(
        next !== undefined && next === live,
      );
      expect(ProtocolCheck.guards.Unknown(check)).toBe(
        next === undefined || live === undefined,
      );

      if (ProtocolCheck.guards.Change(check))
        expect(check.refused).toEqual(next === 15 ? [] : ["b"]);
    },
  ),
);

propTest(
  "only the check that was asked for, passed, makes a build fresh",
  { maxRuns: 50 },
  property(
    gen.constantFrom("Fresh", "Stale"),
    gen.constantFrom("mise run check", "ci:Deploy docs", "ci:CI"),
    gen.constantFrom("passed", "failed", "running"),
    (tag, name, state) => {
      expect(
        isNamedFresh({ _tag: tag, check: { name, state } }, "mise run check"),
      ).toBe(
        tag === "Fresh" && name === "mise run check" && state === "passed",
      );
    },
  ),
);

propTest(
  "a swap is the same swap only with its commit, folder and time",
  { maxRuns: 50 },
  property(hex, hex, (a, b) => {
    expect(sameSwap(state(a), state(a))).toBe(true);
    expect(sameSwap(state(a), state(b))).toBe(a === b);
    expect(sameSwap(state(a), state(a, undefined, "later"))).toBe(false);
    expect(sameSwap(state(a), undefined)).toBe(false);
    expect(sameSwap(undefined, undefined)).toBe(false);
  }),
);

propTest(
  "a protocol is read from the source that declares it",
  { maxRuns: 20 },
  property(gen.int({ min: 1, max: 999 }), (n) => {
    expect(protocolOf(`export const protocol = ${n};\n`)).toBe(n);
    expect(protocolOf("export const other = 1;")).toBeUndefined();
  }),
);

propTest(
  "a usual checkout is found from its git directory, and no other",
  { maxRuns: 20 },
  property(gen.constantFrom("/a/b", "/home/me/repos/upkeep"), (root) => {
    expect(checkoutOf(`${root}/.git`)).toBe(root);
    expect(checkoutOf(`${root}/.git/worktrees/x`)).toBeUndefined();
  }),
);
