/**
 * Step 3: back up and verify, before anything changes. The off-site backup
 * task must show a created snapshot in its journal first (a status file
 * isn't proof, so the step waits and doesn't guess). Then the NAS is woken,
 * Upkeep is backed up with the workers stopped, and the copy's hash,
 * `PRAGMA integrity_check` (which must be exactly one `ok`) and manifest are
 * taken; a pinned snapshot and the off-site run follow, `pre-switch` is
 * tagged on Upkeep's freshly fetched `origin/main` and on the wiki, and the
 * backup is restored from the NAS and must match the hash and manifest, and
 * boot under the current binary with no event or GitHub keys.
 */
import {
  type Context,
  type Step,
  StepFailed,
  asJson,
  fill,
  isDone,
  notDone,
} from "./step.ts";

const journalPolls = 36;
const journalEvery = 5 * 60 * 1000;

/** What the journal says when a snapshot was created. */
const created = /snapshot.*created|created.*snapshot/i;

const sqlite = (ctx: Context, db: string, query: string) =>
  ctx.sh(["sqlite3", "-json", db, query], { machine: ctx.config.server });

/** Table names and row counts of a store, as one JSON object. */
const manifestOf = async (ctx: Context, db: string) => {
  const listed = asJson(
    (
      await sqlite(
        ctx,
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
    ).stdout || "[]",
  );

  const counts: Record<string, number> = {};

  if (Array.isArray(listed))
    for (const row of listed) {
      const name: unknown =
        typeof row === "object" && row !== null && "name" in row
          ? row.name
          : undefined;

      if (typeof name !== "string") continue;

      const counted = asJson(
        (
          await sqlite(
            ctx,
            db,
            `SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`,
          )
        ).stdout || "[]",
      );

      const first: unknown = Array.isArray(counted) ? counted[0] : undefined;

      counts[name] =
        typeof first === "object" &&
        first !== null &&
        "n" in first &&
        typeof first.n === "number"
          ? first.n
          : -1;
    }

  return JSON.stringify(counts);
};

/** Whether `sqlite3 -json` printed a clean `PRAGMA integrity_check`: one row whose one value is `ok`. */
export const integrityOk = (text: string) => {
  const parsed = asJson(text);

  if (!Array.isArray(parsed) || parsed.length !== 1) return false;

  const [row]: Array<unknown> = parsed;

  if (typeof row !== "object" || row === null || Array.isArray(row))
    return false;

  const values = Object.values(row);

  return values.length === 1 && values[0] === "ok";
};

const hashOf = async (ctx: Context, db: string) => {
  const ran = await ctx.sh(["sha256sum", db], { machine: ctx.config.server });

  return ran.stdout.trim().split(/\s+/)[0] ?? "";
};

const tagOnce = async (
  ctx: Context,
  repo: string,
  ref: string,
  machine?: Context["config"]["server"],
) => {
  const options = machine === undefined ? undefined : { machine };

  const known = await ctx.sh(
    ["git", "-C", repo, "rev-parse", "-q", "--verify", "refs/tags/pre-switch"],
    { ...options, allow: [1] },
  );

  if (known.code === 0 && !ctx.dry) {
    ctx.say(`   ${repo} already has pre-switch`);

    return;
  }

  await ctx.sh(["git", "-C", repo, "tag", "pre-switch", ref], options);
  await ctx.sh(["git", "-C", repo, "push", "origin", "pre-switch"], options);
};

export const backup: Step = {
  id: "03-backup",
  title: "Back up, verify, and restore the backup to prove it",
  check: async (ctx) =>
    ctx.facts["backupVerified"] === "yes"
      ? isDone(
          `the backup (hash ${ctx.facts["backupHash"]?.slice(0, 12)}) restored and matched`,
        )
      : notDone("no verified backup yet"),
  action: async (ctx) => {
    const { backupDir } = ctx.config;
    const copy = `${backupDir}/pre-switch/server.db`;
    const restored = `${backupDir}/restored/server.db`;
    const values = { backup: copy, restored, backupDir };

    ctx.say(
      "   waiting for the off-site backup task's journal to show a created snapshot",
    );

    let seen = ctx.dry;

    for (let poll = 0; poll < journalPolls && !seen; poll += 1) {
      const journal = await ctx.sh(ctx.command("offsiteJournal"));

      seen = created.test(journal.stdout);

      if (!seen) {
        ctx.say(
          `   not yet (${poll + 1}/${journalPolls}); asking again in 5 minutes`,
        );
        await ctx.sleep(journalEvery);
      }
    }

    if (!seen)
      throw new StepFailed(
        "The off-site backup task's journal never showed a created snapshot. The cut waits for it",
      );

    await ctx.sh(ctx.command("wakeNas"));
    await ctx.sh(fill(ctx.command("backup"), values));

    const hash = await hashOf(ctx, copy);
    const integrity = await sqlite(ctx, copy, "PRAGMA integrity_check");

    if (!ctx.dry && !integrityOk(integrity.stdout))
      throw new StepFailed(
        `The backup failed its integrity check: ${integrity.stdout.trim()}`,
      );

    const manifest = await manifestOf(ctx, copy);

    await ctx.sh(fill(ctx.command("snapshotPin"), values));
    await ctx.sh(fill(ctx.command("offsiteRun"), values));

    await ctx.sh([
      "git",
      "-C",
      ctx.config.upkeep,
      "fetch",
      "--quiet",
      "origin",
    ]);
    await tagOnce(ctx, ctx.config.upkeep, "origin/main");
    await tagOnce(ctx, ctx.config.wikiDir, "HEAD", ctx.config.server);

    await ctx.sh(fill(ctx.command("restoreFromNas"), values));

    const again = await hashOf(ctx, restored);
    const manifestAgain = await manifestOf(ctx, restored);

    if (!ctx.dry && again !== hash)
      throw new StepFailed(
        `The restored copy's hash ${again} isn't the backup's ${hash}`,
      );

    if (!ctx.dry && manifestAgain !== manifest)
      throw new StepFailed("The restored copy's manifest isn't the backup's");

    await ctx.sh(fill(ctx.command("bootOld"), values));

    ctx.facts["backupHash"] = hash;
    ctx.facts["backupManifest"] = manifest;
    ctx.facts["backupVerified"] = "yes";
  },
};
