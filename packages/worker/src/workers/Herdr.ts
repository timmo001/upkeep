/**
 * Workers in Herdr panes: the `Panes` connector built on Herdr. On this
 * machine it talks to Herdr's socket through effect-herdr; on another it runs
 * the same commands through `herdr --machine <id>`, which reaches one of
 * Herdr's saved SSH machines and prints the socket's JSON. Upkeep's machine
 * names aren't Herdr's labels, so each is looked up in this machine's
 * `herdr machine list` first. This is the only module that knows Herdr, so
 * another connector can take its place.
 *
 * Each worker gets a workspace of its own, opened on a new worktree or in a
 * directory, and an agent named `upkeep-<id>`, which is how they're listed
 * and the only agents it stops.
 *
 * A session on another machine opens in a pane here, running that machine's
 * OpenCode over SSH, because Herdr can't bring another machine's pane to the
 * front of this machine's window.
 */
import { homedir } from "node:os";
import {
  Agent,
  AgentStartResult,
  type AgentTargetEncoded,
  HerdrSdk,
  herdrSdkLayerFromOptions,
  type IHerdrSdk,
  PaneReadResult,
  Workspace,
  WorkspaceCreateResult,
  type WorkspaceId,
} from "@timmo001/effect-herdr";
import { Duration, Effect, Layer, Option, Schedule, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CommandFailed, run } from "../Command";
import * as Worktrees from "../Worktrees";
import {
  type PaneAttach,
  type PaneStart,
  type PaneTarget,
  type PaneWorker,
  Panes,
  WorkerFailed,
  WorkerKind,
} from "./Panes";

/** Every agent a worker runs is named with this. */
const prefix = "upkeep-";

/** How long an agent has to start and be ready for its prompt. */
const startMillis = 60_000;

/** How many times, half a second apart, a request is tried while Herdr says the new pane or agent isn't ready. */
const notReadyTries = 40;

/** The most lines asked of Herdr for one read. */
const maxReadLines = 1000;

/** Try again while Herdr refuses with `code`, which a moment's wait clears. */
const retryWhile =
  (code: string) =>
  <A, R>(effect: Effect.Effect<A, WorkerFailed, R>) =>
    effect.pipe(
      Effect.retry({
        while: (error) => error.message.includes(code),
        schedule: Schedule.spaced("500 millis"),
        times: notReadyTries,
      }),
    );

const sdkLayer = herdrSdkLayerFromOptions({
  requestTimeout: Duration.seconds(10),
});

/** A request that waits on the server, given longer than the server's own wait. */
const waiting = { requestTimeout: Duration.millis(startMillis + 15_000) };

const isKind = Schema.is(WorkerKind);

/** What Herdr does for a worker, on this machine or another. */
interface Reach {
  readonly agents: Effect.Effect<ReadonlyArray<Agent>, WorkerFailed>;
  /** One agent by its pane id or name, or null when there's none. */
  readonly agent: (target: string) => Effect.Effect<Agent | null, WorkerFailed>;
  readonly workspaces: Effect.Effect<ReadonlyArray<Workspace>, WorkerFailed>;
  /** Open a workspace in a directory, returning it and its pane. */
  readonly open: (
    directory: string,
    label: string,
    focus?: boolean,
  ) => Effect.Effect<
    { readonly workspace: WorkspaceId; readonly pane: string },
    WorkerFailed
  >;
  readonly start: (input: {
    readonly name: string;
    readonly kind: string;
    readonly pane: string;
    readonly args: ReadonlyArray<string>;
  }) => Effect.Effect<void, WorkerFailed>;
  readonly focus: (target: string) => Effect.Effect<void, WorkerFailed>;
  readonly prompt: (
    target: string,
    text: string,
  ) => Effect.Effect<void, WorkerFailed>;
  readonly read: (
    target: string,
    lines: number,
  ) => Effect.Effect<string, WorkerFailed>;
  readonly close: (workspace: WorkspaceId) => Effect.Effect<void, WorkerFailed>;
}

/** A pane id has a colon in it, such as `w1:p2`; an agent's name never does. */
const targetOf = (target: string): AgentTargetEncoded =>
  target.includes(":") ? { paneId: target } : { name: target };

const herdrFailed = (error: { readonly message: string }) =>
  new WorkerFailed({ message: `Herdr: ${error.message}` });

/** Whether Herdr said there's no such agent or pane. */
const isMissing = (code: string) => code.endsWith("_not_found");

