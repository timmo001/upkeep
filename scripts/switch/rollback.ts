/**
 * The rollback, open for 14 days after the cut: revert the merge on `main` and
 * push (a downgrade alone would be reinstalled by `first-party`), redeploy the
 * events Worker and the docs at the reverted commit, pin the NAS to the
 * previous release, wait for the reverted package to be published (so no
 * machine updates to the switch's binary again), swap `server.db.legacy*`
 * back, check out `main` in each machine's live plugin checkout, restart its
 * worker on the reverted binary and restart OpenCode, and reset the wiki to
 * `pre-switch`. It costs whatever the new system recorded after the cut; the
 * pushes and comments it made on GitHub stay. Each step is checked like the
 * cut's, so a rerun resumes where it stopped.
 */
import { inOrder } from "./07-machines.ts";
import {
  type Context,
  type Step,
  StepFailed,
  isDone,
  notDone,
  unasked,
} from "./step.ts";

const server = "upkeep-server.service";
const worker = "upkeep-worker.service";

const revertSubject = 'Revert "Switch to the rebuild"';

const publishPolls = 60;
const publishEvery = 30 * 1000;

const revert: Step = {
  id: "r1-revert",
  title: "Revert the merge on main and push",
  check: async (ctx) => {
    const { upkeep } = ctx.config;

    await ctx.probe(["git", "-C", upkeep, "fetch", "--quiet", "origin"]);

    const subjects = await ctx.probe([
      "git",
      "-C",
      upkeep,
      "log",
      "--format=%s",
      "origin/main",
    ]);

    if (subjects === undefined) return unasked;

    return subjects.stdout.split("\n").includes(revertSubject)
      ? isDone("main carries the revert")
      : notDone("main still carries the switch");
  },
  action: async (ctx) => {
    const { upkeep } = ctx.config;

    const merge = await ctx.sh([
      "git",
      "-C",
      upkeep,
      "log",
      "--merges",
      "--format=%H",
      "-1",
      "--grep=^Switch to the rebuild",
      "origin/main",
    ]);

    const sha = merge.stdout.trim();

    await ctx.sh(["git", "-C", upkeep, "switch", "main"]);
    await ctx.sh(["git", "-C", upkeep, "pull", "--ff-only", "origin", "main"]);
    await ctx.sh([
      "git",
      "-C",
      upkeep,
      "revert",
      "-m",
      "1",
      "--no-edit",
      ctx.dry ? "<the switch's merge commit>" : sha,
    ]);
    await ctx.sh(["git", "-C", upkeep, "push", "origin", "main"]);
  },
};

/** A step done once, remembered in the state, for the ones that only the owner's commands can do or check. */
const once = (
  id: string,
  title: string,
  key: string,
  act: (ctx: Context) => Promise<void>,
): Step => ({
  id,
  title,
  check: async (ctx) =>
    ctx.facts[key] === "yes" ? isDone("done") : notDone("not done yet"),
  action: async (ctx) => {
    await act(ctx);
    ctx.facts[key] = "yes";
  },
});

const redeploy = once(
  "r2-redeploy",
  "Redeploy the events Worker and the docs at the reverted commit",
  "rollbackRedeployed",
  async (ctx) => {
    await ctx.sh(ctx.command("deployEvents"));
    await ctx.sh(ctx.command("deployDocs"));
  },
);

const pinNas = once(
  "r3-pin-nas",
  "Pin the NAS to the previous release",
  "rollbackNasPinned",
  async (ctx) => {
    await ctx.sh(ctx.command("pinNas"));
  },
);

const published: Step = {
  id: "r4-published",
  title: "Wait for the reverted package to be published",
  check: async (ctx) => {
    const found = await ctx.probe(ctx.command("revertPackageCheck"));

    if (found === undefined) return unasked;

    return found.code === 0
      ? isDone("the reverted package is published")
      : notDone("the reverted package isn't published yet");
  },
  action: async (ctx) => {
    for (let poll = 1; poll <= publishPolls; poll += 1) {
      const found = await ctx.probe(ctx.command("revertPackageCheck"));

      if (found === undefined || found.code === 0) return;

      ctx.say(
        `   not published yet (${poll}/${publishPolls}); asking again in 30 seconds`,
      );

      if (poll < publishPolls) await ctx.sleep(publishEvery);
    }

    throw new StepFailed(
      "The reverted package wasn't published in 30 minutes. The machines wait for it",
    );
  },
};

