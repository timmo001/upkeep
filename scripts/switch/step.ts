/**
 * What every step of the switch runbook shares: the private configuration it
 * reads at run time (machines, hosts, backup and release commands come from
 * the private overlay, never from this repository), the step and its check,
 * and the command runner, which prints each command as it runs and, in a dry
 * run, prints it and runs nothing.
 */

export type Argv = ReadonlyArray<string>;

export interface Machine {
  readonly id: string;
  /** The command prefix that reaches the machine, such as `["ssh", "name"]`; empty for the one the runbook runs on. */
  readonly run: Argv;
  /** The live plugin checkout on the machine. */
  readonly plugin: string;
  /** The OpenCode user service that is restarted. */
  readonly opencode: string;
  /** The command that updates the machine's binary: `first-party`, or `upkeep self-update` on the NAS. */
  readonly update: Argv;
  /** Restarted last: the machine the runbook's own agent sessions live on. */
  readonly last?: boolean;
}

/** The commands only the owner's setup knows, each as an argv that exits 0 on success. */
export const commandNames = [
  "idle",
  "pauseShepherd",
  "pauseAutomations",
  "pauseOpenCode",
  "paused",
  "wakeNas",
  "offsiteJournal",
  "backup",
  "snapshotPin",
  "offsiteRun",
  "restoreFromNas",
  "bootOld",
  "release",
  "releaseCheck",
  "deployEvents",
  "deployDocs",
  "pinNas",
  "revertPackageCheck",
  "resumeShepherd",
  "resumeOpenCode",
  "report",
] as const;

export type CommandName = (typeof commandNames)[number];

export interface Config {
  /** Upkeep's checkout, for the tags, the merge and the revert. */
  readonly upkeep: string;
  /** Where Upkeep's remote is, as `owner/name`, for releases. */
  readonly slug: string;
  /** The wiki's checkout on the server machine. */
  readonly wikiDir: string;
  /** Upkeep's state directory on the server machine. */
  readonly stateDir: string;
  /** Where the backup, its restore and the export are kept on the server machine. */
  readonly backupDir: string;
  readonly server: Machine;
  readonly nas: Machine;
  /** Every machine that runs a worker, the server's and the NAS's included. */
  readonly machines: ReadonlyArray<Machine>;
  /** The private overlay's files, as paths on the server machine. */
  readonly overlay: string;
  readonly wikiSort?: string;
  readonly definitions?: string;
  /** The `protocol` the rollout's release must carry. */
  readonly protocol: number;
  readonly commands: Readonly<Partial<Record<CommandName, Argv>>>;
}

export interface Check {
  readonly done: boolean;
  /** What the check found, printed either way. */
  readonly found: string;
}

export interface Step {
  readonly id: string;
  readonly title: string;
  /** Whether the step's work is already done. A step whose check passes is skipped. */
  readonly check: (ctx: Context) => Promise<Check>;
  readonly action: (ctx: Context) => Promise<void>;
}

export interface Ran {
  readonly code: number;
  readonly stdout: string;
}

export interface RunOptions {
  readonly machine?: Machine;
  /** Exit codes that aren't a failure. */
  readonly allow?: ReadonlyArray<number>;
  readonly env?: Readonly<Record<string, string>>;
}

export interface Context {
  readonly dry: boolean;
  readonly config: Config;
  /** What steps keep for later ones, saved with the state. */
  readonly facts: Record<string, string>;
  readonly say: (text: string) => void;
  /** Runs a command, printing it and its output as it goes; a non-zero exit it wasn't told to allow throws. */
  readonly sh: (argv: Argv, options?: RunOptions) => Promise<Ran>;
  /** Asks a question with a command, for a check: its exit code and output, or nothing in a dry run. */
  readonly probe: (
    argv: Argv,
    options?: RunOptions,
  ) => Promise<Ran | undefined>;
  readonly sleep: (ms: number) => Promise<void>;
  /** A command from the private configuration, or a placeholder in a dry run. */
  readonly command: (name: CommandName) => Argv;
}

export class StepFailed extends Error {
  override readonly name = "StepFailed";
}

export const notDone = (found: string): Check => ({ done: false, found });

export const isDone = (found: string): Check => ({ done: true, found });

/** Where a check can't ask because nothing runs: it says so and is not done. */
export const unasked: Check = notDone("not asked in a dry run");

export const withMachine = (
  machine: Machine,
  argv: Argv,
): [Argv, RunOptions] => [argv, { machine }];

