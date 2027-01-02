/**
 * The headless runner's part of a session: finding the one OpenCode already
 * has for a key (its marking carries the key, so it holds across worker
 * restarts), making a new one in the spec's directory or a scratch folder
 * under the XDG cache, and the brief and prompt it's given. The Herdr runner
 * shares all of it and adds a terminal on top.
 */
import { Session, type SessionState } from "@upkeep/api/sessions/Schema";
import type { RunSession } from "@upkeep/api/channel";
import type { MachineId } from "@upkeep/api/ids";
import type { CallError, OpenCode } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  Config,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { isMachineCare } from "./care.ts";
import { markingFor, markingOfSession, type Marking } from "./meta.ts";
import { noPosting } from "./posting.ts";
import { join, split } from "./profile.ts";

/** The brief, a blank line and `---`, then the prompt; the prompt alone with no brief. */
export const promptText = (input: RunSession) =>
  input.brief === undefined || input.brief === ""
    ? input.spec.prompt
    : `${input.brief}\n\n---\n\n${input.spec.prompt}`;

export const sha16 = (text: string) =>
  Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).pipe(
    Effect.map((digest) =>
      [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, 16),
    ),
  );

/** Where a session with no directory of its own works. */
export const scratchPath = (key: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

    const cache = yield* Config.String("XDG_CACHE_HOME").pipe(
      Config.withDefault(path.join(home, ".cache")),
    );

    return path.join(cache, "upkeep", "scratch", yield* sha16(key));
  });

/** {@link scratchPath}, made if it isn't there. */
export const scratchDirectory = (key: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* scratchPath(key);

    yield* fs.makeDirectory(directory, { recursive: true });

    return directory;
  });

/**
 * The session OpenCode has here for a key, when there is one, archived or not.
 * A key is only asked for again soon after its first start, so an archived one
 * is among the newest.
 */
export const findByKey = (
  oc: OpenCode["Service"],
  key: string,
): Effect.Effect<Option.Option<Wire.SessionInfo>, CallError> => {
  const named = (all: ReadonlyArray<Wire.SessionInfo>) =>
    Option.fromNullishOr(
      all.find((info) =>
        Option.exists(markingOfSession(info), (marking) => marking.key === key),
      ),
    );

  return oc.list().pipe(
    Effect.map(named),
    Effect.flatMap((live) =>
      Option.isSome(live)
        ? Effect.succeed(live)
        : Effect.map(oc.list({ archived: true, newest: true }), named),
    ),
  );
};

export const create = (
  oc: OpenCode["Service"],
  input: RunSession,
  runner: "headless" | "herdr",
  directory: string,
) => {
  const parts = split(input.profile);

  return oc.create({
    title: input.spec.title,
    directory,
    model: { providerID: parts.providerID, modelID: parts.modelID },
    variant: parts.variant,
    metadata: markingFor(
      input.key,
      input.spec,
      runner,
      isMachineCare(input.spec.run),
    ),
    ...(input.spec.run !== undefined && { permission: noPosting }),
  });
};

const decodeSession = Schema.decodeUnknownEffect(Session);

const fallbackProfile = "unknown/unknown";

/** What a session OpenCode already had for a key is, whatever its state. */
export const existing = (
  info: Wire.SessionInfo,
  machine: MachineId,
  active: boolean,
) =>
  Effect.gen(function* () {
    const marking: Marking = Option.getOrElse(
      markingOfSession(info),
      (): Marking => ({}),
    );

    const profile = info.model;

    const state: SessionState =
      info.time.archived !== undefined ? "ended" : active ? "running" : "idle";

    return yield* decodeSession({
      id: info.id,
      title: marking.title ?? info.title ?? "",
      role: marking.role ?? "builder",
      owner: {
        coordinator: marking.coordinator ?? "general",
        ...(marking.work !== undefined && { work: marking.work }),
        ...(marking.parent !== undefined && { parent: marking.parent }),
        ...(marking.run !== undefined && { run: marking.run }),
      },
      why: marking.why ?? "",
      profile:
        profile === null || profile === undefined
          ? fallbackProfile
          : join({
              providerID: profile.providerID,
              modelID: profile.id,
              variant: profile.variant,
            }),
      machine,
      runner: marking.runner ?? "headless",
      directory: info.location.directory,
      state,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(info.time.created)),
    }).pipe(Effect.orDie);
  });

/** A session this worker has just made. */
export const started = (
  input: RunSession,
  id: string,
  machine: MachineId,
  runner: "headless" | "herdr",
  directory: string,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;

    return yield* decodeSession({
      id,
      title: input.spec.title,
      role: input.spec.role,
      owner: {
        coordinator: input.spec.coordinator ?? "general",
        ...(input.spec.work !== undefined && { work: input.spec.work }),
        ...(input.spec.parent !== undefined && { parent: input.spec.parent }),
        ...(input.spec.run !== undefined && { run: input.spec.run }),
      },
      why: input.spec.why,
      profile: input.profile,
      machine,
      runner,
      directory,
      state: "starting",
      startedAt: DateTime.formatIso(now),
    }).pipe(Effect.orDie);
  });
