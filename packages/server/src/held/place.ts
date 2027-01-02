/**
 * Which piece of work a permission is for, and the names the card shows. A
 * session started for work names it; a coordinator's own session is matched
 * by what its call and its turn name. When that doesn't settle it, the card
 * says so rather than pick one.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import {
  permissionSummary,
  permissionTitle,
} from "@upkeep/api/held/permission-format";
import type {
  NewHeld,
  PermissionContext,
  PermissionRefs,
} from "@upkeep/api/held/Schema";
import { InboxThreadId, RepoSlug, type SessionId } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { type BranchClaim, Link, type Work } from "@upkeep/api/work/Schema";
import { Service as Works } from "@upkeep/api/work/Service";
import { DateTime, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { talkThread, threadAddresses } from "../inbox/address.ts";
import { linkedWhy } from "../sessions/linked.ts";
import { ServerConfig } from "../store/Config.ts";

const unsure = "Not certain which piece of work this session is on";

const repoOf = Schema.decodeUnknownOption(RepoSlug);

/** A held context without the links a sender may not name. */
const withoutLinks = ({
  asker: _asker,
  upkeepUrl: _upkeepUrl,
  inboxUrl: _inboxUrl,
  workThread: _workThread,
  nearThread: _nearThread,
  ...context
}: typeof PermissionContext.Type) => context;

export interface Candidates {
  /** The coordinator's work that isn't done. */
  readonly open: ReadonlyArray<Work>;
  readonly claims: ReadonlyArray<BranchClaim>;
  /** Inbox threads Upkeep knows, each with its work. */
  readonly threads: ReadonlyArray<{
    readonly id: string;
    readonly work: string | undefined;
  }>;
}

/** The Inbox threads a piece of work names: its own first, then those linked. */
export const threadsOf = (work: Work) => [
  ...(work.thread === undefined ? [] : [work.thread]),
  ...work.links.flatMap((link) =>
    Link.guards.Thread(link) && link.thread.startsWith("msg_")
      ? [link.thread]
      : [],
  ),
];

/**
 * A branch the call names, else a pull request or issue, else the thread the
 * turn was woken from. The first of those that names anything decides, and
 * only when it names one piece of work.
 */
export const chooseWork = (
  refs: PermissionRefs,
  { open, claims, threads }: Candidates,
): Work | undefined => {
  const byBranch = open.filter((work) =>
    (refs.branches ?? []).some(
      (branch) =>
        claims.some(
          (claim) => claim.work === work.id && claim.branch === branch,
        ) ||
        work.links.some(
          (link) => Link.guards.Branch(link) && link.branch === branch,
        ),
    ),
  );

  const inRepo = byBranch.filter(
    (work) =>
      claims.some(
        (claim) => claim.work === work.id && claim.repo === refs.repo,
      ) ||
      work.links.some(
        (link) => Link.guards.Branch(link) && link.repo === refs.repo,
      ),
  );

  const byNumber = open.filter((work) =>
    work.links.some(
      (link) =>
        Link.isAnyOf(["PullRequest", "Issue"])(link) &&
        link.repo === refs.repo &&
        (refs.numbers ?? []).includes(link.number),
    ),
  );

  const named = refs.threads ?? [];

  const byThread = open.filter(
    (work) =>
      threadsOf(work).some((thread) => named.includes(thread)) ||
      threads.some(
        (thread) => thread.work === work.id && named.includes(thread.id),
      ),
  );

  const found = [
    inRepo.length > 0 ? inRepo : byBranch,
    byNumber,
    byThread,
  ].find((matches) => matches.length > 0);

  return found?.length === 1 ? found[0] : undefined;
};

/**
 * The thread nearest a piece of work: one of a work related to it, blocking
 * or blocked by it, or split from or into it, open before done and then the
 * newest updated.
 */
export const nearestWorkThread = <E, R>(
  work: Work,
  all: ReadonlyArray<Work>,
  talk: (work: Work["id"]) => Effect.Effect<InboxThreadId | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const linksTo = (from: Work, to: Work) =>
      from.links.some((link) => Link.guards.Work(link) && link.work === to.id);

    const linked = all
      .filter(
        (other) =>
          other.id !== work.id &&
          (linksTo(work, other) || linksTo(other, work)),
      )
      .toSorted(
        (a, b) =>
          Number(a.state === "done") - Number(b.state === "done") ||
          DateTime.toEpochMillis(b.updatedAt) -
            DateTime.toEpochMillis(a.updatedAt),
      );

    for (const other of linked) {
      const [own] = threadsOf(other);

      const thread =
        own === undefined ? yield* talk(other.id) : InboxThreadId.make(own);

      if (thread !== undefined) return { thread, title: other.title };
    }

    return undefined;
  });

