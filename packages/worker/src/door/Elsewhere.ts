/**
 * Which of some sessions a process here other than Upkeep's own OpenCode
 * service also runs: one `opencode` program (matched by its own name, never
 * by an argument that contains it) naming the session in its arguments (such
 * as `opencode run --session <id>` in a terminal), or one Plannotator's
 * "Resume OpenCode" started for it, alone (`PLANNOTATOR_INBOX_LAUNCHED_SESSION`)
 * or on its shared server (`PLANNOTATOR_INBOX_LAUNCHED_WATCH`, naming a file
 * that lists its sessions). A second copy of a session reads its own replies
 * through Plannotator's wake, so the door leaves it to that wake first. Ported
 * from the replaced watcher's `runningHere`. Without a /proc to read, it can't
 * tell, and says none.
 */
import { Effect, FileSystem, Schema } from "effect";

const resumed = "PLANNOTATOR_INBOX_LAUNCHED_SESSION";
const watchList = "PLANNOTATOR_INBOX_LAUNCHED_WATCH";

/** That file: `{ "sessions": [...] }`, rewritten as sessions join and leave, and the Plannotator launch (`lch_...`) each of them was started by. */
const WatchList = Schema.fromJsonString(
  Schema.Struct({
    sessions: Schema.Array(Schema.String),
    launches: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ launch: Schema.String })),
    ),
  }),
);

const runtimes = new Set(["node", "bun", "deno"]);

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether a process is the `opencode` program, by its own name (argv[0], or the script a runtime runs) and never by an argument that happens to contain it. */
const isOpencode = (args: ReadonlyArray<string>, exe: string | undefined) => {
  const named = (path: string | undefined) =>
    path !== undefined && /^opencode(\.exe)?$/.test(basename(path));

  const first = args[0];

  return (
    named(first) ||
    named(exe) ||
    (first !== undefined && runtimes.has(basename(first)) && named(args[1]))
  );
};

/** `launched` are the ids (`lch_...`) of the agents Plannotator itself runs now: a session its watch list says one of them started counts, as the list's own `sessions` can lag. */
export const runningElsewhere = (
  sessions: ReadonlySet<string>,
  launched: ReadonlySet<string> = new Set(),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const lists = new Map<string, ReadonlyArray<string>>();

    const listed = Effect.fnUntraced(function* (path: string) {
      const known = lists.get(path);

      if (known !== undefined) return known;

      // A list gone or unreadable lists nothing: its server has ended
      const read = yield* fs.readFileString(path).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WatchList)),
        Effect.map(({ sessions: names, launches }) => [
          ...names,
          ...Object.entries(launches ?? {}).flatMap(([session, { launch }]) =>
            launched.has(launch) ? [session] : [],
          ),
        ]),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );

      lists.set(path, read);

      return read;
    });

    const naming = Effect.fnUntraced(function* (pid: string) {
      const found = new Set<string>();

      const args = (yield* fs.readFileString(`/proc/${pid}/cmdline`)).split(
        "\0",
      );

      const exe = yield* fs
        .readLink(`/proc/${pid}/exe`)
        .pipe(Effect.orElseSucceed(() => undefined));

      if (isOpencode(args, exe))
        for (const session of sessions)
          if (args.includes(session) || args.includes(`--session=${session}`))
            found.add(session);

      // Another user's environment can't be read, and isn't Plannotator's
      const vars = (yield* fs
        .readFileString(`/proc/${pid}/environ`)
        .pipe(Effect.orElseSucceed(() => ""))).split("\0");

      for (const session of sessions)
        if (vars.includes(`${resumed}=${session}`)) found.add(session);

      const list = vars
        .find((line) => line.startsWith(`${watchList}=`))
        ?.slice(watchList.length + 1);

      if (list !== undefined && list !== "")
        for (const session of yield* listed(list))
          if (sessions.has(session)) found.add(session);

      return found;
    });

    const pids = (yield* fs.readDirectory("/proc")).filter((name) =>
      /^\d+$/.test(name),
    );

    const each = yield* Effect.forEach(
      pids,
      // A process that ended while it was read runs nothing
      (pid) => naming(pid).pipe(Effect.orElseSucceed(() => new Set<string>())),
      { concurrency: 16 },
    );

    return new Set(each.flatMap((found) => [...found]));
  }).pipe(Effect.orElseSucceed(() => new Set<string>()));