/** One request to this machine's Herdr, through its socket. */
const sdk = <A>(
  use: (
    herdr: IHerdrSdk,
  ) => Effect.Effect<A, { readonly _tag: string; readonly message: string }>,
) =>
  HerdrSdk.use(use).pipe(
    Effect.provide(sdkLayer),
    Effect.mapError(herdrFailed),
  );

/** This machine's Herdr, through its socket. */
const local: Reach = {
  agents: sdk((herdr) => herdr.agents.list()),
  agent: (target) =>
    HerdrSdk.use((herdr) => herdr.agents.get(targetOf(target))).pipe(
      Effect.provide(sdkLayer),
      Effect.map((agent): Agent | null => agent),
      Effect.catchTag("HerdrServerError", (error) =>
        isMissing(error.serverCode) ? Effect.succeed(null) : Effect.fail(error),
      ),
      Effect.mapError(herdrFailed),
    ),
  workspaces: sdk((herdr) => herdr.workspaces.list()),
  open: (directory, label, focus = false) =>
    sdk((herdr) =>
      herdr.workspaces.createInDirectory(directory, { label, focus }),
    ).pipe(
      Effect.map((created) => ({
        workspace: created.workspace.id,
        pane: created.rootPane.id,
      })),
    ),
  start: (input) =>
    sdk((herdr) =>
      herdr.agents.start(
        {
          name: input.name,
          kind: input.kind,
          paneId: input.pane,
          args: input.args,
          timeoutMs: startMillis,
        },
        waiting,
      ),
    ).pipe(Effect.asVoid),
  focus: (target) =>
    sdk((herdr) => herdr.agents.focus(targetOf(target))).pipe(Effect.asVoid),
  prompt: (target, text) =>
    sdk((herdr) => herdr.agents.prompt(targetOf(target), { text })).pipe(
      Effect.asVoid,
    ),
  read: (target, lines) =>
    sdk((herdr) =>
      herdr.agents.read(targetOf(target), { source: "recent", lines }),
    ).pipe(Effect.map((read) => read.text)),
  close: (workspace) => sdk((herdr) => herdr.workspaces.close(workspace)),
};

const HerdrError = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({ code: Schema.String, message: Schema.String }),
  }),
);

/** The error Herdr's CLI printed, from a failed command's output. */
const cliError = (output: string) =>
  output
    .split("\n")
    .flatMap((line) =>
      line.trim().startsWith("{")
        ? Option.toArray(Schema.decodeUnknownOption(HerdrError)(line.trim()))
        : [],
    )
    .at(0)?.error;

/** One of Herdr's saved SSH machines, as `herdr machine list --json` gives it. */
export const HerdrMachine = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  target: Schema.String,
  enabled: Schema.Boolean,
});

export type HerdrMachine = typeof HerdrMachine.Type;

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
 * The saved Herdr machine for one of Upkeep's machines. Herdr matches
 * `--machine` against its own labels exactly, and those are the person's,
 * so an Upkeep name like `box` finds the label `Box` ignoring case, or
 * failing that the machine whose SSH host is `box`. The label comes first
 * because it's the name the person gave it in Herdr; the host covers a
 * label that says something else.
 */
export const herdrMachineFor = (
  machine: string,
  saved: ReadonlyArray<HerdrMachine>,
): HerdrMachine | WorkerFailed => {
  const wanted = machine.toLowerCase();
  const byLabel = saved.filter((each) => each.label.toLowerCase() === wanted);

  const found =
    byLabel.length > 0
      ? byLabel
      : saved.filter((each) => hostOf(each.target) === wanted);

  const [one, ...others] = found;

  if (one === undefined)
    return new WorkerFailed({
      message: `This machine's Herdr has no saved machine for ${machine}. Add it with \`herdr machine add <ssh target> --label ${machine}\`, then try again`,
    });

  if (others.length > 0)
    return new WorkerFailed({
      message: `This machine's Herdr has more than one saved machine for ${machine} (${found.map((each) => each.label).join(", ")}). Rename or remove all but one with \`herdr machine rename\` or \`herdr machine remove\``,
    });

  if (!one.enabled)
    return new WorkerFailed({
      message: `This machine's Herdr has ${machine} saved as ${one.label}, but it's turned off. Turn it on with \`herdr machine enable ${one.id}\`, then try again`,
    });

  return one;
};

