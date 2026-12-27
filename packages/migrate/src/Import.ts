/**
 * The import: reads the legacy store, read-only, and writes the new one only
 * through each service's own operations, so no service's tables are touched
 * by anything but that service. Every row has one outcome (imported, rolled
 * up into the Log, exported then dropped, or dropped), counted in a ledger
 * that has to balance against the manifest. Every write is keyed by the
 * legacy table and row id and keeps the row's own time, so a rerun, after a
 * failure or on a finished import, changes nothing. The landing is written
 * first, so each automation exists for the step state that belongs to it.
 * Time and ids come from Effect's `Clock` and `Random`.
 */
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import {
  Event,
  ShepherdSetting,
  ShepherdHours,
} from "@upkeep/api/github/Schema";
import { Service as GitHub } from "@upkeep/api/github/Service";
import type { NewHeld } from "@upkeep/api/held/Schema";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  AutomationId,
  CoordinatorId,
  InboxThreadId,
  Json,
  RepoSlug,
  RunId,
  SessionId,
  WikiPath,
} from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import type { EntryKind, NewEntry } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Notifier } from "@upkeep/api/notifier/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Link, type NewWork } from "@upkeep/api/work/Schema";
import { Service as Work } from "@upkeep/api/work/Service";
import { ServerConfig } from "@upkeep/server/store/Config";
import {
  Clock,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import {
  type LedgerLine,
  type Outcome,
  type Tally,
  firstUnbalanced,
  lineOf,
  startTally,
} from "./ledger.ts";
import {
  type Extra,
  type Problem,
  type WikiSort,
  build as buildLanding,
} from "./landing.ts";
import {
  EntryRow,
  GithubEventRow,
  HealSessionRow,
  LogLineRow,
  NoteRow,
  PushSubscriptionRow,
  ReleaseReviewRow,
  ReleaseRow,
  ReportDefinitionRow,
  RunRow,
  ShepherdEventRow,
  ShepherdFixRow,
  ShepherdPrRow,
  ShepherdSessionRow,
  SkillChangeRow,
  SourceStateRow,
  TaskRow,
  WikiEntryRow,
  eachRow,
  hasTable,
  parseJson,
  type Legacy,
  type Raw,
  type Unreadable,
} from "./legacy.ts";
import { type Manifest, manifest as manifestOf } from "./manifest.ts";
import {
  LeakedSecret,
  type Sink,
  openSink,
  readSecrets,
  redact,
  scrub,
} from "./export.ts";
import type { Overlay } from "./overlay.ts";
import { type Placed, noteList, placeNote } from "./notes.ts";
import {
  entryIsOpen,
  fixIsHeld,
  keepsDelivery,
  keepsRaw,
  noteIsCurrent,
  planOf,
  rawLogUntil,
  runKind,
  skillChangeIsOpen,
  wikiEntryIsPending,
} from "./plan.ts";

export { Unbalanced } from "./ledger.ts";

/** The legacy store's own integrity check failed, so nothing was moved. */
export class LegacyDamaged extends Data.TaggedError("LegacyDamaged")<{
  readonly findings: string;
}> {
  override get message() {
    return `The legacy store failed its integrity check: ${this.findings}`;
  }
}

/** The landing has files Automations would refuse, so nothing was moved. */
export class LandingInvalid extends Data.TaggedError("LandingInvalid")<{
  readonly problems: ReadonlyArray<Problem>;
}> {
  override get message() {
    return `The landing has ${this.problems.length} problems: ${this.problems
      .map((each) => `${each.path} (${each.message})`)
      .join("; ")}`;
  }
}

/** Step state belongs to an automation that isn't loaded, so the landing didn't take. */
export class StateMissing extends Data.TaggedError("StateMissing")<{
  readonly automation: string;
}> {
  override get message() {
    return `Step state belongs to ${this.automation}, which Automations hasn't loaded`;
  }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface Options {
  readonly legacy: Legacy;
  /** The legacy file, for its hash; leave out for a store with no file. */
  readonly legacyFile?: string;
  /** Where the export is written. */
  readonly exportDir: string;
  readonly overlay: Overlay;
  readonly extras: ReadonlyArray<Extra>;
  readonly sort?: WikiSort | undefined;
  /** Run after each row, for a test to stop the import part way. */
  readonly checkpoint?: Effect.Effect<void>;
}

export interface Result {
  readonly before: Manifest;
  readonly ledger: ReadonlyArray<LedgerLine>;
  /** The days whose non-notable rows were rolled up. */
  readonly rolled: ReadonlyArray<string>;
  /** How many routine Log rows of those days the prune removed, being older than the Log keeps them. */
  readonly pruned: number;
  /** How many of the old watcher's handled Inbox replies were newly marked handled. */
  readonly handled: number;
}

interface Svc {
  readonly automations: Automations["Service"];
  readonly coordinators: Coordinators["Service"];
  readonly github: GitHub["Service"];
  readonly held: Held["Service"];
  readonly inbox: Inbox["Service"];
  readonly log: Log["Service"];
  readonly notifier: Notifier["Service"];
  readonly wiki: Wiki["Service"];
  readonly work: Work["Service"];
}

interface Ctx {
  readonly legacy: Legacy;
  readonly svc: Svc;
  readonly now: number;
  readonly zone: DateTime.TimeZone;
  readonly secrets: ReadonlyArray<string>;
  readonly sink: Sink;
  readonly days: Set<string>;
  /** Whether each day already had its roll-ups when the import first saw it, as a rerun finds them. */
  readonly rolledUp: Map<string, boolean>;
  readonly landed: ReadonlySet<string>;
  readonly checkpoint: Effect.Effect<void>;
  readonly coordinatorOf: (
    repo: string | null | undefined,
  ) => Effect.Effect<CoordinatorId>;
}

interface Verdict {
  readonly outcome: Outcome;
  readonly reason: string;
}

const imported = (reason: string): Verdict => ({ outcome: "imported", reason });
const rolled = (reason: string): Verdict => ({ outcome: "rolled-up", reason });
const exported = (reason: string): Verdict => ({ outcome: "exported", reason });
const dropped = (reason: string): Verdict => ({ outcome: "dropped", reason });

const instant = (ms: number) => DateTime.makeUnsafe(ms);

const localDay = (ctx: Ctx, ms: number) =>
  DateTime.formatIsoDate(DateTime.setZone(instant(ms), ctx.zone));

const firstLine = (text: string | null | undefined, length = 160) => {
  const line = (text ?? "").split(/\r?\n/)[0]?.trim() ?? "";

  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

const decodeAutomation = Schema.decodeUnknownOption(AutomationId);
const decodeRepo = Schema.decodeUnknownOption(RepoSlug);
const decodeRun = Schema.decodeUnknownOption(RunId);
const decodeSession = Schema.decodeUnknownOption(SessionId);
const decodeThread = Schema.decodeUnknownOption(InboxThreadId);
const decodeEvent = Schema.decodeUnknownOption(Event);
const decodeSetting = Schema.decodeUnknownOption(ShepherdSetting);
const decodeHours = Schema.decodeUnknownOption(ShepherdHours);
const decodeJson = Schema.decodeUnknownOption(Json);

/** `owner/name` out of a GitHub URL, or the slug as it stands. */
const repoOf = (value: string | null | undefined) => {
  if (value === null || value === undefined) return undefined;

  const url = /github\.com\/([\w.-]+\/[\w.-]+)/.exec(value)?.[1];

  return Option.getOrUndefined(decodeRepo(url ?? value));
};

/** The one place a row's outcome is counted, and exported when it's exported. */
const settle = (
  ctx: Ctx,
  tally: Tally,
  table: string,
  raw: Raw,
  verdict: Verdict,
) =>
  Effect.gen(function* () {
    tally.add(verdict.outcome, verdict.reason);

    if (verdict.outcome === "exported")
      yield* ctx.sink.write(table, {
        outcome: verdict.outcome,
        reason: verdict.reason,
        row: redact(table, raw),
      });

    yield* ctx.checkpoint;
  });

/** Every row of a table, each settled with the verdict `onRow` gives; one that can't be read is exported. */
const scan = <S extends Schema.Decoder<unknown>, E>(
  ctx: Ctx,
  tally: Tally,
  table: string,
  schema: S,
  onRow: (row: S["Type"], raw: Raw) => Effect.Effect<Verdict, E>,
) =>
  eachRow(
    ctx.legacy,
    table,
    schema,
    (row, raw) =>
      onRow(row, raw).pipe(
        Effect.flatMap((verdict) => settle(ctx, tally, table, raw, verdict)),
      ),
    (bad: Unreadable) =>
      settle(
        ctx,
        tally,
        table,
        bad.raw,
        exported("a row that couldn't be read"),
      ),
  );

/** A small table read whole, for the ones whose rows depend on each other. */
const collect = <S extends Schema.Decoder<unknown>>(
  ctx: Ctx,
  table: string,
  schema: S,
) =>
  Effect.gen(function* () {
    const rows: Array<{ readonly row: S["Type"]; readonly raw: Raw }> = [];
    const bad: Array<Raw> = [];

    yield* eachRow(
      ctx.legacy,
      table,
      schema,
      (row, raw) =>
        Effect.sync(() => {
          rows.push({ row, raw });
        }),
      (each) =>
        Effect.sync(() => {
          bad.push(each.raw);
        }),
    );

    return { rows, bad };
  });

/** The rows `collect` couldn't read, exported. */
const settleBad = (
  ctx: Ctx,
  tally: Tally,
  table: string,
  bad: ReadonlyArray<Raw>,
) =>
  Effect.forEach(
    bad,
    (raw) =>
      settle(ctx, tally, table, raw, exported("a row that couldn't be read")),
    { discard: true },
  );

interface LogSpec {
  readonly table: string;
  readonly id: string;
  readonly at: number;
  readonly kind: EntryKind;
  readonly text: string;
  readonly notable: boolean;
  readonly level?: "info" | "warn" | "error";
  readonly coordinator?: CoordinatorId | undefined;
  readonly run?: string | undefined;
  readonly automation?: string | null | undefined;
  readonly session?: string | undefined;
}

/** One Log row for a legacy row, keyed by it, at its time. A secret in the text is replaced. */
const logRow = (ctx: Ctx, spec: LogSpec) =>
  Effect.gen(function* () {
    const input: Mutable<NewEntry> = {
      key: `import/${spec.table}/${spec.id}`,
      at: instant(spec.at),
      kind: spec.kind,
      text: scrub(spec.text, ctx.secrets).trim() || spec.table,
      notable: spec.notable,
      level: spec.level ?? "info",
      data: { import: { table: spec.table, id: spec.id } },
    };

    if (spec.coordinator !== undefined) input.coordinator = spec.coordinator;

    const run = spec.run === undefined ? undefined : decodeRun(spec.run);

    if (run !== undefined && Option.isSome(run)) input.run = run.value;

    const automation =
      spec.automation === undefined || spec.automation === null
        ? undefined
        : decodeAutomation(spec.automation);

    if (automation !== undefined && Option.isSome(automation))
      input.automation = automation.value;

    const session =
      spec.session === undefined ? undefined : decodeSession(spec.session);

    if (session !== undefined && Option.isSome(session))
      input.session = session.value;

    if (!spec.notable) {
      const day = localDay(ctx, spec.at);

      ctx.days.add(day);

      const rolled =
        ctx.rolledUp.get(day) ??
        (yield* ctx.svc.log.day({ day })).rollups.length > 0;

      ctx.rolledUp.set(day, rolled);

      // A routine row of a day already rolled up was counted there by an
      // earlier run, then pruned: writing it again would only bring it back
      if (rolled) return;
    }

    yield* ctx.svc.log.append(input);
  });

const approveOrDrop = [
  { id: "approve", label: "Approve" },
  { id: "drop", label: "Drop it" },
];

const fixChoices = [
  { id: "approve", label: "Push it" },
  { id: "revise", label: "Send it back" },
  { id: "drop", label: "Drop it" },
];

const heldRow = (
  ctx: Ctx,
  spec: {
    readonly table: string;
    readonly id: string;
    readonly at: number;
    readonly kind: NewHeld["kind"];
    readonly coordinator: CoordinatorId;
    readonly title: string;
    readonly summary: string;
    readonly choices: NewHeld["choices"];
    readonly recommendation?: string | undefined;
    readonly repo?: string | undefined;
    readonly number?: number | undefined;
  },
) =>
  Effect.gen(function* () {
    const repo = repoOf(spec.repo);

    const input: Mutable<NewHeld> = {
      key: `import/${spec.table}/${spec.id}`,
      at: instant(spec.at),
      kind: spec.kind,
      coordinator: spec.coordinator,
      title: scrub(spec.title, ctx.secrets).trim() || spec.table,
      summary: scrub(spec.summary, ctx.secrets),
      choices: spec.choices,
      about:
        repo === undefined
          ? {}
          : spec.number === undefined
            ? { repo }
            : { repo, number: spec.number },
    };

    if (spec.recommendation !== undefined)
      input.recommendation = spec.recommendation;

    yield* ctx.svc.held.hold(input);
  });

// Tables

const runs = Effect.fn("Import.runs")(function* (ctx: Ctx, tally: Tally) {
  yield* scan(ctx, tally, "runs", RunRow, (row) =>
    Effect.gen(function* () {
      const at = row.finished_at ?? row.started_at ?? row.queued_at;
      const kind = runKind(row);
      const repo = row.scope_repo ?? row.release_repo;
      const where = repo === null || repo === undefined ? "" : ` on ${repo}`;

      const text = Match.value(kind).pipe(
        Match.when(
          "unfinished",
          () =>
            `Run of ${row.job} was ${row.state} at the switch and wasn't replayed${where}`,
        ),
        Match.when(
          "notable",
          () =>
            `${row.job} ${row.state}${where}${row.error === null || row.error === undefined ? "" : `: ${firstLine(row.error)}`}`,
        ),
        Match.when("routine", () => `${row.job} ${row.state}${where}`),
        Match.exhaustive,
      );

      yield* logRow(ctx, {
        table: "runs",
        id: row.id,
        at,
        kind: "run",
        text,
        notable: kind !== "routine",
        level:
          row.state === "failed"
            ? "error"
            : row.state === "needs-you" || kind === "unfinished"
              ? "warn"
              : "info",
        coordinator: yield* ctx.coordinatorOf(repo),
        run: row.id,
        automation: row.job,
      });

      return kind === "routine"
        ? rolled("a routine run, rolled up with its day")
        : imported(
            kind === "notable"
              ? "a notable run, kept as a Log row"
              : "an unfinished run, logged and not replayed",
          );
    }),
  );
});

const FailedRun = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  queued_at: Schema.Finite,
  started_at: Schema.NullishOr(Schema.Finite),
  finished_at: Schema.NullishOr(Schema.Finite),
});

const decodeFailedRun = Schema.decodeUnknownOption(FailedRun);

const logLines = Effect.fn("Import.logLines")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const kept = new Map<string, number>();

  if (yield* hasTable(ctx.legacy, "runs")) {
    const failed = yield* ctx.legacy<Raw>`
      SELECT id, state, queued_at, started_at, finished_at FROM runs
      WHERE state IN ('failed', 'needs-you')`.pipe(Effect.orDie);

    for (const raw of failed) {
      const run = decodeFailedRun(raw);

      if (Option.isNone(run)) continue;

      const at =
        run.value.finished_at ?? run.value.started_at ?? run.value.queued_at;

      if (keepsRaw({ state: run.value.state, at }, ctx.now))
        kept.set(run.value.id, at);
    }
  }

  for (const [id, at] of kept) {
    const lines = yield* ctx.legacy<Raw>`
      SELECT at, level, message FROM log_lines WHERE run_id = ${id} ORDER BY seq`.pipe(
      Effect.orDie,
    );

    const run = decodeRun(id);

    if (lines.length === 0 || Option.isNone(run)) continue;

    const text = lines
      .map(
        (line) =>
          `${Predicate.isNumber(line["at"]) ? new Date(line["at"]).toISOString() : ""} ${String(line["level"])} ${String(line["message"])}`,
      )
      .join("\n");

    yield* ctx.svc.log.keepRaw({
      run: run.value,
      text: scrub(text, ctx.secrets),
      until: instant(rawLogUntil(at)),
    });
  }

  yield* scan(ctx, tally, "log_lines", LogLineRow, (row) =>
    Effect.succeed(
      kept.has(row.run_id)
        ? imported(
            "a line of a failed or needs-you run's raw log, kept for 7 days",
          )
        : exported(
            "a line of a log whose run neither failed nor needs the user, or is older than 7 days",
          ),
    ),
  );
});

