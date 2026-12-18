/**
 * Herdr Core's `hc`, which keeps the terminals agents run in alive on this
 * machine and reaches those on the machines it has added (`machine/t7`), and
 * the Herdr window, `herdr-app`, which shows them. The server and the worker
 * both list, read and type into this machine's terminals through here, and
 * the worker's pane connector drives them; each call runs the CLI and reads
 * its JSON, so nothing here holds a connection open.
 */
import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PaneAgent, PaneAgentKind, type PaneRead } from "./Channel";

/**
 * Why `hc` or `herdr-app` couldn't do something: `kind` is the CLI's own
 * word for it, such as `not_found`, `finished` or `blocked`, or
 * `unavailable` when it couldn't be run at all.
 */
export class HcFailed extends Schema.TaggedError<HcFailed>()("HcFailed", {
  kind: Schema.String,
  message: Schema.String,
}) {}

/** An agent's own word for what it's doing, from its OSC 7501 reports. */
const Status = Schema.Struct({
  app: Schema.optionalKey(Schema.String),
  state: Schema.String,
  title: Schema.optionalKey(Schema.String),
});

/** A terminal as `hc ls` lists it, here (`t7`) or on a connected machine (`machine/t7`). */
const Listed = Schema.Struct({
  address: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The agent or program it runs, as hc names it. */
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cwd: Schema.String,
  state: Schema.String,
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** What `hc ls` answers. */
const Listing = Schema.Struct({ terminals: Schema.Array(Listed) });

/** One terminal as `hc get` gives it. */
export const Terminal = Schema.Struct({
  address: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  argv: Schema.Array(Schema.String),
  /** Where it was started. */
  cwd: Schema.String,
  state: Schema.String,
  title: Schema.optionalKey(Schema.String),
  /** What runs in it now and where, null once it has finished. */
  foreground: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        argv: Schema.Array(Schema.String),
        cwd: Schema.String,
        name: Schema.String,
      }),
    ),
  ),
  status: Schema.optionalKey(Schema.NullOr(Status)),
  /** Every record its program reports, by id: an OpenCode session's is its session id. */
  records: Schema.optionalKey(Schema.Record(Schema.String, Status)),
});

export type Terminal = typeof Terminal.Type;

/** One machine hc has added, as `hc machine ls` gives it. */
export const Machine = Schema.Struct({
  name: Schema.String,
  /** An SSH target, or a command that reaches it. */
  target: Schema.String,
  /** What that machine calls itself. */
  host: Schema.String,
  /** connecting, connected, needs_login or unreachable. */
  state: Schema.String,
  why: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type Machine = typeof Machine.Type;

const ReadResult = Schema.Struct({ text: Schema.String });

/** How `hc` reports a failure on stderr: `{error: {kind, message}}`. */
const HcPrinted = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({ kind: Schema.String, message: Schema.String }),
  }),
);

/** How `herdr-app` reports a failure: `{error: "..."}`. */
const AppPrinted = Schema.fromJsonString(
  Schema.Struct({ error: Schema.String }),
);

/** The failure a CLI printed on stderr, or failing that on stdout. */
const printedError = (stderr: string, stdout: string) =>
  [stderr, stdout]
    .map((text) => text.trim())
    .flatMap((text) => [
      ...Option.toArray(Schema.decodeUnknownOption(HcPrinted)(text)).map(
        ({ error }) => error,
      ),
      ...Option.toArray(Schema.decodeUnknownOption(AppPrinted)(text)).map(
        ({ error }) => ({ kind: "failed", message: error }),
      ),
    ])
    .at(0);

/** How long a call may take unless it says otherwise. */
const defaultSeconds = 15;

/** Run one of the CLIs to its end, with what it printed and how it ended. */
const exec = (command: string, args: ReadonlyArray<string>, seconds: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const ran = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            stdin: "ignore",
            extendEnv: true,
          }),
        );

        const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
          stream.pipe(Stream.decodeText(), Stream.mkString);

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [text(handle.stdout), text(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );

        return { stdout, stderr, exitCode: Number(exitCode) };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new HcFailed({
            kind: "unavailable",
            message: `${command} can't be run here: is it on the PATH? (${cause.message})`,
          }),
      ),
      Effect.timeoutOrElse({
        duration: `${seconds} seconds`,
        orElse: () =>
          Effect.fail(
            new HcFailed({
              kind: "timeout",
              message: `${command} ${args[0] ?? ""} didn't answer within ${seconds} seconds`,
            }),
          ),
      }),
    );

    if (ran.exitCode === 0) return ran.stdout;

    const printed = printedError(ran.stderr, ran.stdout);

    return yield* new HcFailed(
      printed ?? {
        kind: "failed",
        message: `${command} ${args[0] ?? ""} exited with ${ran.exitCode}: ${ran.stderr.trim() || ran.stdout.trim()}`,
      },
    );
  });

/** Run `hc` with `args`, returning what it printed. */
export const hc = (args: ReadonlyArray<string>, seconds = defaultSeconds) =>
  exec("hc", args, seconds);

/** Run `herdr-app` with `args`, which acts on the open Herdr window. */
export const app = (args: ReadonlyArray<string>, seconds = defaultSeconds) =>
  exec("herdr-app", args, seconds);

