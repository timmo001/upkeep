/**
 * What's done with a command an ended agent left, over its readings: the cases
 * where work could be lost. Nothing is stopped unless it's known to do nothing
 * by itself.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test reads a real process of its own */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { defaultLeftLimits as limits } from "@upkeep/api/infra/Schema";
import { Effect } from "effect";
import {
  connections,
  drivenOf,
  endedOf,
  factsOf,
  judge,
  kindOf,
  socketsOf,
  unixConnected,
  unixIn,
  type Facts,
  type Process,
  type Sample,
  type Seen,
} from "./judge.ts";
import { ownerOf, parentOwner } from "./leftRunning.ts";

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
  kind: "browser",
  writing: false,
  connected: false,
  driven: false,
  supervises: false,
};

const idle: Seen = {
  now,
  endedAt: now - 90 * minute,
  persistent: false,
  facts,
  samples: used(0),
  heldAt: undefined,
  termedAt: undefined,
};

const verdict = (over: Partial<Seen>) =>
  judge(Object.assign({}, idle, over), limits).do;

const read = (over: Partial<Facts>) => ({
  facts: Object.assign({}, facts, over),
});

test("only an idle headless browser, long after its agents ended, is stopped", () => {
  expect(verdict({})).toBe("stop");
  expect(verdict({ endedAt: now - 30 * minute })).toBe("nothing");
  expect(verdict({ samples: used(0, 20) })).toBe("nothing");
  // A new unit under an old name starts with nothing known of it
  expect(verdict({ samples: used(0, 0) })).toBe("nothing");
  // Written to some minutes ago
  expect(verdict({ heldAt: now - 5 * minute })).toBe("nothing");
});

test("with anything to lose, or a fact that couldn't be read, a browser is only listed", () => {
  for (const over of [
    read({ kind: "other" }),
    read({ kind: undefined }),
    read({ writing: true }),
    read({ writing: undefined }),
    read({ connected: true }),
    read({ connected: undefined }),
    read({ driven: true }),
    read({ driven: undefined }),
    { persistent: true },
    { persistent: undefined },
  ])
    expect(verdict(over)).toBe("leave");

  expect(verdict(read({ frozen: undefined }))).toBe("nothing");
  expect(verdict(read({ supervises: undefined }))).toBe("nothing");
  expect(verdict(read({ supervises: true }))).toBe("leave");
});

test("an idle server is asked about, never stopped", () => {
  const server = read({ kind: "server" });

  expect(verdict(server)).toBe("ask");
  expect(verdict({ ...server, endedAt: now - 30 * minute })).toBe("nothing");
  expect(verdict({ ...server, samples: used(0, 20) })).toBe("nothing");
  expect(verdict({ ...server, persistent: undefined })).toBe("ask");
  expect(verdict({ ...server, persistent: true })).toBe("leave");
  expect(verdict({ ...server, termedAt: now - 2 * minute })).toBe("ask");
});

test("one working for ten minutes is asked about, and never touched", () => {
  const busy = { samples: used(50, 10), endedAt: now - 10 * minute };

  expect(verdict(busy)).toBe("ask");
  expect(verdict({ ...busy, samples: used(50, 9) })).toBe("nothing");
  expect(verdict({ ...busy, persistent: true })).toBe("nothing");
  expect(verdict({ samples: used(50), termedAt: now - 2 * minute })).toBe(
    "ask",
  );
});

test("an agent that's at work, replaced, moved or carried on keeps its commands", () => {
  expect(verdict({ endedAt: undefined })).toBe("nothing");

  const ended = now - 90 * minute;
  const done = { endedAt: ended, changedAt: ended };

  expect(endedOf([done, done, done])).toBe(ended);
  expect(endedOf([])).toBeUndefined();

  for (const other of [
    // A chat carried on after it was archived, and one in a turn
    { endedAt: ended, changedAt: now },
    { endedAt: ended, changedAt: Number.POSITIVE_INFINITY },
    // OpenCode can't say
    { endedAt: ended, changedAt: undefined },
    // A subagent's parent still at work
    { endedAt: undefined, changedAt: undefined },
  ]) {
    // Its own session, the one at the top, and one in the middle
    expect(endedOf([other, done, done])).toBeUndefined();
    expect(endedOf([done, done, other])).toBeUndefined();
    expect(endedOf([done, other, done])).toBeUndefined();
  }
});

