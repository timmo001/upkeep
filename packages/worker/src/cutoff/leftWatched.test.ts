/**
 * Looking at and stopping groups, over a folder standing in for the machine's
 * groups and a script standing in for systemctl: nothing here is a real unit.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test writes the stand-in machine and starts one process of its own */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { defaultLeftLimits } from "@upkeep/api/infra/Schema";
import { SessionId } from "@upkeep/api/ids";
import type { LeftOvers } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  FakeOpenCode,
  layerClient,
  layerConfig,
  register,
} from "@upkeep/opencode-client/testing";
import { DateTime, Effect, Layer, Predicate } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  machine,
  newRecording,
  sessionsLayer,
} from "../agents/runners/testing.ts";
import { Identity } from "../runtime/Hello.ts";
import type { Command } from "./commands.ts";
import { leftBy, look, stopLeft } from "./leftRunning.ts";

/** No process has a number this high. */
const gone = 2 ** 22 + 1;

let root: string;
let fake: FakeOpenCode;
let asked: Array<LeftOvers>;
let shells: ReadonlyArray<Command>;
let ended: boolean;

const at = () => ({
  agents: `${root}/app-agents.slice`,
  browsers: `${root}/browsers`,
});

const stateFile = () => `${root}/state/upkeep/worker-left-running.json`;

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/left-watched-`);
  fake = new FakeOpenCode();
  asked = [];
  shells = [];
  ended = true;

  mkdirSync(at().agents);
  mkdirSync(`${root}/shown`);
  mkdirSync(`${root}/state/upkeep`, { recursive: true });

  // A signalled group stays a second, as one that takes its time to end does
  writeFileSync(
    `${root}/systemctl`,
    `case $2 in
show) for unit; do if [ -f "${root}/shown/$unit" ]; then cat "${root}/shown/$unit"; echo; fi; done ;;
kill)
  echo "$3 $4" >> "${root}/signals"
  if [ -f "${root}/pid" ]; then
    pid=$(cat "${root}/pid")
    kill "$pid"
    while [ -n "$(cat "/proc/$pid/cmdline" 2>/dev/null | tr -d '\\0')" ]; do sleep 0.05; done
  fi
  setsid -f sh -c 'sleep 1; rm -rf "$1"' sh "${at().agents}/$4" > /dev/null 2>&1
  ;;
