/**
 * The Wiki service over SQL: the index of the wiki checkout's pages, briefs
 * by remit, proposals and their landing, notices and verify stamps. It owns
 * `wiki_pages`, `wiki_search`, `wiki_proposals`, `wiki_notices` and
 * `wiki_relies`, and it's the only thing that writes the checkout's files.
 *
 * Git steps (landing, saving an automation, the periodic pull) take one
 * lock, so the checkout is never written twice at once. Others edit the
 * checkout too, so a step never touches their uncommitted edits: it
 * fast-forwards or rebases onto the upstream, commits only its own paths,
 * and undoes only what it did itself. A write their edits block is tried
 * again for about 15 seconds, without the lock while it waits. Batching
 * waiting changes into held items takes a lock of its own, so two proposals
 * at once make one item.
 *
 * A change waits for the user only when it carries none of their words
 * (`said`) and would overturn or claim a decision of theirs, or changes a
 * page under `automations/` (`overturn.ts`); every other one is queued. The
 * landing checks queued rows again, against the page as it is by then, and
 * held rows are checked again at boot and each hour, so one that no longer
 * waits is queued and a card left with nothing is withdrawn.
 *
 * Log rows (all `wiki`): proposing, rejecting, landing, saving and stamping
 * are notable; a failed landing or save is a notable warning, a failed
 * periodic pull a plain one. A landed change that adds, changes or removes a
 * decision has a notable row of its own, whose data says what it did, for
 * the Daily summary; the others share one notable row with their commit when
 * there's more than one. An imported proposal, made with its own `at`,
 * writes no row when proposed and waits, if it has to, from the next
 * batching. Rows are written after the write they describe has committed. A
 * landing tells each coordinator one FYI listing every change it relies on,
 * and wakes it at most once.
 *
 * A landing takes each entry once (`@upkeep/api/wiki/landing`): a later
 * proposal for the same entry, or a whole-page one beside others for its
 * page, waits for the next landing. When a check (the vault's lint or wiki
 * check) refuses the commit or push, each row is tried alone: the one that
 * fails alone, with every finding naming exactly its own page file and at
 * least one the page didn't already have at `HEAD`, is rejected with the
 * finding in the Log (a notable warning) and one held failure to its
 * coordinator carrying everything needed to fix and propose it again, and the
 * rest land. A decision with no heading, or a fix with a section and none, is
 * refused by `propose`, and one stored from before is set aside the same way
 * instead of landing. A failure that isn't a row's (the pull, the remote, or
 * a finding about another file or none, as a vault-wide breakage gives) fails
 * the landing at once and sets nothing more aside. A row whose page already
 * fails without it stays queued and fails the landing too, once the rows
 * behind it have been tried.
 */
import {
  CoordinatorId,
  HeldId,
  type SessionId,
  type Json,
  MachineId,
  RepoSlug,
  WikiPath,
} from "@upkeep/api/ids";
import type { Save } from "@upkeep/api/automations/Schema";
import { SaveFailed } from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import * as Runs from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Work from "@upkeep/api/work/Service";
import type { SearchQuery } from "@upkeep/api/search";
import {
  BriefPages,
  Decision,
  IndexEntry,
  type Land,
  type Landed,
  LandingFailed,
  type NewProposal,
  Notice,
  NotApproved,
  Page,
  PageNotFound,
  type PathRef,
  Proposal,
  ProposalInvalid,
  ProposalNotFound,
  type ProposalRef,
  type Rely,
  type SaveState,
  type Stamp,
} from "@upkeep/api/wiki/Schema";
import { Service } from "@upkeep/api/wiki/Service";
import { entryText } from "@upkeep/api/wiki/sections";
import { nextLanding, named } from "@upkeep/api/wiki/landing";
import { headingProblem, rewrite, sectionOf } from "@upkeep/api/wiki/rewrite";
import type { CoordinatorRef } from "@upkeep/api/coordinators/Schema";
import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import { SqlClient } from "effect/sql";
import { AutomationHooks } from "../automations/Hooks.ts";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { Blocked, GitFailed, make as makeGit } from "./Git.ts";
import { baseHashOf } from "./hash.ts";
import { lineProblems, listed, withLine } from "./indexLine.ts";
import {
  broughtFindings,
  CheckFailed,
  failedCheck,
  type Finding,
  findingsOf,
  isCheckFailure,
  newFindings,
  ownFindings,
} from "./landing.ts";
import { configOf, escaped, lintPage, textProblems } from "./lint.ts";
import {
  claimed,
  decisionChange,
  doubled,
  overturned,
  waits,
  worded,
} from "./overturn.ts";
import {
  entriesOf,
  factsOf,
  idOf,
  parsePage,
  repoOf,
  withKind,
} from "./parse.ts";
import { stateMarkdown, stateProblems } from "./state.ts";

interface PageRow {
  readonly path: string;
  readonly title: string;
  readonly kind: string;
  readonly summary: string;
  readonly coordinators: string;
  readonly markdown: string;
  readonly decisions: string;
  readonly verified_at: string | null;
  readonly updated_at: string;
}

interface ProposalRow {
  readonly id: string;
  readonly key: string | null;
  readonly path: string;
  readonly kind: string;
  readonly text: string;
  readonly heading: string | null;
  readonly why: string;
  readonly by: string;
  readonly state: string;
  readonly held: string | null;
  readonly urgent: number;
  readonly at: string;
  readonly approved_individually: number;
  readonly base_hash: string | null;
  readonly section: string | null;
  readonly index_line: string | null;
  readonly said: string | null;
}

interface NoticeRow {
  readonly path: string;
  readonly heading: string | null;
  readonly summary: string;
  readonly coordinators: string;
  readonly at: string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const decodeEntry = Schema.decodeUnknownSync(IndexEntry);
const decodeDecisions = Schema.decodeUnknownSync(Schema.Array(Decision));
const decodeProposal = Schema.decodeUnknownSync(Proposal);
const decodeNotice = Schema.decodeUnknownSync(Notice);
const isCoordinator = Schema.is(CoordinatorId);
const isRepo = Schema.is(RepoSlug);
const isMachine = Schema.is(MachineId);

const decodeJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Unknown),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const present = (entries: ReadonlyArray<readonly [string, unknown]>) =>
  Object.fromEntries(entries.filter(([, value]) => value !== null));

const entryOf = (row: PageRow): IndexEntry =>
  decodeEntry(
    present([
      ["path", row.path],
      ["title", row.title],
      ["kind", row.kind],
      ["summary", row.summary],
      ["coordinators", decodeJson(row.coordinators)],
      ["verifiedAt", row.verified_at],
      ["updatedAt", row.updated_at],
    ]),
  );

const proposalOf = (row: ProposalRow): Proposal =>
  decodeProposal(
    present([
      ["id", row.id],
      ["path", row.path],
      ["kind", row.kind],
      ["text", row.text],
      ["heading", row.heading],
      ["why", row.why],
      ["by", decodeJson(row.by)],
      ["state", row.state],
      ["held", row.held],
      ["section", row.section],
      ["indexLine", row.index_line],
      ["said", row.said === null ? null : decodeJson(row.said)],
      ["at", row.at],
    ]),
  );

/** A page as landing the change on `current` would leave it. */
const pageAfter = (
  current: string,
  change: {
    readonly kind: string;
    readonly text: string;
    readonly heading?: string | null | undefined;
    readonly section?: string | null | undefined;
  },
) =>
  change.kind === "new-page"
    ? change.text.endsWith("\n")
      ? change.text
      : `${change.text}\n`
    : rewrite(
        current,
        change.heading ?? undefined,
        change.text,
        sectionOf(change),
      );

/** Whether the page moved on under the row: a new page that's there now, or an entry changed since its proposer read it. */
const conflicting = (row: ProposalRow, exists: boolean, current: string) =>
  row.kind === "new-page"
    ? Effect.succeed(exists)
    : row.heading === null || row.base_hash === null
      ? Effect.succeed(false)
      : baseHashOf(current, row.heading).pipe(
          Effect.map((hash) => hash !== row.base_hash),
        );

const noticeOf = (row: NoticeRow): Notice =>
  decodeNotice(
    present([
      ["path", row.path],
      ["heading", row.heading],
      ["summary", row.summary],
      ["coordinators", decodeJson(row.coordinators)],
      ["at", row.at],
    ]),
  );

/** A page's path as the index keeps it: the file's, without `.md`. */
const pathOf = (path: string) => WikiPath.make(path.replace(/\.md$/, ""));

/**
 * A path that stays inside the checkout, and is the one canonical spelling of
 * its page: no empty, `.`, `..` or dotted segments (so `./automations/x`,
 * `automations//x` and `.github/x` don't slip past the guards that read the
 * path's front), and no backslash.
 */
const isSafe = (path: string) =>
  path !== "" &&
  !path.includes("\0") &&
  !path.includes("\\") &&
  path.split("/").every((part) => part !== "" && !part.startsWith("."));

/** One line of the text, cut to `length` characters. */
const excerpt = (text: string, length: number) =>
  text.replaceAll(/\s+/g, " ").trim().slice(0, length);

/** The end of the text on one line, where git and the remote say why. */
const ending = (text: string, length: number) =>
  text.replaceAll(/\s+/g, " ").trim().slice(-length);

const hour = 3_600_000;
const day = 24 * hour;
const factsFresh = 30 * day;
const briefLimit = 4_000;
const noticesKept = 50;
const pullEvery = "30 minutes";

/** The checkout's file for a page path or a saved file's path. */
const fileOf = (dir: string, path: string) =>
  `${dir}/${path.endsWith(".md") ? path : `${path}.md`}`;

/** What the vault's own check is called in a failure, and how a landing knows its findings are already new. */
const wikiCheckCommand = "bun checks/wiki.ts";

/** What a row that failed alone has to answer for: the findings new with it; that its page already fails without it; or why it isn't the row's at all. */
type Answer =
  | { readonly fresh: ReadonlyArray<Finding> }
  | { readonly already: string }
  | { readonly failure: string };