const githubEvents = Effect.fn("Import.githubEvents")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const batch: Array<Event> = [];

  const flush = Effect.gen(function* () {
    if (batch.length === 0) return;

    yield* ctx.svc.github.ingest({ events: [...batch] });
    batch.length = 0;
  });

  yield* scan(ctx, tally, "github_events", GithubEventRow, (row) =>
    Effect.gen(function* () {
      if (!keepsDelivery(row.received_at, ctx.now))
        return dropped("older than 2 days: its body is dropped");

      // A neutral event name, so no automation's trigger matches an old delivery and queues a run at the cut; only its id is kept, for de-duplication
      const fields = {
        delivery: row.delivery,
        event: "import",
        action: row.event,
        repo: row.repo,
        actor: "",
        bot: false,
        receivedAt: DateTime.formatIso(instant(row.received_at)),
      };

      const event = decodeEvent(fields);

      if (Option.isNone(event))
        return dropped("not an event the new store can hold");

      batch.push(event.value);

      if (batch.length >= 100) yield* flush;

      return imported("delivery id kept for de-duplication, body dropped");
    }),
  );

  yield* flush;
});

const TaskLinks = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ kind: Schema.String, ref: Schema.String })),
);

const decodeTaskLinks = Schema.decodeUnknownOption(TaskLinks);

