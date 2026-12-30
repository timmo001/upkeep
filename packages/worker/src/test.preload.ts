/**
 * The worker's tests start the block where bwrap can. Where it can't, such as a
 * CI runner without it, they take the fallback the NAS has.
 */
const starts =
  Bun.which("bwrap", { PATH: "/usr/bin" }) !== null &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

if (!starts) process.env["UPKEEP_NO_BWRAP"] = "1";
