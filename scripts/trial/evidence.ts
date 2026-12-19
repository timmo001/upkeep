/**
 * Collects the trial's evidence into one report page: for each of the plan's
 * 12 proofs, whether the trial's Log shows it and the rows that do, and for
 * proof 12 the budgets measured here, the runs per day, the first paint size
 * and the store's size. The page comes from the one report renderer
 * (`@upkeep/report-page`), so it looks like every other report. A proof
 * passes when the Log has rows that show it and none of them is an error; the
 * patterns below follow the Log's wording and are what to adjust, never the
 * rule, when a proof's rows are worded differently. Proof 12 is decided by the
 * budgets alone. It reads the running server (its Log, its page), so it must
 * run before `stop.ts`, and says so when the server isn't there.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/evidence.ts
 */
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../../packages/report-page/src/index.ts";
import {
  call,
  field,
  healthy,
  loadConfig,
  serverUrl,
  type TrialConfig,
} from "./kit.ts";

export interface Proof {
  readonly number: number;
  readonly title: string;
  /** The Log kinds that can show it. */
  readonly kinds: ReadonlyArray<string>;
  /** What its rows say. */
  readonly rows: RegExp;
}

export const proofs: ReadonlyArray<Proof> = [
  {
    number: 1,
    title: "The import",
    kinds: ["system"],
    rows: /import|backup|ledger|restore/i,
  },
  {
    number: 2,
    title: "Definitions, the gate and Try it",
    kinds: ["run", "system"],
    rows: /try it|definition|refus|disabled/i,
  },
  {
    number: 3,
    title: "Each built-in automation runs once",
    kinds: ["run"],
    rows: /ran|finished|done|outcome/i,
  },
  {
    number: 4,
    title: "Routing, inheritance, bounces and FYIs",
    kinds: ["talk", "session"],
    rows: /rout|handover|declin|bounce|fyi|owner/i,
  },
  {
    number: 5,
    title: "A session asks and is answered once",
    kinds: ["session", "talk"],
    rows: /ask|answer|withdrew|withdrawn/i,
  },
  {
    number: 6,
    title: "What reaches the Inbox",
    kinds: ["system", "talk"],
    rows: /inbox|sent|summary/i,
  },
  {
    number: 7,
    title: "Now shows what's running and why",
    kinds: ["session", "run", "check"],
    rows: /running|why|until|waiting/i,
  },
  {
    number: 8,
    title: "Compaction and fresh sessions",
    kinds: ["session"],
    rows: /compact|fresh|handover|brief/i,
  },
  {
    number: 9,
    title: "Wiki decisions, fixes and notices",
    kinds: ["wiki"],
    rows: /decision|fix|notice|landed|approved/i,
  },
  {
    number: 10,
    title: "A killed worker and an old protocol",
    kinds: ["run", "system"],
    rows: /requeue|killed|protocol|lost/i,
  },
  {
    number: 11,
    title: "A passing suite isn't run again",
    kinds: ["check"],
    rows: /fresh|skipped|already|passed/i,
  },
  { number: 12, title: "Budgets", kinds: [], rows: /./ },
];

interface Row {
  readonly at: string;
  readonly kind: string;
  readonly level: string;
  readonly text: string;
  readonly run: string | undefined;
}

const array = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

const asText = (value: unknown) => (typeof value === "string" ? value : "");

/** Every Log row the trial has, newest first, read a page at a time. */
const readLog = async (config: TrialConfig): Promise<ReadonlyArray<Row>> => {
  const rows: Array<Row> = [];
  let before: string | undefined;

  for (let pages = 0; pages < 400; pages++) {
    const page = await call(config, "log", "read", {
      limit: 200,
      ...(before === undefined ? {} : { before }),
    });

    for (const entry of array(field(page, "entries")))
      rows.push({
        at: asText(field(entry, "at")),
        kind: asText(field(entry, "kind")),
        level: asText(field(entry, "level")),
        text: asText(field(entry, "text")),
        run:
          typeof field(entry, "run") === "string"
            ? asText(field(entry, "run"))
            : undefined,
      });

    const next = field(page, "next");

    if (typeof next !== "string") break;

    before = next;
  }

  return rows;
};

export interface Judged {
  readonly proof: Proof;
  readonly passed: boolean;
  readonly rows: ReadonlyArray<Row>;
  readonly why: string;
}

/** A proof passes when rows show it and none of them is an error. */
export const judge = (proof: Proof, log: ReadonlyArray<Row>): Judged => {
  const rows = log.filter(
    (row) => proof.kinds.includes(row.kind) && proof.rows.test(row.text),
  );

  const errors = rows.filter((row) => row.level === "error");

  return {
    proof,
    rows,
    passed: rows.length > 0 && errors.length === 0,
    why:
      rows.length === 0
        ? "The Log has no rows that show it."
        : errors.length > 0
          ? `${errors.length} of its rows are errors.`
          : `${rows.length} rows show it.`,
  };
};

/** Distinct runs the Log shows per day, by the day they were logged. */
export const runsPerDay = (log: ReadonlyArray<Row>) => {
  const days = new Map<string, Set<string>>();

  for (const row of log) {
    if (row.kind !== "run" || row.run === undefined) continue;

    const day = row.at.slice(0, 10);
    const runs = days.get(day) ?? new Set<string>();

    runs.add(row.run);
    days.set(day, runs);
  }

  return [...days.entries()]
    .map(([day, runs]) => ({ day, runs: runs.size }))
    .toSorted((a, b) => a.day.localeCompare(b.day));
};

