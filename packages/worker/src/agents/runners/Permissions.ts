/**
 * Every permission request OpenCode asks on this machine, in any session,
 * followed from asked to how it ended, and told to the server (`held.asked`,
 * `held.settled`) for the audit and to close its card. A request ends with
 * OpenCode's reply when there is one; without one, with why it went. A reload
 * answers what's open with a reject and then says the location shut down, so
 * a reject isn't told until that has had time to arrive.
 */
import * as Wire from "@upkeep/opencode-client/Schema";
import type { OpenCode } from "@upkeep/opencode-client/Client";
import type {
  AskedPermission,
  PermissionEnding,
  PermissionRecord,
  PermissionReply,
} from "@upkeep/api/held/Schema";
import { isShell } from "@upkeep/api/held/kinds";
import {
  calledWith,
  fromScript,
  pullCallOf,
  scriptedCall,
} from "@upkeep/api/held/permission-format";
import type * as Held from "@upkeep/api/held/Service";
import { type MachineId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { Clock, Duration, Effect, Option, Schema, Struct } from "effect";

/** How long a request's ending is left to arrive before it's told. */
export const endingWait = Duration.seconds(2);

interface Followed {
  readonly session: string;
  readonly request: string;
  directory?: string | undefined;
  /** Set on a subagent's request. */
  parent?: string | undefined;
  /** Set once the server has the request. */
  told: boolean;
  /** Set once a lasting answer allowed it. */
  allowed?: boolean | undefined;
  cardless?: boolean | undefined;
  facts?: AskedPermission | undefined;
  reply?: PermissionReply | undefined;
  endedBy?: PermissionEnding | undefined;
  /** When it was first known to be over. */
  over?: number | undefined;
}

const decodeSession = Schema.decodeUnknownOption(SessionId);
const decodeRepo = Schema.decodeUnknownOption(RepoSlug);
const decodeRequest = Schema.decodeUnknownOption(Wire.PermissionRequest);

const Replied = Schema.Struct({
  sessionID: Schema.String,
  requestID: Schema.String,
  reply: Schema.Literals(["once", "always", "reject"]),
});

const decodeReplied = Schema.decodeUnknownOption(Replied);

const decodeOfSession = Schema.decodeUnknownOption(
  Schema.Struct({ sessionID: Schema.String }),
);

/** Longer than OpenCode waits to write a script's calls down. */
const callsWritten = Duration.millis(400);

/** A session's newest messages, and the one a request names when it's older. */
export const spokenFor = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  session: string,
  wanted: string | undefined,
) {
  const newest = yield* oc.messages(session, { order: "desc", limit: 6 }).pipe(
    Effect.map((page) => page.messages),
    Effect.orElseSucceed((): ReadonlyArray<Wire.MessageInfo> => []),
  );

  const older =
    wanted === undefined || newest.some((message) => message.id === wanted)
      ? []
      : yield* oc.message(session, wanted).pipe(
          Effect.map((message) => [message]),
          Effect.orElseSucceed((): ReadonlyArray<Wire.MessageInfo> => []),
        );

  return [...newest, ...older];
});

