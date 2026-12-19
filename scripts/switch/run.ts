/**
 * The switch runbook's runner: the cut's nine steps, or with `--rollback` the
 * rollback's, one after another in a plain terminal. Each step's check says
 * whether its work is already done; a step whose check passes is skipped, so
 * a rerun after a failure resumes where it stopped. A step that ran must pass
 * its check afterwards, or the run stops. What each step learned is kept in a
 * JSON state file outside the repository. `--dry-run` prints every command
 * and runs none. Machine names, hosts, backup locations and secret names come
 * from the private configuration (`--config`, or `UPKEEP_SWITCH_CONFIG`).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { idle } from "./01-idle.ts";
import { pause } from "./02-pause.ts";
import { backup } from "./03-backup.ts";
import { release } from "./04-merge-release.ts";
import { importStore } from "./05-import.ts";
import { landWiki } from "./06-land-wiki.ts";
import { updateMachines } from "./07-machines.ts";
import { startCoordinators } from "./08-coordinators.ts";
import { bringBack } from "./09-bring-back.ts";
import { rollbackSteps } from "./rollback.ts";
import {
  type Argv,
  type Config,
  type Context,
  type Ran,
  type RunOptions,
  type Step,
  StepFailed,
  line,
  parseConfig,
  placeholderConfig,
  reach,
  where,
} from "./step.ts";

export const cut: ReadonlyArray<Step> = [
  idle,
  pause,
  backup,
  release,
  importStore,
  landWiki,
  updateMachines,
  startCoordinators,
  bringBack,
];

export interface State {
  /** When each step finished. */
  readonly steps: Readonly<Record<string, string>>;
  readonly facts: Readonly<Record<string, string>>;
}

export interface Store {
  readonly load: () => Promise<State>;
  readonly save: (state: State) => Promise<void>;
}

export type Exec = (
  argv: Argv,
  options: {
    readonly env?: Readonly<Record<string, string>> | undefined;
    /** Keep the output instead of printing it, for a check's answer. */
    readonly quiet: boolean;
  },
) => Promise<Ran>;

/** Runs a command with its output printed as it comes and kept, standard error straight through. */
export const spawn: Exec = async (argv, options) => {
  const [program, ...args] = argv;

  if (program === undefined) throw new StepFailed("An empty command");

  const child = Bun.spawn([program, ...args], {
    stdin: "inherit",
    stdout: "pipe",
    stderr: options.quiet ? "ignore" : "inherit",
    env: { ...process.env, ...options.env },
  });

  let stdout = "";

  for await (const chunk of child.stdout) {
    const text = new TextDecoder().decode(chunk);

    stdout += text;

    if (!options.quiet) process.stdout.write(text);
  }

  return { code: await child.exited, stdout };
};

