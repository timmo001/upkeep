/**
 * The status document: counts from sessions and runs of each kind, nothing
 * private from items full of titles and repositories, and no second document
 * while nothing changes.
 */
import { expect, test } from "bun:test";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Held from "@upkeep/api/held/Service";
import { Held as HeldItem } from "@upkeep/api/held/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Backup, type Marks } from "@upkeep/api/infra/Schema";
import { LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import {
  AutomationId,
  CheckId,
  CoordinatorId,
  HeldId,
  InboxThreadId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import {
  DateTime,
  Effect,
  Fiber,
  Layer,
  Ref,
  Schema,
  Stream,
  Struct,
} from "effect";
import { TestClock } from "effect/testing";
import { defaultSettings } from "../settings/Settings.ts";
import { events, reader } from "./Status.ts";
import { Waiting } from "@upkeep/api/inbox/Schema";
import * as Inbox from "@upkeep/api/inbox/Service";

const at = "2026-12-23T03:00:00.000Z";
const later = "2026-12-23T04:00:00.000Z";

const held = Schema.decodeUnknownSync(HeldItem)({
  id: "held_1",
  kind: "decision",
  coordinator: "general",
  title: "private title",
  summary: "private summary",
  recommendation: "private recommendation",
  choices: [],
  about: { repo: "private/repository" },
  urgent: true,
  area: "personal",
  state: "open",
  createdAt: at,
});

const common = (coordinator: string, machine?: string) => ({
  coordinator: CoordinatorId.make(coordinator),
  ...(machine !== undefined && { machine: MachineId.make(machine) }),
  why: "private why",
  since: DateTime.makeUnsafe(at),
});

const session = (id: string, state: string, machine = "workshop") =>
  LiveItem.cases.Session.make({
    ...common("general", machine),
    session: SessionId.make(id),
    work: WorkId.make("work_private"),
    title: "private title",
    role: "builder",
    state,
  });

const run = (id: string, step?: string) =>
  LiveItem.cases.Run.make({
    ...common("general", "workshop"),
    run: RunId.make(id),
    automation: AutomationId.make("private-automation"),
    repo: RepoSlug.make("private/repository"),
    ...(step !== undefined && { step }),
  });

const items: ReadonlyArray<LiveItem> = [
  session("ses_general", "running"),
  session("ses_builder", "compacting"),
  session("ses_idle", "idle"),
  session("ses_elsewhere", "running", "gone"),
  run("run_going", "private step"),
  run("run_queued"),
  LiveItem.cases.Check.make({
    ...common("general"),
    check: CheckId.make("check_1"),
    name: "private check",
    repo: RepoSlug.make("private/repository"),
  }),
];

const machine = (id: string, connected: boolean, name?: string) =>
  Schema.decodeUnknownSync(Machine)({
    id,
    ...(name !== undefined && { name }),
    version: "0.99.0",
    protocol: 1,
    capabilities: {
      os: "linux",
      arch: "x64",
      runners: [],
      tools: ["private-tool"],
      steps: [],
    },
    placement: {
      lanes: 1,
      takesRuns: true,
      takesSessions: true,
      herdrHome: false,
    },
    connected,
    lastSeen: at,
    startedAt: at,
  });

const coordinator = (
  id: string,
  name: string,
  state: "active" | "retired",
  own?: string,
) =>
  Schema.decodeUnknownSync(Coordinator)({
    id,
    name,
    description: "private description",
    remit: {
      repos: [],
      ownerGlobs: ["private/*"],
      paths: [],
      machines: [],
      topics: ["private topic"],
    },
    ...(own !== undefined && { session: own }),
    state,
  });

const backup = (id: string, made: string, integrity: "ok" | "failed") =>
  Schema.decodeUnknownSync(Backup)({
    id,
    at: made,
    bytes: 1,
    sha256: "0".repeat(64),
    generation: "g",
    integrity,
  });

const services = (
  open: Ref.Ref<ReadonlyArray<typeof held>>,
  waiting: Waiting = Waiting.cases.Unknown.make({}),
  marks: Marks = {},
) =>
  Layer.mergeAll(
    Layer.mock(Inbox.Service)({ waiting: () => Effect.succeed(waiting) }),
    Layer.mock(Held.Service)({ list: () => Ref.get(open) }),
    Layer.mock(Live.Service)({ snapshot: () => Effect.succeed(items) }),
    Layer.mock(Machines.Service)({
      list: () =>
        Effect.succeed([
          machine("gone", false),
          machine("workshop", true, "Workshop"),
        ]),
    }),
    Layer.mock(Coordinators.Service)({
      list: () =>
        Effect.succeed([
          coordinator("general", "General", "active", "ses_general"),
          coordinator("past", "Past", "retired"),
        ]),
    }),
    Layer.mock(Infra.Service)({
      settings: () => Effect.succeed(Struct.assign(defaultSettings, { marks })),
      backups: () =>
        Effect.succeed([
          backup("broken", later, "failed"),
          backup("good", at, "ok"),
        ]),
    }),
  );

test("the document counts what's working and carries nothing private", async () => {
  const document = await Effect.runPromise(
    Effect.gen(function* () {
      const open = yield* Ref.make<ReadonlyArray<typeof held>>([held]);

      return yield* Effect.flatten(reader).pipe(Effect.provide(services(open)));
    }),
  );

  expect(JSON.stringify(document)).not.toContain("private");
  // The shown decision's project is the one thing it names
  expect(document.project).toEqual({ name: "repository" });
  expect(document.open).toEqual([
    {
      id: held.id,
      kind: "decision",
      urgent: true,
      coordinator: held.coordinator,
      area: "personal",
    },
  ]);
  expect(document.working).toEqual({ agents: 3, runs: 1 });
  expect(document.machines).toMatchObject([
    {
      id: "gone",
      name: "gone",
      connected: false,
      working: { agents: 1, runs: 0 },
    },
    {
      id: "workshop",
      name: "Workshop",
      connected: true,
      working: { agents: 2, runs: 1 },
    },
  ]);
  expect(document.coordinators).toMatchObject([
    { id: "general", name: "General", working: true, agents: 2 },
  ]);
  expect(document.backup).toBe(at);
});

test("the project is that of the decision Decisions shows first", async () => {
  const about = (fields: Partial<typeof held>): typeof held =>
    Object.assign({}, held, { urgent: false, about: {} }, fields);

  const projects = await Effect.runPromise(
    Effect.gen(function* () {
      const open = yield* Ref.make<ReadonlyArray<typeof held>>([]);

      const read = Effect.flatten(reader).pipe(
        Effect.map((document) => document.project),
        Effect.provide(
          services(open, undefined, {
            general: { colour: "teal" },
            "acme/kettle": { colour: "slate" },
          }),
        ),
      );

      const none = yield* read;

      // A permission is shown above an urgent decision, whatever their ages
      yield* Ref.set(open, [
        about({ urgent: true, about: { repo: RepoSlug.make("acme/anvil") } }),
        about({
          id: HeldId.make("held_2"),
          kind: "permission",
          about: { repo: RepoSlug.make("acme/kettle") },
        }),
      ]);

      const permission = yield* read;

      yield* Ref.set(open, [about({})]);

      return [none, permission, yield* read];
    }),
  );

  expect(projects).toEqual([
    undefined,
    { name: "kettle" },
    { name: "General", colour: [0, 255, 190] },
  ]);
});

test("the Inbox is a number, without what Decisions counts, and null when unknown", async () => {
  const thread = {
    thread: InboxThreadId.make("t_private"),
    computer: "private",
    project: "private",
    title: "private",
    questions: 2,
    stopped: false,
    since: Schema.decodeSync(Instant)(at),
    work: WorkId.make("work_private"),
  };

  const read = (waiting?: Waiting) =>
    Effect.gen(function* () {
      const open = yield* Ref.make<ReadonlyArray<typeof held>>([held]);

      return yield* Effect.flatten(reader).pipe(
        Effect.provide(services(open, waiting)),
      );
    }).pipe(Effect.runPromise);

  const some = await read(
    Waiting.cases.Known.make({
      door: MachineId.make("workshop"),
      at: thread.since,
      threads: [
        { ...thread, count: 2, decisions: 1 },
        { ...thread, count: 1, decisions: 0 },
      ],
    }),
  );

  expect(some.inboxQuestions).toBe(2);
  expect(JSON.stringify(some)).not.toContain("private");
  expect((await read()).inboxQuestions).toBeNull();
});

test("a document follows only when something in it changed", async () => {
  const counts = await Effect.runPromise(
    Effect.gen(function* () {
      const open = yield* Ref.make<ReadonlyArray<typeof held>>([held]);
      const read = yield* reader.pipe(Effect.provide(services(open)));
      const sent = yield* Ref.make(0);

      const following = yield* events(read).pipe(
        Stream.runForEach(() => Ref.update(sent, (count) => count + 1)),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* TestClock.adjust("20 seconds");
      const unchanged = yield* Ref.get(sent);
      yield* Ref.set(open, []);
      yield* TestClock.adjust("20 seconds");
      const changed = yield* Ref.get(sent);
      yield* Fiber.interrupt(following);

      return { unchanged, changed };
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(counts).toEqual({ unchanged: 1, changed: 2 });
});
