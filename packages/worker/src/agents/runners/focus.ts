/**
 * Pure: what bringing a session to the front asks of `hc` and `herdr-app`.
 * Upkeep's machine names aren't hc's, so a remote session's machine is looked
 * up in `hc machine ls`; its terminals' addresses then start `<name>/`.
 * `herdr-app do <command> '<json>'` is the form dot uses for its own spaces.
 */
import { Option, Predicate, Result, Schema } from "effect";

/** A machine hc has added, as `hc machine ls --json` lists it. */
export interface HcMachine {
  readonly name: string;
  readonly host?: string | null | undefined;
  readonly target?: string | null | undefined;
  readonly state: string;
  readonly why?: string | null | undefined;
}

/** The host an SSH target names, without its user, port or domain: `me@box.lan:22` is `box`. */
const hostOf = (target: string | null | undefined) =>
  (
    (target ?? "")
      .replace(/^ssh:\/\//, "")
      .replace(/^[^@]*@/, "")
      .replace(/:\d+$/, "")
      .split(".")[0] ?? ""
  ).toLowerCase();

/**
 * The machine hc has added for one of Upkeep's machines. The name comes
 * first, ignoring case, because it's what the person called it; failing
 * that, the one whose SSH host or own hostname is the name. Fails with a
 * message to show when there's none, more than one, or it can't be reached.
 */
export const hcMachineFor = (
  machine: string,
  added: ReadonlyArray<HcMachine>,
): Result.Result<HcMachine, string> => {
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
    return Result.fail(
      `hc has no machine for ${machine}. Add it with \`hc machine add <ssh target> --name ${machine}\`, then try again`,
    );

  if (others.length > 0)
    return Result.fail(
      `hc has more than one machine for ${machine} (${found.map((each) => each.name).join(", ")}). Rename or remove all but one with \`hc machine rename\` or \`hc machine rm\``,
    );

  if (one.state === "needs_login")
    return Result.fail(
      `hc can't log in to ${machine} (${one.name}). Run \`hc machine login ${one.name}\`, then try again`,
    );

  if (one.state !== "connected")
    return Result.fail(
      `hc has ${machine} as ${one.name}, but it's ${one.state}${Predicate.isString(one.why) ? `: ${one.why}` : ""}`,
    );

  return Result.succeed(one);
};

/** A terminal as `hc ls --json` and `hc get --json` give it. */
export interface HcTerminal {
  readonly address: string;
  readonly agent?: string | null | undefined;
  readonly state?: string | undefined;
  readonly records?: object | undefined;
}

/** Whether the terminal is on the machine whose addresses start `on`: this one when it's empty. */
export const isOn = (terminal: HcTerminal, on: string) =>
  on === "" ? !terminal.address.includes("/") : terminal.address.startsWith(on);

/** Whether the terminal runs the OpenCode session, by the records its OpenCode reports. */
export const holdsSession = (terminal: HcTerminal, session: string) =>
  terminal.records !== undefined && Object.hasOwn(terminal.records, session);

/** The first of the terminals that's live on the machine and holds the session. */
export const terminalOf = (
  terminals: ReadonlyArray<HcTerminal>,
  on: string,
  session: string,
): Option.Option<HcTerminal> =>
  Option.fromNullishOr(
    terminals.find(
      (each) =>
        isOn(each, on) &&
        (each.state === undefined || each.state === "live") &&
        holdsSession(each, session),
    ),
  );

/** `herdr-app`'s arguments to bring a terminal, by its address, to the front. */
export const focusArgs = (address: string): ReadonlyArray<string> => [
  "do",
  "agent.focus",
  JSON.stringify({ terminal: address }),
];

/** `herdr-app`'s arguments for a new space running the session, focused. `machine` is hc's name for a remote one. */
export const newSpaceArgs = (input: {
  readonly title: string;
  readonly folder: string;
  readonly machine: string | null;
  readonly argv: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  "do",
  "space.new",
  JSON.stringify({
    name: input.title,
    folder: input.folder,
    machine: input.machine ?? "",
    focus: true,
    argv: input.argv,
  }),
];

const Outcome = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  terminal: Schema.optionalKey(Schema.String),
});

const decodeOutcome = Schema.decodeUnknownOption(
  Schema.fromJsonString(Outcome),
);

const noOutcome: typeof Outcome.Type = {};

/** What `herdr-app do` printed: an error it reports, else the terminal it opened; text that isn't JSON is the error. */
export const outcomeOf = (stdout: string) => {
  const text = stdout.trim();

  if (text === "") return noOutcome;

  return Option.getOrElse(decodeOutcome(text), () => ({
    error: text.slice(-300),
  }));
};
