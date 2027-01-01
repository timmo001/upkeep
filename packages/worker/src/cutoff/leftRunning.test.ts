/**
 * What's done with a command an ended agent left, over its readings: the cases
 * where work could be lost.
 */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { defaultLeftLimits as limits } from "@upkeep/api/infra/Schema";
import { Effect } from "effect";
import {
  connections,
  judge,
  ownerOf,
  parentOwner,
  waits,
  type Facts,
  type Sample,
  type Seen,
} from "./leftRunning.ts";

const minute = 60_000;
const now = 200 * minute;

/** A look a minute for the last `minutes`, using `share` percent of a core. */
const used = (share: number, minutes = 40): ReadonlyArray<Sample> =>
  Array.from({ length: minutes + 1 }, (_, i) => [
    now - (minutes - i) * minute,
    i * 60 * (share / 100),
  ]);

const facts: Facts = {
  processor: 1,
  peak: 1,
  frozen: false,
  weight: 100,
  writing: false,
  connected: false,
  away: false,
  waiting: false,
  supervises: false,
};

const idle: Seen = {
  now,
  endedAt: now - 90 * minute,
  facts,
  samples: used(0),
  watchedAt: now - 40 * minute,
  heldAt: undefined,
  lowered: false,
  paused: false,
  letBe: false,
  termedAt: undefined,
};

const verdict = (over: Partial<Seen>, full = false) =>
  judge(Object.assign({}, idle, over), limits, full).do;

const read = (over: Partial<Facts>) => ({
  facts: Object.assign({}, facts, over),
});

test("only what's idle, long after its agent ended, is stopped", () => {
  expect(verdict({})).toBe("stop");
  expect(verdict({ endedAt: now - 30 * minute })).toBe("nothing");
  expect(verdict({ samples: used(0, 20), watchedAt: now - 20 * minute })).toBe(
    "nothing",
  );
});

test("nothing with something to lose, or that couldn't be read, is stopped", () => {
  for (const over of [
    read({ writing: true }),
    read({ writing: undefined }),
    read({ connected: true }),
    read({ connected: undefined }),
    read({ away: true }),
    read({ away: undefined }),
    read({ waiting: true }),
    read({ waiting: undefined }),
    { samples: [] },
  ])
    expect(verdict(over)).toBe("slow");

  expect(verdict(read({ frozen: undefined }))).toBe("nothing");
  expect(verdict(read({ supervises: undefined }))).toBe("nothing");
  expect(verdict(read({ supervises: true }))).toBe("leave");
  // Written to some minutes ago
  expect(verdict({ heldAt: now - 5 * minute })).toBe("nothing");
});

test("an agent that was replaced, moved or is waiting to carry on keeps its commands", () => {
  expect(verdict({ endedAt: undefined })).toBe("nothing");
  expect(verdict({ endedAt: undefined, paused: true })).toBe("resume");
  expect(verdict({ endedAt: undefined, lowered: true })).toBe("restore");
});

test("neither being slowed nor being paused ever turns into a stop", () => {
  expect(verdict({ lowered: true })).toBe("restore");
  expect(verdict({ lowered: true }, true)).toBe("nothing");
  expect(verdict({ paused: true }, true)).toBe("nothing");
  expect(verdict({ paused: true })).toBe("resume");
  expect(verdict({ letBe: true })).toBe("leave");
});

test("working is slowed, and paused on a full machine only with nobody on the other end", () => {
  const busy = { samples: used(50) };

  expect(verdict(busy)).toBe("slow");
  expect(verdict(busy, true)).toBe("pause");

  for (const over of [
    { away: true },
    { away: undefined },
    { connected: true },
    { connected: undefined },
  ])
    expect(verdict({ ...busy, ...read(over) }, true)).toBe("slow");
});

test("asked to stop, it isn't killed while it writes", () => {
  const termedAt = now - 2 * minute;

  expect(verdict({ termedAt })).toBe("kill");
  expect(verdict({ termedAt, ...read({ writing: true }) })).toBe("nothing");
});

test("one that sleeps, watches files or follows a process is waiting to act", () => {
  expect(waits("sleep\n", "sleep\0" + "30\0")).toBe(true);
  expect(waits("inotifywait\n", "inotifywait\0-m\0.\0")).toBe(true);
  expect(waits("tail\n", "tail\0--pid=7\0-f\0/dev/null\0")).toBe(true);
  expect(waits("tail\n", "tail\0-f\0server.log\0")).toBe(false);
  expect(waits("bun\n", "bun\0sleep.ts\0")).toBe(false);
});

test("a group with no known owner has none", () => {
  const unit = "agent-command-7-1798835000000000000.scope";
  const plain = "OpenCode agent command";

  const command = {
    directory: "/",
    shell: "sh_1",
    session: "ses_a",
    pid: 7,
    started: 1798835000015,
  };

  expect(ownerOf({ unit, description: plain }, [command])?.session).toBe(
    "ses_a",
  );

  // The same process number, used again an hour on
  expect(
    ownerOf({ unit, description: plain }, [
      { ...command, started: command.started + 60 * minute },
    ]),
  ).toBeUndefined();
  expect(
    ownerOf({ unit, description: `${plain} ses_a ses_b` }, [command]),
  ).toBeUndefined();
  expect(
    ownerOf(
      { unit: "x.scope", description: "Code Mode job mise.run ses_b" },
      [],
    )?.session,
  ).toBe("ses_b");
});

test("a server's own processes aren't someone connected to it, and another's are", () => {
  const server = {
    udp: false,
    local: "0100007F:1F90",
    remote: "00000000:0000",
    state: "0A",
    inode: "1",
  };

  const accepted = {
    udp: false,
    local: "0100007F:1F90",
    remote: "0100007F:C000",
    state: "01",
    inode: "2",
  };

  const client = {
    udp: false,
    local: "0100007F:C000",
    remote: "0100007F:1F90",
    state: "01",
    inode: "3",
  };

  expect(
    connections([server, accepted, client], new Set(["1", "2", "3"])),
  ).toEqual({ connected: false, away: false });
  expect(connections([server, accepted, client], new Set(["1", "2"]))).toEqual({
    connected: true,
    away: false,
  });
  expect(
    connections([{ ...client, remote: "08080808:01BB" }], new Set(["3"])).away,
  ).toBe(true);
});

test("a browser is its agent's only through a living parent in one of its groups", async () => {
  const browser = {
    unit: `app-org.chromium.Chromium-${process.pid}.scope`,
    directory: "",
    description: "",
    since: 0,
    pids: [process.pid],
    memory: 0,
    browser: true,
  };

  const owner = (sessionOf: ReadonlyMap<number, string>) =>
    Effect.runPromise(
      parentOwner(browser, sessionOf).pipe(Effect.provide(BunServices.layer)),
    );

  expect(await owner(new Map([[process.ppid, "ses_a"]]))).toBe("ses_a");
  expect(await owner(new Map())).toBeUndefined();
});
