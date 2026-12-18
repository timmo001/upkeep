/**
 * Workers in hc terminals: the `Panes` connector built on Herdr Core. `hc`
 * runs each worker's agent in a terminal that stays alive, on this machine
 * or on one hc has added, where its address is `<machine>/t7`, and
 * `herdr-app` brings one to the front in the Herdr window wherever it runs.
 * Upkeep's machine names aren't hc's, so each is looked up in
 * `hc machine ls` first. This is the only module that knows them, so
 * another connector can take its place.
 *
 * Each worker runs in a terminal named `upkeep-<id>`, started on a new
 * worktree or in a directory, which is how they're listed and the only ones
 * it stops.
 */
import { Hc } from "@upkeep/api";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { run } from "../Command";
import { RunLog } from "../RunLog";
import * as Worktrees from "../Worktrees";
import {
  type PaneStart,
  type PaneTarget,
  type PaneWorker,
  Panes,
  WorkerFailed,
  WorkerKind,
} from "./Panes";

/** Every terminal a worker runs in is named with this. */
const prefix = "upkeep-";

/** How long, in seconds, a new agent has to be ready for its prompt. */
const readySeconds = 60;

const isKind = Schema.is(WorkerKind);

const hcFailed = (machine: string | null) => (error: Hc.HcFailed) =>
  new WorkerFailed({
    message:
      machine === null
        ? `hc: ${error.message}`
        : `hc on ${machine}: ${error.message}`,
  });