const issueRef = (ref: string) => {
  const found =
    /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref) ??
    /github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/.exec(ref);

  const repo = Option.getOrUndefined(decodeRepo(found?.[1]));

  return repo === undefined || found?.[2] === undefined
    ? undefined
    : { repo, number: Number(found[2]) };
};

const legacyMarker = (table: string, id: string) =>
  `upkeep-legacy:${table}/${id}`;

const tasks = Effect.fn("Import.tasks")(function* (ctx: Ctx, tally: Tally) {
  const existing = new Set(
    (yield* ctx.svc.work.list({})).flatMap((work) =>
      work.links.flatMap((link) =>
        Predicate.isTagged(link, "Url") ? [link.url] : [],
      ),
    ),
  );

  yield* scan(ctx, tally, "tasks", TaskRow, (row) =>
    Effect.gen(function* () {
      const links = Option.getOrElse(decodeTaskLinks(row.links), () => []);
      const made: Array<Link> = [];
      let thread: InboxThreadId | undefined;
      let repo: RepoSlug | undefined;

      for (const link of links) {
        if (link.kind === "thread") {
          const id = decodeThread(link.ref);

          if (Option.isSome(id)) {
            thread ??= id.value;
            made.push(Link.cases.Thread.make({ thread: id.value }));
          }
        } else if (link.kind === "session") {
          const id = decodeSession(link.ref);

          if (Option.isSome(id))
            made.push(Link.cases.Session.make({ session: id.value }));
        } else if (link.kind === "issue" || link.kind === "pull") {
          const found = issueRef(link.ref);

          if (found !== undefined) {
            repo ??= found.repo;
            made.push(
              link.kind === "pull"
                ? Link.cases.PullRequest.make(found)
                : Link.cases.Issue.make(found),
            );
          }
        }
      }

      const coordinator = yield* ctx.coordinatorOf(repo);

      if (row.state === "done" || row.state === "failed") {
        yield* logRow(ctx, {
          table: "tasks",
          id: row.id,
          at: row.ended_at ?? row.updated_at,
          kind: "work",
          text: `Task ${row.state}: ${row.title}${row.summary === null || row.summary === undefined ? "" : ` (${firstLine(row.summary)})`}`,
          notable: true,
          level: row.state === "failed" ? "warn" : "info",
          coordinator,
        });

        return imported("an ended task, kept as a Log row");
      }

      const marker = legacyMarker("tasks", row.id);

      if (existing.has(marker))
        return imported("an open task already made into Work");

      const input: Mutable<NewWork> = {
        kind: "task",
        title: scrub(row.title, ctx.secrets) || "Task",
        body: scrub(row.summary ?? "", ctx.secrets),
        stages: [],
        coordinator,
        repos: repo === undefined ? [] : [repo],
        links: [
          Link.cases.Url.make({
            url: marker,
            title: "Imported from the old Upkeep",
          }),
          ...made,
        ],
        at: instant(row.created_at),
        state: row.state === "needs-you" ? "todo" : "in-progress",
      };

      if (thread !== undefined) input.thread = thread;

      yield* ctx.svc.work.create(input).pipe(Effect.orDie);

      existing.add(marker);

      return imported("an open task, made into Work");
    }),
  );
});