/** What a git or file step failed with. */
interface Failure {
  readonly message: string;
}

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log.Service;
    const held = yield* Held.Service;
    const coordinators = yield* Coordinators.Service;
    const works = yield* Work.Service;
    const sessions = yield* Sessions.Service;
    const runs = yield* Runs.Service;
    const automations = yield* Automations.Service;
    const infra = yield* Infra.Service;
    const automationHooks = yield* AutomationHooks;
    const coordinatorHooks = yield* CoordinatorHooks;
    const git = yield* makeGit(config.wikiDir);

    const checkout = yield* Semaphore.make(1);
    const batching = yield* Semaphore.make(1);

    const note = (
      text: string,
      fields: {
        readonly path?: string;
        readonly coordinator?: string;
        readonly notable?: boolean;
        readonly level?: "info" | "warn";
        readonly data?: Json;
      } = {},
    ) => {
      const entry: Mutable<NewEntry> = {
        kind: "wiki",
        text,
        notable: fields.notable ?? true,
        level: fields.level ?? "info",
      };

      if (fields.path !== undefined) entry.wiki = pathOf(fields.path);

      if (fields.coordinator !== undefined && isCoordinator(fields.coordinator))
        entry.coordinator = fields.coordinator;

      if (fields.data !== undefined) entry.data = fields.data;

      return log.append(entry);
    };

    const pageRow = Effect.fnUntraced(function* (path: string) {
      const rows =
        yield* sql<PageRow>`SELECT * FROM wiki_pages WHERE path = ${pathOf(path)}`;

      return rows[0];
    });

    const requirePage = Effect.fnUntraced(function* (path: WikiPath) {
      const row = yield* pageRow(path);

      if (row === undefined) return yield* new PageNotFound({ path });

      return row;
    });

    const proposalRow = Effect.fnUntraced(function* (id: string) {
      const rows =
        yield* sql<ProposalRow>`SELECT * FROM wiki_proposals WHERE id = ${id}`;

      return rows[0];
    });

    const requireProposal = Effect.fnUntraced(function* (id: string) {
      const row = yield* proposalRow(id);

      if (row === undefined)
        return yield* new ProposalNotFound({ proposal: id });

      return row;
    });

    /** A proposal this call just wrote or read: it being gone is a defect, not a typed error. */
    const storedProposal = (id: string) =>
      requireProposal(id).pipe(Effect.catchTag("ProposalNotFound", Effect.die));

    /** Who owns a page by its path: the coordinator its repository, page or machine routes to. */
    const ownersOf = Effect.fnUntraced(function* (path: string) {
      const repo = repoOf(path);

      if (repo !== undefined && isRepo(repo))
        return [(yield* coordinators.route({ repo })).coordinator];

      const own = idOf(path, "coordinators");

      if (own !== undefined) return isCoordinator(own) ? [own] : [];

      const machine = idOf(path, "machines");

      if (machine !== undefined && isMachine(machine))
        return [(yield* coordinators.route({ machine })).coordinator];

      return [];
    });

    const reindexNow = Effect.fnUntraced(function* () {
      const listed = yield* fs
        .readDirectory(config.wikiDir, { recursive: true })
        .pipe(Effect.option);

      const existing = yield* sql<PageRow>`SELECT * FROM wiki_pages`;

      if (Option.isNone(listed)) {
        yield* note(`The wiki folder couldn't be read`, {
          notable: false,
          level: "warn",
        });

        return existing.length;
      }

      const files = listed.value
        .filter(
          (file) =>
            file.endsWith(".md") &&
            !file.split("/").some((part) => part.startsWith(".")),
        )
        .toSorted();

      const before = new Map(existing.map((row) => [row.path, row]));
      const seen = new Set<string>();
      const written: Array<PageRow> = [];
      let automationsChanged = false;

      for (const file of files) {
        const path = pathOf(file);
        const full = `${config.wikiDir}/${file}`;
        const markdown = yield* fs.readFileString(full).pipe(Effect.option);

        if (Option.isNone(markdown)) {
          seen.add(path);
          continue;
        }

        const info = yield* fs.stat(full).pipe(Effect.option);

        const modified =
          Option.isSome(info) && Option.isSome(info.value.mtime)
            ? info.value.mtime.value.toISOString()
            : DateTime.formatIso(yield* DateTime.now);

        const parsed = parsePage(path, markdown.value);
        const owners = yield* ownersOf(path);
        const old = before.get(path);

        const row: PageRow = {
          path,
          title: parsed.title,
          kind: parsed.kind,
          summary: parsed.summary,
          coordinators: encodeJson(owners),
          markdown: markdown.value,
          decisions: encodeJson(parsed.decisions),
          verified_at: old?.verified_at ?? null,
          updated_at: modified,
        };

        seen.add(path);

        if (
          old !== undefined &&
          old.title === row.title &&
          old.kind === row.kind &&
          old.summary === row.summary &&
          old.coordinators === row.coordinators &&
          old.markdown === row.markdown &&
          old.decisions === row.decisions &&
          old.updated_at === row.updated_at
        )
          continue;

        if (
          path.startsWith("automations/") &&
          (old === undefined || old.markdown !== row.markdown)
        )
          automationsChanged = true;

        written.push(row);
      }

      const gone = existing.filter((row) => !seen.has(row.path));

      if (gone.some((row) => row.path.startsWith("automations/")))
        automationsChanged = true;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const row of gone) {
            yield* sql`DELETE FROM wiki_pages WHERE path = ${row.path}`;
            yield* sql`DELETE FROM wiki_search WHERE path = ${row.path}`;
          }

          for (const row of written) {
            yield* sql`INSERT INTO wiki_pages
              (path, title, kind, summary, coordinators, markdown, decisions, verified_at, updated_at)
              VALUES (${row.path}, ${row.title}, ${row.kind}, ${row.summary}, ${row.coordinators},
                ${row.markdown}, ${row.decisions}, ${row.verified_at}, ${row.updated_at})
              ON CONFLICT (path) DO UPDATE SET
                title = excluded.title, kind = excluded.kind, summary = excluded.summary,
                coordinators = excluded.coordinators, markdown = excluded.markdown,
                decisions = excluded.decisions, updated_at = excluded.updated_at`;

            yield* sql`DELETE FROM wiki_search WHERE path = ${row.path}`;
            yield* sql`INSERT INTO wiki_search (path, title, summary, markdown)
              VALUES (${row.path}, ${row.title}, ${row.summary}, ${row.markdown})`;
          }
        }),
      );

      if (automationsChanged)
        yield* automations.reload().pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logError(
              "The automations reload after a reindex failed",
              cause,
            ),
          ),
        );

      return seen.size;
    });

    const reindex = Effect.fn("Wiki.reindex")(function* () {
      return yield* checkout.withPermit(reindexNow());
    });

    const index = Effect.fn("Wiki.index")(function* () {
      const rows = yield* sql<PageRow>`SELECT * FROM wiki_pages ORDER BY path`;

      return rows.map(entryOf);
    });

    const page = Effect.fn("Wiki.page")(function* (input: PathRef) {
      const row = yield* requirePage(input.path);

      return Page.make({
        entry: entryOf(row),
        markdown: row.markdown,
        decisions: decodeDecisions(decodeJson(row.decisions)),
      });
    });

    const search = Effect.fn("Wiki.search")(function* (input: SearchQuery) {
      const match = input.text
        .replaceAll("\0", " ")
        .split(/\s+/)
        .filter((word) => word !== "")
        .map((word) => `"${word.replaceAll('"', '""')}"`)
        .join(" ");

      if (match === "") return [];

      const limit = Math.min(50, Math.max(1, input.limit));

      const rows =
        input.coordinator === undefined
          ? yield* sql<PageRow>`SELECT p.* FROM wiki_search JOIN wiki_pages p ON p.path = wiki_search.path
              WHERE wiki_search MATCH ${match}
              ORDER BY bm25(wiki_search), p.path LIMIT ${limit}`
          : yield* sql<PageRow>`SELECT p.* FROM wiki_search JOIN wiki_pages p ON p.path = wiki_search.path
              WHERE wiki_search MATCH ${match}
                AND EXISTS (SELECT 1 FROM json_each(p.coordinators) WHERE value = ${input.coordinator})
              ORDER BY bm25(wiki_search), p.path LIMIT ${limit}`;

      return rows.map(entryOf);
    });

    const brief = Effect.fn("Wiki.brief")(function* (input: CoordinatorRef) {
      const own = `coordinators/${input.coordinator}`;

      const rows = yield* sql<PageRow>`SELECT * FROM wiki_pages
        WHERE (EXISTS (SELECT 1 FROM json_each(coordinators) WHERE value = ${input.coordinator})
          OR path = ${own}
          OR path IN (SELECT path FROM wiki_relies WHERE coordinator = ${input.coordinator}))
          AND path != ${`${own}/state`}
        ORDER BY path`;

      const now = yield* Clock.currentTimeMillis;

      interface Carried {
        readonly path: WikiPath;
        readonly title: string;
        readonly verified: number;
        decisions: ReadonlyArray<Decision>;
        facts: string;
      }

      const carried: Array<Carried> = rows.map((row) => {
        const verified =
          row.verified_at === null ? undefined : Date.parse(row.verified_at);

        return {
          path: pathOf(row.path),
          title: row.title,
          verified: verified ?? Number.NEGATIVE_INFINITY,
          decisions: decodeDecisions(decodeJson(row.decisions)).filter(
            (decision) => decision.his,
          ),
          facts:
            verified !== undefined && now - verified <= factsFresh
              ? factsOf(row.markdown)
              : "",
        };
      });

      const size = () =>
        carried.reduce(
          (total, each) =>
            total +
            each.facts.length +
            each.decisions.reduce(
              (sum, decision) =>
                sum + decision.heading.length + decision.text.length,
              0,
            ),
          0,
        );

      const oldestFirst = carried.toSorted(
        (a, b) => a.verified - b.verified || a.path.localeCompare(b.path),
      );

      for (const each of oldestFirst) {
        if (size() <= briefLimit) break;

        each.facts = "";
      }

      for (const each of oldestFirst) {
        if (size() <= briefLimit) break;

        each.decisions = [];
      }

      return BriefPages.make({
        coordinator: input.coordinator,
        pages: carried.map((each) => ({
          path: each.path,
          title: each.title,
          decisions: each.decisions,
          facts: each.facts,
        })),
      });
    });

    const rely = Effect.fn("Wiki.rely")(function* (input: Rely) {
      yield* requirePage(input.path);

      yield* sql`INSERT OR IGNORE INTO wiki_relies (coordinator, path)
        VALUES (${input.coordinator}, ${pathOf(input.path)})`;
    });

    const notices = Effect.fn("Wiki.notices")(function* (
      input: CoordinatorRef,
    ) {
      const rows = yield* sql<NoticeRow>`SELECT * FROM wiki_notices
        WHERE EXISTS (SELECT 1 FROM json_each(coordinators) WHERE value = ${input.coordinator})
        ORDER BY at DESC, id DESC LIMIT ${noticesKept}`;

      return rows.map(noticeOf);
    });

    const stamp = Effect.fn("Wiki.stamp")(function* (input: Stamp) {
      const at = DateTime.formatIso(yield* DateTime.now);

      const rows = yield* sql<PageRow>`UPDATE wiki_pages SET verified_at = ${at}
        WHERE path = ${pathOf(input.path)} RETURNING *`;

      const row = rows[0];

      if (row === undefined)
        return yield* new PageNotFound({ path: input.path });

      yield* note(`Verified ${row.path}`, {
        path: row.path,
        coordinator: input.by,
      });

      return entryOf(row);
    });

    /** What a waiting change's card says of it: each decision of the user's it would overturn, claim or give the name of to another entry, as the page has it now and as it would. */
    const onCard = Effect.fnUntraced(function* (row: ProposalRow) {
      const current = (yield* pageRow(row.path))?.markdown ?? "";
      const after = pageAfter(current, row);
      const entries = entriesOf(after);

      const lost = overturned(current, after).map((was) => {
        const now = entries.find((entry) => entry.heading === was.heading);

        const would =
          now === undefined
            ? "(removed)"
            : worded(now.body) === worded(was.text)
              ? "(the same words, no longer marked as yours)"
              : excerpt(now.body, 200);

        return `${row.path} ${was.heading}\nNow: ${excerpt(was.text, 200)}\nWould say: ${would}`;
      });

      const added = claimed(current, after).map(
        (each) =>
          `${row.path} ${each.heading}\nWould be marked as your decision: ${excerpt(each.text, 200)}`,
      );

      const second = doubled(current, after).map((heading) => {
        const had = entriesOf(current).flatMap((entry) =>
          entry.heading === heading ? [worded(entry.body)] : [],
        );

        const other = entries.find(
          (entry) =>
            entry.heading === heading && !had.includes(worded(entry.body)),
        );

        return `${row.path} ${heading}\nYour decision isn't reworded, but a second entry would take its name: ${other === undefined ? "(the same words again)" : excerpt(other.body, 200)}`;
      });

      const changes = [...lost, ...added, ...second];

      return {
        theirs: changes.length > 0,
        rewords: lost.length + added.length > 0,
        text:
          changes.length > 0
            ? changes.join("\n\n")
            : `${row.path}${row.heading === null ? "" : ` ${row.heading}`}: ${excerpt(row.text, 100)}`,
      };
    });

    /** Holds the coordinator's unbatched waiting changes as one item, once enough, old enough or urgent. */
    const batch = Effect.fnUntraced(function* (coordinator: string) {
      yield* batching.withPermit(
        Effect.gen(function* () {
          const rows = yield* sql<ProposalRow>`SELECT * FROM wiki_proposals
            WHERE state = 'held' AND held IS NULL AND json_extract(by, '$.coordinator') = ${coordinator}
            ORDER BY at, rowid`;

          const first = rows[0];

          if (first === undefined || !isCoordinator(coordinator)) return;

          const settings = yield* infra.settings();
          const now = yield* Clock.currentTimeMillis;
          const urgent = rows.some((row) => row.urgent === 1);

          const due =
            urgent ||
            rows.length >= settings.wikiBatch.entries ||
            now - Date.parse(first.at) >= settings.wikiBatch.hours * hour;

          if (!due) return;

          const paths = [...new Set(rows.map((row) => row.path))];
          const only = paths.length === 1 ? paths[0] : undefined;
          const cards = yield* Effect.forEach(rows, onCard);
          const theirs = cards.filter((card) => card.theirs).length;
          const rewords = cards.some((card) => card.rewords);

          const touching = rewords
            ? "to your decisions"
            : "reusing a decision's name";

          const changes = `${rows.length} wiki ${rows.length === 1 ? "change" : "changes"}`;
          const key = `wiki-change:${first.id}:${rows.length}`;

          const card = {
            kind: "wiki-change",
            coordinator,
            title:
              theirs === 0
                ? `${changes} to check`
                : theirs === rows.length
                  ? `${changes} ${touching}`
                  : `${changes}, ${theirs} ${touching}`,
            summary: [
              theirs === 0
                ? "Waiting for you, with none of your words to go on."
                : rewords
                  ? "Would change decisions of yours, with none of your words to go on."
                  : "Would add a second entry under the name of a decision of yours, with none of your words to go on. Nothing of yours is reworded.",
              ...cards.map((each) => each.text),
            ].join("\n\n"),
            recommendation: "approve",
            choices: [
              { id: "approve", label: "Approve all" },
              { id: "reject", label: "Reject all" },
            ],
            about: only === undefined ? {} : { wiki: pathOf(only) },
            urgent,
          } as const;

          let item = yield* held.hold({ ...card, key });

          // A card these rows were on before, since emptied, still has the key
          if (item.state !== "open")
            item = yield* held.hold({ ...card, key: `${key}:${now}` });

          for (const row of rows) {
            yield* sql`UPDATE wiki_proposals SET held = ${item.id}
              WHERE id = ${row.id} AND state = 'held' AND held IS NULL`;
          }

          yield* settle(item);
        }),
      );
    });

    /** An answered `wiki-change` item approves or rejects every proposal still waiting in it. */
    const settle = Effect.fnUntraced(function* (item: HeldItem) {
      if (item.kind !== "wiki-change" || item.state !== "answered") return;

      const choice = item.answer?.choice;

      if (choice === "approve")
        yield* sql`UPDATE wiki_proposals SET state = 'queued'
          WHERE held = ${item.id} AND state = 'held'`;

      if (choice === "reject")
        yield* sql`UPDATE wiki_proposals SET state = 'rejected'
          WHERE held = ${item.id} AND state = 'held'`;
    });

    /** Whether the card has the user's approve or reject, which is then what happens to its rows. */
    const decided = (heldId: string) =>
      held.get({ held: HeldId.make(heldId) }).pipe(
        Effect.option,
        Effect.map(
          (item) =>
            Option.isSome(item) &&
            item.value.state === "answered" &&
            (item.value.answer?.choice === "approve" ||
              item.value.answer?.choice === "reject"),
        ),
      );

    /**
     * Queues every held change that no longer waits, by the rule `propose`
     * holds by, and withdraws the cards that empties. It rejects none: one
     * that couldn't land as it stands stays held.
     */
    const release = Effect.fnUntraced(function* () {
      yield* batching.withPermit(
        Effect.gen(function* () {
          const rows = yield* sql<ProposalRow>`SELECT * FROM wiki_proposals
            WHERE state = 'held' ORDER BY at, rowid`;

          const emptied = new Set<string>();
          let queued = 0;

          for (const row of rows) {
            if (row.held !== null && (yield* decided(row.held))) continue;

            const page = yield* pageRow(row.path);

            if (page === undefined && row.kind !== "new-page") continue;

            const current = page?.markdown ?? "";

            // A decision held before the server marked them gets the mark it
            // would now; an import is left as it was
            const text =
              row.kind === "decision" && !row.key?.startsWith("import/")
                ? withKind(row.text, row.said !== null)
                : row.text;

            if (
              row.said === null &&
              waits(row.path, current, pageAfter(current, { ...row, text }))
            )
              continue;

            if (
              headingProblem(row) !== undefined ||
              (yield* conflicting(row, page !== undefined, current))
            )
              continue;

            const flipped =
              yield* sql<ProposalRow>`UPDATE wiki_proposals SET state = 'queued', held = NULL, text = ${text}
                WHERE id = ${row.id} AND state = 'held' RETURNING *`;

            if (flipped[0] === undefined) continue;

            queued += 1;

            if (row.held !== null) emptied.add(row.held);
          }

          for (const card of emptied) yield* withdrawIfSettled(card);

          if (queued > 0)
            yield* note(
              `Queued ${queued} held wiki ${queued === 1 ? "change that no longer waits" : "changes that no longer wait"} for the user`,
              { notable: false },
            );
        }),
      );
    });

    const batchAll = Effect.fnUntraced(function* () {
      const owners = yield* sql<{
        readonly coordinator: string;
      }>`SELECT DISTINCT json_extract(by, '$.coordinator') AS coordinator FROM wiki_proposals
        WHERE state = 'held' AND held IS NULL`;

      for (const owner of owners) yield* batch(owner.coordinator);
    });

    const catchUp = Effect.fnUntraced(function* () {
      const answered = yield* held.list({
        kinds: ["wiki-change"],
        states: ["answered"],
        area: "all",
      });

      for (const item of answered) yield* settle(item);
    });

    /** The vault's lint rules: the `.markdownlint-cli2.jsonc` at the root of the checkout's repository, or none when it has no such file. */
    const lintRules = Effect.fnUntraced(
      function* () {
        let dir = config.wikiDir;

        for (let depth = 0; depth < 8; depth++) {
          const file = `${dir}/.markdownlint-cli2.jsonc`;

          if (yield* fs.exists(file))
            return configOf(yield* fs.readFileString(file));

          if (yield* fs.exists(`${dir}/.git`)) return undefined;

          const parent = dir.slice(0, dir.lastIndexOf("/"));

          if (parent === "" || parent === dir) return undefined;

          dir = parent;
        }

        return undefined;
      },
      Effect.catch(() => Effect.succeed(undefined)),
    );

    const refusal = (path: WikiPath, findings: ReadonlyArray<string>) =>
      new ProposalInvalid({
        path,
        findings,
        message: `${findings[0] ?? "Refused"}${findings.length > 1 ? ` (and ${findings.length - 1} more)` : ""}`,
      });

    /** Whether the vault's own check runs on this checkout, and so lists every page of the trees it covers in `index.md`. */
    const checksIndex = Effect.fnUntraced(
      function* (path: string) {
        if (!/^(?:sources|repos)\//.test(path)) return false;

        const top = (yield* git.run(["rev-parse", "--show-toplevel"])).trim();

        return yield* fs.exists(`${top}/checks/wiki.ts`);
      },
      Effect.catch(() => Effect.succeed(false)),
    );

    /**
     * Why a new page's `indexLine` can't be taken, or can't be left out:
     * it has to be a list item naming the page, there has to be a `##`
     * section of the index for it and the line mustn't bring lint findings
     * to `index.md`; and without one, the vault's check refuses a page the
     * index doesn't list, which landing would only find out later. An
     * import's page needn't carry one.
     */
    const indexProblems = Effect.fnUntraced(function* (
      path: string,
      line: string | undefined,
      imported: boolean,
    ) {
      const index = yield* fs
        .readFileString(fileOf(config.wikiDir, "index"))
        .pipe(Effect.catch(() => Effect.succeed("")));

      if (line === undefined) {
        return !imported &&
          index !== "" &&
          !listed(index, path) &&
          (yield* checksIndex(path))
          ? [
              `indexLine is needed: the wiki's check refuses a new page that index.md doesn't list as [[${path}]]. Give its line, such as "- [[${path}]]: what it covers."`,
            ]
          : [];
      }

      const problems = lineProblems(path, line);

      if (problems.length > 0) return problems;

      if (index === "")
        return ["indexLine has no index.md to go in: the wiki has none"];

      if (listed(index, path)) return [];

      const next = withLine(index, path, line);

      if (next === undefined)
        return [
          `indexLine has no \`## ${(path.split("/")[0] ?? "").replace(/^./, (first) => first.toUpperCase())}\` section in index.md to go under`,
        ];

      const rules = yield* lintRules();

      return rules === undefined
        ? []
        : newFindings(
            lintPage("index.md", next, rules),
            lintPage("index.md", index, rules),
          ).map(
            (each) => `indexLine, line ${each.line} of index.md: ${each.what}`,
          );
    });

    const propose = Effect.fn("Wiki.propose")(function* (raw: NewProposal) {
      const made = yield* sql.withTransaction(
        Effect.gen(function* () {
          if (raw.key !== undefined) {
            const same =
              yield* sql<ProposalRow>`SELECT * FROM wiki_proposals WHERE key = ${raw.key}`;

            if (same[0] !== undefined) return { row: same[0], created: false };
          }

          const id = yield* newId("prop");
          const at = DateTime.formatIso(raw.at ?? (yield* DateTime.now));
          const path = pathOf(raw.path);

          if (!isSafe(path))
            return yield* refusal(path, [
              `${raw.path} isn't a path in the wiki`,
            ]);

          const existing = yield* pageRow(path);

          if (raw.kind !== "new-page" && existing === undefined)
            return yield* new PageNotFound({ path });

          if (raw.kind === "new-page" && existing !== undefined)
            return yield* refusal(path, [
              "page exists: propose a fix or decision",
            ]);

          const unplaced = headingProblem(raw);

          if (unplaced !== undefined) return yield* refusal(path, [unplaced]);

          // An import says `<platform>` and means a placeholder: escape what
          // the lint would refuse rather than refusing the note
          const imported = raw.at !== undefined;

          const sent: NewProposal = imported
            ? Struct.assign(raw, { text: escaped(raw.text) })
            : raw;

          const problems = textProblems(sent.kind, sent.text);

          if (problems.length > 0) return yield* refusal(path, problems);

          const input: NewProposal =
            sent.kind === "decision" && !imported
              ? Struct.assign(sent, {
                  text: withKind(sent.text, sent.said !== undefined),
                })
              : sent;

          const current = existing?.markdown ?? "";
          const after = pageAfter(current, input);
          const rules = yield* lintRules();

          if (rules !== undefined) {
            const file = `${path}.md`;
            const found = lintPage(file, after, rules);

            const fresh =
              found.length === 0
                ? []
                : newFindings(
                    found,
                    input.kind === "new-page"
                      ? []
                      : lintPage(file, current, rules),
                  );

            if (fresh.length > 0)
              return yield* refusal(
                path,
                fresh.map((each) => `line ${each.line}: ${each.what}`),
              );
          }

          const marked =
            imported || input.said !== undefined ? [] : claimed(current, after);

          if (marked.length > 0)
            return yield* refusal(
              path,
              marked.map(
                (each) =>
                  `"${each.heading}" would be marked as the user's decision without their words: give their words or pick in said ({ quote, where }), or mark it proposed ("Kind: design decision, proposed by an agent")`,
              ),
            );

          if (input.kind !== "new-page" && input.indexLine !== undefined)
            return yield* refusal(path, [
              "indexLine is only for a new page: a page that exists is listed already",
            ]);

          if (input.kind === "new-page") {
            const unlisted = yield* indexProblems(
              path,
              input.indexLine,
              imported,
            );

            if (unlisted.length > 0) return yield* refusal(path, unlisted);
          }

          const state =
            input.said === undefined && waits(path, current, after)
              ? "held"
              : "queued";

          const baseHash =
            input.baseHash ??
            (input.kind !== "new-page" && input.heading !== undefined
              ? yield* baseHashOf(current, input.heading)
              : null);

          const said = input.said === undefined ? null : encodeJson(input.said);

          yield* sql`INSERT INTO wiki_proposals
            (id, key, path, kind, text, heading, why, by, state, held, urgent, at, base_hash, section, index_line, said)
            VALUES (${id}, ${input.key ?? null}, ${path}, ${input.kind}, ${input.text},
              ${input.heading ?? null}, ${input.why}, ${encodeJson(input.by)}, ${state}, NULL,
              ${input.urgent === true ? 1 : 0}, ${at}, ${baseHash}, ${input.section ?? null}, ${input.indexLine ?? null}, ${said})`;

          const row = yield* storedProposal(id);

          return { row, created: true };
        }),
      );

      if (!made.created) return proposalOf(made.row);

      const proposal = proposalOf(made.row);

      // An imported proposal (one with its own time) writes nothing to the
      // Log, and waits for the next batching (at boot, then hourly) rather
      // than being held on its own: its old time makes it due at once
      if (raw.at !== undefined) return proposal;

      yield* note(
        `Proposed ${proposal.kind} to ${proposal.path}: ${proposal.why}`,
        {
          path: proposal.path,
          coordinator: proposal.by.coordinator,
          data: { proposal: proposal.id },
        },
      );

      if (made.row.state === "held") yield* batch(proposal.by.coordinator);

      return proposalOf(yield* storedProposal(proposal.id));
    });

    const proposals = Effect.fn("Wiki.proposals")(function* () {
      const rows = yield* sql<ProposalRow>`SELECT * FROM wiki_proposals
        WHERE state IN ('queued', 'held') ORDER BY at, rowid`;

      return rows.map(proposalOf);
    });

    /** Whether the proposal is approved: on its own, or by the answer `approve` on its batch's item. */
    const approvedBy = Effect.fnUntraced(function* (row: ProposalRow) {
      if (row.approved_individually === 1) return true;

      if (row.held === null) return false;

      const item = yield* held
        .get({ held: HeldId.make(row.held) })
        .pipe(Effect.option);

      return (
        Option.isSome(item) &&
        item.value.state === "answered" &&
        item.value.answer?.choice === "approve"
      );
    });

    /**
     * Approves one proposal ahead of the rest of its batch, while the batch's
     * item is still open: it's queued at once, and a landing run is asked for
     * straight away (through the gate, as any trigger is), so it lands within
     * minutes. A proposal not yet batched has no item to approve it in, and
     * one in an answered or withdrawn item is that answer's to settle.
     */
    const approve = Effect.fn("Wiki.approve")(function* (input: ProposalRef) {
      const row = yield* requireProposal(input.proposal);

      const refused = new NotApproved(
        row.held === null
          ? { proposal: row.id }
          : { proposal: row.id, held: HeldId.make(row.held) },
      );

      if (row.state === "rejected" || row.held === null) return yield* refused;

      // Queued or landed already, on its own or by the item's answer
      if (row.state !== "held") return proposalOf(row);

      const item = yield* held
        .get({ held: HeldId.make(row.held) })
        .pipe(Effect.option);

      const open = Option.isSome(item) && item.value.state === "open";

      // Rejected between the read and the flip: nothing was approved
      const lost = Effect.gen(function* () {
        const now = yield* storedProposal(row.id);

        return now.state === "rejected" ? yield* refused : proposalOf(now);
      });

      // The item was answered `approve` and its settling hasn't reached this row yet
      if (!open) {
        if (!(yield* approvedBy(row))) return yield* refused;

        const queued = yield* sql<ProposalRow>`UPDATE wiki_proposals
          SET state = 'queued' WHERE id = ${row.id} AND state = 'held' RETURNING *`;

        return queued[0] === undefined ? yield* lost : proposalOf(queued[0]);
      }

      const flipped = yield* sql<ProposalRow>`UPDATE wiki_proposals
        SET state = 'queued', approved_individually = 1
        WHERE id = ${row.id} AND state = 'held' RETURNING *`;

      const approved = flipped[0];

      if (approved === undefined) return yield* lost;

      const proposal = proposalOf(approved);
      const by = input.decidedBy;

      yield* note(
        `Approved ${proposal.kind} to ${proposal.path}${by === undefined ? "" : `, answered by the agent ${by.name}`}: ${proposal.why}`,
        {
          path: proposal.path,
          coordinator: proposal.by.coordinator,
          data: {
            proposal: proposal.id,
            ...(by !== undefined && { session: by.session }),
          },
        },
      );

      yield* withdrawIfSettled(
        row.held,
        by && { reason: `Approved by the agent ${by.name}`, by: by.session },
      );

      yield* runs
        .emit({ event: "wiki.proposed" })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Asking for a wiki landing failed", cause),
          ),
        );

      return proposal;
    });

    /** Withdraws the open `wiki-change` item once every proposal in it is decided: rejected, landed, or approved on its own and queued. When an agent decided the last one, the card says so. */
    const withdrawIfSettled = Effect.fnUntraced(function* (
      heldId: string,
      agent?: { readonly reason: string; readonly by: SessionId },
    ) {
      const siblings = yield* sql<{
        readonly state: string;
      }>`SELECT state FROM wiki_proposals WHERE held = ${heldId}`;

      if (siblings.some((each) => each.state === "held")) return;

      const id = HeldId.make(heldId);
      const item = yield* held.get({ held: id }).pipe(Effect.option);

      if (Option.isSome(item) && item.value.state === "open")
        yield* held
          .withdraw({
            held: id,
            ...(agent !== undefined && {
              reason: agent.reason,
              session: agent.by,
            }),
          })
          .pipe(Effect.ignore);
    });

    const reject = Effect.fn("Wiki.reject")(function* (input: ProposalRef) {
      const row = yield* requireProposal(input.proposal);

      if (row.state !== "held" && row.state !== "queued")
        return proposalOf(row);

      /**
       * Taking the batching lock first means a `batch` either linked this
       * proposal to its item before the flip, or never sees it. A queued
       * proposal may be landing: waiting for `checkout` lets it finish, and
       * then we see what it became.
       */
      const flipped = yield* batching.withPermit(
        checkout.withPermit(
          sql<ProposalRow>`UPDATE wiki_proposals SET state = 'rejected'
            WHERE id = ${row.id} AND state IN ('held', 'queued') RETURNING *`,
        ),
      );

      if (flipped[0] === undefined)
        return proposalOf(yield* storedProposal(row.id));

      const rejected = proposalOf(flipped[0]);
      const heldId = flipped[0].held;
      const by = input.decidedBy;

      yield* note(
        `Rejected ${rejected.kind} to ${rejected.path}${by === undefined ? "" : `, answered by the agent ${by.name}`}: ${rejected.why}`,
        {
          path: rejected.path,
          coordinator: rejected.by.coordinator,
          data: {
            proposal: rejected.id,
            ...(by !== undefined && { session: by.session }),
          },
        },
      );

      if (heldId !== null)
        yield* withdrawIfSettled(
          heldId,
          by && { reason: `Rejected by the agent ${by.name}`, by: by.session },
        );

      return rejected;
    });

    const isAncestor = (commit: string, of: string) =>
      git
        .attempt(["merge-base", "--is-ancestor", commit, of])
        .pipe(Effect.map((out) => out.exitCode === 0));

    const rebasing = Effect.gen(function* () {
      for (const state of ["rebase-merge", "rebase-apply"]) {
        const path = (yield* git.run([
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          state,
        ])).trim();

        if (yield* fs.exists(path)) return true;
      }

      return false;
    });

    const blocked = (files: ReadonlyArray<string>) =>
      new Blocked({
        message: `Nothing was written, as someone else has uncommitted changes in ${files.join(", ")}`,
      });

    /**
     * Fails when moving to `upstream` would touch an uncommitted edit, or,
     * for a rebase, when there's any to a tracked file, which git refuses.
     * Ignored files count too: git writes over one without a word.
     */
    const unblocked = Effect.fnUntraced(function* (
      upstream: string,
      forward: boolean,
    ) {
      const status = yield* git.run([
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--ignored",
        "--untracked-files=all",
      ]);

      const incoming = new Set(
        (yield* git.run([
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-relative",
          "HEAD",
          upstream,
        ])).split("\0"),
      );

      const inTheWay = status.split("\0").flatMap((entry) => {
        const file = entry.slice(3);
        const untracked = entry.startsWith("??") || entry.startsWith("!!");

        const stops = incoming.has(file) || (!forward && !untracked);

        return entry !== "" && stops ? [file] : [];
      });

      if (inTheWay.length > 0) return yield* blocked(inTheWay);
    });

    /**
     * `git pull --rebase` without FETCH_HEAD, which another pull of the
     * checkout writes too, leaving two branches to rebase onto. The fetch is
     * tried again, as another one may hold the remote-tracking ref's lock.
     * It fast-forwards when it can, which leaves others' edits to other files
     * alone, and rebases only when the two have parted. `--fork-point` is what
     * pull does when the remote's history is rewritten.
     */
    const pullRebase = Effect.gen(function* () {
      yield* git
        .run(["fetch", "--quiet", "--no-write-fetch-head"])
        .pipe(
          Effect.retry({ times: 1, schedule: Schedule.spaced("1 second") }),
        );

      const upstream = (yield* git.run([
        "rev-parse",
        "--symbolic-full-name",
        "@{upstream}",
      ])).trim();

      const forked = yield* git.attempt([
        "merge-base",
        "--fork-point",
        upstream,
        "HEAD",
      ]);

      // The remote dropped commits the checkout has, which a rebase drops too
      const rewritten =
        forked.exitCode === 0 &&
        !(yield* isAncestor(forked.stdout.trim(), upstream));

      if (!rewritten && (yield* isAncestor(upstream, "HEAD"))) return;

      const forward = yield* isAncestor("HEAD", upstream);

      yield* unblocked(upstream, forward);

      if (forward) {
        yield* git.run([
          "merge",
          "--quiet",
          "--ff-only",
          "--no-autostash",
          upstream,
        ]);

        return;
      }

      // One already under way is someone else's, and isn't ours to abort
      const theirs = yield* rebasing;

      yield* git
        .run(["rebase", "--quiet", "--no-autostash", "--fork-point", upstream])
        .pipe(
          Effect.onError((cause) =>
            // Git says so too when theirs started after the check
            theirs ||
            /already a rebase-(merge|apply) directory/.test(Cause.pretty(cause))
              ? Effect.void
              : git.attempt(["rebase", "--abort"]).pipe(Effect.ignore),
          ),
        );
    });

    /** A file a step wrote: what it held before, if it was there, and what the step put in it. */
    interface Written {
      readonly before: string | undefined;
      readonly after: string;
    }

    /** The checkout's files as a step may write them. */
    interface Files {
      /** Fails when `file` has an uncommitted edit that isn't this step's, so claim it before deciding anything from its text. */
      readonly claim: (file: string) => Effect.Effect<void, Failure>;
      readonly write: (
        file: string,
        text: string,
      ) => Effect.Effect<void, Failure>;
    }

    const textOf = Effect.fnUntraced(function* (file: string) {
      return (yield* fs.exists(file))
        ? yield* fs.readFileString(file)
        : undefined;
    });

    const filesInto = (written: Map<string, Written>): Files => {
      const claim = Effect.fnUntraced(function* (file: string) {
        if (written.has(file)) return;

        const status = yield* git.run([
          "status",
          "--porcelain",
          "--ignored",
          "--untracked-files=all",
          "--",
          file,
        ]);

        if (status !== "")
          return yield* blocked([file.slice(config.wikiDir.length + 1)]);
      });

      const write = Effect.fnUntraced(function* (file: string, text: string) {
        yield* claim(file);

        const first = written.get(file);
        const before = first === undefined ? yield* textOf(file) : first.before;

        yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), {
          recursive: true,
        });
        written.set(file, { before, after: text });
        yield* fs.writeFileString(file, text);
      });

      return { claim, write };
    };

    /**
     * Undoes what a step did and nothing else: its commit, only while `HEAD`
     * is still it, what it staged, and each file it wrote that still holds
     * what it wrote and isn't committed.
     */
    const recover = Effect.fnUntraced(
      function* (
        commit: string | undefined,
        staged: ReadonlyArray<string>,
        written: ReadonlyMap<string, Written>,
      ) {
        // Someone committed on top, so what's staged may now be theirs
        if (commit !== undefined) {
          const undone = yield* git.attempt([
            "update-ref",
            "HEAD",
            `${commit}^`,
            commit,
          ]);

          if (undone.exitCode !== 0) return;
        }

        if (staged.length > 0)
          yield* git.attempt(["reset", "--quiet", "HEAD", "--", ...staged]);

        for (const [file, { before, after }] of written) {
          if ((yield* textOf(file)) !== after) continue;

          const status = yield* git.run([
            "status",
            "--porcelain",
            "--ignored",
            "--untracked-files=all",
            "--",
            file,
          ]);

          if (status === "") continue;

          yield* before === undefined
            ? fs.remove(file, { force: true })
            : fs.writeFileString(file, before);
        }
      },
      (recovering) => Effect.ignore(recovering),
    );

    const blockedRetries = 5;

    /** Tries a write again while others' edits block it, as they're usually committed within seconds. */
    const retryBlocked = <A, E, R>(step: Effect.Effect<A, E, R>) =>
      step.pipe(
        Effect.retry({
          times: blockedRetries,
          schedule: Schedule.spaced("3 seconds"),
          while: (error) => error instanceof Blocked,
        }),
      );

    /** `git commit` or `git push`, failing as `CheckFailed` when a check refused it and as `GitFailed` when git or the remote did. */
    const gated = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const out = yield* git.attempt(args);

      if (out.exitCode === 0) return;

      const command = `git ${args.join(" ")}`;

      // Both streams: git's own error goes to stderr whatever the hook wrote where
      const output = [out.stdout, out.stderr]
        .flatMap((part) => (part.trim() === "" ? [] : [part.trim()]))
        .join("\n");

      if (isCheckFailure(output))
        return yield* new CheckFailed({ command, message: output });

      return yield* new GitFailed({ command, message: output.slice(-1000) });
    });

    /**
     * The findings of the vault's own check (`bun checks/wiki.ts`, which
     * `mise run check:wiki` runs) on the checkout's tree as it is: none
     * when it passes, `undefined` when the repository has no such check.
     * A check that fails without saying what about fails the step, as
     * git does.
     */
    const wikiCheck = Effect.fnUntraced(function* () {
      const top = (yield* git.run(["rev-parse", "--show-toplevel"])).trim();

      if (!(yield* fs.exists(`${top}/checks/wiki.ts`))) return undefined;

      const out = yield* git.exec(top, "bun", ["checks/wiki.ts"]);

      if (out.exitCode === 0) return [];

      const output = [out.stdout, out.stderr]
        .flatMap((part) => (part.trim() === "" ? [] : [part.trim()]))
        .join("\n");

      const found = findingsOf(output);

      return found.length > 0
        ? found
        : yield* new GitFailed({
            command: wikiCheckCommand,
            message: output.slice(-1000),
          });
    });

    /**
     * Pulls, writes each change, and commits and pushes its own paths as one
     * commit; undone if any step fails. A `probe` pushes with `--dry-run`, which still
     * runs the push checks, and is undone even when it passes. A `land` also
     * runs the vault's own check on the written tree before committing: hk's
     * pre-push doesn't run it, and it looks at the whole vault, so only the
     * findings the changes bring count, as they would from a hook.
     */
    const commitChanges = Effect.fnUntraced(function* (
      describe: () => {
        readonly subject: string;
        readonly trailers: ReadonlyArray<string>;
      },
      changes: (files: Files) => Effect.Effect<ReadonlyArray<string>, Failure>,
      mode: "land" | "save" | "probe" = "save",
    ) {
      const probe = mode === "probe";
      const written = new Map<string, Written>();
      let staged: ReadonlyArray<string> = [];
      let commit: string | undefined;

      const steps = Effect.gen(function* () {
        yield* pullRebase;

        const known = mode === "land" ? yield* wikiCheck() : undefined;
        const touched = yield* changes(filesInto(written));

        if (touched.length === 0) return undefined;

        if (known !== undefined) {
          const brought = broughtFindings((yield* wikiCheck()) ?? [], known);

          if (brought.length > 0)
            return yield* new CheckFailed({
              command: wikiCheckCommand,
              message: brought.map((found) => found.text).join("\n"),
            });
        }

        staged = touched;
        yield* git.run(["add", "-A", "--", ...touched]);

        const unchanged = yield* git.attempt([
          "diff",
          "--cached",
          "--quiet",
          "--",
          ...touched,
        ]);

        if (unchanged.exitCode === 0) return undefined;

        const { subject, trailers } = describe();

        yield* gated([
          "commit",
          "-m",
          subject,
          ...(trailers.length === 0 ? [] : ["-m", trailers.join("\n")]),
          "--",
          ...touched,
        ]);
        commit = (yield* git.run(["rev-parse", "HEAD"])).trim();
        yield* gated(probe ? ["push", "--dry-run"] : ["push"]);

        return commit;
      });

      return yield* steps.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && !probe
            ? Effect.void
            : recover(commit, staged, written),
        ),
      );
    });

    /** What a landing made of its rows, beside the commit. */
    interface Outcome {
      /** Rows whose entry moved on, with it as the page has it now. */
      readonly conflicts: Map<string, string>;
      /** Rows that would now overturn a decision of the user's: they wait again. */
      readonly waiting: Set<string>;
      /** What each written row did to its page's decisions, when it did anything. */
      readonly decisions: Map<
        string,
        NonNullable<ReturnType<typeof decisionChange>>
      >;
    }

    /**
     * The rows' texts written to their pages, committed and pushed as one
     * commit; the commit's id. A row whose entry changed since its proposer
     * read it isn't written, and nor is one nobody approved, with none of the
     * user's words, that would now overturn or claim a decision of theirs:
     * both go in `outcome`, and the rest are.
     */
    const landRows = (rows: ReadonlyArray<ProposalRow>, outcome: Outcome) => {
      const skipped = new Set<string>();

      return commitChanges(
        () => {
          const landing = rows.filter((row) => !skipped.has(row.id));

          return {
            subject: `Land ${landing.length} wiki changes`,
            trailers: [
              ...new Set(
                landing.flatMap((row) => (row.held === null ? [] : [row.held])),
              ),
            ].map((id) => `Approved-by: held/${id}`),
          };
        },
        ({ claim, write }) =>
          Effect.gen(function* () {
            const touched = new Set<string>();

            for (const row of rows) {
              const file = fileOf(config.wikiDir, row.path);
              yield* claim(file);

              const exists = yield* fs.exists(file);
              const current = exists ? yield* fs.readFileString(file) : "";

              outcome.waiting.delete(row.id);
              outcome.decisions.delete(row.id);

              // A new page is never written over one that's there now, and
              // an entry changed since its proposer read it isn't either
              if (yield* conflicting(row, exists, current)) {
                outcome.conflicts.set(
                  row.id,
                  row.kind === "new-page" || row.heading === null
                    ? current
                    : (entryText(current, row.heading) ?? ""),
                );
                skipped.add(row.id);
                continue;
              }

              const after = pageAfter(current, row);

              // A row with an item was approved in it, or it wouldn't be here
              if (
                row.said === null &&
                row.held === null &&
                waits(row.path, current, after)
              ) {
                outcome.waiting.add(row.id);
                skipped.add(row.id);
                continue;
              }

              const change = decisionChange(current, after);

              if (change !== undefined) outcome.decisions.set(row.id, change);

              yield* write(file, after);

              touched.add(`${row.path}.md`);

              if (row.kind === "new-page" && row.index_line !== null) {
                const indexFile = fileOf(config.wikiDir, "index");

                yield* claim(indexFile);

                const index = (yield* fs.exists(indexFile))
                  ? yield* fs.readFileString(indexFile)
                  : "";

                // A section that's gone, or a page listed meanwhile, leaves
                // the index as it is: the vault's check says what's missing
                const listing = listed(index, row.path)
                  ? undefined
                  : withLine(index, row.path, row.index_line);

                if (listing !== undefined) {
                  yield* write(indexFile, listing);
                  touched.add("index.md");
                }
              }
            }

            return [...touched];
          }),
        "land",
      );
    };

    const markLanded = (rows: ReadonlyArray<ProposalRow>) =>
      sql.withTransaction(
        Effect.forEach(
          rows,
          (row) =>
            sql`UPDATE wiki_proposals SET state = 'landed' WHERE id = ${row.id}`,
          { discard: true },
        ),
      );

    /**
     * The page's findings as `HEAD` has them, which is what its row didn't
     * cause. The checks only look at what a push changes, so a copy of the
     * page, as `HEAD` has it, is committed beside it and pushed with
     * `--dry-run` for the checks to run on, then undone; its findings are
     * read back as the page's own. A page that isn't there yet had none.
     */
    const findingsAtHead = Effect.fnUntraced(function* (
      row: ProposalRow,
      prefix: string,
    ) {
      if (row.kind === "new-page") return [];

      const page = fileOf(config.wikiDir, row.path);
      const copy = `${row.path}.upkeep-probe`;
      const copied = `${prefix}${copy}.md`;

      const probed = yield* Effect.result(
        commitChanges(
          () => ({ subject: `Probe the checks on ${row.path}`, trailers: [] }),
          ({ claim, write }) =>
            Effect.gen(function* () {
              yield* claim(page);
              yield* write(
                fileOf(config.wikiDir, copy),
                (yield* textOf(page)) ?? "",
              );

              return [`${copy}.md`];
            }),
          "probe",
        ),
      );

      if (Result.isSuccess(probed)) return [];

      if (!(probed.failure instanceof CheckFailed))
        return yield* new GitFailed({
          command: "probing the checks",
          message: probed.failure.message,
        });

      return findingsOf(probed.failure.message).flatMap(
        (found): ReadonlyArray<Finding> =>
          found.file === copied
            ? [
                {
                  ...found,
                  file: `${prefix}${row.path}.md`,
                  what: found.what.replaceAll(copy, row.path),
                },
              ]
            : [],
      );
    });

    /**
     * What a row that failed alone with `failure` has to answer for: the
     * findings new with it, when every finding names exactly its own page
     * file (repo-relative, as the checks print it) and at least one is new; or
     * why it isn't the row's to answer for. The vault's own check, run here,
     * gives only findings new with the changes, so they need no comparing.
     */
    const answerFor = (row: ProposalRow, failure: CheckFailed) =>
      Effect.gen(function* () {
        const prefix = (yield* git.run(["rev-parse", "--show-prefix"])).trim();
        const own = ownFindings(failure.message, `${prefix}${row.path}.md`);

        if (own === undefined)
          return {
            failure: excerpt(
              failedCheck(
                failure.command,
                findingsOf(failure.message),
                failure.message,
              ),
              600,
            ),
          } satisfies Answer;

        const fresh =
          failure.command === wikiCheckCommand
            ? own
            : newFindings(own, yield* findingsAtHead(row, prefix));

        return fresh.length > 0
          ? ({ fresh } satisfies Answer)
          : ({
              already: excerpt(
                `${failedCheck(failure.command, own)}: ${row.path} fails the wiki's checks without this change too`,
                600,
              ),
            } satisfies Answer);
      }).pipe(
        Effect.catchTag("GitFailed", (error) =>
          Effect.succeed({ failure: error.message } satisfies Answer),
        ),
      );

    /**
     * A row that can't land as it stands is rejected with the reason in the
     * Log, and one held failure goes to its coordinator, whose summary (the
     * item has no other text field) carries what its proposer needs to fix
     * the text and propose again: the entry, kind, proposer, why, the reason
     * and the full text. The checks refuse it on its own, with findings the
     * page didn't have; or it has no heading and would replace its whole page
     * (`headingProblem`, on a row stored before `propose` refused one); or
     * its entry changed since its proposer read it, and landing would
     * overwrite what it never saw, so the held item shows the entry as it is
     * now beside the proposed text.
     */
    const setAside = Effect.fnUntraced(function* (
      row: ProposalRow,
      reason:
        | {
            readonly check: string;
            readonly findings: ReadonlyArray<Finding>;
          }
        | { readonly unplaced: string }
        | { readonly current: string },
    ) {
      const flipped =
        yield* sql<ProposalRow>`UPDATE wiki_proposals SET state = 'rejected'
        WHERE id = ${row.id} AND state = 'queued' RETURNING *`;

      if (flipped[0] === undefined) return;

      const proposal = proposalOf(flipped[0]);
      const entry = `${proposal.path}${proposal.heading === undefined ? "" : ` ${named(proposal.heading)}`}`;

      const by =
        proposal.by.session === undefined
          ? proposal.by.coordinator
          : `${proposal.by.coordinator} (session ${proposal.by.session})`;

      const aside =
        "findings" in reason
          ? (() => {
              const failed = excerpt(
                failedCheck(reason.check, reason.findings),
                600,
              );

              const found = reason.findings.map((each) => each.text).join("; ");

              return {
                log: failed,
                title: `A wiki change to ${entry} was set aside`,
                lines: [
                  failed,
                  `${proposal.id}, a ${proposal.kind} to ${entry} proposed by ${by}, failed that check on its own, so it was rejected and nothing of it landed.`,
                  `Why it was proposed: ${proposal.why}`,
                  ...(reason.findings.length > 1
                    ? [`Every finding: ${excerpt(found, 2000)}`]
                    : []),
                  `Its full text, to fix and propose again:\n\n${proposal.text}`,
                  ...(proposal.indexLine === undefined
                    ? []
                    : [`Its index line: ${proposal.indexLine}`]),
                ],
              };
            })()
          : "unplaced" in reason
            ? {
                log: `the heading check failed: ${reason.unplaced}`,
                title: `A wiki change to ${entry} was set aside`,
                lines: [
                  `The heading check failed: ${reason.unplaced}`,
                  `${proposal.id}, a ${proposal.kind} to ${entry}${proposal.section === undefined ? "" : ` (section ${proposal.section})`} proposed by ${by}, was rejected and nothing of it landed.`,
                  `Why it was proposed: ${proposal.why}`,
                  `Its full text, to propose again with a heading:\n\n${proposal.text}`,
                ],
              }
            : row.kind === "new-page"
              ? {
                  log: `${entry} was already a page when it landed, so landing it as a new page would overwrite it`,
                  title: `A new wiki page at ${entry} was set aside`,
                  lines: [
                    `${proposal.id}, a new page at ${entry} proposed by ${by}, was rejected and nothing of it landed: the page exists now, and landing it would have overwritten text its proposer never read.`,
                    `Why it was proposed: ${proposal.why}`,
                    `The page as it is now:\n\n${reason.current}`,
                    `The proposed text, to merge into it and propose as a fix:\n\n${proposal.text}`,
                  ],
                }
              : {
                  log: `${entry} changed after it was proposed, so landing it would overwrite what its proposer never read`,
                  title: `A wiki change to ${entry} conflicts with the page`,
                  lines: [
                    `${proposal.id}, a ${proposal.kind} to ${entry} proposed by ${by}, was rejected and nothing of it landed: the entry changed after it was proposed, so landing it would have overwritten text its proposer never read.`,
                    `Why it was proposed: ${proposal.why}`,
                    `The entry as the page has it now:\n\n${reason.current === "" ? "(the entry isn't on the page)" : reason.current}`,
                    `The proposed text, to merge into it and propose again:\n\n${proposal.text}`,
                  ],
                };

      yield* note(`Set aside ${proposal.kind} to ${entry}: ${aside.log}`, {
        path: proposal.path,
        coordinator: proposal.by.coordinator,
        level: "warn",
      });

      yield* held.hold({
        key: `wiki-set-aside:${proposal.id}`,
        kind: "failure",
        coordinator: proposal.by.coordinator,
        title: aside.title,
        summary: aside.lines.join("\n\n"),
        choices: [],
        about: {
          wiki: proposal.path,
          subject: `wiki-set-aside:${proposal.id}`,
        },
      });

      if (row.held !== null) yield* withdrawIfSettled(row.held);
    });

    const land = Effect.fn("Wiki.land")(function* (input: Land) {
      const chosen = input.proposals;

      let tries = 0;

      // Fails as `Blocked` while there are tries left, to wait without the lock
      const taking = (last: boolean) =>
        Effect.gen(function* () {
          const queued = (yield* sql<ProposalRow>`SELECT * FROM wiki_proposals
            WHERE state = 'queued' ORDER BY at, rowid`).filter(
            (row) => chosen === undefined || chosen.includes(row.id),
          );

          const limited =
            chosen === undefined && input.batch !== undefined
              ? queued.slice(0, Math.max(0, input.batch))
              : queued;

          const approved: Array<ProposalRow> = [];

          for (const row of limited) {
            if (row.held !== null && !(yield* approvedBy(row))) continue;

            // Stored before `propose` refused it, and approval doesn't make it safe
            const unplaced = headingProblem(row);

            if (unplaced === undefined) approved.push(row);
            else yield* setAside(row, { unplaced });
          }

          const rows = nextLanding(approved);

          if (rows.length === 0) return undefined;

          const written: Array<{
            readonly row: ProposalRow;
            readonly commit: string | undefined;
          }> = [];

          // Rows landing leaves out: one whose entry moved on since its
          // proposer read it is set aside with the entry as it is now, and
          // one that would now overturn a decision of the user's waits again
          const outcome: Outcome = {
            conflicts: new Map(),
            waiting: new Set(),
            decisions: new Map(),
          };

          const out = (row: ProposalRow) =>
            outcome.conflicts.has(row.id) || outcome.waiting.has(row.id);

          let asideCount = 0;
          let failure: string | undefined;

          const whole = yield* Effect.result(landRows(rows, outcome));

          if (
            !last &&
            Result.isFailure(whole) &&
            whole.failure instanceof Blocked
          )
            return yield* Effect.fail(whole.failure);

          if (Result.isSuccess(whole)) {
            const landing = rows.filter((row) => !out(row));

            yield* markLanded(landing);

            for (const row of landing)
              written.push({ row, commit: whole.success });
          } else if (!(whole.failure instanceof CheckFailed)) {
            failure = ending(whole.failure.message, 300);
          } else {
            // A check refused the batch: try each row on its own, so the one
            // it's about is set aside and the rest land. Anything else going
            // wrong (the pull, the remote) isn't a row's, so it ends the
            // landing with nothing more set aside.
            for (const row of rows) {
              const alone =
                rows.length === 1
                  ? whole
                  : yield* Effect.result(landRows([row], outcome));

              if (Result.isSuccess(alone)) {
                if (!out(row)) {
                  yield* markLanded([row]);
                  written.push({ row, commit: alone.success });
                }
              } else if (alone.failure instanceof CheckFailed) {
                const answer = yield* answerFor(row, alone.failure);

                if ("fresh" in answer) {
                  yield* setAside(row, {
                    check: alone.failure.command,
                    findings: answer.fresh,
                  });
                  asideCount += 1;
                } else if ("already" in answer) {
                  // Its page was broken before it: the row stays queued and
                  // the landing fails for heal, but the rows behind it on
                  // other pages are still tried
                  failure ??= answer.already;
                } else {
                  failure = answer.failure;
                  break;
                }
              } else {
                failure = ending(alone.failure.message, 300);
                break;
              }
            }
          }

          for (const row of rows) {
            const current = outcome.conflicts.get(row.id);

            if (current === undefined) continue;

            yield* setAside(row, { current });
            asideCount += 1;
          }

          const waiting = rows.filter((row) => outcome.waiting.has(row.id));

          for (const row of waiting) {
            yield* sql`UPDATE wiki_proposals SET state = 'held'
              WHERE id = ${row.id} AND state = 'queued'`;

            const proposal = proposalOf(yield* storedProposal(row.id));

            yield* note(
              `Held ${proposal.kind} to ${proposal.path}: landing it would now change a decision of yours`,
              {
                path: proposal.path,
                coordinator: proposal.by.coordinator,
                data: { proposal: proposal.id },
              },
            );
          }

          if (failure !== undefined)
            yield* note(
              `Landing ${rows.length} wiki changes failed: ${written.length} landed, ${asideCount} set aside, ${rows.length - written.length - asideCount - waiting.length} failed: ${failure}`,
              { level: "warn" },
            );

          return { written, failure, waiting, decisions: outcome.decisions };
        });

      const taken = yield* retryBlocked(
        Effect.suspend(() => {
          tries += 1;

          return checkout.withPermit(taking(tries > blockedRetries));
        }),
      ).pipe(
        Effect.catchTag("Blocked", (error) =>
          Effect.fail(new LandingFailed({ message: error.message })),
        ),
      );

      if (taken === undefined)
        return { proposals: [], notices: [] } satisfies Landed;

      const { written, decisions } = taken;

      // Batching takes its own lock, which is taken before the checkout's
      for (const owner of new Set(
        taken.waiting.map((row) => proposalOf(row).by.coordinator),
      ))
        yield* batch(owner);

      if (written.length > 0) yield* reindex();

      const landed: Array<Proposal> = [];
      const told: Array<Notice> = [];

      interface Change {
        readonly from: CoordinatorId;
        readonly path: WikiPath;
        readonly summary: string;
        /** It reaches work in flight: it was approved, or it changed a decision. */
        readonly decision: boolean;
      }

      // What each coordinator is told about this landing: every change it
      // relies on, in one message
      const changes = new Map<CoordinatorId, Array<Change>>();

      // Changes to no decision, which share one notable row when there are several
      const others = written.filter(({ row }) => !decisions.has(row.id));

      for (const { row, commit } of written) {
        const proposal = proposalOf(yield* storedProposal(row.id));
        const decision = decisions.get(row.id);

        const at = DateTime.formatIso(yield* DateTime.now);

        const owners = decodeJson(
          (yield* pageRow(row.path))?.coordinators ?? "[]",
        );

        const relying = yield* sql<{
          readonly coordinator: string;
        }>`SELECT coordinator FROM wiki_relies WHERE path = ${row.path}`;

        const recipients = [
          ...new Set([
            ...(Array.isArray(owners) ? owners.map(String) : []),
            ...relying.map((each) => each.coordinator),
          ]),
        ].filter(
          (each): each is CoordinatorId =>
            isCoordinator(each) && each !== proposal.by.coordinator,
        );

        const summary = `${proposal.heading ?? proposal.path} now: ${excerpt(proposal.text, 160)}`;
        const id = yield* newId("note");

        yield* sql`INSERT INTO wiki_notices (id, path, heading, summary, coordinators, at)
          VALUES (${id}, ${row.path}, ${row.heading}, ${summary}, ${encodeJson(recipients)}, ${at})`;

        const notice = noticeOf({
          path: row.path,
          heading: row.heading,
          summary,
          coordinators: encodeJson(recipients),
          at,
        });

        landed.push(proposal);
        told.push(notice);

        // A decision's change has a notable row of its own saying what it
        // did; the rest are for the page's history when they share one below
        yield* note(
          commit === undefined
            ? summary
            : `${summary} (commit ${commit.slice(0, 7)})`,
          {
            path: row.path,
            coordinator: proposal.by.coordinator,
            notable: decision !== undefined || others.length === 1,
            ...(decision !== undefined && {
              data: {
                decision: {
                  proposal: proposal.id,
                  path: proposal.path,
                  heading:
                    proposal.heading === undefined
                      ? decision.headings.join(", ")
                      : named(proposal.heading),
                  his: decision.his,
                  ...(proposal.said !== undefined && {
                    said: {
                      quote: proposal.said.quote,
                      where: proposal.said.where,
                    },
                  }),
                  overturned: decision.overturned,
                  ...(decision.doubled !== undefined && {
                    doubled: decision.doubled,
                  }),
                },
              },
            }),
          },
        );

        for (const to of recipients) {
          const mine = changes.get(to) ?? [];

          mine.push({
            from: proposal.by.coordinator,
            path: notice.path,
            summary,
            decision: decision !== undefined || row.held !== null,
          });
          changes.set(to, mine);
        }
      }

      if (others.length > 1) {
        const ids = new Set<string>(others.map(({ row }) => row.id));
        const rest = landed.filter((each) => ids.has(each.id));
        const proposers = new Set(rest.map((each) => each.by.coordinator));
        const paths = new Set(rest.map((each) => each.path));

        const commits = [
          ...new Set(
            others.flatMap(({ commit }) =>
              commit === undefined ? [] : [commit.slice(0, 7)],
            ),
          ),
        ];

        yield* note(
          `Landed ${others.length} ${others.length === written.length ? "" : "other "}wiki changes on ${paths.size} ${paths.size === 1 ? "page" : "pages"}${commits.length === 0 ? "" : ` (commit ${commits.join(", ")})`}`,
          {
            ...(paths.size === 1 && { path: [...paths][0] }),
            ...(proposers.size === 1 && { coordinator: [...proposers][0] }),
          },
        );
      }

      for (const [to, mine] of changes) {
        const [first] = mine;

        if (first === undefined) continue;

        const body =
          mine.length === 1
            ? first.summary
            : [
                `${mine.length} wiki changes landed:`,
                ...mine.map((change) => `- ${change.summary}`),
              ].join("\n");

        yield* coordinators
          .send({
            kind: "fyi",
            from: first.from,
            to,
            body,
            wiki: [...new Set(mine.map((change) => change.path))],
          })
          .pipe(
            Effect.catchTags({
              CoordinatorNotFound: () =>
                note(`Couldn't tell ${to} about ${mine.length} wiki changes`, {
                  level: "warn",
                  notable: false,
                }),
              CoordinatorRetired: () =>
                note(`Couldn't tell ${to} about ${mine.length} wiki changes`, {
                  level: "warn",
                  notable: false,
                }),
            }),
          );

        if (mine.some((change) => change.decision)) yield* wakeIfBusy(to, body);
      }

      const result: Mutable<Landed> = { proposals: landed, notices: told };
      const last = written.at(-1)?.commit;

      if (last !== undefined) result.commit = last;

      if (taken.failure !== undefined)
        return yield* new LandingFailed({ message: taken.failure });

      return result;
    });

    /** A decision change reaches work in flight: wake the coordinator's session so it re-checks. */
    const wakeIfBusy = Effect.fnUntraced(function* (
      coordinator: CoordinatorId,
      message: string,
    ) {
      const busy = yield* works.list({ coordinator, states: ["in-progress"] });

      if (busy.length === 0) return;

      const record = yield* coordinators
        .get({ coordinator })
        .pipe(Effect.option);

      const session = Option.isSome(record) ? record.value.session : undefined;

      if (session === undefined) return;

      yield* sessions.wake({ session, reason: "wiki-change", message }).pipe(
        Effect.catch(() =>
          note(`Couldn't wake ${coordinator} about a wiki change`, {
            level: "warn",
            notable: false,
          }),
        ),
      );
    });

    /** For each page with saves in hand, the end of the newest one. */
    const saving = new Map<string, Effect.Effect<void>>();

    /**
     * Runs one page's saves one at a time, in the order they came: one that
     * waits out a blocked write holds its text without the lock, and would
     * otherwise land over a newer one.
     */
    const inTurn = <A, E, R>(file: string, save: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const before = saving.get(file) ?? Effect.void;
          const done = Deferred.makeUnsafe<void>();
          const turn = Deferred.await(done);
          saving.set(file, turn);

          return { before, done, turn };
        }),
        ({ before }) => Effect.andThen(before, save),
        // One interrupted while queued keeps its place until the one ahead ends
        ({ before, done, turn }) =>
          before.pipe(
            Effect.andThen(
              Effect.sync(() => {
                Deferred.doneUnsafe(done, Effect.void);

                if (saving.get(file) === turn) saving.delete(file);
              }),
            ),
            Effect.forkDetach,
          ),
      );

    /** A page written whole and committed, with no proposal and no landing guard: the user's own edit from the dashboard, or a coordinator's state page. */
    const saveFile = Effect.fn("Wiki.write")(function* (
      input: Save,
      by: string,
    ) {
      const failed = (message: string) =>
        new SaveFailed({ path: input.path, message });

      if (!isSafe(input.path))
        return yield* failed(`${input.path} isn't a path in the wiki`);

      const file = fileOf(config.wikiDir, input.path);

      yield* inTurn(
        file,
        retryBlocked(
          checkout.withPermit(
            commitChanges(
              () => ({
                subject: `Save ${input.path}`,
                trailers: [`Saved-by: ${by}`],
              }),
              ({ write }) =>
                Effect.gen(function* () {
                  yield* write(file, input.text);

                  return [
                    input.path.endsWith(".md")
                      ? input.path
                      : `${input.path}.md`,
                  ];
                }),
            ),
          ),
        ),
      ).pipe(
        Effect.tapError((error) =>
          note(`Saving ${input.path} failed: ${error.message}`, {
            level: "warn",
            path: input.path,
          }),
        ),
        Effect.mapError((error) => failed(error.message)),
      );

      yield* note(`Saved ${input.path}`, { path: input.path });
      yield* reindex();
    });

    const write = (input: Save) => saveFile(input, "dashboard");

    const saveState = Effect.fn("Wiki.saveState")(function* (input: SaveState) {
      const path = pathOf(`coordinators/${input.coordinator}/state`);

      const owner = yield* coordinators
        .get({ coordinator: input.coordinator })
        .pipe(
          Effect.catchTag("CoordinatorNotFound", () =>
            Effect.fail(
              refusal(path, [`${input.coordinator} isn't a coordinator`]),
            ),
          ),
        );

      const problems = stateProblems(input.text);

      if (problems.length > 0) return yield* refusal(path, problems);

      const page = stateMarkdown(owner.name, input.text);
      const rules = yield* lintRules();

      if (rules !== undefined) {
        const file = `${path}.md`;
        const found = lintPage(file, page, rules);

        const fresh =
          found.length === 0
            ? []
            : newFindings(
                found,
                lintPage(file, (yield* pageRow(path))?.markdown ?? "", rules),
              );

        if (fresh.length > 0)
          return yield* refusal(
            path,
            fresh.map((each) => `line ${each.line}: ${each.what}`),
          );
      }

      yield* saveFile(
        { path, text: page },
        `coordinator/${input.coordinator}`,
      ).pipe(
        Effect.mapError(
          (error) => new LandingFailed({ message: error.message }),
        ),
      );

      return entryOf(yield* requirePage(path).pipe(Effect.orDie));
    });

    const pull = checkout.withPermit(
      pullRebase.pipe(
        Effect.matchEffect({
          onSuccess: () => reindexNow(),
          onFailure: Effect.fnUntraced(function* (error) {
            yield* note(
              `Pulling the wiki failed: ${error.message.slice(-300)}`,
              { level: "warn", notable: false },
            );
          }),
        }),
      ),
    );

    const quietly = (label: string) =>
      Effect.catchCause((cause) => Effect.logError(label, cause));

    yield* coordinatorHooks.registerState((coordinator) =>
      pageRow(`coordinators/${coordinator}/state`).pipe(
        Effect.map((row) => row?.markdown),
        orDieSql,
      ),
    );

    yield* automationHooks.registerWiki({
      write: (input) => write(input).pipe(orDieSql),
    });

    yield* reindexNow().pipe(orDieSql, quietly("The first wiki index failed"));

    /** Subscribe before the catch-up, so an answer arriving while it runs is settled by one or the other. */
    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        settle(item).pipe(orDieSql, quietly("Settling a wiki decision failed")),
      ),
      Effect.forkScoped,
    );

    yield* Effect.yieldNow;

    yield* catchUp().pipe(
      orDieSql,
      quietly("Catching up on wiki decisions failed"),
    );
    yield* release().pipe(orDieSql, quietly("Releasing wiki changes failed"));
    yield* batchAll().pipe(orDieSql, quietly("Batching wiki decisions failed"));

    yield* Effect.sleep("1 hour").pipe(
      Effect.andThen(
        catchUp().pipe(
          Effect.andThen(release()),
          Effect.andThen(batchAll()),
          orDieSql,
          quietly("The hourly wiki check failed"),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* Effect.sleep(pullEvery).pipe(
      Effect.andThen(pull.pipe(orDieSql, quietly("The wiki pull failed"))),
      Effect.forever,
      Effect.forkScoped,
    );

    return Service.of({
      index: () => index().pipe(orDieSql),
      page: (input) => page(input).pipe(orDieSql),
      search: (input) => search(input).pipe(orDieSql),
      brief: (input) => brief(input).pipe(orDieSql),
      propose: (input) => propose(input).pipe(orDieSql),
      saveState: (input) => saveState(input).pipe(orDieSql),
      proposals: () => proposals().pipe(orDieSql),
      land: (input) => land(input).pipe(orDieSql),
      reject: (input) => reject(input).pipe(orDieSql),
      approve: (input) => approve(input).pipe(orDieSql),
      rely: (input) => rely(input).pipe(orDieSql),
      notices: (input) => notices(input).pipe(orDieSql),
      stamp: (input) => stamp(input).pipe(orDieSql),
      reindex: () => reindex().pipe(orDieSql),
    });
  }),
);
