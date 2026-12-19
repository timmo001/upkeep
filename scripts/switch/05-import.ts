/**
 * Step 5: import, on the server machine. Stop the server, update its binary
 * to the release step 4 cut (the machine's configured `update`, as step 7
 * runs it), rename `server.db*` to `server.db.legacy*`, let the new
 * `upkeep import` build the new store from the legacy file (opened
 * read-only), and start the server. The step is done when the ledger the
 * import wrote balances (every table's rows equal what was imported, rolled
 * up, exported and dropped) and the server is running. The import is
 * idempotent, so a rerun after a failure carries on over the partly built
 * store.
 */
import {
  type Context,
  type Step,
  StepFailed,
  asJson,
  isDone,
  notDone,
  unasked,
} from "./step.ts";

const unit = "upkeep-server.service";

const numberOf = (fields: ReadonlyMap<string, unknown>, key: string) => {
  const found = fields.get(key);

  return typeof found === "number" ? found : 0;
};

/** The tables of a ledger that don't balance, as `table (gap)`; none when it all does. */
export const unbalanced = (text: string): ReadonlyArray<string> | undefined => {
  const parsed = asJson(text);

  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;

  const bad: Array<string> = [];

  for (const line of parsed) {
    if (typeof line !== "object" || line === null) return undefined;

    const fields = new Map(Object.entries(line));
    const table = fields.get("table");

    if (typeof table !== "string") return undefined;

    const gap =
      numberOf(fields, "rows") -
      (numberOf(fields, "imported") +
        numberOf(fields, "rolledUp") +
        numberOf(fields, "exported") +
        numberOf(fields, "dropped"));

    if (gap !== 0) bad.push(`${table} (${gap})`);
  }

  return bad;
};

const ledgerOf = (ctx: Context) =>
  ctx.probe(["cat", `${ctx.config.stateDir}/ledger.json`], {
    machine: ctx.config.server,
  });

export const importStore: Step = {
  id: "05-import",
  title: "Import the legacy store into the new one and check the ledger",
  check: async (ctx) => {
    const ledger = await ledgerOf(ctx);

    if (ledger === undefined) return unasked;

    if (ledger.code !== 0) return notDone("the import hasn't written a ledger");

    const bad = unbalanced(ledger.stdout);

    if (bad === undefined) return notDone("the ledger can't be read");

    if (bad.length > 0)
      return notDone(`these tables don't balance: ${bad.join(", ")}`);

    const active = await ctx.probe(
      ["systemctl", "--user", "is-active", "--quiet", unit],
      { machine: ctx.config.server },
    );

    return active?.code === 0
      ? isDone("every table in the ledger balances and the server is running")
      : notDone("the ledger balances, but the server isn't running");
  },
  action: async (ctx) => {
    const { stateDir, wikiDir, server, overlay, backupDir } = ctx.config;

    await ctx.sh(["systemctl", "--user", "stop", unit], { machine: server });
    await ctx.sh(server.update, { machine: server });

    const legacy = `${stateDir}/server.db.legacy`;

    const held = await ctx.sh(["test", "-e", legacy], {
      machine: server,
      allow: [1],
    });

    if (held.code !== 0 || ctx.dry) {
      for (const suffix of ["", "-wal", "-shm"])
        await ctx.sh(
          [
            "sh",
            "-c",
            `[ ! -e '${stateDir}/server.db${suffix}' ] || mv '${stateDir}/server.db${suffix}' '${stateDir}/server.db.legacy${suffix}'`,
          ],
          { machine: server },
        );
    } else
      ctx.say(
        `   ${legacy} is already in place: carrying on over the new store`,
      );

    await ctx.sh(
      [
        "env",
        `UPKEEP_STATE_DIR=${stateDir}`,
        `UPKEEP_WIKI_DIR=${wikiDir}`,
        "UPKEEP_HOLD=true",
        "upkeep",
        "import",
        "--legacy",
        legacy,
        "--export",
        `${backupDir}/export`,
        "--overlay",
        overlay,
        ...(ctx.config.wikiSort === undefined
          ? []
          : ["--wiki-sort", ctx.config.wikiSort]),
        ...(ctx.config.definitions === undefined
          ? []
          : ["--definitions", ctx.config.definitions]),
      ],
      { machine: server },
    );

    const ledger = await ledgerOf(ctx);
    const bad =
      ledger === undefined ? [] : (unbalanced(ledger.stdout) ?? ["unreadable"]);

    if (bad.length > 0)
      throw new StepFailed(`These tables don't balance: ${bad.join(", ")}`);

    await ctx.sh(["systemctl", "--user", "start", unit], { machine: server });
  },
};