const entries = Effect.fn("Import.entries")(function* (ctx: Ctx, tally: Tally) {
  yield* scan(ctx, tally, "entries", EntryRow, (row) =>
    Effect.gen(function* () {
      const repo = repoOf(row.url);
      const coordinator = yield* ctx.coordinatorOf(repo);

      if (entryIsOpen(row)) {
        yield* heldRow(ctx, {
          table: "entries",
          id: row.id,
          at: row.first_at,
          kind: "failure",
          coordinator,
          title: row.title,
          summary: row.detail ?? "",
          choices: [],
          repo,
        });

        return imported("a need still open, held for the user's say");
      }

      yield* logRow(ctx, {
        table: "entries",
        id: row.id,
        at: row.last_at,
        kind: row.kind === "commit" ? "system" : "run",
        text: `${row.kind}: ${row.title}`,
        notable:
          row.kind === "release" || row.kind === "fix" || row.kind === "needs",
        coordinator,
        automation: row.job,
      });

      return imported("an inbox entry no longer open, kept as a Log row");
    }),
  );
});

const skillChanges = Effect.fn("Import.skillChanges")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const { rows, bad } = yield* collect(ctx, "skill_changes", SkillChangeRow);

  // Serial changes to the same skills collapse to the newest
  const newest = new Map<
    string,
    { readonly id: string; readonly at: number }
  >();

  for (const { row } of rows) {
    if (!skillChangeIsOpen(row.state)) continue;

    const key = `${row.repo}\u0000${row.title}`;
    const known = newest.get(key);

    if (
      known === undefined ||
      row.at > known.at ||
      (row.at === known.at && row.id > known.id)
    )
      newest.set(key, { id: row.id, at: row.at });
  }

  for (const { row, raw } of rows)
    yield* settle(
      ctx,
      tally,
      "skill_changes",
      raw,
      yield* Effect.gen(function* () {
        const coordinator = yield* ctx.coordinatorOf(row.repo);

        if (skillChangeIsOpen(row.state)) {
          if (newest.get(`${row.repo}\u0000${row.title}`)?.id !== row.id)
            return dropped(
              "an older change to the same skills; the newest stands",
            );

          yield* heldRow(ctx, {
            table: "skill_changes",
            id: row.id,
            at: row.at,
            kind: "review",
            coordinator,
            title: `Skill change: ${row.title}`,
            summary: row.reason,
            choices: approveOrDrop,
            recommendation: "approve",
            repo: row.repo,
          });

          return imported("an open skill change, held for the user's say");
        }

        yield* logRow(ctx, {
          table: "skill_changes",
          id: row.id,
          at: row.at,
          kind: "work",
          text: `Skill change ${row.state}: ${row.title} in ${row.repo}`,
          notable: true,
          coordinator,
        });

        return imported("a skill change that ended, kept as a Log row");
      }),
    );

  yield* settleBad(ctx, tally, "skill_changes", bad);
});