/** A permission held with its piece of work, its thread and the names a person knows. */
export const place = Effect.gen(function* () {
  const sessions = yield* Sessions;
  const works = yield* Works;
  const coordinators = yield* Coordinators;
  const machines = yield* Machines;
  const inbox = yield* Inbox;
  const config = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;

  /** The full address of the Inbox that holds a thread, or the primary one's for a thread Upkeep doesn't know. */
  const inboxOf = (thread: string) =>
    Effect.gen(function* () {
      const primary = (yield* inbox.doors()).find((each) => each.primary);

      return (yield* threadAddresses([thread], primary?.machine)).get(thread);
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  /** The server's own address and the Inbox's, each when another device can open it. */
  const addresses = (thread: string | undefined) =>
    Effect.gen(function* () {
      const upkeepUrl = URL.canParse(config.publicUrl)
        ? new URL(config.publicUrl)
        : undefined;

      const inboxUrl =
        thread === undefined ? undefined : yield* inboxOf(thread);

      return {
        ...(upkeepUrl !== undefined &&
          /^https?:$/.test(upkeepUrl.protocol) && {
            upkeepUrl: upkeepUrl.href,
          }),
        ...(inboxUrl !== undefined && { inboxUrl }),
      };
    });

  /** For work with no thread of its own, the nearest to link to. */
  const near = (work: Work | undefined, thread: string | undefined) =>
    Effect.gen(function* () {
      if (work === undefined || thread !== undefined) return {};

      const found = yield* nearestWorkThread(
        work,
        yield* works.list({}),
        (other) =>
          talkThread(other).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
      );

      return found === undefined ? {} : { nearThread: found };
    });

  /** The session's own work, or its parent's for a subagent's session. */
  const ownWork = (
    session: Session,
    depth: number,
  ): Effect.Effect<Work | undefined> => {
    if (session.owner.work !== undefined)
      return works
        .get({ work: session.owner.work })
        .pipe(Effect.orElseSucceed(() => undefined));

    if (session.owner.parent === undefined || depth > 4)
      return Effect.void.pipe(Effect.as(undefined));

    return sessions.get({ session: session.owner.parent }).pipe(
      Effect.flatMap((parent) => ownWork(parent, depth + 1)),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const placed = Effect.fnUntraced(function* (
    input: typeof NewHeld.Type,
    context: typeof PermissionContext.Type,
    id: SessionId,
  ) {
    const session = yield* sessions.get({ session: id });
    const coordinator = session.owner.coordinator;
    let work = yield* ownWork(session, 0);

    if (work === undefined && context.refs !== undefined)
      work = chooseWork(context.refs, {
        open: yield* works.list({
          coordinator,
          states: ["backlog", "todo", "in-progress", "review"],
        }),
        claims: yield* works.claims({}),
        threads: (yield* inbox.threads({ coordinator })).map((each) => ({
          id: each.id,
          work: each.work,
        })),
      });

    // A thread made for a permission isn't the work's: the card is still
    // posted there, but never links it as the work's
    const thread =
      work === undefined
        ? undefined
        : (threadsOf(work)[0] ??
          (yield* talkThread(work.id).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          )));

    const repo = Option.getOrUndefined(
      Option.orElse(repoOf(context.refs?.repo), () =>
        repoOf(work?.repos.length === 1 ? work.repos[0] : undefined),
      ),
    );

    const machine = yield* machines.get({ machine: session.machine }).pipe(
      Effect.map((found) => found.name ?? found.id),
      Effect.orElseSucceed(() => session.machine),
    );

    const name = yield* coordinators.get({ coordinator }).pipe(
      Effect.map((found) => found.name),
      Effect.orElseSucceed(() => coordinator),
    );

    // A linked session's "why" only says it was linked
    const why =
      session.role === "coordinator" || session.why === linkedWhy
        ? ""
        : session.why.trim();

    const nearest = yield* near(work, thread);
    const linkedThread = thread ?? nearest.nearThread?.thread;

    const permission: PermissionContext = {
      ...context,
      sentence:
        context.tool === "shell"
          ? `${context.sentence} on ${machine}`
          : context.sentence,
      machine,
      coordinator: name,
      asker: { coordinator, session: id },
      ...(repo !== undefined && { repo }),
      ...(why !== "" && { why }),
      ...(work === undefined ? { unsure } : { workTitle: work.title }),
      ...(thread !== undefined && { workThread: thread }),
      ...(yield* addresses(linkedThread)),
      ...nearest,
    };

    return {
      ...input,
      title: permissionTitle(permission),
      summary: permissionSummary(permission),
      about: {
        ...input.about,
        ...(work !== undefined && { work: work.id }),
        ...(repo !== undefined && { repo }),
      },
      permission,
    } satisfies NewHeld;
  });

  return (sent: typeof NewHeld.Type) => {
    // Where a card links to is the server's alone to say, so what was sent
    // goes first, whatever happens after
    const input: typeof NewHeld.Type =
      sent.permission === undefined
        ? sent
        : { ...sent, permission: withoutLinks(sent.permission) };

    const { permission, about } = input;

    return input.kind !== "permission" ||
      permission === undefined ||
      about.session === undefined
      ? Effect.succeed(input)
      : placed(input, permission, about.session).pipe(
          // Holding the prompt matters more than saying where it's from
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Couldn't say which work a permission is for",
              cause,
            ).pipe(Effect.as(input)),
          ),
        );
  };
});
