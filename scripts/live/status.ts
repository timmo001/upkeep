/**
 * `mise run live:status`: whether this machine runs a swapped build or its
 * package, which commit and version, what the units execute, what the server
 * and workers report, and whether the installed package already contains the
 * swapped commit (so the first-party stage would hand the machine back).
 */
import {
  Containment,
  buildOf,
  checkoutOf,
} from "../../packages/api/src/swap.ts";
import {
  containmentIn,
  health,
  machines,
  paths,
  readState,
  run,
  systemctl,
} from "./lib.ts";
import { packageVersion } from "./rollback.ts";

const state = readState();
const installed = await packageVersion().catch(() => "unknown");

console.log(
  state === undefined
    ? `Package: this machine runs the package build ${installed}`
    : `Swapped: ${state.version} (commit ${state.commit}), since ${state.swappedAt}\nPackage installed: ${installed}${state.previous === undefined ? "" : `\nPrevious swap: ${state.previous.version}`}`,
);

if (state !== undefined) {
  const pkg = buildOf(installed)?.commit;

  if (pkg !== undefined) {
    const contained = await containmentIn(
      [`--git-dir=${state.gitDir}`],
      state.commit,
      pkg,
    );

    console.log(
      Containment.guards.Ancestor(contained)
        ? "The package contains the swapped commit: the next first-party run hands over to it"
        : Containment.guards.Equivalent(contained)
          ? "The package contains the swapped commit rebased: the next first-party run hands over to it"
          : Containment.guards.Missing(contained)
            ? "The package doesn't contain the swapped commit: the swap stays"
            : "The package's commit isn't known here yet (fetch origin): the swap stays",
    );
  }
}

for (const unit of ["upkeep-server.service", "upkeep-worker.service"]) {
  const active = (
    await run(["systemctl", "--user", "is-active", unit])
  ).stdout.trim();
  const start = await systemctl(
    "show",
    unit,
    "-p",
    "ExecStart",
    "--value",
  ).catch(() => "");

  console.log(
    `${unit}: ${active}, runs ${/path=(\S+)/.exec(start)?.[1] ?? "unknown"}`,
  );
}

const live = await health();

console.log(
  live === undefined
    ? "Server: no health answer"
    : `Server: version ${live.version}, protocol ${live.protocol}`,
);

for (const row of await machines("upkeep").catch(() => []))
  console.log(
    `Worker ${row.id}: ${row.connected ? "connected" : "not connected"}, version ${row.version}, protocol ${row.protocol}`,
  );

console.log(`Log: ${paths.log}`);

const common = (
  await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
).stdout.trim();
const checkout = checkoutOf(common);

if (checkout !== undefined) {
  const git = (...args: ReadonlyArray<string>) =>
    run(["git", "-C", checkout, ...args]);
  const head = (await git("rev-parse", "--short=7", "HEAD")).stdout.trim();
  const branch = (await git("branch", "--show-current")).stdout.trim();
  const dirty = (await git("status", "--porcelain")).stdout.trim() !== "";

  console.log(
    `Plugin checkout: ${checkout} at ${head} on ${branch || "a detached HEAD"}${dirty ? ", with uncommitted changes" : ""}`,
  );
}