const prIndex = (ctx: Ctx) =>
  Effect.gen(function* () {
    const index = new Map<
      string,
      { readonly repo: string; readonly number: number | null }
    >();

    const { rows } = yield* collect(ctx, "shepherd_prs", ShepherdPrRow);

    for (const { row } of rows)
      index.set(row.id, { repo: row.repo, number: row.number ?? null });

    return index;
  });

const shepherdFixes = Effect.fn("Import.shepherdFixes")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const prs = yield* prIndex(ctx);

  yield* scan(ctx, tally, "shepherd_fixes", ShepherdFixRow, (row) =>
    Effect.gen(function* () {
      const pr = prs.get(row.pr);
      const id = `${row.run}/${row.pr}`;
      const coordinator = yield* ctx.coordinatorOf(pr?.repo);

      if (fixIsHeld(row)) {
        if (pr === undefined || pr.number === null)
          return dropped("a held fix whose pull request is gone");

        yield* heldRow(ctx, {
          table: "shepherd_fixes",
          id,
          at: row.at,
          kind: "review",
          coordinator,
          title: `Shepherd fix on ${pr.repo}#${pr.number}`,
          summary: row.summary ?? "",
          choices: fixChoices,
          recommendation: "approve",
          repo: pr.repo,
          number: pr.number,
        });

        return imported("a fix held for the user's answer");
      }

      yield* logRow(ctx, {
        table: "shepherd_fixes",
        id,
        at: row.at,
        kind: "work",
        text: `Shepherd fix ${row.outcome ?? row.state}${pr === undefined ? "" : ` on ${pr.repo}${pr.number === null ? "" : `#${pr.number}`}`}${row.summary === null || row.summary === undefined ? "" : `: ${firstLine(row.summary)}`}`,
        notable: false,
        coordinator,
        run: row.run,
      });

      return imported("a fix that's settled, kept as a Log row");
    }),
  );
});

const wikiEntries = Effect.fn("Import.wikiEntries")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  yield* scan(ctx, tally, "wiki_entries", WikiEntryRow, (row) =>
    Effect.gen(function* () {
      const repos = Option.getOrUndefined(parseJson(row.repos));

      const first = Array.isArray(repos)
        ? repos.find(Predicate.isString)
        : undefined;

      const coordinator = yield* ctx.coordinatorOf(first);

      if (wikiEntryIsPending(row.state)) {
        yield* heldRow(ctx, {
          table: "wiki_entries",
          id: row.id,
          at: row.at,
          kind: "wiki-change",
          coordinator,
          title: `Wiki entry about ${row.about}`,
          summary: row.text,
          choices: approveOrDrop,
          recommendation: "approve",
        });

        return imported("an entry not filed, held for review");
      }

      yield* logRow(ctx, {
        table: "wiki_entries",
        id: row.id,
        at: row.at,
        kind: "wiki",
        text: `Filed a wiki entry about ${row.about}`,
        notable: false,
        coordinator,
      });

      return rolled("a filed entry, rolled up with its day");
    }),
  );
});

/** The key of the proposal a standing note's scope goes in: one per repository, one for the coordinator's own notes. */
const noteKey = (scope: string) =>
  `import/notes/${Option.getOrUndefined(decodeRepo(scope)) ?? (scope === "upkeep" ? "upkeep" : "coordinator")}`;

/**
 * Standing notes go to their coordinator's page under `## Standing notes`, one
 * `###` entry per repository (`Coordination` for the rest), so a proposal is a
 * whole entry: every current note of that scope as a list, oldest first. One
 * proposal per entry because a later one would replace an earlier one.
 */
const notes = Effect.fn("Import.notes")(function* (ctx: Ctx, tally: Tally) {
  const { rows, bad } = yield* collect(ctx, "notes", NoteRow);

  const entries = new Map<
    string,
    {
      readonly placed: Placed;
      readonly scopes: Set<string>;
      readonly notes: Array<{
        readonly id: string;
        readonly text: string;
        readonly at: number;
      }>;
    }
  >();

  for (const { row } of rows) {
    if (!noteIsCurrent(row, ctx.now)) continue;

    const repo = Option.getOrUndefined(decodeRepo(row.scope));

    const placed = placeNote(
      row.scope,
      repo,
      repo === undefined ? "" : yield* ctx.coordinatorOf(repo),
    );

    const key = noteKey(row.scope);

    const entry = entries.get(key) ?? {
      placed,
      scopes: new Set<string>(),
      notes: [],
    };

    entry.scopes.add(row.scope);
    entry.notes.push({
      id: row.id,
      text: scrub(row.text, ctx.secrets),
      at: row.created_at,
    });
    entries.set(key, entry);
  }

  // An entry the wiki refuses (its page isn't there, or its text isn't one it
  // takes) keeps its notes out of the import: they're exported, with why
  const refused = new Map<string, string>();

  for (const [key, entry] of entries) {
    const ordered = entry.notes.toSorted(
      (a, b) => a.at - b.at || a.id.localeCompare(b.id),
    );

    yield* ctx.svc.wiki
      .propose({
        key,
        path: WikiPath.make(`coordinators/${entry.placed.coordinator}`),
        kind: "decision",
        heading: entry.placed.heading,
        section: "Standing notes",
        text: noteList(ordered.map((note) => note.text)),
        why: `The old Upkeep's standing notes (scope ${[...entry.scopes].join(", ")}), held for review`,
        by: { coordinator: CoordinatorId.make(entry.placed.coordinator) },
        at: instant(ordered[0]?.at ?? ctx.now),
      })
      .pipe(
        Effect.catchTags({
          ProposalInvalid: (error) =>
            Effect.sync(() => {
              refused.set(key, `the wiki refused it: ${error.message}`);
            }),
          PageNotFound: (error) =>
            Effect.sync(() => {
              refused.set(key, `its page ${error.path} isn't in the wiki`);
            }),
        }),
      );
  }

  for (const { row, raw } of rows) {
    const why = refused.get(noteKey(row.scope));

    yield* settle(
      ctx,
      tally,
      "notes",
      raw,
      !noteIsCurrent(row, ctx.now)
        ? dropped("a note that has ended, or was marked stale")
        : why === undefined
          ? imported(
              "a standing note still in force, held in its repository's entry on its coordinator's page",
            )
          : exported(`a standing note whose entry ${why}`),
    );
  }

  yield* settleBad(ctx, tally, "notes", bad);
});

