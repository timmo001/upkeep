/**
 * The `SessionRunner` port's implementation: the headless and Herdr runners
 * over this machine's OpenCode. `start` is idempotent by key, in memory first
 * and then through the marking OpenCode keeps in each session's metadata, so
 * it holds across restarts; a message with a key already sent sends nothing
 * new (the last 1,000 keys are remembered); transcripts are read and followed
 * where the session runs; a stop interrupts, archives and, for Herdr, closes
 * the terminal, and names what's left running where that's asked for, while an
 * interrupt only stops the turn and leaves the session
 * and its terminal open; messages and commands go one at a time for each
 * session, and a steered one interrupts first under the same lock, so nothing
 * lands between the two. Each has a time limit, so an OpenCode that doesn't
 * answer holds up only its own session. A service that's down or refuses is
 * `RunnerFailed`, a session it doesn't have `NotRunningHere`, never a defect.
 */
import {
  NotRunningHere,
  RunnerFailed,
  type RunSession,
} from "@upkeep/api/channel";
import type { SessionId } from "@upkeep/api/ids";
import type { Commanded, Runner, Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  OpenCode,
  type PromptFile,
  type PromptOptions,
} from "@upkeep/opencode-client/Client";
import * as ModelState from "@upkeep/opencode-client/ModelState";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  RcMap,
  Schema,
  Semaphore,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { leftBy, stopLeft } from "../../cutoff/leftRunning.ts";
import { SessionId as SessionIdSchema } from "@upkeep/api/ids";
import { Identity } from "../../runtime/Hello.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { SessionRunner } from "../../runtime/Ports.ts";
import { Guard } from "../../cutoff/Guard.ts";
import { Attachments, type Prompt } from "./Attachments.ts";
import * as Catalog from "./Catalog.ts";
import {
  onService,
  onSession,
  onSessionOrMissing,
  streamOnSession,
} from "./errors.ts";
import { agentEntered } from "../../checkouts/block.ts";
import * as ScratchRepo from "../../checkouts/scratchRepo.ts";
import * as LoadedFolders from "../LoadedFolders.ts";
import * as Headless from "./Headless.ts";
import { isCoverLock, isShellLock } from "./posting.ts";
import * as Herdr from "./Herdr.ts";
import { inert } from "./inert.ts";
import {
  cutShort,
  abandonedMetadata,
  finishedStart,
  markingOfSession,
  sameStep,
  withTitle,
} from "./meta.ts";
import { rankModels } from "./models.ts";
import { messageOf, stillRunning } from "./script.ts";
import { StuckStops } from "./StuckStops.ts";
import * as Transcript from "./Transcript.ts";

/** The most message keys remembered. */
export const sentKeys = 1_000;

/** How many sessions start at once: each may boot a folder in OpenCode, which takes seconds. */
const startsAtOnce = 4;

// Together they stay under the 90 seconds the server gives a send, files aside
const settledWithin = Duration.seconds(15);
const sendWithin = Duration.seconds(60);
const afterCommandWithin = Duration.seconds(5);

/** How long OpenCode is given to tell a parent its subagent was cancelled. */
const cancelledWithin = Duration.seconds(1);

/** For OpenCode's calls that send one message, all of them together. */
const inTime = Effect.timeoutOrElse({
  duration: sendWithin,
  orElse: () =>
    Effect.fail(
      new RunnerFailed({ message: "OpenCode didn't answer within a minute" }),
    ),
});

const decodeSession = Schema.decodeUnknownSync(SessionIdSchema);

/** How long a script had run, in words. */
const ranFor = (millis: number) =>
  millis < 120_000
    ? `${Math.round(millis / 1000)} seconds`
    : `${Math.round(millis / 60_000)} minutes`;

/** For a command OpenCode may have run without saying so. */
const unsure = (name: string) =>
  new RunnerFailed({
    message: `It isn't known whether /${name} ran, because OpenCode didn't answer. Check the session before you type it again.`,
  });