test("asked to stop, a browser is only killed while all of it still holds", () => {
  const termedAt = now - 2 * minute;

  expect(verdict({ termedAt })).toBe("kill");
  expect(verdict({ termedAt: now - 30_000 })).toBe("nothing");

  for (const over of [
    read({ writing: true }),
    read({ writing: undefined }),
    read({ connected: true }),
    read({ driven: true }),
    read({ frozen: true }),
    { persistent: true },
    { endedAt: undefined },
    { heldAt: now - minute },
  ])
    expect(verdict({ termedAt, ...over })).not.toBe("kill");
});

test("limits set out of reach switch everything off", () => {
  const off = {
    idlePercent: 1_000_000_000,
    idleMinutes: 30,
    endedMinutes: 1_000_000_000,
    busyMinutes: 10,
    killSeconds: 1_000_000_000,
    tellSeconds: 1_000_000_000_000,
  };

  for (const over of [
    {},
    { samples: used(100) },
    { termedAt: now - 2 * minute },
    read({ kind: "server" }),
    read({ kind: "other" }),
  ])
    expect(judge(Object.assign({}, idle, over), off).do).toBe("nothing");
});

const chain = (
  ...processes: ReadonlyArray<
    [name: string, args: string, state?: string, parent?: number]
  >
): ReadonlyArray<Process> =>
  processes.map(([name, args, state = "S", parent], at) => ({
    pid: at + 1,
    parent: parent ?? at,
    name,
    args: args.replaceAll(" ", "\0"),
    state,
  }));

test.each([
  ["a bun timer", chain(["bun", "bun -e setTimeout(deploy,3.6e6)"]), []],
  ["a python sleep", chain(["python3", "python3 -c time.sleep(3600)"]), []],
  ["a bash read", chain(["bash", "bash -c read -t 3600; make"]), []],
  ["a REPL", chain(["python3", "python3"]), []],
  ["a flock wait", chain(["flock", "flock /tmp/x.lock make"]), []],
  ["gdb", chain(["gdb", "gdb ./app"], ["app", "./app", "t"]), []],
  ["gdbserver", chain(["gdbserver", "gdbserver :2345 ./app"]), [1]],
  // Its only port is the debugger's, which `connections` leaves out
  ["node --inspect", chain(["node", "node --inspect script.js"]), []],
  ["node --inspect=0", chain(["node", "node --inspect-brk=0 script.js"]), [1]],
  ["a stopped download", chain(["curl", "curl -O https://x.test", "T"]), []],
  ["a database on a Unix socket", chain(["postgres", "postgres -k /tmp"]), []],
  [
    "a script that waits beside a server",
    chain(
      ["bash", "bash -c serve & sleep 3600; deploy"],
      ["bun", "bun server.ts"],
      ["sleep", "sleep 3600", "S", 1],
    ),
    [2],
  ],
  [
    "a browser driven by a script in its group",
    chain(["node", "node test.js"], ["chromium", "chromium --headless"]),
    [],
  ],
  ["a browser with a window", chain(["chromium", "chromium"]), []],
  [
    "a headless browser beside one with a window",
    chain(
      ["chromium", "chromium --headless"],
      ["chromium", "chromium", "S", 0],
    ),
    [],
  ],
] as const)("%s is never stopped", (_, processes, listeners) => {
  const kind = kindOf(processes, new Set(listeners));

  expect(kind).toBe("other");
  expect(verdict(read({ kind }))).toBe("leave");
});

test.each([
  ["--remote-debugging-port=9222", "server"],
  ["--remote-debugging-port=41234", "server"],
  ["--remote-debugging-port=0", "browser"],
  ["--remote-debugging-pipe", "browser"],
])("a headless browser with %s is a %s", (port, kind) => {
  expect(
    kindOf(
      chain(
        ["chromium", `chromium --headless ${port}`],
        ["chromium", "chromium --type=renderer", "S", 1],
      ),
      new Set(),
    ),
  ).toBe(kind === "server" ? "server" : "browser");
});