esac
`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const signals = () =>
  existsSync(`${root}/signals`)
    ? readFileSync(`${root}/signals`, "utf8").trim().split("\n")
    : [];

const unitNamed = (number: number) =>
  `agent-command-${number}-1798835000000000000.scope`;

/** A group on the stand-in machine, which has used over an hour of processor. */
const there = (
  unit: string,
  invocation: string,
  session: string,
  pid = gone,
) => {
  const directory = `${at().agents}/${unit}`;

  mkdirSync(directory);
  writeFileSync(`${directory}/cgroup.procs`, `${pid}\n`);
  writeFileSync(`${directory}/cgroup.events`, "populated 1\n");
  writeFileSync(`${directory}/cgroup.freeze`, "0\n");
  writeFileSync(`${directory}/cpu.stat`, "usage_usec 4000000000\n");
  writeFileSync(
    `${root}/shown/${unit}`,
    `Id=${unit}\nDescription=OpenCode agent command ${session}\nInvocationID=${invocation}\n`,
  );

  return directory;
};

/** What the state file holds of one, with what a version before wrote. */
interface Entry {
  readonly invocation: string;
  readonly session: string;
  readonly chain?: ReadonlyArray<string>;
  readonly directory: string;
  readonly samples: ReadonlyArray<ReadonlyArray<number>>;
  readonly told: ReadonlyArray<string>;
  readonly persistent?: boolean;
  readonly replaced?: boolean;
  readonly root?: string;
  readonly watchedAt?: number;
}

const watched = (groups: Record<string, Entry>) =>
  writeFileSync(
    stateFile(),
    JSON.stringify({ groups, reports: [], strays: [] }),
  );

const state = (): {
  readonly groups: Record<string, { readonly chain?: ReadonlyArray<string> }>;
} => JSON.parse(readFileSync(stateFile(), "utf8"));

const seed = (parentID?: string) =>
  fake.seed({
    title: "t",
    directory: "/d",
    metadata: {},
    ...(parentID !== undefined && { parentID }),
  }).id;

const openCode = Layer.effect(
  OpenCode,
  Effect.gen(function* () {
    const real = yield* OpenCode;

    return OpenCode.of({
      ...real,
      loaded: () => Effect.succeed(["/d"]),
      shells: () =>
        Effect.succeed(
          shells.map((each) => ({
            id: each.shell,
            status: "running",
            metadata: { sessionID: each.session },
            ...(each.pid !== undefined && { pid: each.pid }),
            ...(each.text !== undefined && { command: each.text }),
            ...(each.started !== undefined && {
              time: { started: each.started },
            }),
          })),
        ),
    });
  }),
);

const sessions = Layer.effect(
  Sessions.Service,
  Effect.gen(function* () {
    const real = yield* Sessions.Service;

    return Sessions.Service.of({
      ...real,
      leftOvers: (input) =>
        Effect.sync(() => {
          asked.push(input);

          return {
            limits: defaultLeftLimits,
            full: false,
            asks: true,
            agents: input.sessions.map((session) => ({
              session,
              started: true,
              ...(ended && {
                endedAt: DateTime.makeUnsafe(Date.now() - 7_200_000),
              }),
            })),
          };
        }),
    });
  }),
);

const standIn = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;

    return ChildProcessSpawner.make((command) =>
      real.spawn(
        Predicate.isTagged(command, "StandardCommand") &&
          command.command === "systemctl"
          ? ChildProcess.make(
              "bash",
              [`${root}/systemctl`, ...command.args],
              command.options,
            )
          : command,
      ),
    );
  }),
);

const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof services>>>,
) => Effect.runPromise(effect.pipe(Effect.provide(services())));

const services = () => {
  register(root);

  return Layer.mergeAll(
    openCode.pipe(Layer.provide(layerClient(fake))),
    sessions.pipe(Layer.provide(sessionsLayer(newRecording()))),
    Layer.succeed(Identity, Identity.of({ machine, version: "0" })),
    standIn,
  ).pipe(
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(layerConfig(root)),
  );
};

const stop = (group: string, invocation: string) =>
  Effect.gen(function* () {
    return yield* stopLeft(yield* OpenCode, { group, invocation }, at());
  });

const entry = (
  unit: string,
  invocation: string,
  session: string,
  more: Partial<Entry> = {},
) => ({
  invocation,
  session,
  chain: [session],
  directory: `${at().agents}/${unit}`,
  samples: [],
  told: [],
  ...more,
});

test("a stop is refused once another unit has the name, and what's said of one carries its invocation", async () => {
  const session = seed();
  const unit = unitNamed(7);

  there(unit, "second", session);
  watched({ [unit]: entry(unit, "first", session) });

  const result = await run(
    Effect.gen(function* () {
      return {
        old: yield* stop(unit, "first"),
        // The new one hasn't been looked at yet
        early: yield* stop(unit, "second"),
        left: yield* leftBy(yield* OpenCode, SessionId.make(session), at()),
      };
    }),
  );

  expect(result.old).toEqual({
    refused: "Another command has taken that name since it was reported.",
  });
  expect(result.early).toEqual({
    refused: "Upkeep hasn't looked at that command yet. Ask again in a minute.",
  });
  expect(result.left?.map((each) => each.invocation)).toEqual(["second"]);
  expect(signals()).toEqual([]);
});

test("two stops of one unit at once send one signal, with its command read first", async () => {
  const session = seed();
  const unit = unitNamed(8);
  const sleeper = Bun.spawn(["sleep", "60"]);

  there(unit, "only", session, sleeper.pid);
  writeFileSync(`${root}/pid`, String(sleeper.pid));

  // A version before marked one that took an old one's name
  watched({ [unit]: entry(unit, "only", session, { replaced: true }) });

  const results = await run(
    Effect.all([stop(unit, "only"), stop(unit, "only")], {
      concurrency: 2,
    }),
  );

  sleeper.kill();

  expect(results).toMatchObject([
    { command: "sleep 60" },
    { command: "sleep 60" },
  ]);
  expect(signals()).toEqual([`--signal=SIGTERM ${unit}`]);
});

test("a subagent's command from a version before has its chain found before the server is asked", async () => {
  const parent = seed();
  const child = seed(parent);
  const unit = unitNamed(9);

  there(unit, "only", child);
  const { chain: _, ...before } = entry(unit, "only", child);

  watched({ [unit]: { ...before, root: parent, watchedAt: 0 } });
  await run(look(at()));

  expect(asked[0]?.sessions).toEqual(
    [child, parent].map((id) => SessionId.make(id)),
  );
  expect(state().groups[unit]?.chain).toEqual([child, parent]);
});

test("a working agent isn't asked about the processor used by a command meant to go on after it", async () => {
  const session = seed();
  const meant = unitNamed(10);
  const other = unitNamed(11);

  ended = false;
  there(meant, "meant", session);
  there(other, "other", session);
  watched({
    [meant]: entry(meant, "meant", session, { persistent: true }),
    [other]: entry(other, "other", session, { persistent: false }),
  });
  await run(look(at()));

  expect(asked.flatMap((each) => each.long ?? [])).toMatchObject([
    { session, group: other, invocation: "other" },
  ]);
});

test("the question about a command says when it can't be told whether it was meant to go on", async () => {
  const session = seed();
  const unknown = unitNamed(12);
  const known = unitNamed(13);
  // Working since well before now
  const samples = [[Date.now() - 900_000, 0]];

  there(unknown, "unknown", session);
  there(known, "known", session);
  watched({
    [unknown]: entry(unknown, "unknown", session, { samples }),
    [known]: entry(known, "known", session, { samples, persistent: false }),
  });
  await run(look(at()));

  const whys = asked.flatMap((each) => each.asks ?? []).map((each) => each.why);

  expect(whys).toEqual([
    "It has been working for 10 minutes or more. Whether it was started to go on after its agent can't be told.",
    "It has been working for 10 minutes or more.",
  ]);
});