export const layer = Layer.effect(
  SessionRunner,
  Effect.gen(function* () {
    const oc = yield* OpenCode;
    const guard = yield* Guard;
    const stops = yield* StuckStops;
    const scope = yield* Effect.scope;
    const identity = yield* Identity;
    const config = yield* WorkerConfig;
    const runners = yield* config.section("runners", Herdr.RunnersConfig);
    const terminals = yield* Herdr.make(runners.herdr?.attach);
    const starts = yield* Semaphore.make(startsAtOnce);
    const startLocks = new Map<string, Semaphore.Semaphore>();

    // A session's lock is dropped once nothing holds or waits for it
    const messageLocks = yield* RcMap.make({
      lookup: (_session: string) => Semaphore.make(1),
    });

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const sessions = yield* Sessions.Service;
    const attachments = yield* Attachments;
    const started = new Map<string, Session>();
    const sent = new Map<string, true>();
    // `none` while OpenCode may have run it and hasn't said so
    const commanded = new Map<string, Option.Option<Commanded>>();

    /** Prompts with the pictures; one OpenCode can't read is left to its listed path. */
    const send = (session: string, prompt: Prompt, options?: PromptOptions) =>
      oc
        .prompt(session, prompt.text, prompt.files, options)
        .pipe(
          Effect.catchTag("OpenCodeRejected", (error) =>
            prompt.files.length === 0
              ? Effect.fail(error)
              : oc.prompt(session, prompt.text, [], options),
          ),
        );

    // A command's rejection is only retried when it's about a picture: running
    // it again reruns its template's shell lines
    const refusedPicture = (
      message: string,
      files: ReadonlyArray<PromptFile>,
    ) =>
      /^(Image|Attachment|Unable to read attachment)\b/.test(message) &&
      files.some(
        ({ name, uri }) => message.includes(name) || message.includes(uri),
      );

    const keep = <A>(into: Map<string, A>, key: string, value: A) => {
      into.set(key, value);

      if (into.size > sentKeys) {
        const [oldest] = into.keys();

        if (oldest !== undefined) into.delete(oldest);
      }
    };

    const scratchRepo = yield* ScratchRepo.make;

    /** A scratch folder, which `repo` starts as a git repository when it's new. */
    const scratch = (key: string, repo = false) =>
      (repo
        ? Headless.scratchPath(key).pipe(Effect.tap(scratchRepo))
        : Headless.scratchDirectory(key)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (error) =>
            new RunnerFailed({
              message: `The scratch folder can't be made: ${String(error)}`,
            }),
        ),
      );

    const oneAtATime =
      (session: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.scoped(
          Effect.flatMap(RcMap.get(messageLocks, session), (lock) =>
            lock.withPermits(1)(effect),
          ),
        );

    const settled = guard.settled.pipe(
      Effect.timeoutOrElse({
        duration: settledWithin,
        orElse: () =>
          Effect.fail(
            new RunnerFailed({
              message:
                "This machine is still checking its sessions since it reconnected",
            }),
          ),
      }),
    );

    // The inbox first, so one delivered between the two reads is still seen
    const userMessages = Effect.fnUntraced(function* (session: SessionId) {
      const waiting = yield* oc.inbox(session);
      const page = yield* oc.messages(session, { order: "desc", limit: 20 });

      return [...waiting, ...page.messages].flatMap((each) =>
        each.type === "user" ? [each.id] : [],
      );
    });

    const available = Effect.gen(function* () {
      return (yield* terminals.available)
        ? (["headless", "herdr"] as const)
        : (["headless"] as const);
    });

    // The sessions a start is at work on here
    const starting = new Set<string>();

    // Sessions whose start failed and whose giving up didn't land. The mark can
    // be off one, where OpenCode stopped before answering the last step
    const notGivenUp = new Set<string>();

    const lost = () =>
      new RunnerFailed({ message: "OpenCode lost the new session" });

    const promptFor = (input: RunSession) =>
      attachments.prompt(Headless.promptText(input), input.files ?? []);

    const sendFirst = (session: string, prompt: Prompt) =>
      send(session, prompt).pipe(
        onSession(decodeSession(session)),
        Effect.catchTag("NotRunningHere", lost),
      );

    /**
     * The rest of a start, from the moment its session exists. Anything but
     * success, an interruption included, gives it up: archived and with its
     * key stripped, so a retry makes a new one instead of finding this one.
     * Giving up fails too when OpenCode has stopped, so a run's session is
     * marked unfinished until the last step here, and kept in `notGivenUp`,
     * for its retry to carry on.
     * Called with interrupts held off, and their `restore`.
     */
    const complete = <E, R>(
      input: RunSession,
      session: string,
      runner: Runner,
      directory: string,
      prompting: Effect.Effect<void, E, R>,
      restore: <A, E2, R2>(
        effect: Effect.Effect<A, E2, R2>,
      ) => Effect.Effect<A, E2, R2>,
    ) => {
      starting.add(session);

      const id = decodeSession(session);

      const abandon = oc
        .update(session, {
          archived: true,
          metadata: abandonedMetadata,
        })
        .pipe(
          Effect.match({ onFailure: () => false, onSuccess: () => true }),
          Effect.tap((landed) =>
            Effect.sync(() =>
              landed ? notGivenUp.delete(session) : notGivenUp.add(session),
            ),
          ),
          Effect.andThen(oc.interrupt(session)),
          Effect.ignore,
        );

      const rest = Effect.gen(function* () {
        yield* prompting;

        const made =
          input.spec.run === undefined
            ? undefined
            : yield* oc
                .get(session)
                .pipe(onSession(id), Effect.catchTag("NotRunningHere", lost));

        // Only a plugin that keeps the GitHub login and a project's OpenCode
        // settings from a run lifts these
        const locked = made?.permissions?.some(isShellLock)
          ? "OpenCode's upkeep plugin here left the run without a shell: update it, or see its log"
          : made?.permissions?.some(isCoverLock)
            ? "OpenCode's upkeep plugin here didn't keep the project's OpenCode settings out of the run: update it, or see its log"
            : undefined;

        if (locked !== undefined) {
          const failed = new RunnerFailed({ message: locked });

          // The server keeps only that no session started
          yield* Effect.logWarning(failed.message);

          return yield* failed;
        }

        if (runner === "herdr")
          yield* terminals
            .open(session, directory)
            .pipe(
              Effect.mapError(
                (error) => new RunnerFailed({ message: error.message }),
              ),
            );

        if (made !== undefined)
          yield* oc
            .update(session, {
              metadata: finishedStart(made.metadata, input.key),
            })
            .pipe(onSession(id), Effect.catchTag("NotRunningHere", lost));
      });

      return restore(rest).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.sync(() => notGivenUp.delete(session))
            : abandon,
        ),
        Effect.ensuring(Effect.sync(() => starting.delete(session))),
      );
    };

    const begin = Effect.fnUntraced(function* (input: RunSession) {
      const runner: Runner = input.spec.runner ?? "headless";

      if (runner === "herdr" && !(yield* terminals.available))
        return yield* new RunnerFailed({
          message:
            "Herdr isn't available here: it needs hc on PATH and runners.herdr.attach in the worker's config",
        });

      const cached = started.get(input.key);

      if (cached !== undefined) return cached;

      const found = yield* onService(Headless.findByKey(oc, input.key));

      // A run's start that was cut short is retried under a new key, so it's
      // looked for by its step too
      const known =
        Option.isSome(found) || input.spec.run === undefined
          ? found
          : Option.fromUndefinedOr(
              (yield* onService(oc.list())).find(
                (info) =>
                  !starting.has(info.id) &&
                  (cutShort(info) || notGivenUp.has(info.id)) &&
                  sameStep(info, input.spec),
              ),
            );

      if (Option.isSome(known)) {
        const { id, location } = known.value;

        // Made before a restart, so its folder has had an agent in it
        agentEntered(location.directory);

        if (cutShort(known.value) || notGivenUp.has(id))
          yield* Effect.uninterruptibleMask((restore) =>
            complete(
              input,
              id,
              runner,
              location.directory,
              Effect.gen(function* () {
                yield* Effect.logInfo(`Carrying on the start of session ${id}`);

                const given = yield* Effect.zipWith(
                  oc.inbox(id),
                  oc.messages(id, { order: "asc", limit: 20 }),
                  (waiting, page) =>
                    [...waiting, ...page.messages].some(
                      (each) => each.type === "user",
                    ),
                ).pipe(
                  onSession(decodeSession(id)),
                  Effect.catchTag("NotRunningHere", lost),
                );

                if (!given) yield* sendFirst(id, yield* promptFor(input));
              }),
              restore,
            ),
          );

        const active = yield* onService(oc.active());

        const session = yield* Headless.existing(
          known.value,
          identity.machine,
          active.includes(id),
        );

        started.set(input.key, session);

        return session;
      }

      // A run's folder may hold no `opencode.json` but Upkeep's own cover
      const directory =
        input.spec.directory ??
        (yield* scratch(input.key, input.spec.run === undefined));

      // For good: nothing there runs outside the block again
      agentEntered(directory);

      // Before the session is made, so a file that can't be got leaves none
      const prompt = yield* promptFor(input);

      const session = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const info = yield* onService(
            Headless.create(oc, input, runner, directory),
          );

          yield* complete(
            input,
            info.id,
            runner,
            directory,
            sendFirst(info.id, prompt),
            restore,
          );

          return yield* Headless.started(
            input,
            info.id,
            identity.machine,
            runner,
            directory,
          );
        }),
      );

      started.set(input.key, session);

      return session;
    });

    // Folders that sessions ended before this start left loaded
    yield* Effect.forkIn(LoadedFolders.sweep(oc), scope);

    return SessionRunner.of({
      runners: () => available.pipe(Effect.map((list) => [...list])),
      sessions: () =>
        oc.list().pipe(
          Effect.map((all) =>
            all.flatMap((info) =>
              info.time.archived === undefined &&
              Option.exists(
                markingOfSession(info),
                (marking) => marking.key !== undefined,
              )
                ? [decodeSession(info.id)]
                : [],
            ),
          ),
          Effect.orElseSucceed((): ReadonlyArray<SessionId> => []),
        ),
      // One at a time for a key, so a retry finds what the first try made
      start: (input) =>
        Effect.suspend(() => {
          const lock = startLocks.get(input.key) ?? Semaphore.makeUnsafe(1);

          keep(startLocks, input.key, lock);

          return lock.withPermits(1)(starts.withPermits(1)(begin(input)));
        }),
      message: ({ key, session, message, files, skills, steer }) =>
        // Under the lock, so a steer's interrupt and its prompt are one step:
        // no other message lands between them. Not until the sessions here
        // have been checked since the link came back
        Effect.andThen(
          settled,
          oneAtATime(session)(
            Effect.suspend(() =>
              sent.has(key)
                ? Effect.void
                : Effect.gen(function* () {
                    const prompt = yield* attachments.prompt(
                      message,
                      files ?? [],
                    );

                    yield* Effect.gen(function* () {
                      // An idle session answers `interrupted: false`, which is fine: it goes on to the prompt
                      if (steer === true) yield* oc.interrupt(session);

                      yield* send(session, prompt, {
                        // So the transcript names the message as its sender does
                        id: key.startsWith("msg_") ? key : undefined,
                        skills,
                      });
                    }).pipe(onSession(session), inTime);

                    keep(sent, key, true);
                  }),
            ),
          ),
        ),
      catalog: ({ session }) =>
        Effect.gen(function* () {
          const list = (directory: string, info?: Wire.SessionInfo) =>
            onService(
              Catalog.list(oc, directory, info).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            );

          if (session !== undefined) {
            const info = yield* oc.get(session).pipe(onSession(session));

            return yield* list(info.location.directory, info);
          }

          // One folder of this machine's own, so it stays booted between asks
          const directory = yield* scratch("catalog");

          return yield* list(directory);
        }),
      command: ({ key, session, name, text, files, skills, steer }) =>
        Effect.andThen(
          settled,
          oneAtATime(session)(
            Effect.suspend(() => {
              const before = commanded.get(key);

              if (before !== undefined)
                return Option.isSome(before)
                  ? Effect.succeed(before.value)
                  : Effect.fail(unsure(name));

              return Effect.gen(function* () {
                // OpenCode names an MCP prompt `<server>:<prompt>`; it takes its
                // arguments by position and drops the rest, so its files are
                // listed in a message of their own
                const apart = name.includes(":") && (files?.length ?? 0) > 0;

                const prompt = yield* attachments.prompt(
                  apart ? "" : text,
                  files ?? [],
                );

                const run = (pictures: ReadonlyArray<PromptFile>) =>
                  Effect.suspend(() => {
                    keep(commanded, key, Option.none());

                    return oc.command(session, {
                      name,
                      text: inert(apart ? text : prompt.text),
                      files: pictures,
                      skills,
                    });
                  }).pipe(
                    // Refused, so it didn't run and the same key may try again
                    Effect.tapError((error) =>
                      Effect.sync(() => {
                        if (!Predicate.isTagged(error, "OpenCodeUnavailable"))
                          commanded.delete(key);
                      }),
                    ),
                  );

                const had = yield* Effect.gen(function* () {
                  if (steer === true) yield* oc.interrupt(session);

                  // OpenCode doesn't say what a command made, so it's the user
                  // message that wasn't there before
                  const had = new Set(yield* userMessages(session));

                  yield* run(prompt.files).pipe(
                    Effect.catchTag("OpenCodeRejected", (error) =>
                      refusedPicture(error.message, prompt.files)
                        ? run([])
                        : Effect.fail(error),
                    ),
                  );

                  return had;
                }).pipe(onSession(session), inTime);

                keep(commanded, key, Option.some({}));

                // The command has run, so nothing from here on may fail it
                const message = (yield* userMessages(session).pipe(
                  Effect.timeout(afterCommandWithin),
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Reading a command's message failed",
                      error,
                    ).pipe(Effect.as([])),
                  ),
                )).find((id) => !had.has(id));

                const made = message === undefined ? {} : { message };

                keep(commanded, key, Option.some(made));

                if (apart)
                  yield* oc.prompt(session, prompt.text, []).pipe(
                    Effect.timeout(afterCommandWithin),
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "Listing a command's files failed",
                        cause,
                      ),
                    ),
                  );

                return made;
              }).pipe(
                // Still unsettled: the call was made and nothing says how it ended
                Effect.catchTag("RunnerFailed", (error) =>
                  Effect.fail(commanded.has(key) ? unsure(name) : error),
                ),
              );
            }),
          ),
        ),
      transcript: (input) =>
        Transcript.read(oc, input).pipe(onSession(input.session)),
      transcriptMessage: (input) =>
        Transcript.one(oc, input).pipe(onSessionOrMissing(input.session)),
      follow: ({ session, live, after, brief }) =>
        Transcript.follow(oc, session, { live, after, brief }).pipe(
          streamOnSession(session),
        ),
      compact: ({ session }) =>
        Effect.andThen(
          guard.settled,
          oc.compact(session).pipe(onSession(session)),
        ),
      stopLeft: (left) =>
        stopLeft(oc, left).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
          Effect.provideService(Identity, identity),
          Effect.provideService(Sessions.Service, sessions),
          Effect.catchCause((cause) =>
            Effect.logError("Couldn't stop a left command", cause).pipe(
              Effect.as({ refused: "The worker couldn't do it: see its log." }),
            ),
          ),
        ),
      stop: ({ session, leftRunning }) =>
        Effect.gen(function* () {
          const info = yield* oc.get(session);

          yield* oc.interrupt(session);
          yield* oc.update(session, { archived: true });

          if (
            Option.exists(
              markingOfSession(info),
              (marking) => marking.runner === "herdr",
            )
          )
            yield* terminals.close(session);

          // Before its folder can be unloaded, which drops its list of commands
          const left =
            leftRunning === true
              ? yield* leftBy(oc, session).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(
                    ChildProcessSpawner.ChildProcessSpawner,
                    spawner,
                  ),
                )
              : undefined;

          // Behind the answer, so ending never waits on it
          yield* Effect.forkIn(LoadedFolders.afterSession(oc, session), scope);

          return left;
        }).pipe(
          Effect.tapError(Effect.logError),
          Effect.mapError(() => new NotRunningHere({ session })),
        ),
      interrupt: ({ session }) =>
        oc.interrupt(session).pipe(onSession(session)),
      // Looked at and stopped under the lock, so a script that ended on its own
      // isn't stopped, and no message lands between the interrupt and the reason
      // A second time it's told too, but nothing wakes it to read that,
      // unless a message of the person's own is waiting for it
      stopScript: ({ session, script, seen, again, message, parent }) =>
        Effect.andThen(
          settled,
          oneAtATime(session)(
            Effect.gen(function* () {
              const asking =
                (yield* oc.permissions(session)).length +
                (yield* oc.forms(session)).length;

              if (asking > 0) return false;

              const found = yield* oc.message(session, messageOf(script));
              const started = stillRunning(found, script);

              if (Option.isNone(started)) return false;

              const now = yield* Clock.currentTimeMillis;
              const told = yield* Deferred.make<void>();

              // Recorded before the interrupt, which wakes whoever waits
              stops.set(session, {
                again,
                reason: `The agent's execute script was stuck${again ? " a second time" : ""} (${seen}), after running for ${ranFor(now - (started.value ?? now))}`,
                told,
              });

              yield* Effect.gen(function* () {
                yield* oc.interrupt(session);

                // OpenCode cancels a subagent its parent is waiting on, which
                // drops anything sent before it has
                if (parent !== undefined) {
                  yield* oc.wait(session);
                  yield* Effect.sleep(cancelledWithin);
                }

                // An interrupt leaves what was queued waiting for a turn
                const wake =
                  !again ||
                  (yield* oc.inbox(session)).some(
                    (item) => item.type === "user",
                  );

                yield* oc.notice(session, message, wake);

                if (parent !== undefined)
                  yield* oc
                    .notice(parent.session, parent.message, true)
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning(
                          `Couldn't tell ${parent.session} about its subagent's stuck script`,
                          cause,
                        ),
                      ),
                    );
              }).pipe(
                Effect.onError(() => Effect.sync(() => stops.delete(session))),
                Effect.ensuring(Deferred.succeed(told, undefined)),
              );

              return true;
            }).pipe(onSession(session), inTime),
          ),
        ),
      // A marked session's marking keeps the title the relay puts back, so
      // it changes with the title; OpenCode replaces metadata whole, so it's
      // read first and sent complete
      rename: ({ session, title }) =>
        Effect.gen(function* () {
          const info = yield* oc.get(session);
          const metadata = withTitle(info, title);

          yield* oc.update(session, {
            title,
            ...(metadata !== undefined && { metadata }),
          });
        }).pipe(onSession(session)),
      focus: (input) =>
        Effect.gen(function* () {
          // Where it runs here, OpenCode says whether it's still there; from
          // another machine, hc is all that can be asked
          if (input.machine.toLowerCase() === identity.machine.toLowerCase())
            yield* oc.get(input.session).pipe(onSession(input.session));

          return yield* terminals
            .focus({
              session: input.session,
              machine: input.machine,
              runner: input.runner,
              directory: input.directory,
              title: input.title,
              localMachine: identity.machine,
            })
            .pipe(
              Effect.mapError(
                (error) => new RunnerFailed({ message: error.message }),
              ),
            );
        }),
      models: () =>
        Effect.gen(function* () {
          const [entries, providers, state] = yield* Effect.all(
            [
              oc.catalog(),
              // Names only: the list still stands without them
              oc.providers().pipe(Effect.orElseSucceed(() => [])),
              ModelState.read.pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            ],
            { concurrency: 3 },
          );

          return rankModels(
            entries,
            new Map(
              providers.flatMap((each) =>
                each.name === undefined ? [] : [[each.id, each.name] as const],
              ),
            ),
            state,
          );
        }).pipe(onService),
      setModel: ({ session, model }) =>
        oc.setModel(session, model).pipe(onSession(session)),
    });
  }),
);
