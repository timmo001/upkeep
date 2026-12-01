/**
 * The devvm VMs assist runs work in: one per run, made in the run's clone so
 * the VM gets a copy of it and never this machine's folder, on devvm's
 * internet or allowlist network tier, never reaching this machine or its
 * network, and removed once the run is done with it. At most
 * `assist.vms` run at once, 4 by default, for the machine's memory.
 */
import { Config, Effect, Path, Schema, Semaphore } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { run } from "./Command";

// The permits are resized to the settings each time a VM is wanted
const slots = Semaphore.makeUnsafe(4);

/** A word as a POSIX shell reads it, for the command line ssh sends. */
export const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * The ssh host name in what `devvm host` prints, such as `devvm-website`.
 * devvm 0.1.0 prints it inside a sentence, "Connect with ssh devvm-website,
 * or with Remote-SSH: ...", among notes such as where the project folder is
 * in the VM, and has no `--json` for it, so the name is the `devvm-` word
 * after `ssh`, or failing that a line that is only that word.
 */
export const hostFrom = (output: string) =>
  [...output.matchAll(/\bssh (devvm-[\w.-]*[\w-])/g)].at(-1)?.[1] ??
  output
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => /^devvm-[\w.-]+$/.test(line));

/** A running VM, reached over the ssh config devvm writes; devvm has no exec. */
export interface Vm {
  /** Run a command in the VM's clone, in a login shell, and return its stdout. */
  readonly exec: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, unknown>;
  /** Copy a folder from this machine into the VM, at the same path. */
  readonly copyIn: (folder: string) => Effect.Effect<void, unknown>;
  /** Copy a folder from the VM back to this machine, at the same path. */
  readonly copyOut: (folder: string) => Effect.Effect<void, unknown>;
  /** The hosts the VM reached and the ones it was refused, from its network log. */
  readonly network: Effect.Effect<Network, unknown>;
}

/** The hosts a VM reached and was refused, each once, as `host` or `host:port` off 443. */
export interface Network {
  readonly visited: ReadonlyArray<string>;
  readonly refused: ReadonlyArray<string>;
}

const Log = Schema.fromJsonString(
  Schema.Struct({
    events: Schema.Array(
      Schema.Struct({
        event: Schema.String,
        host: Schema.String,
        port: Schema.Number,
      }),
    ),
  }),
);

/** The hosts in what `devvm network log --json` prints, each once, in the order first seen. */
export const networkFrom = (log: typeof Log.Type): Network => {
  const named = (kinds: ReadonlyArray<string>) => [
    ...new Set(
      log.events
        .filter(({ event }) => kinds.includes(event))
        .map(({ host, port }) => (port === 443 ? host : `${host}:${port}`)),
    ),
  ];

  return {
    visited: named(["tunnel", "intercept", "forward"]),
    refused: named(["blocked"]),
  };
};

const sshConfig = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const dataHome = yield* Config.String("XDG_DATA_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "share")),
  );

  return path.join(dataHome, "devvm", "ssh_config");
});

/**
 * Make a VM for `folder`, the top of a git clone with a branch checked out,
 * on the `network` tier, let it reach `allow` on `allowlist` and use the devvm
 * `secrets`, run `work` with it and remove it, whatever happens.
 */
export const use = <A, E, R>(
  options: {
    readonly folder: string;
    readonly network: "internet" | "allowlist";
    readonly allow: ReadonlyArray<string>;
    readonly secrets: ReadonlyArray<string>;
    readonly layers: ReadonlyArray<string>;
    readonly devvm: string;
    readonly vms: number;
  },
  work: (vm: Vm) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const config = yield* sshConfig;
    const { folder, devvm } = options;
    const here = { cwd: folder, trusted: "" };

    const inVm = <B>(
      effect: Effect.Effect<
        B,
        unknown,
        ChildProcessSpawner.ChildProcessSpawner
      >,
    ) =>
      Effect.provideService(
        effect,
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );

    yield* Semaphore.resize(slots, options.vms);

    // The VM's work is copied out before this, so nothing in its clone is kept
    const remove = run(
      devvm,
      ["--no-input", "rm", "--force", "--no-export", "--no-clone-check"],
      here,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`Couldn't remove the VM for ${folder}`, cause),
      ),
    );

    // With no terminal, devvm makes the VM and its shell ends at once. Its
    // toolchains are those the clone calls for, and its layers devvm setup's
    // unless the settings name some
    const create = run(
      devvm,
      [
        "--no-input",
        "--here",
        "--clone",
        "--no-devcontainer",
        "--agents",
        "opencode",
        ...(options.layers.length === 0
          ? []
          : ["--layers", options.layers.join(",")]),
        "--network",
        options.network,
        "--ports",
        "none",
        "--cpus",
        "2",
        "--memory",
        "4",
      ],
      here,
    ).pipe(Effect.onError(() => remove));

    return yield* Effect.acquireUseRelease(
      create,
      Effect.fnUntraced(function* () {
        // On the internet tier an allow changes nothing, and devvm says so
        if (options.network === "allowlist" && options.allow.length > 0)
          yield* run(devvm, ["network", "allow", ...options.allow], here);

        // Placeholders only: devvm's proxy puts each value in on its hosts.
        // Bound before `host`, which readies the VM as a launch does
        for (const secret of options.secrets)
          yield* run(devvm, ["--no-input", "secret", "use", secret], here);

        // The alias is the folder's name only while no other VM has it, so ask
        const host = hostFrom(yield* run(devvm, ["--no-input", "host"], here));

        if (host === undefined)
          return yield* Effect.fail(`devvm named no host for ${folder}`);

        const vm: Vm = {
          exec: (command, args) =>
            inVm(
              run(
                "ssh",
                [
                  "-F",
                  config,
                  host,
                  "--",
                  // A login shell, as devvm sets a secret's placeholder and
                  // the layers' variables only there
                  `bash -lc ${quote(
                    [
                      "cd",
                      quote(folder),
                      "&&",
                      command,
                      ...args.map(quote),
                    ].join(" "),
                  )}`,
                ],
                here,
              ),
            ),
          copyIn: (from) =>
            inVm(
              run(
                "scp",
                [
                  "-F",
                  config,
                  "-r",
                  "-q",
                  from,
                  `${host}:${path.dirname(from)}/`,
                ],
                here,
              ),
            ).pipe(Effect.asVoid),
          copyOut: (from) =>
            inVm(
              run(
                "scp",
                [
                  "-F",
                  config,
                  "-r",
                  "-q",
                  `${host}:${from}`,
                  path.dirname(from),
                ],
                here,
              ),
            ).pipe(Effect.asVoid),
          network: inVm(
            run(
              devvm,
              ["--no-input", "network", "log", "--json", "--lines", "100000"],
              here,
            ),
          ).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Log)),
            Effect.map(networkFrom),
          ),
        };

        return yield* work(vm);
      }),
      () => remove,
    );
  }).pipe(Semaphore.withPermits(slots, 1));
