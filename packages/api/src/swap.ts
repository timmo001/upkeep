/**
 * A swapped build: a tested branch build put live on a machine in place of its
 * package, without touching pacman's files. `live:swap` (the repository's
 * `scripts/live/`) writes the state and the systemd drop-ins described here,
 * and the `machine-stages` step reads the same state to hand the machine back
 * to the package once the package contains the swapped commit. This module is
 * pure: the names, the paths, the drop-in text, the version a swapped build
 * reports and the decisions that follow from them.
 */
import { Predicate, Schema } from "effect";

/** What a swapped build's version ends with, so `upkeep status` can tell it from a package's. */
export const swapMark = "-swap";

/** A package's version carries the commit it was built from, such as `0.0.0.r1477.gd23b569`. */
const commitInVersion = /\.g([0-9a-f]{7,40})(-swap)?(?:-\d+)?$/;

/** The version a swapped build reports: the package's own shape, marked. */
export const swapVersion = (base: string, count: number, commit: string) =>
  `${base}.r${count}.g${commit.slice(0, 7)}${swapMark}`;

/** The commit a version or `upkeep --version` line was built from, and whether it's a swapped build. */
export const buildOf = (text: string) => {
  const found = commitInVersion.exec(text.trim());

  return found === null || found[1] === undefined
    ? undefined
    : { commit: found[1], swapped: found[2] !== undefined };
};

/**
 * How a build reads to a person: `r1860` for a package version such as
 * `0.0.0.r1860.gd23b569` (the count of commits it was built from), marked
 * `(swapped)` when it is a build put live by hand; any other version as it is.
 */
export const revisionOf = (version: string) => {
  const found = /\.r(\d+)\./.exec(version);
  const label = found?.[1] === undefined ? version : `r${found[1]}`;

  return buildOf(version)?.swapped === true ? `${label} (swapped)` : label;
};

/**
 * Whether two versions are one build: built from the same commit, so a swapped
 * build and the package of that commit match. A version with no commit in it
 * matches only the same text.
 */
export const sameBuild = (a: string, b: string) => {
  const left = buildOf(a)?.commit;
  const right = buildOf(b)?.commit;

  return left === undefined || right === undefined
    ? a === b
    : left.startsWith(right) || right.startsWith(left);
};

const Build = Schema.Struct({
  /** The full commit it was built from. */
  commit: Schema.String,
  version: Schema.String,
  /** The folder under `swapPaths(...).dir` that holds its `upkeep`. */
  folder: Schema.String,
  /** The protocol it speaks, for the check before a swap and a rollback. */
  protocol: Schema.Int,
});

export interface Build extends Schema.Schema.Type<typeof Build> {}

/** `swap.json`: the build that's live, and the one before it, kept for a rollback. */
export const SwapState = Schema.Struct({
  ...Build.fields,
  /** The repository's git directory, for asking whether a package contains the commit. */
  gitDir: Schema.String,
  swappedAt: Schema.String,
  previous: Schema.optionalKey(Build),
});

export interface SwapState extends Schema.Schema.Type<typeof SwapState> {}

export const decodeState = Schema.decodeUnknownSync(
  Schema.fromJsonString(SwapState),
);

export const encodeState = Schema.encodeSync(
  Schema.fromJsonString(SwapState, { space: 2 }),
);

export const units = {
  server: { name: "upkeep-server.service", command: "serve" },
  worker: { name: "upkeep-worker.service", command: "worker" },
} as const;

export type Unit = keyof typeof units;

export const unitNames: ReadonlyArray<Unit> = ["server", "worker"];

/** Where a machine keeps swapped builds, their state and log, and the drop-ins that point its units at one. */
export const swapPaths = (home: string) => {
  const dir = `${home}/.local/lib/upkeep`;
  const unitDir = `${home}/.config/systemd/user`;

  return {
    dir,
    state: `${dir}/swap.json`,
    log: `${dir}/swap.log`,
    /** Held by `live:swap`, `live:rollback` and the first-party stage's catch-up while they change the swap. */
    lock: `${dir}/swap.lock`,
    binary: (folder: string) => `${dir}/${folder}/upkeep`,
    dropIn: (unit: Unit) => `${unitDir}/${units[unit].name}.d/swap.conf`,
  } as const;
};

/** The drop-in that points a unit at a swapped binary; the empty `ExecStart=` clears the package's. */
export const dropIn = (unit: Unit, binary: string) =>
  [
    "# Written by `mise run live:swap`; removed by `live:rollback`, or by the",
    "# first-party stage once the package contains the swapped commit.",
    "[Service]",
    "ExecStart=",
    `ExecStart=${binary} ${units[unit].command}`,
    "",
  ].join("\n");