test("a headless browser, and a server with its shells and helpers, are told apart", () => {
  expect(
    kindOf(
      chain(
        ["chromium", "/usr/lib/chromium/chromium --headless=new"],
        ["chrome_crashpad", "chrome_crashpad_handler"],
      ),
      new Set(),
    ),
  ).toBe("browser");
  expect(
    kindOf(
      chain(
        ["bash", "bash -c bun run dev"],
        ["node", "node vite"],
        ["esbuild", "esbuild --service"],
      ),
      new Set([2]),
    ),
  ).toBe("server");
});

const socket = (
  local: string,
  remote: string,
  state: string,
  inode: string,
) => ({
  udp: false,
  local,
  remote,
  state,
  inode,
});

test("a browser's connections to elsewhere aren't someone connected to it", () => {
  // On the DevTools port, and one it opened to a page
  const devtools = socket("0100007F:2406", "00000000:0000", "0A", "1");
  const page = socket("1701A8C0:C36A", "54DFB2C0:01BB", "01", "2");
  const client = socket("0100007F:2406", "0100007F:C000", "01", "3");
  const other = socket("0100007F:C000", "0100007F:2406", "01", "4");
  const mine = new Set(["1", "2"]);

  expect(connections([devtools, page], mine)).toMatchObject({
    incoming: false,
    connected: true,
  });
  // Its own processes talking to each other
  expect(
    connections([devtools, page, client, other], new Set(["1", "2", "3", "4"]))
      .incoming,
  ).toBe(false);
  expect(
    connections([devtools, page, client, other], new Set(["1", "2", "3"]))
      .incoming,
  ).toBe(true);
});

test("a browser is driven while its starter lives, or something holds its pipe", async () => {
  // A stand-in: a process that reads a real pipe on descriptor 3, as another writes it
  const shell = Bun.spawn(
    [
      "bash",
      "-c",
      "exec 3< <(echo $BASHPID; exec sleep 60); read -ru3 p; echo $p; exec sleep 61",
    ],
    { stdout: "pipe" },
  );

  const reader = shell.stdout.getReader();
  const writer = Number(new TextDecoder().decode((await reader.read()).value));

  const browser = (parent: number): Process => ({
    pid: shell.pid,
    parent,
    name: "chromium",
    args: "chromium\0--headless\0",
    state: "S",
  });

  const driven = (parent: number) =>
    Effect.runPromise(
      drivenOf([browser(parent)]).pipe(Effect.provide(BunServices.layer)),
    );

  try {
    // Started by this test, which is still running
    expect(await driven(process.pid)).toBe(true);
    // Adopted by init, its pipe still written
    expect(await driven(1)).toBe(true);
    // A parent that's gone, so what adopted it can't be told
    expect(await driven(2 ** 22 + 1).catch(() => undefined)).toBeUndefined();

    process.kill(writer);
    await Bun.sleep(200);

    // Left behind: adopted, with nothing at the other end of its pipe
    expect(await driven(1)).toBe(false);
  } finally {
    shell.kill();
    await shell.exited;
  }
}, 60_000);

test("sockets of a process that has ended are read from another, or not at all", async () => {
  const gone = 2 ** 22 + 1;

  const sockets = (pids: ReadonlyArray<number>) =>
    Effect.runPromise(socketsOf(pids).pipe(Effect.provide(BunServices.layer)));

  expect(await sockets([gone])).toBeUndefined();
  expect(await sockets([gone, process.pid])).toEqual(expect.any(Array));
});

test("a server's own processes aren't someone connected to it, and anything else is", () => {
  const server = socket("0100007F:1F90", "00000000:0000", "0A", "1");
  const accepted = socket("0100007F:1F90", "0100007F:C000", "01", "2");
  const client = socket("0100007F:C000", "0100007F:1F90", "01", "3");
  const all = [server, accepted, client];

  expect(connections(all, new Set(["1", "2", "3"])).connected).toBe(false);
  expect(connections(all, new Set(["1", "2"])).connected).toBe(true);
  // A database on this machine that it's a client of
  expect(connections(all, new Set(["3"])).connected).toBe(true);
  expect(connections(all, new Set(["1"])).served).toEqual(new Set(["1"]));
  // 9229, the debugger's
  expect(
    connections(
      [socket("0100007F:240D", "00000000:0000", "0A", "4")],
      new Set(["4"]),
    ).served,
  ).toEqual(new Set());
});