const sessionTables = Effect.fn("Import.sessions")(function* (
  ctx: Ctx,
  tally: Tally,
  table: "heal_sessions" | "shepherd_sessions",
  seen: Set<string>,
) {
  const write = (
    id: string,
    session: string,
    at: number,
    repo: string | undefined,
    raw: Raw,
  ) =>
    Effect.gen(function* () {
      if (seen.has(session))
        return dropped("a copy of a session export already kept");

      seen.add(session);

      yield* logRow(ctx, {
        table,
        id,
        at,
        kind: "session",
        text: `Session ${session} ran${repo === undefined ? "" : ` on ${repo}`}`,
        notable: false,
        session,
      });

      yield* ctx.sink.write("sessions", {
        session,
        source: table,
        export: Predicate.isString(raw["export"]) ? raw["export"] : null,
      });

      return imported(
        "a session, kept as a Log row with its export in the export once",
      );
    });

  if (table === "heal_sessions")
    yield* scan(ctx, tally, table, HealSessionRow, (row, raw) =>
      write(row.run_id, row.session, row.at, row.repo, raw),
    );
  else {
    const prs = yield* prIndex(ctx);

    yield* scan(ctx, tally, table, ShepherdSessionRow, (row, raw) =>
      write(row.pr, row.session, row.at, prs.get(row.pr)?.repo, raw),
    );
  }
});

const shepherdPrs = Effect.fn("Import.shepherdPrs")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const known = new Map(
    (yield* ctx.svc.github.shepherdList({})).map((each) => [
      `${each.repo}#${each.number}`,
      each.state,
    ]),
  );

  yield* scan(ctx, tally, "shepherd_prs", ShepherdPrRow, (row) =>
    Effect.gen(function* () {
      const repo = Option.getOrUndefined(decodeRepo(row.repo));

      if (repo === undefined || row.number === null || row.number === undefined)
        return dropped("a branch still waiting for a pull request");

      const stopped = row.state === "stopped";
      const current = known.get(`${repo}#${row.number}`);

      if (current !== undefined && (current === "stopped") === stopped)
        return imported("a pull request Shepherd already holds");

      if (current === undefined) {
        const input: Mutable<Parameters<GitHub["Service"]["shepherdAdd"]>[0]> =
          {
            repo,
            number: row.number,
            at: instant(row.added_at),
          };

        const setting =
          row.override === null || row.override === undefined
            ? undefined
            : decodeSetting(row.override);

        if (setting !== undefined && Option.isSome(setting))
          input.setting = setting.value;

        const hours =
          row.hours === null || row.hours === undefined
            ? undefined
            : decodeHours(row.hours);

        if (hours !== undefined && Option.isSome(hours))
          input.hours = hours.value;

        // An import carries `at`, which is never refused
        yield* ctx.svc.github.shepherdAdd(input).pipe(Effect.orDie);
      }

      if (stopped)
        yield* ctx.svc.github
          .shepherdUpdate({
            repo,
            number: row.number,
            state: "stopped",
            stopped: row.stopped ?? "Stopped before the switch",
          })
          .pipe(Effect.orDie);

      return imported("a pull request Shepherd looks after");
    }),
  );
});

const shepherdEvents = Effect.fn("Import.shepherdEvents")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const prs = yield* prIndex(ctx);

  yield* scan(ctx, tally, "shepherd_events", ShepherdEventRow, (row) =>
    Effect.gen(function* () {
      const pr = prs.get(row.pr);
      const repo = Option.getOrUndefined(decodeRepo(pr?.repo));

      if (pr === undefined || repo === undefined || pr.number === null)
        return dropped("an event of a pull request that isn't looked after");

      const input: Mutable<Parameters<GitHub["Service"]["shepherdRecord"]>[0]> =
        {
          key: `import/shepherd_events/${row.id}`,
          repo,
          number: pr.number,
          kind: "noticed",
          text: scrub(row.title, ctx.secrets) || row.kind,
          at: instant(row.at),
        };

      if (row.url !== null && row.url !== undefined) input.url = row.url;

      if (row.author !== null && row.author !== undefined)
        input.author = row.author;

      if (row.trusted !== null && row.trusted !== undefined)
        input.trusted = row.trusted > 0;

      const run =
        row.run === null || row.run === undefined
          ? undefined
          : decodeRun(row.run);

      if (run !== undefined && Option.isSome(run)) input.run = run.value;

      return yield* ctx.svc.github.shepherdRecord(input).pipe(
        Effect.as(imported("an event on a pull request's Shepherd record")),
        Effect.catchTag("NotShepherded", () =>
          Effect.succeed(
            dropped("an event of a pull request that isn't looked after"),
          ),
        ),
      );
    }),
  );
});

const setState = (
  ctx: Ctx,
  automation: string,
  key: string,
  value: Json,
  at: number,
) =>
  Effect.gen(function* () {
    const id = decodeAutomation(automation);

    if (Option.isNone(id)) return yield* new StateMissing({ automation });

    yield* ctx.svc.automations
      .setState({ automation: id.value, key, value, at: instant(at) })
      .pipe(
        Effect.catchTag("AutomationNotFound", () =>
          Effect.fail(new StateMissing({ automation })),
        ),
      );
  });

const releaseTags = (ctx: Ctx) =>
  Effect.gen(function* () {
    const { rows } = yield* collect(ctx, "releases", ReleaseRow);

    return new Map(rows.map(({ row }) => [row.repo.toLowerCase(), row]));
  });