/** The host an SSH target names, without its user, port or domain: `me@box.lan:22` is `box`. */
const hostOf = (target: string) =>
  (
    target
      .replace(/^ssh:\/\//, "")
      .replace(/^[^@]*@/, "")
      .replace(/:\d+$/, "")
      .split(".")[0] ?? ""
  ).toLowerCase();

/**
 * The machine hc has added for one of Upkeep's machines. hc's names are the
 * person's, so an Upkeep name like `box` finds the machine named `Box`
 * ignoring case, or failing that the one whose SSH host, or own hostname,
 * is `box`. The name comes first because it's what the person called it;
 * the host covers a name that says something else.
 */
export const hcMachineFor = (
  machine: string,
  added: ReadonlyArray<Hc.Machine>,
): Hc.Machine | WorkerFailed => {
  const wanted = machine.toLowerCase();
  const byName = added.filter((each) => each.name.toLowerCase() === wanted);

  const found =
    byName.length > 0
      ? byName
      : added.filter(
          (each) =>
            hostOf(each.target) === wanted || hostOf(each.host) === wanted,
        );

  const [one, ...others] = found;

  if (one === undefined)
    return new WorkerFailed({
      message: `hc on this machine has no machine for ${machine}. Add it with \`hc machine add <ssh target> --name ${machine}\`, then try again`,
    });

  if (others.length > 0)
    return new WorkerFailed({
      message: `hc on this machine has more than one machine for ${machine} (${found.map((each) => each.name).join(", ")}). Rename or remove all but one with \`hc machine rename\` or \`hc machine rm\``,
    });

  if (one.state === "needs_login")
    return new WorkerFailed({
      message: `hc can't log in to ${machine} (${one.name}). Run \`hc machine login ${one.name}\`, then try again`,
    });

  if (one.state !== "connected")
    return new WorkerFailed({
      message: `hc has ${machine} as ${one.name}, but it's ${one.state}${one.why == null ? "" : `: ${one.why}`}`,
    });

  return one;
};

/** The worktree a terminal was started in, when it's one in Herdr's worktree folder. */
const worktreeOf = (terminal: Hc.Terminal) =>
  /^(.*\/\.herdr\/worktrees\/[^/]+\/[^/]+)/.exec(terminal.cwd)?.[1] ?? null;

/**
 * The OpenCode session a terminal runs: the record its OpenCode reports by
 * session id, the one its status names when it reports more than one.
 */
const sessionOf = (terminal: Hc.Terminal) => {
  const sessions = Object.entries(terminal.records ?? {}).filter(
    ([, record]) => record.app === "opencode",
  );

  const current = sessions.find(
    ([, record]) =>
      record.title !== undefined && record.title === terminal.status?.title,
  );

  return (current ?? sessions[0])?.[0] ?? null;
};

/** A worker from hc's terminal, by its address on its own machine. */
const workerOf = (
  terminal: Hc.Terminal,
  machine: string | null,
  on: string,
): PaneWorker => {
  const kind = Hc.appOf(terminal);

  return {
    pane: terminal.address.startsWith(on)
      ? terminal.address.slice(on.length)
      : terminal.address,
    name: terminal.name ?? null,
    kind: isKind(kind) ? kind : null,
    machine,
    session: sessionOf(terminal),
    directory: Hc.directoryOf(terminal),
    title: Hc.titleOf(terminal),
    state: terminal.state === "live" ? Hc.stateOf(terminal) : "gone",
    worktree: worktreeOf(terminal),
  };
};

const goneWorker = (target: PaneTarget): PaneWorker => ({
  pane: target.pane,
  name: null,
  kind: null,
  machine: target.machine,
  session: null,
  directory: null,
  title: null,
  state: "gone",
  worktree: null,
});

/** What `hc run --bg` and `herdr-app do space.new` say they started. */
const Started = Schema.Struct({ address: Schema.String });
const Opened = Schema.Struct({ terminal: Schema.String });

/** The hc connector for workers in terminals. */
export const layer = Layer.effect(
  Panes,
  Effect.gen(function* () {
    const context = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | FileSystem.FileSystem
      | Path.Path
    >();

    const provided = Effect.provideContext(context);

    /**
     * Where hc reaches one of Upkeep's machines: its name and the start of
     * its terminals' addresses, `<name>/`, or none for this machine.
     */
    const reach = (
      machine: string | null,
    ): Effect.Effect<
      { readonly name: string | null; readonly on: string },
      WorkerFailed
    > =>
      machine === null
        ? Effect.succeed({ name: null, on: "" })
        : Hc.machines.pipe(
            Effect.mapError(
              (error) =>
                new WorkerFailed({
                  message: `Couldn't read hc's machines to find ${machine}: ${error.message}`,
                }),
            ),
            Effect.flatMap((added) => {
              const found = hcMachineFor(machine, added);

              return found instanceof WorkerFailed
                ? Effect.fail(found)
                : Effect.succeed({ name: found.name, on: `${found.name}/` });
            }),
            provided,
          );

    /** One terminal by its address or name on its machine, or none. */
    const find = (address: string, machine: string | null) =>
      Hc.get(address).pipe(Effect.mapError(hcFailed(machine)), provided);

    const get = Effect.fn("Hc.get")(function* (target: PaneTarget) {
      const { on } = yield* reach(target.machine);
      const found = yield* find(`${on}${target.pane}`, target.machine);

      return Option.isSome(found)
        ? workerOf(found.value, target.machine, on)
        : goneWorker(target);
    });

    /** Bring a terminal, here or on a machine hc reaches, to the front in the Herdr window. */
    const focus = (address: string) =>
      Hc.app(["do", "agent.focus", "--terminal", address]).pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new WorkerFailed({
              message: `Herdr couldn't bring ${address} to the front: ${error.message}`,
            }),
        ),
        provided,
      );

    /** The directory a worker starts in: a new worktree, made here, or the one it's given. */
    const open = Effect.fnUntraced(
      function* (input: PaneStart) {
        const { place } = input;

        if (place.kind === "directory") return place.directory;

        if (input.machine !== null)
          return yield* new WorkerFailed({
            message:
              "A worktree can only be made here; on another machine, give the directory to run in",
          });

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.makeDirectory(path.dirname(place.path), { recursive: true });
        yield* run(
          "git",
          [
            "worktree",
            "add",
            "--quiet",
            "-b",
            place.branch,
            place.path,
            place.base,
          ],
          { cwd: place.checkout, trusted: "" },
        );

        return place.path;
      },
      Effect.mapError((error) =>
        error instanceof WorkerFailed
          ? error
          : new WorkerFailed({
              message: `Couldn't make the worktree: ${error instanceof Error ? error.message : String(error)}`,
            }),
      ),
    );

    /** End a terminal and remove it, whether or not it had already finished. */
    const end = (address: string, machine: string | null) =>
      Hc.hc(["kill", address, "--json"]).pipe(
        Effect.catchIf(
          (error) => error.kind === "finished" || error.kind === "not_found",
          () => Effect.succeed(""),
        ),
        Effect.andThen(
          Hc.hc(["rm", address, "--json"]).pipe(
            Effect.catchIf(
              (error) => error.kind === "not_found",
              () => Effect.succeed(""),
            ),
          ),
        ),
        Effect.asVoid,
        Effect.mapError(hcFailed(machine)),
        provided,
      );

    return Panes.of({
      start: Effect.fn("Hc.start")(function* (input) {
        const { name, on } = yield* reach(input.machine);

        if (Option.isSome(yield* find(`${on}${input.name}`, input.machine)))
          return yield* new WorkerFailed({
            message: `There's already a terminal named ${input.name}; start it again for a new name`,
          });

        const directory = yield* open(input).pipe(provided);

        // Codex runs its commands outside hc unless it's told not to
        const args =
          input.kind === "codex" && !input.args.includes("--no-daemon")
            ? ["--no-daemon", ...input.args]
            : input.args;

        const started = yield* Hc.hc(
          [
            "run",
            "--bg",
            "--no-parent",
            "--no-notify",
            "--json",
            "--cwd",
            directory,
            "--name",
            input.name,
            ...(name === null ? [] : ["--on", name]),
            "--",
            input.kind,
            ...args,
          ],
          60,
        ).pipe(
          Effect.flatMap(Hc.decode(Started)),
          Effect.mapError(hcFailed(input.machine)),
          provided,
        );

        // A new agent takes a moment before it's ready for its prompt, and a
        // send to one still starting can be lost, so it's waited on first;
        // an agent that never got its prompt is no use, so it goes
        yield* Hc.hc(
          ["wait", started.address, "--timeout", `${readySeconds}`, "--json"],
          readySeconds + 15,
        ).pipe(
          Effect.ignore,
          Effect.andThen(Hc.send(started.address, input.prompt)),
          Effect.mapError(hcFailed(input.machine)),
          provided,
          Effect.tapError(() =>
            end(started.address, input.machine).pipe(Effect.ignore),
          ),
        );

        return yield* get({ pane: input.name, machine: input.machine });
      }),
      list: Effect.fn("Hc.list")(function* (machine) {
        const { on } = yield* reach(machine);

        const terminals = yield* Hc.list.pipe(
          Effect.mapError(hcFailed(machine)),
          provided,
        );

        const ours = terminals.filter(
          (each) =>
            (on === ""
              ? !each.address.includes("/")
              : each.address.startsWith(on)) &&
            (each.name ?? "").startsWith(prefix),
        );

        const found = yield* Effect.forEach(
          ours,
          (each) => find(each.address, machine),
          { concurrency: 4 },
        );

        return found.flatMap((each) =>
          Option.isSome(each) ? [workerOf(each.value, machine, on)] : [],
        );
      }),
      get,
      read: Effect.fn("Hc.read")(function* (target, lines) {
        const { on } = yield* reach(target.machine);

        return yield* Hc.read(`${on}${target.pane}`, lines).pipe(
          Effect.mapError(hcFailed(target.machine)),
          provided,
        );
      }),
      send: Effect.fn("Hc.send")(function* (target, text) {
        const { on } = yield* reach(target.machine);

        yield* Hc.send(`${on}${target.pane}`, text).pipe(
          Effect.mapError(hcFailed(target.machine)),
          provided,
        );
      }),
      focus: Effect.fn("Hc.focus")(function* (target) {
        const { on } = yield* reach(target.machine);
        const found = yield* find(`${on}${target.pane}`, target.machine);

        if (Option.isNone(found))
          return yield* new WorkerFailed({
            message: `${target.pane} isn't there any more`,
          });

        yield* focus(found.value.address);
      }),
      attach: Effect.fn("Hc.attach")(function* (input) {
        const { name, on } = yield* reach(input.machine);

        const terminals = yield* Hc.list.pipe(
          Effect.mapError(hcFailed(input.machine)),
          provided,
        );

        // Only OpenCode's own terminals can be running the session
        const candidates = terminals.filter(
          (each) =>
            (on === ""
              ? !each.address.includes("/")
              : each.address.startsWith(on)) && each.agent === "opencode",
        );

        const details = yield* Effect.forEach(
          candidates,
          (each) => find(each.address, input.machine),
          { concurrency: 4 },
        );

        const existing = details
          .flatMap((each) => Option.toArray(each))
          .find((terminal) =>
            Object.hasOwn(terminal.records ?? {}, input.session),
          );

        if (existing !== undefined) {
          yield* focus(existing.address);

          return workerOf(existing, input.machine, on);
        }

        const opened = yield* Hc.app([
          "do",
          "space.new",
          "--name",
          input.title,
          "--folder",
          input.directory,
          ...(name === null ? [] : ["--machine", name]),
          "--argv",
          JSON.stringify(["opencode", "--session", input.session]),
          "--focus",
          "true",
        ]).pipe(
          Effect.flatMap(Hc.decode(Opened)),
          Effect.mapError(
            (error) =>
              new WorkerFailed({
                message: `Herdr couldn't open session ${input.session}: ${error.message}`,
              }),
          ),
          provided,
        );

        return yield* get({
          pane: opened.terminal.startsWith(on)
            ? opened.terminal.slice(on.length)
            : opened.terminal,
          machine: input.machine,
        });
      }),
      stop: Effect.fn("Hc.stop")(function* (target, options) {
        const { on } = yield* reach(target.machine);
        const found = yield* find(`${on}${target.pane}`, target.machine);

        if (Option.isNone(found)) return;

        const terminal = found.value;

        if (!options.taken && !(terminal.name ?? "").startsWith(prefix))
          return yield* new WorkerFailed({
            message: `${target.pane} isn't a worker Upkeep started or took on, so it's left alone`,
          });

        if (options.removeWorktree && target.machine !== null)
          return yield* new WorkerFailed({
            message: "Worktrees on another machine aren't removed from here",
          });

        yield* end(terminal.address, target.machine);

        const worktree = worktreeOf(terminal);

        if (options.removeWorktree && worktree !== null)
          yield* Worktrees.remove(worktree).pipe(
            Effect.provide(RunLog.worker),
            provided,
          );
      }),
    });
  }),
);