/** The folders of `dir` that a state still needs: its build and the one before. */
export const keepFolders = (state: SwapState | undefined) =>
  state === undefined
    ? []
    : [
        state.folder,
        ...(state.previous === undefined ? [] : [state.previous.folder]),
      ];

/** The protocol a `protocol.ts` source declares. */
export const protocolOf = (source: string) => {
  const found = /export const protocol = (\d+);/.exec(source)?.[1];

  return found === undefined ? undefined : Number(found);
};

/** Whether one swap is the other: the same build put live at the same time. */
export const sameSwap = (a: SwapState | undefined, b: SwapState | undefined) =>
  a !== undefined &&
  b !== undefined &&
  a.commit === b.commit &&
  a.folder === b.folder &&
  a.swappedAt === b.swappedAt;

/** What `checks.fresh` answers that matters here: whether it is fresh, and the check that made it so. */
export const FreshAnswer = Schema.Struct({
  _tag: Schema.String,
  check: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, state: Schema.String }),
  ),
});

export type FreshAnswer = typeof FreshAnswer.Type;

export const decodeFreshAnswer = Schema.decodeUnknownSync(FreshAnswer);

/** Whether `checks.fresh` answered with a pass of the check that was asked for, not another check that happened to pass. */
export const isNamedFresh = (answer: FreshAnswer, name: string) =>
  answer.check?.name === name &&
  answer.check.state === "passed" &&
  Predicate.isTagged(answer, "Fresh");

/** The units' active states a worker can be in, and what brings it up on a new binary in each. */
export const workerStepsOf = (
  active: string,
): ReadonlyArray<ReadonlyArray<string>> =>
  active === "active"
    ? [["reload", units.worker.name]]
    : [
        ["reset-failed", units.worker.name],
        ["restart", units.worker.name],
      ];

/**
 * Whether a build and the live server speak the same protocol. Not knowing
 * either side is a result of its own, never a pass.
 */
export const ProtocolCheck = Schema.TaggedUnion({
  Match: {},
  Change: { live: Schema.Int, refused: Schema.Array(Schema.String) },
  Unknown: { why: Schema.String },
});

export type ProtocolCheck = typeof ProtocolCheck.Type;

export const protocolCheckOf = (
  next: number | undefined,
  live: number | undefined,
  here: string,
  machines: ReadonlyArray<{ readonly id: string; readonly protocol: number }>,
): ProtocolCheck => {
  if (next === undefined)
    return ProtocolCheck.cases.Unknown.make({
      why: "the build's protocol can't be read",
    });

  if (live === undefined)
    return ProtocolCheck.cases.Unknown.make({
      why: "the live server isn't answering, so its protocol is unknown",
    });

  return live === next
    ? ProtocolCheck.cases.Match.make({})
    : ProtocolCheck.cases.Change.make({
        live,
        refused: refusedMachines(next, here, machines),
      });
};

/** The machines a build on `next` would have refused: on another protocol, and not the one being swapped. */
export const refusedMachines = (
  next: number,
  here: string,
  machines: ReadonlyArray<{ readonly id: string; readonly protocol: number }>,
) =>
  machines.flatMap((machine) =>
    machine.id !== here && machine.protocol !== next ? [machine.id] : [],
  );

/**
 * What the first-party stage does about a swap after the package is installed:
 * hand back to the package when it contains the swapped commit, else leave the
 * swap, saying why.
 */
export const CatchUp = Schema.TaggedUnion({
  NoSwap: {},
  TakeOver: { commit: Schema.String },
  Keep: { why: Schema.String },
});

export type CatchUp = typeof CatchUp.Type;

/**
 * Whether a commit is contained in a ref: an ancestor of it, or rebased onto
 * it, which is every commit the commit has beyond their merge-base being
 * patch-equivalent to one in the ref (`git cherry <ref> <commit>` prints no
 * `+` line). `Missing` says how many aren't, `Unknown` that git couldn't say.
 */
export const Containment = Schema.TaggedUnion({
  Ancestor: {},
  Equivalent: {},
  Missing: { unmatched: Schema.Number },
  Unknown: {},
});

export type Containment = typeof Containment.Type;