/** Another machine's Herdr, through `herdr --machine` with its saved machine's id. */
const remote = (
  saved: HerdrMachine,
  machine: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Reach => {
  const cli = <A>(args: ReadonlyArray<string>, result: Schema.Decoder<A>) =>
    run("herdr", ["--machine", saved.id, ...args], {
      cwd: homedir(),
      trusted: "",
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((error) => {
        const printed =
          error instanceof CommandFailed ? cliError(error.output) : undefined;

        return printed === undefined
          ? new WorkerFailed({
              message: `Herdr on ${machine}: ${error instanceof Error ? error.message : String(error)}`,
            })
          : new WorkerFailed({
              message: `Herdr on ${machine}: ${printed.code}: ${printed.message}`,
            });
      }),
      Effect.flatMap((text) =>
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ result })),
        )(text).pipe(
          Effect.mapError(
            (error) =>
              new WorkerFailed({
                message: `Herdr on ${machine} answered in a way Upkeep can't read: ${error.message}`,
              }),
          ),
        ),
      ),
      Effect.map(({ result }) => result),
    );

  return {
    agents: cli(
      ["agent", "list"],
      Schema.Struct({ agents: Schema.Array(Agent) }),
    ).pipe(Effect.map(({ agents }) => agents)),
    agent: (target) =>
      cli(["agent", "get", target], Schema.Struct({ agent: Agent })).pipe(
        Effect.map(({ agent }): Agent | null => agent),
        Effect.catchIf(
          (error) => /: \w+_not_found: /.test(error.message),
          () => Effect.succeed(null),
        ),
      ),
    workspaces: cli(
      ["workspace", "list"],
      Schema.Struct({ workspaces: Schema.Array(Workspace) }),
    ).pipe(Effect.map(({ workspaces }) => workspaces)),
    open: (directory, label, focus = false) =>
      cli(
        [
          "workspace",
          "create",
          "--cwd",
          directory,
          "--label",
          label,
          ...(focus ? [] : ["--no-focus"]),
        ],
        WorkspaceCreateResult,
      ).pipe(
        Effect.map((created) => ({
          workspace: created.workspace.id,
          pane: created.rootPane.id,
        })),
      ),
    start: (input) =>
      cli(
        [
          "agent",
          "start",
          input.name,
          "--kind",
          input.kind,
          "--pane",
          input.pane,
          "--timeout",
          `${startMillis}`,
          "--",
          ...input.args,
        ],
        AgentStartResult,
      ).pipe(Effect.asVoid),
    focus: (target) =>
      cli(["agent", "focus", target], Schema.Unknown).pipe(Effect.asVoid),
    prompt: (target, text) =>
      cli(["agent", "prompt", target, text], Schema.Unknown).pipe(
        Effect.asVoid,
      ),
    read: (target, lines) =>
      cli(
        ["agent", "read", target, "--source", "recent", "--lines", `${lines}`],
        Schema.Struct({ read: PaneReadResult }),
      ).pipe(Effect.map(({ read }) => read.text)),
    close: (workspace) =>
      cli(["workspace", "close", workspace], Schema.Unknown).pipe(
        Effect.asVoid,
      ),
  };
};

