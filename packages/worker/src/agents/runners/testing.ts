/**
 * Layers for the runners' tests and Tear model: this machine's OpenCode as an
 * in-memory fake behind the real client, Held's real `layerSql` over
 * `:memory:`, the worker's own identity and an empty config, and a small
 * stand-in for Sessions (S9, which merges after this part) that records what
 * the relay observed and knows the sessions the runners started. The clock is
 * set before anything that starts a timer builds, and the config's `PATH` is
 * empty, so Herdr is never available.
 */
import { BunServices } from "@effect/platform-bun";
import type { MachineId, SessionId } from "@upkeep/api/ids";
import {
  CoordinatorId,
  MachineId as MachineIdSchema,
  SessionId as SessionIdSchema,
} from "@upkeep/api/ids";
import { Service as CoordinatorsService } from "@upkeep/api/coordinators/Service";
import {
  type Failed,
  type NudgeFailed,
  type ScriptStuck,
  type Observed,
  Session,
  SessionNotFound,
  type Wake,
} from "@upkeep/api/sessions/Schema";
import {
  type Interface,
  Service as SessionsService,
} from "@upkeep/api/sessions/Service";
import {
  layerClient,
  layerConfig,
  type FakeOpenCode,
  register,
} from "@upkeep/opencode-client/testing";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import { Effect, Layer, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { WorkerConfig, layerOf, type File } from "../../runtime/Config.ts";
import * as Guard from "../../cutoff/Guard.ts";
import { Identity } from "../../runtime/Hello.ts";
import * as Attachments from "./Attachments.ts";

export const start = Date.parse("2026-03-10T12:00:00Z");

export const machine: MachineId =
  Schema.decodeUnknownSync(MachineIdSchema)("test-machine");

/** What the stand-in for Sessions saw. */
export interface Recording {
  /** The sessions it knows, by id. */
  readonly known: Set<string>;
  readonly observed: Array<Observed>;
  /** Every session it was asked the owner of, in order. */
  readonly asked: Array<string>;
  /** The sessions whose role is `coordinator`; any other known session is a builder. */
  readonly coordinators: Set<string>;
  /** Every wake sent, in order. */
  readonly woken: Array<Wake>;
  /** Every failed turn reported, in order. */
  readonly failed: Array<Failed>;
  /** Every stuck script reported, in order. */
  readonly stuck: Array<ScriptStuck>;
  /** How many of the next reports of one don't reach the server. */
  unheard: number;
  /** Every failed nudge reported, in order. */
  readonly unnudged: Array<NudgeFailed>;
  /** What `sessions.list` has, before its filter. */
  readonly listed: Array<Session>;
}

export const newRecording = (): Recording => ({
  known: new Set(),
  observed: [],
  asked: [],
  coordinators: new Set(),
  woken: [],
  failed: [],
  stuck: [],
  unheard: 0,
  unnudged: [],
  listed: [],
});

const decodeSession = Schema.decodeUnknownSync(Session);

const unused = () => Effect.die("The stand-in for Sessions doesn't do that");

const ownedBy = CoordinatorId.make("upkeep");

/** The coordinator's own session the stand-in wakes. */
export const coordinatorSession = SessionIdSchema.make("ses_coordinator");

/** A stand-in for Coordinators that knows the one coordinator and its session. */
export const coordinatorsLayer = Layer.succeed(
  CoordinatorsService,
  CoordinatorsService.of({
    list: unused,
    get: ({ coordinator }) =>
      Effect.succeed({
        id: coordinator,
        name: coordinator,
        description: "",
        remit: {
          repos: [],
          ownerGlobs: [],
          paths: [],
          machines: [],
          topics: [],
        },
        session: coordinatorSession,
        state: "active" as const,
      }),
    create: unused,
    update: unused,
    route: unused,
    send: unused,
    reply: unused,
    accept: unused,
    decline: unused,
    markRead: unused,
    messages: unused,
    brief: unused,
    attachSession: unused,
    freshSession: unused,
    sleep: unused,
    checkpoint: unused,
    status: unused,
    retire: unused,
    changes: () => Stream.empty,
  }),
);

export const sessionsLayer = (recording: Recording) =>
  Layer.succeed(
    SessionsService,
    SessionsService.of({
      start: unused,
      get: ({ session }) =>
        recording.known.has(session)
          ? Effect.succeed(
              decodeSession({
                id: session,
                title: "t",
                role: recording.coordinators.has(session)
                  ? "coordinator"
                  : "builder",
                owner: { coordinator: ownedBy },
                why: "w",
                profile: "p/m",
                machine,
                runner: "headless",
                directory: "/",
                state: "running",
                startedAt: new Date(start).toISOString(),
              }),
            )
          : Effect.fail(new SessionNotFound({ session })),
      list: (filter) =>
        Effect.sync(() =>
          recording.listed.filter(
            (session) =>
              (filter.machine === undefined ||
                session.machine === filter.machine) &&
              (filter.states === undefined ||
                filter.states.includes(session.state)),
          ),
        ),
      ownerOf: ({ session }) => {
        recording.asked.push(session);

        return recording.known.has(session)
          ? Effect.succeed({
              coordinator: Schema.decodeUnknownSync(
                Session.fields.owner.fields.coordinator,
              )("general"),
            })
          : Effect.fail(new SessionNotFound({ session }));
      },
      subagentModels: unused,
      link: unused,
      wake: (input) => Effect.sync(() => void recording.woken.push(input)),
      compact: unused,
      message: unused,
      fresh: unused,
      end: unused,
      interrupt: unused,
      rename: unused,
      focus: unused,
      models: unused,
      setModel: unused,
      observe: (input) => {
        if (!recording.known.has(input.session))
          return Effect.fail(new SessionNotFound({ session: input.session }));

        recording.observed.push(input);

        return Effect.succeed(
          decodeSession({
            id: input.session,
            title: input.title ?? "t",
            role: "builder",
            owner: { coordinator: "general" },
            why: "w",
            profile: "p/m",
            machine,
            runner: "headless",
            directory: "/",
            state: input.state,
            startedAt: new Date(start).toISOString(),
          }),
        );
      },
      failed: (input) => {
        if (!recording.known.has(input.session))
          return Effect.fail(new SessionNotFound({ session: input.session }));

        recording.failed.push(input);

        return Effect.void;
      },
      leftOvers: unused,
      stopLeft: unused,
      scriptStuck: (input) =>
        Effect.suspend(() => {
          if (recording.unheard > 0) {
            recording.unheard--;

            return Effect.die("The server didn't answer");
          }

          return Effect.sync(() => void recording.stuck.push(input));
        }),
      nudgeFailed: (input) =>
        Effect.sync(() => void recording.unnudged.push(input)),
      recordMedia: () => Effect.void,
      transcript: unused,
      follow: () => Stream.empty,
      say: unused,
      catalog: unused,
      command: unused,
      search: () => Effect.succeed([]),
      changes: () => Stream.empty,
    } satisfies Interface),
  );

/** The services the runners and the relay need, over the fake. */
export const layer = (
  fake: FakeOpenCode,
  root: string,
  recording: Recording,
  options: {
    readonly file?: File;
    readonly path?: string;
    readonly attachments?: Layer.Layer<Attachments.Attachments>;
  } = {},
) => {
  register(root);

  return Layer.mergeAll(
    layerClient(fake),
    heldLayer(),
    sessionsLayer(recording),
    coordinatorsLayer,
    Layer.succeed(Identity, Identity.of({ machine, version: "0" })),
    Guard.layerNone,
    layerOf(options.file ?? {}),
    options.attachments ?? Attachments.layerNone,
  ).pipe(
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(layerConfig(root, options.path)),
    Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
    Layer.provideMerge(TestClock.layer()),
  );
};

export type Known = SessionId;

export { WorkerConfig };