export const containmentOf = (
  /** The exit code of `git merge-base --is-ancestor <commit> <ref>`. */
  ancestor: number | undefined,
  /** The output of `git cherry <ref> <commit>`; undefined when it failed. */
  cherry: string | undefined,
): Containment => {
  if (ancestor === 0) return Containment.cases.Ancestor.make({});

  if (cherry === undefined) return Containment.cases.Unknown.make({});

  const unmatched = cherry
    .split("\n")
    .filter((line) => line.startsWith("+")).length;

  return unmatched === 0
    ? Containment.cases.Equivalent.make({})
    : Containment.cases.Missing.make({ unmatched });
};

export const isContained = (containment: Containment) =>
  Containment.guards.Ancestor(containment) ||
  Containment.guards.Equivalent(containment);

export const catchUpOf = (
  state: SwapState | undefined,
  installed: string | undefined,
  containment: Containment,
): CatchUp => {
  if (state === undefined) return CatchUp.cases.NoSwap.make({});

  if (installed === undefined)
    return CatchUp.cases.Keep.make({
      why: "the installed package has no commit in its version",
    });

  if (isContained(containment))
    return CatchUp.cases.TakeOver.make({ commit: installed });

  const swapped = state.commit.slice(0, 7);

  return CatchUp.cases.Keep.make({
    why: Containment.guards.Missing(containment)
      ? `package ${installed} doesn't contain the swapped commit ${swapped}: it isn't an ancestor, and ${containment.unmatched} of its commits aren't patch-equivalent to one in the package`
      : `couldn't tell whether package ${installed} contains the swapped commit ${swapped}`,
  });
};

/**
 * The OpenCode plugin is loaded from the machine's live checkout, so a swap
 * and the hand-back to a package bring that checkout to the same commit: a
 * fast-forward of `main`, only when the checkout is clean and on `main` and
 * the commit is on `origin/main`, so nothing is ever discarded and `main`
 * never moves to a commit that isn't published.
 */
export const PluginSync = Schema.TaggedUnion({
  /** Already at the commit. */
  Current: {},
  FastForward: {},
  Leave: { why: Schema.String },
});

export type PluginSync = typeof PluginSync.Type;

export interface Checkout {
  /** `git branch --show-current`: empty on a detached HEAD. */
  readonly branch: string;
  /** Whether `git status --porcelain` printed anything. */
  readonly dirty: boolean;
  readonly head: string;
}

export const pluginSyncOf = (
  checkout: Checkout,
  commit: string,
  /** The exit code of `git merge-base --is-ancestor <head> <commit>`. */
  ancestor: number | undefined,
  /** The exit code of `git merge-base --is-ancestor <commit> origin/main`, after a fetch. */
  published: number | undefined,
): PluginSync => {
  if (checkout.branch !== "main")
    return PluginSync.cases.Leave.make({
      why: `it is on ${checkout.branch === "" ? "a detached HEAD" : checkout.branch}, not main`,
    });

  if (checkout.dirty)
    return PluginSync.cases.Leave.make({ why: "it has uncommitted changes" });

  if (checkout.head.startsWith(commit) || commit.startsWith(checkout.head))
    return PluginSync.cases.Current.make({});

  if (published !== 0)
    return PluginSync.cases.Leave.make({
      why:
        published === 1
          ? `${commit.slice(0, 7)} isn't on origin/main (a branch build), and main never moves to an unpublished commit`
          : `couldn't tell whether ${commit.slice(0, 7)} is on origin/main, and main never moves to an unpublished commit`,
    });

  return ancestor === 0
    ? PluginSync.cases.FastForward.make({})
    : PluginSync.cases.Leave.make({
        why: `its HEAD ${checkout.head.slice(0, 7)} isn't behind ${commit.slice(0, 7)}`,
      });
};

/** The live checkout a repository's git directory belongs to, when it is the usual `<checkout>/.git`. */
export const checkoutOf = (gitDir: string) =>
  gitDir.endsWith("/.git") ? gitDir.slice(0, -"/.git".length) : undefined;

/** What a swap or a hand-back says about the plugin, for the report and the log. */
export const pluginNote = (checkout: string, sync: PluginSync, built: string) =>
  PluginSync.match(sync, {
    Current: () =>
      `Live checkout ${checkout} is already at the commit; ${built}. OpenCode sessions load the plugin on their next reload or service restart`,
    FastForward: () =>
      `Live checkout ${checkout} fast-forwarded; ${built}. OpenCode sessions load the plugin on their next reload or service restart, which isn't done here`,
    Leave: ({ why }) =>
      `Live checkout ${checkout} left as it is: ${why}, so the plugin stays at the checkout's commit`,
  });