/** The saved Herdr machine for one of Upkeep's machines, read from this machine's Herdr. */
const savedMachine = (
  machine: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  run("herdr", ["machine", "list", "--json"], {
    cwd: homedir(),
    trusted: "",
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(HerdrMachine)),
      ),
    ),
    Effect.mapError(
      (error) =>
        new WorkerFailed({
          message: `Couldn't read this machine's Herdr machines to find ${machine}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    ),
    Effect.flatMap((saved) => {
      const found = herdrMachineFor(machine, saved);

      return found instanceof WorkerFailed
        ? Effect.fail(found)
        : Effect.succeed(found);
    }),
  );

/** Quote one word for a POSIX shell. */
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * What a pane here types to open a session in another machine's OpenCode:
 * SSH to it and run `opencode --session` there, in a login shell so its own
 * `opencode` is found. `HERDR_AGENT` tells this Herdr the SSH is OpenCode, so
 * the pane shows its state like any agent's.
 */
export const sshOpenCommand = (
  target: string,
  session: string,
  directory: string,
) => {
  const opencode = `opencode --session ${quote(session)}`;
  const there = `cd ${quote(directory)} 2>/dev/null; exec "$SHELL" -lic ${quote(opencode)}`;

  return `env HERDR_AGENT=opencode ssh -t ${quote(target)} ${quote(there)}`;
};

/** The pane token that names the session a pane here opened on another machine. */
const sessionToken = "upkeep_session";

/** A worker from Herdr's agent and the workspace it's in. */
const workerOf = (
  agent: Agent,
  machine: string | null,
  workspaces: ReadonlyArray<Workspace>,
): PaneWorker => {
  const worktree = Option.getOrUndefined(
    workspaces.find((workspace) => workspace.id === agent.workspaceId)
      ?.worktree ?? Option.none(),
  );

  const kind = Option.getOrNull(agent.agent);

  return {
    pane: agent.paneId,
    name: Option.getOrNull(agent.name),
    kind: isKind(kind) ? kind : null,
    machine,
    session: Option.match(agent.agentSession, {
      onNone: () => null,
      onSome: (reference) => (reference.kind === "id" ? reference.value : null),
    }),
    directory: Option.getOrNull(agent.cwd),
    title:
      Option.getOrNull(agent.title) ??
      Option.getOrNull(agent.terminalTitleStripped),
    state: agent.status,
    worktree:
      worktree?.isLinkedWorktree === true ? worktree.checkoutPath : null,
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

/** The Herdr connector for workers in panes. */
export const layer = Layer.effect(
  Panes,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const reach = (
      machine: string | null,
    ): Effect.Effect<Reach, WorkerFailed> =>
      machine === null
        ? Effect.succeed(local)
        : savedMachine(machine, spawner).pipe(
            Effect.map((saved) => remote(saved, machine, spawner)),
          );

    const get = Effect.fn("Herdr.get")(function* (target: PaneTarget) {
      const herdr = yield* reach(target.machine);
      const agent = yield* herdr.agent(target.pane);

      if (agent === null) return goneWorker(target);

      return workerOf(agent, target.machine, yield* herdr.workspaces);
    });

    /** Open the worker's workspace: on a new worktree, or in a directory. */
    const open = Effect.fnUntraced(function* (input: PaneStart) {
      const { place } = input;

      if (place.kind === "directory")
        return yield* (yield* reach(input.machine)).open(
          place.directory,
          input.title,
        );

      if (input.machine !== null)
        return yield* new WorkerFailed({
          message:
            "A worktree can only be made here; on another machine, give the directory to run in",
        });

      const created = yield* HerdrSdk.use((herdr) =>
        herdr.worktrees.create({
          cwd: place.checkout,
          branch: place.branch,
          base: place.base,
          path: place.path,
          label: input.title,
          focus: false,
          trustRepository: true,
        }),
      ).pipe(Effect.provide(sdkLayer), Effect.mapError(herdrFailed));

      return { workspace: created.workspace.id, pane: created.rootPane.id };
    });

    /**
     * Bring another machine's session to the front here: focus the pane
     * already open on it, or open one that runs it over SSH. Herdr's own
     * view of that machine can't be brought to the front from here, so a
     * pane there would only show in its sidebar.
     */
    const attachElsewhere = Effect.fnUntraced(function* (
      input: PaneAttach,
      machine: string,
    ) {
      const saved = yield* savedMachine(machine, spawner);

      const worker = (pane: string): PaneWorker => ({
        pane,
        name: null,
        kind: "opencode",
        machine: null,
        session: input.session,
        directory: input.directory,
        title: input.title,
        state: "unknown",
        worktree: null,
      });

      const existing = (yield* sdk((herdr) => herdr.panes.list())).find(
        (pane) => pane.tokens?.[sessionToken] === input.session,
      );

      if (existing !== undefined) {
        yield* sdk((herdr) => herdr.panes.focus(existing.id));

        return worker(existing.id);
      }

      const opened = yield* sdk((herdr) =>
        herdr.workspaces.createInDirectory(homedir(), {
          label: `${input.title} · ${saved.label}`,
          focus: true,
        }),
      );

      const pane = opened.rootPane.id;

      yield* sdk((herdr) =>
        Effect.gen(function* () {
          yield* herdr.panes.reportMetadata(pane, {
            source: "upkeep",
            tokens: { [sessionToken]: input.session },
          });
          yield* herdr.panes.sendText(
            pane,
            sshOpenCommand(saved.target, input.session, input.directory),
          );
          yield* herdr.panes.sendKeys(pane, ["Enter"]);
          yield* herdr.panes.focus(pane);
        }),
      ).pipe(
        Effect.tapError(() =>
          local.close(opened.workspace.id).pipe(Effect.ignore),
        ),
      );

      return worker(pane);
    });

    return Panes.of({
      start: Effect.fn("Herdr.start")(function* (input) {
        const herdr = yield* reach(input.machine);

        if ((yield* herdr.agent(input.name)) !== null)
          return yield* new WorkerFailed({
            message: `There's already an agent named ${input.name}; start it again for a new name`,
          });

        const opened = yield* open(input);

        // A new pane's shell and a new agent each take a moment before Herdr
        // will start the one or prompt the other, and a workspace whose agent
        // never got its prompt is no use, so it goes
        yield* herdr
          .start({
            name: input.name,
            kind: input.kind,
            pane: opened.pane,
            args: input.args,
          })
          .pipe(
            retryWhile("agent_pane_busy"),
            Effect.andThen(
              herdr
                .prompt(input.name, input.prompt)
                .pipe(retryWhile("agent_not_ready")),
            ),
            Effect.tapError(() =>
              herdr.close(opened.workspace).pipe(Effect.ignore),
            ),
          );

        return yield* get({ pane: input.name, machine: input.machine });
      }),
      list: Effect.fn("Herdr.list")(function* (machine) {
        const herdr = yield* reach(machine);
        const agents = yield* herdr.agents;
        const workspaces = yield* herdr.workspaces;

        return agents
          .filter((agent) =>
            Option.exists(agent.name, (name) => name.startsWith(prefix)),
          )
          .map((agent) => workerOf(agent, machine, workspaces));
      }),
      get,
      read: (target, lines) =>
        reach(target.machine).pipe(
          Effect.flatMap((herdr) =>
            herdr.read(target.pane, Math.min(lines * 4, maxReadLines)),
          ),
          // A full-screen agent pads its screen with blank lines, so more
          // are read and runs of them squeezed before taking the last ones
          Effect.map((text) =>
            text
              .split("\n")
              .filter(
                (line, index, all) =>
                  line.trim() !== "" || all[index - 1]?.trim() !== "",
              )
              .slice(-lines)
              .join("\n")
              .trim(),
          ),
        ),
      send: (target, text) =>
        reach(target.machine).pipe(
          Effect.flatMap((herdr) => herdr.prompt(target.pane, text)),
        ),
      focus: (target) =>
        reach(target.machine).pipe(
          Effect.flatMap((herdr) => herdr.focus(target.pane)),
        ),
      attach: Effect.fn("Herdr.attach")(function* (input) {
        if (input.machine !== null)
          return yield* attachElsewhere(input, input.machine);

        const herdr = local;

        const existing = (yield* herdr.agents).find((agent) =>
          Option.exists(
            agent.agentSession,
            (reference) =>
              reference.kind === "id" && reference.value === input.session,
          ),
        );

        if (existing !== undefined) {
          yield* herdr.focus(existing.paneId);

          return workerOf(existing, input.machine, yield* herdr.workspaces);
        }

        const opened = yield* herdr.open(input.directory, input.title, true);

        yield* herdr
          .start({
            name: `attach-${Worktrees.newId()}`,
            kind: "opencode",
            pane: opened.pane,
            args: ["--session", input.session],
          })
          .pipe(
            retryWhile("agent_pane_busy"),
            Effect.andThen(herdr.focus(opened.pane)),
            Effect.tapError(() =>
              herdr.close(opened.workspace).pipe(Effect.ignore),
            ),
          );

        return yield* get({ pane: opened.pane, machine: input.machine });
      }),
      stop: Effect.fn("Herdr.stop")(function* (target, options) {
        const herdr = yield* reach(target.machine);
        const agent = yield* herdr.agent(target.pane);

        if (agent === null) return;

        if (
          !options.taken &&
          !Option.exists(agent.name, (name) => name.startsWith(prefix))
        )
          return yield* new WorkerFailed({
            message: `${target.pane} isn't a worker Upkeep started or took on, so it's left alone`,
          });

        if (!options.removeWorktree)
          return yield* herdr.close(agent.workspaceId);

        if (target.machine !== null)
          return yield* new WorkerFailed({
            message: "Worktrees on another machine aren't removed from here",
          });

        // Removing the worktree closes its workspace too
        yield* HerdrSdk.use((sdk) =>
          sdk.worktrees.remove(agent.workspaceId, { trustRepository: true }),
        ).pipe(Effect.provide(sdkLayer), Effect.mapError(herdrFailed));
      }),
    });
  }),
);
