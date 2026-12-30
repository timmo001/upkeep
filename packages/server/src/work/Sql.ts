/**
 * The Work service over SQL: the one work tree (projects, goals, work), its
 * stages and flow, links, and the branch claims behind `workOn`. It owns the
 * tables in `schema.ts` and nothing else reads them.
 *
 * Every write that touches more than one row runs in one transaction, and
 * nothing is published or logged until it commits: `changes` hears each
 * written piece of work afterwards, and the Log gets its row afterwards.
 *
 * Rows to Log, as S4's rule says: creating, handing over, finishing and any
 * other state change of work are notable; moving a stage is not. A run's
 * stale claim being swept is a notable `warn`. Imported work, made with its
 * own `at` (and its state and thread), writes no row.
 */
import { GoalId, ProjectId, WorkId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import type { SearchQuery } from "@upkeep/api/search";
import {
  type Advance,
  BranchClaim,
  BranchClaimed,
  type BranchRef,
  type ClaimForRun,
  defaultFlow,
  type FanOut,
  Goal,
  GoalNotFound,
  type GoalsOf,
  Link,
  type LinkWork,
  type Move,
  type NewGoal,
  type NewProject,
  type NewWork,
  type Place,
  Project,
  ProjectNotFound,
  type RepoFilter,
  ShepherdFixRunning,
  Speaker,
  StageNotAllowed,
  type UpdateWork,
  Work,
  type WorkFilter,
  WorkNotFound,
  type WorkOn,
  type WorkRef,
} from "@upkeep/api/work/Schema";
import { type Editor, Service } from "@upkeep/api/work/Service";
import {
  DateTime,
  Effect,
  Layer,
  PubSub,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { newId } from "../store/ids.ts";
import { placesAfter } from "./order.ts";
import {
  advanced,
  nextStage,
  notBefore,
  offendingStage,
  rank,
  sameLink,
} from "./stages.ts";

interface WorkRow {
  readonly id: string;
  readonly goal: string | null;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly stages: string;
  readonly stage: string | null;
  readonly state: string;
  readonly stale: number;
  readonly coordinator: string;
  readonly thread: string | null;
  readonly repos: string;
  readonly flow: string;
  readonly links: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly done_at: string | null;
  readonly status: string | null;
  readonly place: number | null;
  readonly placed_by: string | null;
}

interface ClaimRow {
  readonly repo: string;
  readonly branch: string;
  readonly work: string | null;
  readonly run: string | null;
  readonly session: string | null;
  readonly since: string;
}

const decodeWork = Schema.decodeUnknownSync(Work);
const encodeWork = Schema.encodeSync(Work);
const decodeClaim = Schema.decodeUnknownSync(BranchClaim);
const decodeProject = Schema.decodeUnknownSync(Project);
const decodeGoal = Schema.decodeUnknownSync(Goal);

interface GoalRow {
  readonly id: string;
  readonly project: string;
  readonly title: string;
}

/** A work record being put together, before its optional keys are known. */
type Draft = { -readonly [K in keyof Work]: Work[K] };

/** The fields that have a value: the schema's optional keys must be absent, never null. */
const present = (fields: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  );

const toWork = (row: WorkRow) =>
  decodeWork({
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    stages: JSON.parse(row.stages),
    state: row.state,
    stale: row.stale === 1,
    coordinator: row.coordinator,
    repos: JSON.parse(row.repos),
    flow: JSON.parse(row.flow),
    links: JSON.parse(row.links),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...present({ goal: row.goal, stage: row.stage, thread: row.thread }),
    // Work set done before `done_at` was kept takes its last change
    ...(row.state === "done" && { doneAt: row.done_at ?? row.updated_at }),
    ...(row.status !== null && { status: JSON.parse(row.status) }),
    ...(row.place !== null && {
      place: { rank: row.place, ...present({ by: row.placed_by }) },
    }),
  });

/** What the store holds of a `Work` beside what was given: nothing done keeps a line, nothing done or parked a place, and a coordinator's order doesn't follow work to another. */
const settled = (
  before: Work,
  { doneAt: _doneAt, status, place, ...after }: Work,
): Work => ({
  ...after,
  ...(after.state === "done" && {
    doneAt:
      before.state === "done"
        ? (before.doneAt ?? before.updatedAt)
        : after.updatedAt,
  }),
  ...(after.state !== "done" && status !== undefined && { status }),
  ...(after.state !== "done" &&
    after.state !== "backlog" &&
    place !== undefined &&
    (place.by !== "coordinator" ||
      before.coordinator === after.coordinator) && { place }),
});

const toClaim = (row: ClaimRow) =>
  decodeClaim({
    repo: row.repo,
    branch: row.branch,
    since: row.since,
    ...present({ work: row.work, run: row.run, session: row.session }),
  });

/** A store failure is a defect, never part of the interface. */
const db = <A, E extends { readonly _tag: string }, R>(
  self: Effect.Effect<A, E | SqlError, R>,
) => self.pipe(Effect.catchTag("SqlError", Effect.die));

const iso = (at: DateTime.Utc) => DateTime.formatIso(at);

/** A run's claim older than this is swept: no Shepherd fix runs that long. */
const staleClaim = { hours: 6 } as const;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const log = yield* Log;

  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<Work>(),
    PubSub.shutdown,
  );

  const announce = (...works: ReadonlyArray<Work>) =>
    Effect.forEach(works, (work) => PubSub.publish(changes, work), {
      discard: true,
    });

  const append = (entry: NewEntry) => log.append(entry).pipe(Effect.asVoid);

  const note = (
    work: Work,
    text: string,
    notable: boolean,
    level: NewEntry["level"] = "info",
  ) =>
    append({
      kind: "work",
      text,
      notable,
      level,
      coordinator: work.coordinator,
      work: work.id,
    });

  const findRow = (id: string) =>
    sql<WorkRow>`SELECT * FROM work WHERE id = ${id}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const findWork = Effect.fn("Work.find")(function* (id: WorkId) {
    const row = yield* findRow(id);

    if (row === undefined) return yield* new WorkNotFound({ work: id });

    return toWork(row);
  });

  const claimOf = (repo: string, branch: string) =>
    sql<ClaimRow>`SELECT * FROM branch_claims WHERE repo = ${repo} AND branch = ${branch}`.pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? undefined : toClaim(rows[0]),
      ),
    );

  const requireGoal = Effect.fn("Work.requireGoal")(function* (goal: GoalId) {
    const rows = yield* sql<{
      readonly id: string;
    }>`SELECT id FROM goals WHERE id = ${goal}`;

    if (rows.length === 0) return yield* new GoalNotFound({ goal });
  });

  const indexRepos = (work: Work) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM work_repos WHERE work = ${work.id}`;

      for (const repo of new Set(work.repos)) {
        yield* sql`INSERT INTO work_repos (work, repo) VALUES (${work.id}, ${repo})`;
      }
    });

  const indexText = (work: Work) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM work_search WHERE work = ${work.id}`;
      yield* sql`INSERT INTO work_search (title, body, work) VALUES (${work.title}, ${work.body}, ${work.id})`;
    });

  const insert = (work: Work) =>
    Effect.gen(function* () {
      const row = encodeWork(work);

      yield* sql`INSERT INTO work (id, goal, kind, title, body, stages, stage, state, stale, coordinator, thread, repos, flow, links, created_at, updated_at, done_at)
        VALUES (${row.id}, ${row.goal ?? null}, ${row.kind}, ${row.title}, ${row.body}, ${JSON.stringify(row.stages)}, ${row.stage ?? null}, ${row.state}, ${row.stale ? 1 : 0}, ${row.coordinator}, ${row.thread ?? null}, ${JSON.stringify(row.repos)}, ${JSON.stringify(row.flow)}, ${JSON.stringify(row.links)}, ${row.createdAt}, ${row.updatedAt}, ${row.doneAt ?? null})`;
      yield* indexRepos(work);
      yield* indexText(work);
    });

  const save = (before: Work, given: Work) =>
    Effect.gen(function* () {
      const after = settled(before, given);
      const row = encodeWork(after);

      yield* sql`UPDATE work SET goal = ${row.goal ?? null}, kind = ${row.kind}, title = ${row.title}, body = ${row.body}, stages = ${JSON.stringify(row.stages)}, stage = ${row.stage ?? null}, state = ${row.state}, stale = ${row.stale ? 1 : 0}, coordinator = ${row.coordinator}, thread = ${row.thread ?? null}, repos = ${JSON.stringify(row.repos)}, flow = ${JSON.stringify(row.flow)}, links = ${JSON.stringify(row.links)}, updated_at = ${row.updatedAt}, done_at = ${row.doneAt ?? null}, status = ${row.status === undefined ? null : JSON.stringify(row.status)}, place = ${row.place?.rank ?? null}, placed_by = ${row.place?.by ?? null}
        WHERE id = ${row.id}`;

      if (JSON.stringify(before.repos) !== JSON.stringify(after.repos)) {
        yield* indexRepos(after);
      }

      if (before.title !== after.title || before.body !== after.body) {
        yield* indexText(after);
      }

      return after;
    });

  /** Moves work in the queue, writing the places of the rows kept above it, which it returns. */
  const arrange = Effect.fnUntraced(function* (
    work: Work,
    move: Move,
    by: NonNullable<Place["by"]>,
  ) {
    const all = (yield* sql<WorkRow>`SELECT * FROM work`).map(toWork);
    const places = placesAfter(all, work, move, by);
    const others: Array<Work> = [];

    for (const each of all) {
      if (!places.has(each.id) || each.id === work.id) continue;

      const place = places.get(each.id);
      const { place: _previous, ...rest } = each;

      yield* sql`UPDATE work SET place = ${place?.rank ?? null}, placed_by = ${place?.by ?? null} WHERE id = ${each.id}`;

      others.push(place === undefined ? rest : { ...rest, place });
    }

    return { place: places.get(work.id) ?? work.place, others };
  });

  /**
   * Makes the work as `create` does, and writes it. The id is made first so an
   * error can name it. A child of a fan-out passes its parent: it takes the
   * parent's coordinator, defaults to its goal, and is linked `split-from` it.
   */
  const build = Effect.fn("Work.build")(function* (
    input: NewWork,
    parent?: Work,
  ) {
    const id = WorkId.make(yield* newId("work"));
    const flow = input.flow ?? defaultFlow;
    const goal = input.goal ?? parent?.goal;

    if (goal !== undefined) yield* requireGoal(goal);

    const offending = offendingStage(input.stages, flow);

    if (offending !== undefined) {
      return yield* new StageNotAllowed({
        work: id,
        stage: offending,
        stages: input.stages,
      });
    }

    const at = input.at ?? (yield* DateTime.now);
    const first = input.stages[0];

    const work: Draft = {
      id,
      kind: input.kind,
      title: input.title,
      body: input.body ?? "",
      stages: input.stages,
      state: input.state ?? "backlog",
      stale: false,
      coordinator: parent?.coordinator ?? input.coordinator,
      repos: input.repos ?? [],
      flow,
      links: input.links ?? [],
      createdAt: at,
      updatedAt: at,
    };

    if (goal !== undefined) work.goal = goal;

    if (input.thread !== undefined) work.thread = input.thread;

    if (first !== undefined) work.stage = first;

    if (work.state === "done") work.doneAt = at;

    if (parent !== undefined) {
      work.links = [
        ...work.links,
        Link.cases.Work.make({ work: parent.id, relation: "split-from" }),
      ];
    }

    yield* insert(work);

    return work;
  });

  const noteCreated = (work: Work) =>
    note(
      work,
      `Created ${work.kind} ${work.title} for ${work.coordinator}`,
      true,
    );

  const projects = Effect.fn("Work.projects")(function* () {
    const rows = yield* sql<{
      readonly id: string;
      readonly title: string;
    }>`SELECT id, title FROM projects ORDER BY title, id`.pipe(db);

    return rows.map((row) => decodeProject(row));
  });

  const createProject = Effect.fn("Work.createProject")(function* (
    input: NewProject,
  ) {
    const id = ProjectId.make(yield* newId("prj"));

    yield* sql`INSERT INTO projects (id, title) VALUES (${id}, ${input.title})`.pipe(
      db,
    );

    return Project.make({ id, title: input.title });
  });

  const goals = Effect.fn("Work.goals")(function* (input: GoalsOf) {
    if (input.project !== undefined) {
      const found = yield* sql<{
        readonly id: string;
      }>`SELECT id FROM projects WHERE id = ${input.project}`;

      if (found.length === 0) {
        return yield* new ProjectNotFound({ project: input.project });
      }
    }

    const rows =
      input.project === undefined
        ? yield* sql<GoalRow>`SELECT id, project, title FROM goals ORDER BY title, id`
        : yield* sql<GoalRow>`SELECT id, project, title FROM goals WHERE project = ${input.project} ORDER BY title, id`;

    return rows.map((row) => decodeGoal(row));
  }, db);

  const createGoal = Effect.fn("Work.createGoal")(function* (input: NewGoal) {
    const found = yield* sql<{
      readonly id: string;
    }>`SELECT id FROM projects WHERE id = ${input.project}`;

    if (found.length === 0) {
      return yield* new ProjectNotFound({ project: input.project });
    }

    const id = GoalId.make(yield* newId("goal"));

    yield* sql`INSERT INTO goals (id, project, title) VALUES (${id}, ${input.project}, ${input.title})`;

    return Goal.make({ id, project: input.project, title: input.title });
  }, db);

  const get = Effect.fn("Work.get")(function* (input: WorkRef) {
    return yield* findWork(input.work).pipe(db);
  });

  const list = Effect.fn("Work.list")(function* (filter: WorkFilter) {
    const conditions: Array<string> = [];
    const params: Array<string | number> = [];

    if (filter.coordinator !== undefined) {
      conditions.push("w.coordinator = ?");
      params.push(filter.coordinator);
    }

    if (filter.goal !== undefined) {
      conditions.push("w.goal = ?");
      params.push(filter.goal);
    }

    if (filter.repo !== undefined) {
      conditions.push(
        "EXISTS (SELECT 1 FROM work_repos r WHERE r.work = w.id AND r.repo = ?)",
      );
      params.push(filter.repo);
    }

    if (filter.states !== undefined) {
      conditions.push(
        filter.states.length === 0
          ? "0"
          : `w.state IN (${filter.states.map(() => "?").join(", ")})`,
      );
      params.push(...filter.states);
    }

    if (filter.stale !== undefined) {
      conditions.push("w.stale = ?");
      params.push(filter.stale ? 1 : 0);
    }

    const where =
      conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;

    const rows = yield* sql.unsafe<WorkRow>(
      `SELECT w.* FROM work w ${where} ORDER BY w.updated_at DESC, w.id DESC`,
      params,
    );

    return rows.map(toWork);
  }, db);

  const create = Effect.fn("Work.create")(function* (input: NewWork) {
    const work = yield* sql.withTransaction(build(input)).pipe(db);

    yield* announce(work);

    // Imported work (with its own time) was made before the switch
    if (input.at === undefined) yield* noteCreated(work);

    return work;
  });

  const update = Effect.fn("Work.update")(function* (
    input: UpdateWork,
    editor?: Editor,
  ) {
    const { status: line, place: move, ...patch } = input.patch;

    // With no editor given, a session says it's an agent
    const by: Editor =
      editor ??
      (input.session === undefined ? "user" : { coordinator: undefined });

    const [before, after, others] = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* findWork(input.work);

          if (patch.goal !== undefined) yield* requireGoal(patch.goal);

          const stages = patch.stages ?? before.stages;
          const flow = patch.flow ?? before.flow;

          if (patch.stages !== undefined || patch.flow !== undefined) {
            const offending = offendingStage(stages, flow);

            if (offending !== undefined) {
              return yield* new StageNotAllowed({
                work: before.id,
                stage: offending,
                stages,
              });
            }
          }

          let stage = before.stage;

          if (patch.stage !== undefined) {
            if (
              !stages.includes(patch.stage) ||
              (before.stage === undefined && before.stages.length > 0) ||
              !notBefore(before.stage, patch.stage)
            ) {
              return yield* new StageNotAllowed({
                work: before.id,
                stage: patch.stage,
                stages,
              });
            }

            stage = patch.stage;
          } else if (stage === undefined) {
            if (before.stages.length === 0) stage = stages[0];
          } else if (!stages.includes(stage)) {
            stage = nextStage(stages, stage);
          }

          const at = yield* DateTime.now;
          const { stage: _previous, ...merged } = { ...before, ...patch };

          // A move alone isn't a change to the work
          const moveOnly =
            move !== undefined &&
            line === undefined &&
            Object.keys(patch).length === 0;

          const draft: Draft = {
            ...merged,
            updatedAt: moveOnly ? before.updatedAt : at,
          };

          if (stage !== undefined) draft.stage = stage;

          if (line === null) delete draft.status;
          else if (line !== undefined)
            draft.status = {
              ...line,
              by:
                by === "user"
                  ? Speaker.cases.User.make({})
                  : Speaker.cases.Agent.make(
                      input.session === undefined
                        ? {}
                        : { session: input.session },
                    ),
              at,
            };

          let others: ReadonlyArray<Work> = [];

          // Only queued rows are ordered. An agent orders only its own coordinator's, and none the user placed
          const ordering =
            move !== undefined &&
            draft.state === "todo" &&
            (by === "user" ||
              (by.coordinator === before.coordinator &&
                by.coordinator === draft.coordinator &&
                before.place?.by !== "user"));

          // A place kept above a user's row isn't an agent's to take away
          if (ordering && move === null) {
            if (by === "user" || draft.place?.by === "coordinator")
              delete draft.place;
          } else if (ordering && move !== null) {
            const arranged = yield* arrange(
              draft,
              move,
              by === "user" ? "user" : "coordinator",
            );

            others = arranged.others;

            if (arranged.place !== undefined) draft.place = arranged.place;
          }

          const after = yield* save(before, draft);

          if (patch.state === "done") {
            yield* sql`DELETE FROM branch_claims WHERE work = ${before.id}`;
          }

          return [before, after, others] as const;
        }),
      )
      .pipe(db);

    yield* announce(after, ...others);

    if (after.state !== before.state) {
      yield* after.state === "done"
        ? note(after, `Finished ${after.title}`, true)
        : note(
            after,
            `Moved ${after.title} from ${before.state} to ${after.state}`,
            true,
          );
    }

    if (after.coordinator !== before.coordinator) {
      yield* note(
        after,
        `Handed ${after.title} over from ${before.coordinator} to ${after.coordinator}`,
        true,
      );
    }

    return after;
  });

  const advance = Effect.fn("Work.advance")(function* (input: Advance) {
    const after = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* findWork(input.work);
          const { to } = input;

          if (
            to !== undefined &&
            (!before.stages.includes(to) ||
              before.stage === undefined ||
              rank(to) <= rank(before.stage))
          ) {
            return yield* new StageNotAllowed({
              work: before.id,
              stage: to,
              stages: before.stages,
            });
          }

          const moved = advanced(
            before.stages,
            { stage: before.stage, state: before.state },
            to,
          );

          const { stage: _previous, ...rest } = before;

          const after: Draft = {
            ...rest,
            state: moved.state,
            updatedAt: yield* DateTime.now,
          };

          if (moved.stage !== undefined) after.stage = moved.stage;

          return yield* save(before, after);
        }),
      )
      .pipe(db);

    yield* announce(after);
    yield* note(
      after,
      `Moved ${after.title} to ${after.stage ?? "review"}`,
      false,
    );

    return after;
  });

  const changeLinks = (
    id: WorkId,
    change: (links: ReadonlyArray<Link>) => ReadonlyArray<Link> | undefined,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* findWork(id);
          const links = change(before.links);

          if (links === undefined) return { work: before, changed: false };

          const after: Work = {
            ...before,
            links,
            updatedAt: yield* DateTime.now,
          };

          yield* save(before, after);

          return { work: after, changed: true };
        }),
      )
      .pipe(db);

  const link = Effect.fn("Work.link")(function* (input: LinkWork) {
    const { work, changed } = yield* changeLinks(input.work, (links) =>
      links.some((existing) => sameLink(existing, input.link))
        ? undefined
        : [...links, input.link],
    );

    if (changed) yield* announce(work);

    return work;
  });

  const unlink = Effect.fn("Work.unlink")(function* (input: LinkWork) {
    const { work, changed } = yield* changeLinks(input.work, (links) =>
      links.some((existing) => sameLink(existing, input.link))
        ? links.filter((existing) => !sameLink(existing, input.link))
        : undefined,
    );

    if (changed) yield* announce(work);

    return work;
  });

  const fanOut = Effect.fn("Work.fanOut")(function* (input: FanOut) {
    const children = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const parent = yield* findWork(input.work);
          const made: Array<Work> = [];

          for (const child of input.children) {
            made.push(yield* build(child, parent));
          }

          return made;
        }),
      )
      .pipe(db);

    yield* announce(...children);
    yield* Effect.forEach(children, noteCreated, { discard: true });

    return children;
  });

  /** What a claim someone else holds means for the caller, as the hard stop it is. */
  const refuse = (claim: BranchClaim) =>
    claim.run === undefined
      ? new BranchClaimed({ claim })
      : new ShepherdFixRunning({
          repo: claim.repo,
          branch: claim.branch,
          run: claim.run,
        });

  const insertClaim = (claim: {
    readonly repo: string;
    readonly branch: string;
    readonly work: string | null;
    readonly run: string | null;
    readonly session: string | null;
    readonly since: DateTime.Utc;
  }) =>
    sql<ClaimRow>`INSERT INTO branch_claims (repo, branch, work, run, session, since)
      VALUES (${claim.repo}, ${claim.branch}, ${claim.work}, ${claim.run}, ${claim.session}, ${iso(claim.since)})
      ON CONFLICT (repo, branch) DO NOTHING
      RETURNING *`.pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? undefined : toClaim(rows[0]),
      ),
    );

  const workOn = Effect.fn("Work.workOn")(function* (input: WorkOn) {
    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const work = yield* findWork(input.work);
          const existing = yield* claimOf(input.repo, input.branch);

          /** This work already holds the branch: repeating is safe, and a new session replaces the old. */
          const repeat = Effect.fnUntraced(function* (held: BranchClaim) {
            if (input.session === undefined || held.session === input.session) {
              return { claim: held, changed: undefined };
            }

            const rows =
              yield* sql<ClaimRow>`UPDATE branch_claims SET session = ${input.session} WHERE repo = ${input.repo} AND branch = ${input.branch} RETURNING *`;

            const claim = rows[0] === undefined ? held : toClaim(rows[0]);

            return { claim, changed: undefined };
          });

          if (existing !== undefined) {
            if (existing.work !== work.id) return yield* refuse(existing);

            return yield* repeat(existing);
          }

          const at = yield* DateTime.now;

          const inserted = yield* insertClaim({
            repo: input.repo,
            branch: input.branch,
            work: work.id,
            run: null,
            session: input.session ?? null,
            since: at,
          });

          if (inserted === undefined) {
            const winner = yield* claimOf(input.repo, input.branch);

            if (winner === undefined) {
              return yield* Effect.die("A branch claim vanished mid-insert");
            }

            if (winner.work === work.id) return yield* repeat(winner);

            return yield* refuse(winner);
          }

          const branchLink = Link.cases.Branch.make({
            repo: inserted.repo,
            branch: inserted.branch,
          });

          if (
            work.links.some((existingLink) =>
              sameLink(existingLink, branchLink),
            )
          ) {
            return { claim: inserted, changed: undefined };
          }

          const after: Work = {
            ...work,
            links: [...work.links, branchLink],
            updatedAt: at,
          };

          yield* save(work, after);

          return { claim: inserted, changed: after };
        }),
      )
      .pipe(db);

    if (outcome.changed !== undefined) yield* announce(outcome.changed);

    return outcome.claim;
  });

  const release = Effect.fn("Work.release")(function* (input: BranchRef) {
    yield* sql`DELETE FROM branch_claims WHERE repo = ${input.repo} AND branch = ${input.branch}`.pipe(
      db,
    );
  });

  const claims = Effect.fn("Work.claims")(function* (input: RepoFilter) {
    const rows =
      input.repo === undefined
        ? yield* sql<ClaimRow>`SELECT * FROM branch_claims ORDER BY since, repo, branch`
        : yield* sql<ClaimRow>`SELECT * FROM branch_claims WHERE repo = ${input.repo} ORDER BY since, repo, branch`;

    return rows.map(toClaim);
  }, db);

  const ownerOf = Effect.fn("Work.ownerOf")(function* (input: WorkRef) {
    const work = yield* findWork(input.work).pipe(db);

    return { work: work.id, coordinator: work.coordinator };
  });

  const claimForRun = Effect.fn("Work.claimForRun")(function* (
    input: ClaimForRun,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* claimOf(input.repo, input.branch);

          if (existing !== undefined) {
            if (existing.run === input.run) return existing;

            return yield* new BranchClaimed({ claim: existing });
          }

          const inserted = yield* insertClaim({
            repo: input.repo,
            branch: input.branch,
            work: null,
            run: input.run,
            session: null,
            since: yield* DateTime.now,
          });

          if (inserted !== undefined) return inserted;

          const winner = yield* claimOf(input.repo, input.branch);

          if (winner === undefined) {
            return yield* Effect.die("A branch claim vanished mid-insert");
          }

          return winner.run === input.run
            ? winner
            : yield* new BranchClaimed({ claim: winner });
        }),
      )
      .pipe(db);
  });

  const search = Effect.fn("Work.search")(function* (input: SearchQuery) {
    const match = input.text
      .split(/\s+/)
      .filter((word) => word !== "")
      .map((word) => `"${word.replaceAll('"', '""')}"`)
      .join(" ");

    if (match === "") return [];

    const limit = Math.min(50, Math.max(1, input.limit));

    const rows =
      input.coordinator === undefined
        ? yield* sql<WorkRow>`SELECT w.* FROM work_search JOIN work w ON w.id = work_search.work
            WHERE work_search MATCH ${match}
            ORDER BY bm25(work_search), w.updated_at DESC LIMIT ${limit}`
        : yield* sql<WorkRow>`SELECT w.* FROM work_search JOIN work w ON w.id = work_search.work
            WHERE work_search MATCH ${match} AND w.coordinator = ${input.coordinator}
            ORDER BY bm25(work_search), w.updated_at DESC LIMIT ${limit}`;

    return rows.map(toWork);
  }, db);

  /** Frees the claims of runs that died mid-fix, so a branch isn't held for good. */
  const sweep = Effect.gen(function* () {
    const cutoff = iso(DateTime.subtract(yield* DateTime.now, staleClaim));

    const rows =
      yield* sql<ClaimRow>`DELETE FROM branch_claims WHERE run IS NOT NULL AND since < ${cutoff} RETURNING *`;

    for (const row of rows) {
      yield* append({
        kind: "work",
        text: `Freed ${row.repo} ${row.branch}, held by run ${row.run} for over ${staleClaim.hours} hours`,
        notable: true,
        level: "warn",
      });
    }
  }).pipe(
    db,
    Effect.catchCause((cause) =>
      Effect.logError("Sweeping stale branch claims failed", cause),
    ),
  );

  yield* sweep.pipe(
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return Service.of({
    projects,
    createProject,
    goals,
    createGoal,
    get,
    list,
    create,
    update,
    advance,
    link,
    unlink,
    fanOut,
    workOn,
    release,
    claims,
    ownerOf,
    claimForRun,
    search,
    changes: () => Stream.fromPubSub(changes),
  });
});

export const layerSql = Layer.effect(Service, make);