/** Decode what a CLI printed as JSON. */
export const decode =
  <S extends Schema.Constraint>(schema: S) =>
  (text: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(
        (error) =>
          new HcFailed({
            kind: "unreadable",
            message: `hc answered in a way Upkeep can't read: ${error.message}`,
          }),
      ),
    );

/** Every live terminal here and on the machines hc reaches. */
export const list = hc(["ls", "--json"]).pipe(
  Effect.flatMap(decode(Listing)),
  Effect.map(({ terminals }) => terminals),
);

/** The machines hc has added. */
export const machines = hc(["machine", "ls", "--json"]).pipe(
  Effect.flatMap(decode(Schema.Struct({ machines: Schema.Array(Machine) }))),
  Effect.map(({ machines }) => machines),
);

/** One terminal by its address or name, or none when hc has no such terminal. */
export const get = (address: string) =>
  hc(["get", address, "--json"]).pipe(
    Effect.flatMap(decode(Terminal)),
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.kind === "not_found",
      () => Effect.succeed(Option.none<Terminal>()),
    ),
  );

/**
 * A terminal's last `lines` lines. A full-screen agent pads its screen with
 * blank lines, so more history is read and runs of blank lines squeezed
 * before taking the last ones.
 */
export const read = (address: string, lines: number) =>
  hc([
    "read",
    "--lines",
    `${Math.min(lines * 4, 1000)}`,
    "--json",
    address,
  ]).pipe(
    Effect.flatMap(decode(ReadResult)),
    Effect.map(({ text }) => squeeze(text, lines)),
  );

/** The last `lines` lines of `text`, with runs of blank lines squeezed to one. */
const squeeze = (text: string, lines: number) =>
  text
    .split("\n")
    .filter(
      (line, index, all) => line.trim() !== "" || all[index - 1]?.trim() !== "",
    )
    .slice(-lines)
    .join("\n")
    .trim();

/**
 * Paste `text` into a terminal and press Enter. hc holds it while a person
 * is part way through typing there, for up to a minute.
 */
export const send = (address: string, text: string) =>
  hc(["send", address, text], 90).pipe(Effect.asVoid);

/** The agent a terminal runs: its own word for itself, or else its program's name. */
export const appOf = (terminal: Terminal) => {
  const program =
    terminal.foreground?.argv[0] ??
    terminal.foreground?.name ??
    terminal.argv[0] ??
    "";

  return (
    terminal.status?.app ??
    program
      .split("/")
      .at(-1)
      ?.replace(/\.exe$/, "") ??
    ""
  );
};

/** Where a terminal's agent is, in the words a pane agent's state uses. */
export const stateOf = (terminal: Terminal): PaneAgent["state"] => {
  switch (terminal.status?.state) {
    case "working":
      return "working";
    // An error stops the agent until someone reads why, as a question does
    case "blocked":
    case "error":
      return "blocked";
    case "idle":
      return "idle";
    case "done":
      return "done";
    default:
      return "unknown";
  }
};

/** Where a terminal's agent works now, or where it started. */
export const directoryOf = (terminal: Terminal) =>
  terminal.foreground?.cwd ?? terminal.cwd;

/** What a terminal's agent calls its work, or the terminal's own title. */
export const titleOf = (terminal: Terminal) => {
  const title = terminal.status?.title ?? terminal.title ?? "";

  return title.trim() === "" ? null : title;
};

const isPaneKind = Schema.is(PaneAgentKind);

/** A terminal as a Claude Code, Pi or Codex pane agent, or null when it runs something else. */
export const paneAgentOf = (terminal: Terminal): PaneAgent | null => {
  const kind = appOf(terminal);

  if (!isPaneKind(kind)) return null;

  return {
    pane: terminal.address,
    name: terminal.name ?? null,
    kind,
    directory: directoryOf(terminal),
    title: titleOf(terminal),
    state: stateOf(terminal),
  };
};

/**
 * The Claude Code, Pi and Codex agents in this machine's own terminals, not
 * those on the machines it reaches. Empty when hc isn't there or isn't
 * answering, so a machine's OpenCode sessions still show.
 */
export const paneAgents = list.pipe(
  Effect.map((terminals) =>
    terminals.filter(
      (each) =>
        !each.address.includes("/") &&
        each.state === "live" &&
        isPaneKind(each.agent),
    ),
  ),
  Effect.flatMap((terminals) =>
    Effect.forEach(
      terminals,
      (each) =>
        get(each.address).pipe(
          Effect.map((found) =>
            Option.isSome(found) ? paneAgentOf(found.value) : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      { concurrency: 4 },
    ),
  ),
  Effect.map((agents) => agents.filter((each) => each !== null)),
  Effect.orElseSucceed((): ReadonlyArray<PaneAgent> => []),
);

/** A pane agent here and its last `lines` lines. */
export const readPane = (pane: string, lines: number) =>
  Effect.all(
    [
      get(pane).pipe(
        Effect.map((found) =>
          Option.isSome(found) ? paneAgentOf(found.value) : null,
        ),
        Effect.orElseSucceed(() => null),
      ),
      read(pane, lines),
    ],
    { concurrency: 2 },
  ).pipe(Effect.map(([agent, text]): PaneRead => ({ agent, text })));