const releaseReviews = Effect.fn("Import.releaseReviews")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const releases = yield* releaseTags(ctx);

  yield* scan(ctx, tally, "release_reviews", ReleaseReviewRow, (row) =>
    Effect.gen(function* () {
      const release = releases.get(row.repo.toLowerCase());

      if (release === undefined)
        return exported("a review with no released version to file it under");

      const value = decodeJson({
        repo: row.repo,
        tag: release.tag,
        url: release.url,
        seenAt: release.seen_at,
        reviewedAt: row.at,
        scan: Option.getOrNull(parseJson(row.scan)),
        decisions: Option.getOrNull(parseJson(row.decisions)),
      });

      if (Option.isNone(value)) return exported("a review that isn't JSON");

      yield* setState(
        ctx,
        "bump",
        `release-review/${row.repo}@${release.tag}`,
        value.value,
        row.at,
      );

      return imported("a release review, kept as step state");
    }),
  );
});

const releasesTable = Effect.fn("Import.releases")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const { rows } = yield* collect(ctx, "release_reviews", ReleaseReviewRow);
  const reviewed = new Set(rows.map(({ row }) => row.repo.toLowerCase()));

  yield* scan(ctx, tally, "releases", ReleaseRow, (row) =>
    Effect.succeed(
      reviewed.has(row.repo.toLowerCase())
        ? imported("the version its review is filed under")
        : exported("a released version with no review"),
    ),
  );
});

const sourceState = Effect.fn("Import.sourceState")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  const { rows, bad } = yield* collect(ctx, "source_state", SourceStateRow);

  const byRepo = new Map<
    string,
    {
      readonly sources: Record<
        string,
        { values: Record<string, string>; changedAt?: number }
      >;
      at: number | undefined;
    }
  >();

  for (const { row, raw } of rows) {
    if (row.seen === null || row.seen === undefined) {
      yield* settle(
        ctx,
        tally,
        "source_state",
        raw,
        dropped("a link never seen, so nothing to keep"),
      );
      continue;
    }

    const entry = byRepo.get(row.repo) ?? { sources: {}, at: undefined };
    const source = entry.sources[row.source] ?? { values: {} };

    source.values[row.link] = row.seen;

    if (row.changed_at !== null && row.changed_at !== undefined)
      source.changedAt = Math.max(source.changedAt ?? 0, row.changed_at);

    // A link that never changed was still last checked then
    const at = row.changed_at ?? row.checked_at;

    if (at !== null && at !== undefined) entry.at = Math.max(entry.at ?? 0, at);

    entry.sources[row.source] = source;
    byRepo.set(row.repo, entry);
    yield* settle(
      ctx,
      tally,
      "source_state",
      raw,
      imported("a source link, kept as step state"),
    );
  }

  for (const [repo, entry] of byRepo) {
    const value = decodeJson(entry.sources);

    if (Option.isSome(value))
      yield* setState(
        ctx,
        "drift",
        `source/${repo}`,
        value.value,
        entry.at ?? ctx.now,
      );
  }

  yield* settleBad(ctx, tally, "source_state", bad);
});

const pushSubscriptions = Effect.fn("Import.pushSubscriptions")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  yield* scan(ctx, tally, "push_subscriptions", PushSubscriptionRow, (row) =>
    Effect.gen(function* () {
      yield* ctx.svc.notifier.subscribe({
        endpoint: row.endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
        label: row.client_name,
      });

      return imported(
        "a push subscription, subscribed again through the Notifier",
      );
    }),
  );
});

const reportDefinitions = Effect.fn("Import.reportDefinitions")(function* (
  ctx: Ctx,
  tally: Tally,
) {
  yield* scan(ctx, tally, "report_definitions", ReportDefinitionRow, (row) =>
    Effect.succeed(
      ctx.landed.has(row.id)
        ? imported("landed as a switched-off automation definition")
        : exported("a report definition that can't land as an automation"),
    ),
  );
});

const Everything = Schema.Record(Schema.String, Schema.Unknown);

const exportAll = (ctx: Ctx, tally: Tally, table: string, reason: string) =>
  eachRow(
    ctx.legacy,
    table,
    Everything,
    (_row, raw) => settle(ctx, tally, table, raw, exported(reason)),
    (bad) => settle(ctx, tally, table, bad.raw, exported(reason)),
  );

const dropAll = (ctx: Ctx, tally: Tally, reason: string, rows: number) =>
  Effect.sync(() => {
    tally.add("dropped", reason, rows);
  }).pipe(Effect.andThen(ctx.checkpoint));

type Handler = (
  ctx: Ctx,
  tally: Tally,
) => Effect.Effect<void, LeakedSecret | StateMissing>;

const handlers = new Map<string, Handler>([
  ["runs", runs],
  ["log_lines", logLines],
  ["github_events", githubEvents],
  ["tasks", tasks],
  ["entries", entries],
  ["skill_changes", skillChanges],
  ["shepherd_fixes", shepherdFixes],
  ["wiki_entries", wikiEntries],
  ["notes", notes],
  ["shepherd_prs", shepherdPrs],
  ["shepherd_events", shepherdEvents],
  ["release_reviews", releaseReviews],
  ["releases", releasesTable],
  ["source_state", sourceState],
  ["push_subscriptions", pushSubscriptions],
  ["report_definitions", reportDefinitions],
]);

// The coordinators

/** What the overlay adds to each coordinator's remit, once: only when the remit changes. */
export const seedCoordinators = Effect.fn("Import.seedCoordinators")(function* (
  overlay: Overlay,
) {
  const coordinators = yield* Coordinators;

  for (const [name, extra] of Object.entries(overlay.coordinators ?? {})) {
    const id = Option.getOrUndefined(
      Schema.decodeUnknownOption(CoordinatorId)(name),
    );

    if (id === undefined) continue;

    const found = yield* coordinators
      .get({ coordinator: id })
      .pipe(Effect.option);

    if (Option.isNone(found)) continue;

    const { remit } = found.value;

    const next = {
      ...remit,
      repos: [...new Set([...remit.repos, ...(extra.repos ?? [])])],
      ownerGlobs: [
        ...new Set([...remit.ownerGlobs, ...(extra.ownerGlobs ?? [])]),
      ],
      machines: [...new Set([...remit.machines, ...(extra.machines ?? [])])],
    };

    if (JSON.stringify(next) === JSON.stringify(remit)) continue;

    yield* coordinators
      .update({ coordinator: id, remit: next })
      .pipe(Effect.orDie);
  }
});