export const asJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isArgv = (value: unknown): value is Argv =>
  Array.isArray(value) && value.every((part) => typeof part === "string");

const machineOf = (value: unknown, where: string): Machine => {
  if (!isRecord(value)) throw new StepFailed(`${where} must be an object`);

  const text = (key: string) => {
    const found = value[key];

    if (typeof found !== "string" || found === "")
      throw new StepFailed(`${where}.${key} must be a non-empty string`);

    return found;
  };

  const argv = (key: string) => {
    const found = value[key];

    if (!isArgv(found))
      throw new StepFailed(`${where}.${key} must be a list of strings`);

    return found;
  };

  return {
    id: text("id"),
    run: argv("run"),
    plugin: text("plugin"),
    opencode: text("opencode"),
    update: argv("update"),
    ...(value["last"] === true ? { last: true } : {}),
  };
};

/** The private configuration from its JSON, or what is wrong with it. */
export const parseConfig = (json: unknown): Config => {
  if (!isRecord(json))
    throw new StepFailed("The configuration must be an object");

  const text = (key: string) => {
    const found = json[key];

    if (typeof found !== "string" || found === "")
      throw new StepFailed(`${key} must be a non-empty string`);

    return found;
  };

  const optional = (key: string) => {
    const found = json[key];

    return typeof found === "string" && found !== "" ? found : undefined;
  };

  const machines = json["machines"];

  if (!Array.isArray(machines) || machines.length === 0)
    throw new StepFailed("machines must list every machine that runs a worker");

  const commands: Partial<Record<CommandName, Argv>> = {};
  const given = json["commands"];

  if (isRecord(given))
    for (const name of commandNames) {
      const found = given[name];

      if (found === undefined) continue;

      if (!isArgv(found))
        throw new StepFailed(`commands.${name} must be a list of strings`);

      commands[name] = found;
    }

  const wikiSort = optional("wikiSort");
  const definitions = optional("definitions");

  return {
    upkeep: text("upkeep"),
    slug: text("slug"),
    wikiDir: text("wikiDir"),
    stateDir: text("stateDir"),
    backupDir: text("backupDir"),
    server: machineOf(json["server"], "server"),
    nas: machineOf(json["nas"], "nas"),
    machines: machines.map((each, index) =>
      machineOf(each, `machines[${index}]`),
    ),
    overlay: text("overlay"),
    ...(wikiSort === undefined ? {} : { wikiSort }),
    ...(definitions === undefined ? {} : { definitions }),
    protocol: typeof json["protocol"] === "number" ? json["protocol"] : 15,
    commands,
  };
};

const placeholderMachine = (id: string, last = false): Machine => ({
  id,
  run: ["ssh", `<${id}>`],
  plugin: `<${id} plugin checkout>`,
  opencode: "opencode.service",
  update: ["<update command>"],
  ...(last ? { last: true } : {}),
});

/** What a dry run reads when no configuration is given: every private value a `<placeholder>`. */
export const placeholderConfig: Config = {
  upkeep: "<upkeep checkout>",
  slug: "<owner/upkeep>",
  wikiDir: "<wiki checkout>",
  stateDir: "<state dir>",
  backupDir: "<backup dir>",
  server: placeholderMachine("server"),
  nas: placeholderMachine("nas"),
  machines: [
    placeholderMachine("server"),
    placeholderMachine("nas"),
    placeholderMachine("laptop"),
    placeholderMachine("desktop", true),
  ],
  overlay: "<overlay.json>",
  protocol: 15,
  commands: {},
};

/** An argv with `{name}` replaced by the given values, so private commands can be handed a path the runbook chose. */
export const fill = (
  argv: Argv,
  values: Readonly<Record<string, string>>,
): Argv =>
  argv.map((part) =>
    part.replaceAll(
      /\{(\w+)\}/g,
      (whole, name: string) => values[name] ?? whole,
    ),
  );

/** An argv as one line, quoted where it has to be. */
export const line = (argv: Argv) =>
  argv
    .map((part) =>
      /^[\w./:=@%+,<>-]+$/.test(part) ? part : JSON.stringify(part),
    )
    .join(" ");

export const where = (machine: Machine | undefined) =>
  machine === undefined || machine.run.length === 0 ? "" : `[${machine.id}] `;

/** The command as it runs: through the machine's prefix when it has one. */
export const reach = (argv: Argv, machine: Machine | undefined): Argv => [
  ...(machine?.run ?? []),
  ...argv,
];