export const make = (options: {
  readonly oc: OpenCode["Service"];
  readonly held: Held.Service["Service"];
  /** This machine's id; the server takes it from the worker's token anyway. */
  readonly machine: MachineId;
  /** The GitHub repository a folder's `origin` names. */
  readonly repositoryOf: (
    directory: string,
  ) => Effect.Effect<string | undefined>;
  /** The top of the checkout a folder is in. */
  readonly rootOf: (directory: string) => Effect.Effect<string | undefined>;
  /** The one repository a push to `origin` from a folder can go to. */
  readonly pushRepositoryOf: (
    directory: string,
  ) => Effect.Effect<string | undefined>;
}) => {
  const { oc, held, repositoryOf, rootOf, pushRepositoryOf } = options;
  const followed = new Map<string, Followed>();

  const factsOf = Effect.fnUntraced(function* (
    request: Wire.PermissionRequest,
    asked: string | undefined,
  ) {
    const found = yield* oc
      .get(request.sessionID)
      .pipe(Effect.orElseSucceed(() => undefined));

    // The event's own folder, for a session already gone
    const directory = found?.location.directory ?? asked;

    const repository = decodeRepo(
      directory === undefined ? undefined : yield* repositoryOf(directory),
    );

    const root = directory === undefined ? undefined : yield* rootOf(directory);

    const session = decodeSession(request.sessionID);
    const parent = decodeSession(found?.parentID);

    if (Option.isNone(session)) return undefined;

    const source = request.source?.messageID;
    let messages = yield* spokenFor(oc, request.sessionID, source);

    // OpenCode writes a script's calls down up to 100 ms late, so the one
    // still showing may not be the one asking: it's read again once caught up.
    // A shell's answer is never for a script, so it doesn't wait
    if (!isShell(request.action) && fromScript(request, messages)) {
      yield* Effect.sleep(callsWritten);
      messages = yield* spokenFor(oc, request.sessionID, source);
    }

    const called = calledWith(request, messages, directory ?? "");
    const scripted = scriptedCall(request, messages);

    // Read where it runs, which may not be the session's folder
    const folder =
      called.workdir === ""
        ? directory
        : called.workdir.startsWith("/")
          ? called.workdir
          : directory && `${directory}/${called.workdir}`;

    const pushRepository = decodeRepo(
      folder === undefined ? undefined : yield* pushRepositoryOf(folder),
    );

    return {
      ...(Option.isSome(pushRepository) && {
        pushRepository: pushRepository.value,
      }),
      ...(called.command !== undefined && { command: called.command }),
      ...(called.input !== undefined && { input: called.input }),
      ...(scripted !== undefined && {
        input: scripted.input,
        scriptTool: scripted.tool,
      }),
      ...(called.workdir !== "" && { workdir: called.workdir }),
      request: request.id,
      session: session.value,
      ...(Option.isSome(parent) && { parent: parent.value }),
      ...(found?.agent != null && { agent: found.agent }),
      ...(directory !== undefined && { directory }),
      ...(root !== undefined && { root }),
      ...(Option.isSome(repository) && { repository: repository.value }),
      ...(request.source?.id !== undefined && { call: request.source.id }),
      action: request.action,
      resources: request.resources,
      ...(request.save != null && { save: request.save }),
      ...((request.metadata?.required === true ||
        pullCallOf(request) !== undefined) && { required: true }),
    } satisfies AskedPermission;
  });

  /** A lasting answer covers it: OpenCode is told once, and there's no card. */
  const allow = (entry: Followed) =>
    oc.replyPermission(entry.session, entry.request, "once").pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          entry.allowed = true;
          entry.reply ??= "once";
        }),
      ),
      Effect.catchTags({
        SessionGone: () => Effect.void,
        OpenCodeRejected: () => Effect.void,
      }),
    );

  const tell = (entry: Followed) =>
    entry.told || entry.facts === undefined
      ? Effect.void
      : held
          .asked(Struct.assign(entry.facts, { machine: options.machine }))
          .pipe(
            Effect.tap((outcome) =>
              outcome.standing === undefined ? Effect.void : allow(entry),
            ),
            Effect.tap(() => Effect.sync(() => (entry.told = true))),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `Couldn't record ${entry.session}'s permission request`,
                cause,
              ),
            ),
          );

  /** A request seen asked or pending: followed once, and told. */
  const see = Effect.fnUntraced(function* (
    request: Wire.PermissionRequest,
    directory?: string,
  ) {
    let entry = followed.get(request.id);

    if (entry === undefined) {
      const facts = yield* factsOf(request, directory);

      // An event may have followed it while the session was read
      entry = followed.get(request.id) ?? {
        session: request.sessionID,
        request: request.id,
        told: false,
      };
      entry.facts ??= facts;
      entry.directory ??= facts?.directory;
      entry.parent ??= facts?.parent;
      followed.set(request.id, entry);
    }

    yield* tell(entry);
  });

  /** A request the server already has, open, from before this worker started. */
  const resume = (
    record: Pick<
      PermissionRecord,
      "session" | "request" | "directory" | "parent"
    >,
  ) => {
    if (!followed.has(record.request))
      followed.set(record.request, {
        session: record.session,
        request: record.request,
        directory: record.directory,
        parent: record.parent,
        told: true,
      });
  };

  /** Upkeep's own reply, as OpenCode took it, in case its event is missed. */
  const sent = (request: string, reply: PermissionReply) => {
    const entry = followed.get(request);

    if (entry !== undefined) entry.reply ??= reply;
  };

  /** A subagent's request is recorded and gets no card. */
  const ofSubagent = (request: string) =>
    followed.get(request)?.parent !== undefined;

  /** One a lasting answer has already allowed. */
  const allowed = (request: string) => followed.get(request)?.allowed === true;

  /** One with no card, so a lasting answer saved since is only heard by asking. */
  const cardless = (request: string) => {
    const entry = followed.get(request);

    if (entry !== undefined) entry.cardless = true;
  };

  /** The GitHub repository a followed request's folder is of. */
  const repositoryFor = (request: string) =>
    followed.get(request)?.facts?.repository;

  const note = Effect.fnUntraced(function* (event: Wire.Event) {
    const now = yield* Clock.currentTimeMillis;

    switch (event.type) {
      case "permission.asked": {
        const request = decodeRequest(event.data);

        if (Option.isSome(request))
          yield* see(request.value, event.location?.directory);

        return;
      }

      case "permission.replied": {
        const replied = decodeReplied(event.data);

        if (Option.isNone(replied)) return;

        const entry = followed.get(replied.value.requestID);

        // A deletion rejects what's open: that's nobody's answer
        if (entry === undefined || entry.endedBy === "session-ended") return;

        entry.reply = replied.value.reply;
        entry.over ??= now;

        return;
      }

      case "location.shutdown": {
        for (const entry of followed.values()) {
          if (
            entry.directory !== event.location?.directory ||
            (entry.reply !== undefined && entry.reply !== "reject") ||
            // Over before the shutdown, and only not told yet
            (entry.over !== undefined &&
              now - entry.over > Duration.toMillis(endingWait))
          )
            continue;

          entry.reply = undefined;
          entry.endedBy = "reloaded";
          entry.over ??= now;
        }

        return;
      }

      case "session.execution.interrupted":
      case "session.deleted": {
        const of = decodeOfSession(event.data);

        if (Option.isNone(of)) return;

        const deleted = event.type === "session.deleted";

        for (const entry of followed.values()) {
          if (entry.session !== of.value.sessionID) continue;

          if (entry.reply === undefined) entry.endedBy ??= "stopped";

          // Deleting rejects what's open, before or after saying so
          if (
            deleted &&
            (entry.reply === undefined || entry.reply === "reject")
          ) {
            entry.reply = undefined;
            entry.endedBy = "session-ended";
            entry.over ??= now;
          }
        }
      }
    }
  });

  /**
   * Looks at what's still followed, and tells the server of each that's over.
   * `restarted` says OpenCode's service is new since the last look.
   */
  const settle = Effect.fnUntraced(function* (restarted: boolean) {
    const now = yield* Clock.currentTimeMillis;

    const sessions = Map.groupBy(followed.values(), (entry) => entry.session);

    for (const [session, entries] of sessions) {
      // Whether the session is over, and what it still waits on. One OpenCode
      // won't answer about is looked at again, and holds up no other
      const read = yield* Effect.gen(function* () {
        const over = yield* oc.get(session).pipe(
          Effect.map((info) => info.time.archived !== undefined),
          Effect.catchTag("SessionGone", () => Effect.succeed(true)),
        );

        const pending = over
          ? new Set<string>()
          : yield* oc.permissions(session).pipe(
              Effect.map((all) => new Set(all.map((request) => request.id))),
              Effect.catchTag("SessionGone", () =>
                Effect.succeed(new Set<string>()),
              ),
            );

        return { over, pending };
      }).pipe(
        Effect.catchTag("OpenCodeRejected", () => Effect.succeed(undefined)),
      );

      if (read === undefined) continue;

      for (const entry of entries) {
        if (
          (entry.parent !== undefined || entry.cardless === true) &&
          entry.allowed !== true &&
          read.pending.has(entry.request)
        )
          entry.told = false;

        yield* tell(entry);

        if (read.pending.has(entry.request)) continue;

        // What OpenCode said of it wins over these guesses, except that a
        // restart rejects what's open on its way down
        if (
          restarted &&
          (entry.reply === undefined || entry.reply === "reject")
        ) {
          entry.reply = undefined;
          entry.endedBy = "restarted";
        } else if (entry.reply === undefined && read.over)
          entry.endedBy ??= "session-ended";

        entry.over ??= now;

        const settledAt = entry.over + Duration.toMillis(endingWait);

        if (
          now < settledAt &&
          (entry.reply === undefined || entry.reply === "reject")
        )
          continue;

        const id = decodeSession(entry.session);

        if (Option.isNone(id)) {
          followed.delete(entry.request);
          continue;
        }

        yield* held
          .settled({
            session: id.value,
            request: entry.request,
            ...(entry.reply !== undefined && { reply: entry.reply }),
            ...(entry.reply === undefined &&
              entry.endedBy !== undefined && { endedBy: entry.endedBy }),
          })
          .pipe(
            Effect.tap(() => Effect.sync(() => followed.delete(entry.request))),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `Couldn't record how ${entry.session}'s permission request ended`,
                cause,
              ),
            ),
          );
      }
    }
  });

  return {
    see,
    resume,
    sent,
    ofSubagent,
    allowed,
    cardless,
    repositoryFor,
    note,
    settle,
  };
};