test("a Unix socket with something outside the group at the other end is a connection", () => {
  const sockets = unixIn(
    [
      'u_str ESTAB 0 0 /tmp/db.sock 10 * 11 users:(("postgres",pid=1,fd=3))',
      'u_str ESTAB 0 0 * 11 * 10 users:(("psql",pid=2,fd=3))',
      'u_str ESTAB 0 0 * 20 * 21 users:(("node",pid=3,fd=1))',
      'u_str ESTAB 0 0 /run/systemd/journal/stdout 21 * 20 users:(("systemd-journal",pid=4,fd=9))',
    ].join("\n"),
  );

  expect(unixConnected(sockets, new Set(["10"]))).toBe(true);
  expect(unixConnected(sockets, new Set(["11"]))).toBe(true);
  expect(unixConnected(sockets, new Set(["10", "11"]))).toBe(false);
  expect(unixConnected(sockets, new Set(["20"]))).toBe(false);
});

test("a server's own facts are read, with a file it writes under the temp folder as work", async () => {
  const file = `/tmp/upkeep-left-${process.pid}`;

  const serve = (more: string) =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `${more}; Bun.serve({ port: 0, fetch: () => new Response() }); console.log("up")`,
      ],
      // Not inherited: the tests' own may be a log file, which is one it writes
      { stdout: "pipe", stderr: "ignore" },
    );

  const factsFor = async (more: string) => {
    const child = serve(more);

    try {
      await child.stdout.getReader().read();

      return await Effect.runPromise(
        factsOf(
          { directory: "/nowhere", pids: [child.pid], memory: 0 },
          undefined,
        ).pipe(Effect.provide(BunServices.layer)),
      );
    } finally {
      child.kill();
      await child.exited;
    }
  };

  expect(await factsFor("")).toMatchObject({
    kind: "server",
    writing: false,
  });
  expect(
    await factsFor(`require("node:fs").openSync("${file}", "w")`),
  ).toMatchObject({ writing: true });

  await Bun.file(file).delete();
}, 60_000);

test("a group's owner is OpenCode's command's, or else the one its description names", () => {
  const unit = "agent-command-7-1798835000000000000.scope";
  const plain = "OpenCode agent command";

  const command = {
    directory: "/",
    shell: "sh_1",
    session: "ses_a",
    pid: 7,
    started: 1798835000015,
  };

  const named = (description: string, commands = [command]) =>
    ownerOf({ unit, description }, commands)?.session;

  expect(named(plain)).toBe("ses_a");
  expect(ownerOf({ unit, description: plain }, [command])?.persistent).toBe(
    false,
  );
  expect(named(`${plain} ses_a`)).toBe("ses_a");
  // The two disagree
  expect(named(`${plain} ses_b`)).toBeUndefined();
  // A command line that mentions a session says nothing
  expect(named("/bin/sh -c grep ses_b log", [])).toBeUndefined();
  expect(named(`${plain} ses_b and more`, [])).toBeUndefined();
  // The same process number, used again an hour on
  expect(
    named(plain, [{ ...command, started: command.started + 60 * minute }]),
  ).toBeUndefined();
  // Off OpenCode's list, so whether it was to go on can't be told
  expect(ownerOf({ unit, description: `${plain} ses_b` }, [])).toMatchObject({
    session: "ses_b",
    persistent: undefined,
  });
  expect(
    ownerOf(
      { unit: "x.service", description: "Code Mode job mise.run ses_b" },
      [],
    ),
  ).toMatchObject({ session: "ses_b", persistent: false });
});

test("a browser is its agent's only through a living parent in one of its groups", async () => {
  const browser = {
    unit: `app-org.chromium.Chromium-${process.pid}.scope`,
    invocation: "a",
    directory: "",
    description: "",
    since: 0,
    pids: [process.pid],
    memory: 0,
    browser: true,
  };

  const owner = (owners: ReadonlyMap<number, string>) =>
    Effect.runPromise(
      parentOwner(browser, owners).pipe(Effect.provide(BunServices.layer)),
    );

  expect(await owner(new Map([[process.ppid, "ses_a"]]))).toBe("ses_a");
  expect(await owner(new Map())).toBeUndefined();
});