/** The page's first paint: its HTML and the scripts and styles it links, in bytes as sent and compressed. */
const firstPaint = async (config: TrialConfig) => {
  const base = serverUrl(config);
  const html = await (await fetch(`${base}/`)).text();

  const linked = [
    ...html.matchAll(/(?:src|href)="(\/[^"#?]+\.(?:js|css|mjs))/g),
  ].map((match) => match[1] ?? "");

  let raw = new TextEncoder().encode(html).length;
  let gzip = Bun.gzipSync(html).length;

  for (const path of new Set(linked)) {
    const body = new Uint8Array(
      await (await fetch(`${base}${path}`)).arrayBuffer(),
    );

    raw += body.length;
    gzip += Bun.gzipSync(body).length;
  }

  return { raw, gzip, files: new Set(linked).size + 1 };
};

/** The store's size: the state folder without the trial's own files. */
const storeSize = (config: TrialConfig) => {
  const own = new Set([
    "trial.json",
    "trial.token",
    "trial.dashboard.token",
    "server.log",
    "imported",
    "evidence.md",
    "evidence.html",
  ]);
  let bytes = 0;

  for (const name of readdirSync(config.stateDir, {
    recursive: true,
    encoding: "utf8",
  })) {
    const path = join(config.stateDir, name);

    if (!own.has(name) && statSync(path).isFile()) bytes += statSync(path).size;
  }

  return bytes;
};

const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** First paint has to stay well under this, in bytes. */
const paintBudget = 6_600_000;

/** A day's runs have to stay under this. */
const dayBudget = 600;

export interface Budgets {
  readonly paint: {
    readonly raw: number;
    readonly gzip: number;
    readonly files: number;
  };
  readonly store: number;
  readonly days: ReadonlyArray<{
    readonly day: string;
    readonly runs: number;
  }>;
}

/**
 * Proof 12 stands on the budgets alone: first paint under its budget, every
 * logged day under its run budget, and at least one day logged, so a trial
 * that logged no runs doesn't pass for having nothing to count. Other proofs'
 * rows, errors included, don't touch it.
 */
export const budgetsHold = (budgets: Budgets) =>
  budgets.paint.raw < paintBudget &&
  budgets.days.length > 0 &&
  budgets.days.every((each) => each.runs < dayBudget);

export const reportOf = (judged: ReadonlyArray<Judged>, budgets: Budgets) => {
  const paintOk = budgets.paint.raw < paintBudget;
  const daysOk = budgets.days.every((each) => each.runs < dayBudget);

  const lines = judged.map((each) => {
    const budget = each.proof.number === 12;
    const passed = budget ? budgetsHold(budgets) : each.passed;

    return [
      `## ${each.proof.number}. ${each.proof.title}: ${passed ? "passed" : "failed"}`,
      "",
      budget
        ? budgets.days.length === 0
          ? "No runs are logged, so there is no day to count."
          : "The budgets decide it, not the Log's other rows."
        : each.why,
      ...(budget
        ? [
            "",
            `- First paint: ${mb(budgets.paint.raw)} over ${budgets.paint.files} files (${mb(budgets.paint.gzip)} compressed), budget ${mb(paintBudget)}: ${paintOk ? "within" : "over"}.`,
            `- Store: ${mb(budgets.store)}, expected near 25 to 40 MB.`,
            `- Runs per day (budget under ${dayBudget}): ${budgets.days.length === 0 ? "none logged" : budgets.days.map((day) => `${day.day} ${day.runs}`).join(", ")}: ${budgets.days.length === 0 ? "nothing to count" : daysOk ? "within" : "over"}.`,
          ]
        : []),
      "",
      ...each.rows
        .slice(0, 8)
        .map((row) => `- ${row.at.slice(0, 19)} ${row.kind}: ${row.text}`),
      ...(each.rows.length > 8
        ? [`- and ${each.rows.length - 8} more rows`]
        : []),
    ].join("\n");
  });

  return `${[
    "# Upkeep trial evidence",
    "",
    "Each proof passes when the trial's Log has rows that show it and none is an error.",
    "",
    lines.join("\n\n"),
  ].join("\n")}\n`;
};

/** Why evidence can't be collected from a trial that isn't answering. */
export const notRunning = (config: TrialConfig) =>
  `The trial server at ${serverUrl(config)} isn't answering. evidence.ts reads the Log and the page from the running server, so run it before stop.ts, not after.`;

/** Writes the page and its Markdown beside the trial's state; returns the page's path. */
export const collect = async (config: TrialConfig) => {
  if (!(await healthy(config))) throw new Error(notRunning(config));

  const log = await readLog(config);

  const markdown = reportOf(
    proofs.map((proof) => judge(proof, log)),
    {
      paint: await firstPaint(config),
      store: storeSize(config),
      days: runsPerDay(log),
    },
  );

  writeFileSync(join(config.stateDir, "evidence.md"), markdown);

  const page = join(config.stateDir, "evidence.html");

  writeFileSync(
    page,
    render({ id: "trial-evidence", title: "Upkeep trial evidence", markdown }),
  );

  return page;
};

if (import.meta.main) {
  try {
    console.log(`Wrote ${await collect(loadConfig(process.env))}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
