/**
 * Puts the OpenCode plugin live with a swap: OpenCode loads it from the
 * machine's live checkout (`packages/opencode`), so that checkout is
 * fast-forwarded to the swapped commit, only when it is clean and on `main`,
 * and the plugin part is rebuilt. Nothing is ever discarded, and the OpenCode
 * service isn't restarted: sessions pick the plugin up on their next reload or
 * restart, which is Machines' call.
 */
import {
  checkoutOf,
  pluginNote,
  pluginSyncOf,
  PluginSync,
} from "../../packages/api/src/swap.ts";
import { run } from "./lib.ts";

export const syncPlugin = async (gitDir: string, commit: string) => {
  const checkout = checkoutOf(gitDir);

  if (checkout === undefined)
    return `The git directory ${gitDir} isn't a live checkout's, so the plugin isn't updated`;

  const git = async (...args: ReadonlyArray<string>) =>
    run(["git", "-C", checkout, ...args]);

  const head = (await git("rev-parse", "HEAD")).stdout.trim();

  const sync = pluginSyncOf(
    {
      branch: (await git("branch", "--show-current")).stdout.trim(),
      dirty: (await git("status", "--porcelain")).stdout.trim() !== "",
      head,
    },
    commit,
    (await git("merge-base", "--is-ancestor", head, commit)).code,
  );

  if (PluginSync.guards.Leave(sync)) return pluginNote(checkout, sync, "");

  if (PluginSync.guards.FastForward(sync)) {
    const merged = await git("merge", "--ff-only", "--quiet", commit);

    if (merged.code !== 0)
      return `Live checkout ${checkout} couldn't be fast-forwarded (${merged.stderr.trim()}), so the plugin isn't updated`;
  }

  const built = await run(["mise", "run", "build:opencode"], { cwd: checkout });

  return pluginNote(
    checkout,
    sync,
    built.code === 0
      ? "the plugin part was rebuilt"
      : `the plugin build failed (${(built.stderr || built.stdout).trim().split("\n").slice(-3).join(" | ")}), run \`mise run build:opencode\` there`,
  );
};