const swapStore: Step = {
  id: "r5-store",
  title: "Swap the legacy store back in",
  check: async (ctx) => {
    const { stateDir, server: machine } = ctx.config;

    const kept = await ctx.probe(
      [
        "sh",
        "-c",
        `[ -e '${stateDir}/server.db.after-switch' ] && [ ! -e '${stateDir}/server.db.legacy' ] && [ -e '${stateDir}/server.db' ]`,
      ],
      { machine },
    );

    if (kept === undefined) return unasked;

    return kept.code === 0
      ? isDone(
          "the new store is kept as server.db.after-switch and the legacy one is back",
        )
      : notDone("the legacy store isn't back");
  },
  action: async (ctx) => {
    const { stateDir, server: machine } = ctx.config;

    await ctx.sh(["systemctl", "--user", "stop", server], { machine });
    await ctx.sh(machine.update, { machine });

    for (const suffix of ["", "-wal", "-shm"]) {
      await ctx.sh(
        [
          "sh",
          "-c",
          `[ ! -e '${stateDir}/server.db${suffix}' ] || mv '${stateDir}/server.db${suffix}' '${stateDir}/server.db.after-switch${suffix}'`,
        ],
        { machine },
      );
      await ctx.sh(
        [
          "sh",
          "-c",
          `[ ! -e '${stateDir}/server.db.legacy${suffix}' ] || mv '${stateDir}/server.db.legacy${suffix}' '${stateDir}/server.db${suffix}'`,
        ],
        { machine },
      );
    }

    await ctx.sh(["systemctl", "--user", "start", server], { machine });
  },
};

const machines = once(
  "r6-machines",
  "Check out main in each plugin checkout, update the binaries, restart the workers and OpenCode",
  "rollbackMachines",
  async (ctx) => {
    for (const machine of inOrder(ctx.config.machines)) {
      ctx.say(`   ${machine.id}`);

      await ctx.sh(machine.update, { machine });
      await ctx.sh(["git", "-C", machine.plugin, "switch", "main"], {
        machine,
      });
      await ctx.sh(["git", "-C", machine.plugin, "pull", "--ff-only"], {
        machine,
      });
      await ctx.sh(["mise", "-C", machine.plugin, "run", "build"], { machine });
      await ctx.sh(["systemctl", "--user", "restart", worker], { machine });
      await ctx.sh(
        [
          "systemd-run",
          "--user",
          "--on-active=20",
          "systemctl",
          "--user",
          "restart",
          machine.opencode,
        ],
        { machine },
      );
    }
  },
);

const resetWiki: Step = {
  id: "r7-wiki",
  title: "Reset the wiki to pre-switch",
  check: async (ctx) => {
    const { wikiDir, server: machine } = ctx.config;

    const head = await ctx.probe(["git", "-C", wikiDir, "rev-parse", "HEAD"], {
      machine,
    });
    const tag = await ctx.probe(
      ["git", "-C", wikiDir, "rev-parse", "pre-switch^{commit}"],
      {
        machine,
      },
    );

    if (head === undefined || tag === undefined) return unasked;

    return head.stdout.trim() !== "" && head.stdout.trim() === tag.stdout.trim()
      ? isDone("the wiki is at pre-switch")
      : notDone("the wiki is past pre-switch");
  },
  action: async (ctx) => {
    const { wikiDir, server: machine } = ctx.config;

    await ctx.sh(["git", "-C", wikiDir, "reset", "--hard", "pre-switch"], {
      machine,
    });
    await ctx.sh(
      ["git", "-C", wikiDir, "push", "--force-with-lease", "origin", "HEAD"],
      {
        machine,
      },
    );
  },
};

export const rollbackSteps: ReadonlyArray<Step> = [
  revert,
  redeploy,
  pinNas,
  published,
  swapStore,
  machines,
  resetWiki,
];
