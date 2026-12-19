/**
 * Properties of a swapped build's pure decisions: the version it reports reads
 * back as swapped with its commit, a package's never does, a swap is handed
 * back to the package only when git says the package contains it, and a
 * protocol change names exactly the other machines it would refuse.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  buildOf,
  catchUpOf,
  checkoutOf,
  decodeState,
  dropIn,
  encodeState,
  keepFolders,
  PluginSync,
  pluginSyncOf,
  refusedMachines,
  swapPaths,
  swapVersion,
  unitNames,
  units,
  type SwapState,
} from "./swap.ts";

const hex = gen
  .array(gen.int({ min: 0, max: 15 }), { minLength: 40, maxLength: 40 })
  .map((digits) => digits.map((digit) => digit.toString(16)).join(""));

const state = (commit: string, previous?: string): SwapState => {
  const current = {
    commit,
    version: swapVersion("0.0.0", 1, commit),
    folder: `a-${commit.slice(0, 7)}`,
    protocol: 16,
    gitDir: "/repo/.git",
    swappedAt: "2026-12-19T22:00:00.000Z",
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
  "a swap is handed to the package only when the package contains its commit",
  { maxRuns: 100 },
  property(
    hex,
    hex,
    gen.constantFrom(0, 1, 128, undefined),
    (commit, installed, ancestor) => {
      const verdict = catchUpOf(state(commit), installed.slice(0, 7), ancestor);

      expect(verdict._tag).toBe(ancestor === 0 ? "TakeOver" : "Keep");
      expect(catchUpOf(undefined, installed, ancestor)._tag).toBe("NoSwap");
    },
  ),
);

propTest(
  "a package with no commit in its version leaves the swap in place",
  { maxRuns: 20 },
  property(hex, (commit) => {
    expect(catchUpOf(state(commit), undefined, 0)._tag).toBe("Keep");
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
  "the live checkout is fast-forwarded only when it is clean, on main and behind the commit",
  { maxRuns: 100 },
  property(
    gen.constantFrom("main", "feature", ""),
    gen.bool(),
    hex,
    hex,
    gen.constantFrom(0, 1, 128, undefined),
    (branch, dirty, head, commit, ancestor) => {
      const verdict = pluginSyncOf({ branch, dirty, head }, commit, ancestor);
      const movable = branch === "main" && !dirty && head !== commit;

      expect(PluginSync.guards.FastForward(verdict)).toBe(
        movable && ancestor === 0,
      );

      if (branch !== "main" || dirty)
        expect(PluginSync.guards.Leave(verdict)).toBe(true);

      expect(
        PluginSync.guards.Current(
          pluginSyncOf({ branch: "main", dirty: false, head }, head, ancestor),
        ),
      ).toBe(true);
    },
  ),
);

propTest(
  "a usual checkout is found from its git directory, and no other",
  { maxRuns: 20 },
  property(gen.constantFrom("/a/b", "/home/me/repos/upkeep"), (root) => {
    expect(checkoutOf(`${root}/.git`)).toBe(root);
    expect(checkoutOf(`${root}/.git/worktrees/x`)).toBeUndefined();
  }),
);