export interface ContextInput {
  readonly dry: boolean;
  readonly config: Config;
  readonly facts: Record<string, string>;
  readonly say: (text: string) => void;
  readonly exec: Exec;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const makeContext = (input: ContextInput): Context => {
  const { dry, config, say, exec } = input;

  const ask = (argv: Argv, options: RunOptions | undefined) => {
    const full = reach(argv, options?.machine);

    return { full, shown: `${where(options?.machine)}${line(argv)}` };
  };

  return {
    dry,
    config,
    facts: input.facts,
    say,
    sleep: input.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    command: (name) => {
      const found = config.commands[name];

      if (found !== undefined) return found;

      if (dry) return [`<commands.${name}>`];

      throw new StepFailed(`commands.${name} isn't set in the configuration`);
    },
    sh: async (argv, options) => {
      const { full, shown } = ask(argv, options);

      say(`   $ ${shown}`);

      if (dry) return { code: 0, stdout: "" };

      const ran = await exec(full, { env: options?.env, quiet: false });

      if (ran.code !== 0 && !(options?.allow ?? []).includes(ran.code))
        throw new StepFailed(`${shown} exited ${ran.code}`);

      return ran;
    },
    probe: async (argv, options) => {
      const { full, shown } = ask(argv, options);

      if (dry) {
        say(`   ? ${shown}  (asked in a live run)`);

        return undefined;
      }

      say(`   ? ${shown}`);

      return exec(full, { env: options?.env, quiet: true });
    },
  };
};

export interface Outcome {
  readonly ran: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
  readonly failed?: { readonly id: string; readonly message: string };
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Runs the steps in order, resuming where the state says it stopped. */
export const runSteps = async (
  steps: ReadonlyArray<Step>,
  input: {
    readonly ctx: Context;
    readonly store: Store;
    readonly only?: string;
  },
): Promise<Outcome> => {
  const { ctx, store } = input;
  const state = await store.load();
  const finished: Record<string, string> = { ...state.steps };

  Object.assign(ctx.facts, state.facts);

  const ran: Array<string> = [];
  const skipped: Array<string> = [];

  const save = async () => {
    if (!ctx.dry)
      await store.save({ steps: finished, facts: { ...ctx.facts } });
  };

  for (const step of steps) {
    if (input.only !== undefined && !step.id.startsWith(input.only)) continue;

    ctx.say(`\n== ${step.id}: ${step.title}`);

    try {
      const before = await step.check(ctx);

      if (before.done) {
        ctx.say(`   already done: ${before.found}`);
        skipped.push(step.id);
        finished[step.id] ??= new Date().toISOString();
        await save();

        continue;
      }

      ctx.say(`   to do: ${before.found}`);

      await step.action(ctx);
      ran.push(step.id);

      if (!ctx.dry) {
        const after = await step.check(ctx);

        if (!after.done)
          throw new StepFailed(
            `${step.id} ran, but its check still says: ${after.found}`,
          );

        ctx.say(`   done: ${after.found}`);
        finished[step.id] = new Date().toISOString();
      }

      await save();
    } catch (error) {
      await save();

      const message = messageOf(error);

      ctx.say(`\n   STOPPED at ${step.id}: ${message}`);
      ctx.say(
        "   Fix what it says, then run the runbook again: it resumes here.",
      );

      return { ran, skipped, failed: { id: step.id, message } };
    }
  }

  return { ran, skipped };
};

/** The state in a JSON file, made with its folder on the first save. */
export const fileStore = (path: string): Store => ({
  load: async () => {
    const text = await readFile(path, "utf8").catch(() => undefined);

    if (text === undefined) return { steps: {}, facts: {} };

    const parsed: unknown = JSON.parse(text);

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("steps" in parsed) ||
      !("facts" in parsed)
    )
      throw new StepFailed(`${path} isn't a runbook state file`);

    const { steps, facts } = parsed;

    return {
      steps:
        typeof steps === "object" && steps !== null
          ? Object.fromEntries(
              Object.entries(steps).map(([key, value]) => [key, String(value)]),
            )
          : {},
      facts:
        typeof facts === "object" && facts !== null
          ? Object.fromEntries(
              Object.entries(facts).map(([key, value]) => [key, String(value)]),
            )
          : {},
    };
  },
  save: async (state) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`);
  },
});

const defaultState = () => {
  const base =
    process.env["XDG_STATE_HOME"] ??
    `${process.env["HOME"] ?? "."}/.local/state`;

  return `${base}/upkeep-switch/state.json`;
};

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(name);

  return index === -1 ? undefined : args[index + 1];
};

export const main = async (args: ReadonlyArray<string>) => {
  const dry = args.includes("--dry-run");
  const back = args.includes("--rollback");
  const configPath =
    flag(args, "--config") ?? process.env["UPKEEP_SWITCH_CONFIG"];

  if (args.includes("--help")) {
    console.log(
      "bun scripts/switch/run.ts [--dry-run] [--rollback] [--only <step id>] [--config <file>] [--state <file>]\n" +
        "The cut's nine steps, or the rollback's. A dry run prints every command and runs none.\n" +
        "The private configuration is JSON, from --config or UPKEEP_SWITCH_CONFIG; a dry run needs none.",
    );

    return 0;
  }

  let config: Config;

  if (configPath === undefined) {
    if (!dry) {
      console.error(
        "No configuration: give --config or set UPKEEP_SWITCH_CONFIG (only a dry run goes without).",
      );

      return 1;
    }

    config = placeholderConfig;
  } else {
    config = parseConfig(JSON.parse(await readFile(configPath, "utf8")));
  }

  const ctx = makeContext({
    dry,
    config,
    facts: {},
    say: (text) => console.log(text),
    exec: spawn,
  });

  const steps = back ? rollbackSteps : cut;

  console.log(
    `${back ? "Rollback" : "The cut"}${dry ? " (dry run: nothing is run)" : ""}: ${steps.length} steps`,
  );

  const only = flag(args, "--only");
  const outcome = await runSteps(steps, {
    ctx,
    store: fileStore(flag(args, "--state") ?? defaultState()),
    ...(only === undefined ? {} : { only }),
  });

  if (outcome.failed !== undefined) return 1;

  console.log(
    `\n${dry ? "Dry run over" : "Finished"}: ${outcome.ran.length} ran, ${outcome.skipped.length} already done.`,
  );

  return 0;
};

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