// The run

const routeLike = (coordinators: Coordinators["Service"]) => {
  const cache = new Map<string, CoordinatorId>();

  return (repo: string | null | undefined) =>
    Effect.gen(function* () {
      const slug = repoOf(repo);
      const key = slug ?? "";
      const known = cache.get(key);

      if (known !== undefined) return known;

      const routed = yield* coordinators.route(
        slug === undefined ? {} : { repo: slug },
      );

      cache.set(key, routed.coordinator);

      return routed.coordinator;
    });
};

/** Writes the landing's files into the wiki's working tree, uncommitted, and has Automations read them. */
const land = Effect.fn("Import.land")(function* (
  ctx: Pick<Ctx, "svc">,
  legacy: Legacy,
  options: Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const { wikiDir } = yield* ServerConfig;

  const reports: Array<{ id: string; body: string }> = [];

  yield* eachRow(
    legacy,
    "report_definitions",
    ReportDefinitionRow,
    (row) =>
      Effect.sync(() => {
        reports.push({ id: row.id, body: row.body });
      }),
    () => Effect.void,
  );

  const landing = buildLanding({
    reports,
    machines: options.overlay.machines ?? [],
    extras: options.extras,
    sort: options.sort,
  });

  if (landing.problems.length > 0)
    return yield* new LandingInvalid({ problems: landing.problems });

  for (const file of landing.files) {
    const path = `${wikiDir}/${file.path}`;

    yield* fs
      .makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true })
      .pipe(Effect.orDie);

    const same = yield* fs.readFileString(path).pipe(
      Effect.map((text) => text === file.text),
      Effect.orElseSucceed(() => false),
    );

    if (!same) yield* fs.writeFileString(path, file.text).pipe(Effect.orDie);
  }

  for (const trim of landing.trims)
    yield* fs.remove(`${wikiDir}/${trim}`, { force: true }).pipe(Effect.orDie);

  const reloaded = yield* ctx.svc.automations.reload();

  if (reloaded.invalid.length > 0)
    return yield* new LandingInvalid({
      problems: reloaded.invalid.map((each) => ({
        path: each.path,
        message: each.issues.map((issue) => issue.message).join(", "),
      })),
    });

  return landing.reports;
});

/**
 * The import. Reads `options.legacy`, which it never writes, lands the
 * wiki's files, seeds the coordinators, moves every table through its
 * service, rolls up the days it left non-notable rows on and prunes those
 * rows past what the Log keeps, and returns the
 * ledger, which has balanced or the import has failed.
 */
export const run = Effect.fn("Import.run")(function* (options: Options) {
  const svc: Svc = {
    automations: yield* Automations,
    coordinators: yield* Coordinators,
    github: yield* GitHub,
    held: yield* Held,
    inbox: yield* Inbox,
    log: yield* Log,
    notifier: yield* Notifier,
    wiki: yield* Wiki,
    work: yield* Work,
  };

  const { legacy } = options;
  const config = yield* ServerConfig;
  const now = yield* Clock.currentTimeMillis;

  const before = yield* manifestOf(legacy, options.legacyFile);

  if (before.integrity !== "ok")
    return yield* new LegacyDamaged({ findings: before.integrity });

  const secrets = yield* readSecrets(legacy);

  // Every legacy table's file, and `sessions`, which the two session tables share
  const sink = yield* openSink(
    options.exportDir,
    [...before.tables.map((each) => each.table), "sessions"],
    secrets,
  );

  const landed = yield* land({ svc }, legacy, options);

  yield* seedCoordinators(options.overlay);

  // The landing's pages are in the working tree only: the wiki refuses a change to a page it hasn't indexed
  yield* svc.wiki.reindex();

  const ctx: Ctx = {
    legacy,
    svc,
    now,
    zone: config.zone,
    secrets,
    sink,
    days: new Set(),
    rolledUp: new Map(),
    landed,
    checkpoint: options.checkpoint ?? Effect.void,
    coordinatorOf: routeLike(svc.coordinators),
  };

  const ledger: Array<LedgerLine> = [];
  const sessions = new Set<string>();

  // A pull request is added before its events are recorded on it
  const order = [
    ...before.tables.filter((each) => each.table === "shepherd_prs"),
    ...before.tables.filter((each) => each.table !== "shepherd_prs"),
  ];

  for (const table of order) {
    const tally = startTally();
    const plan = planOf(table.table);
    const handler = handlers.get(table.table);

    if (handler !== undefined) yield* handler(ctx, tally);
    else if (
      table.table === "heal_sessions" ||
      table.table === "shepherd_sessions"
    )
      yield* sessionTables(ctx, tally, table.table, sessions);
    else if (plan.disposition === "drop")
      yield* dropAll(ctx, tally, plan.rule, table.rows);
    else yield* exportAll(ctx, tally, table.table, plan.rule);

    ledger.push(lineOf(table.table, table.rows, tally));
  }

  yield* sink.flush;

  const rolled = [...ctx.days].toSorted();

  for (const day of rolled) yield* svc.log.rollUp({ day });

  // What the server's nightly housekeeping would do: the routine rows of the
  // rolled-up days, older than the Log keeps them, go now, so the new store
  // starts as small as it will be rather than after its first night
  const pruned = yield* svc.log.prune();

  // The old watcher's handled replies, so a door that shows one again
  // doesn't deliver it twice
  const { marked } = yield* svc.inbox.markHandled({
    messages: options.overlay.handledReplies ?? [],
  });

  const unbalanced = firstUnbalanced(ledger);

  if (unbalanced !== undefined) return yield* unbalanced;

  return {
    before,
    ledger,
    rolled,
    pruned: pruned.entries,
    handled: marked,
  } satisfies Result;
});
