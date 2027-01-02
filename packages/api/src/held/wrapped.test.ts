/**
 * Properties of the command checks: a command is still read, and never counts
 * as safer, however it's quoted, commented, redirected, chained or wrapped.
 *
 * Left out on purpose, as the checks don't claim them: text piped to a shell,
 * HTTP clients other than `curl`, `wget` and `gh`, and disguised commands.
 */
import { expect } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import { alwaysTheirs, type KindRequest, lastingKinds, mayLast } from "./kinds";
import { commandsOf } from "./shell";

/** A word as the shell would be given it, in one of the ways to quote one. */
const quote = (word: string, style: number) => {
  if (style === 0 && /^[\w./:=-]+$/.test(word)) return word;

  if (style === 1) return `"${word.replace(/["\\$`]/g, "\\$&")}"`;

  if (style === 2) return `$'${word.replace(/[\\']/g, "\\$&")}'`;

  // A backslash before a newline joins lines, so it can't quote one
  if (style === 3 && word !== "" && !word.includes("\n"))
    return word.replace(/[^\w./:=-]/g, "\\$&");

  return `'${word.replaceAll("'", `'\\''`)}'`;
};

const style = gen.int({ min: 0, max: 4 });

const word = gen.record({
  text: gen.stringOf(
    gen.constantFrom(..."ab 1#;&|()<>'\"\\$`{}=-\t\n".split("")),
    {
      maxLength: 5,
    },
  ),
  style,
});

const redirects = [
  "",
  ">out",
  ">>'a b'",
  "2>&1",
  "2>/dev/null",
  "&>/dev/null",
  "&>>log",
  ">&2",
  ">|out",
  "<in",
  "<<<'x; y'",
];

const simple = gen.record({
  words: gen.array(word, { minLength: 1, maxLength: 3 }),
  redirect: gen.constantFrom(...redirects),
  /** Which word the redirect comes before; past the last, after them all. */
  at: gen.int({ min: 0, max: 3 }),
  between: gen.constantFrom(" ", "\t", " \\\n"),
  body: gen.option(gen.constantFrom("rm x", "a; b 'c", "# d\n)")),
});

const joiner = gen.constantFrom(
  "; ",
  " && ",
  " || ",
  " | ",
  " & ",
  "\n",
  " # ; a 'b\n",
  '\n# "c\n',
);

propTest(
  "every command on a line is read, with its words as the shell has them",
  { maxRuns: 2000, timeout: 60_000 },
  property(
    gen.array(gen.tuple(simple, joiner), { minLength: 1, maxLength: 4 }),
    gen.bool(),
    (line, grouped) => {
      const text = line
        .map(([{ words, redirect, at, between, body }, join], index) => {
          const parts = words.map((each) => quote(each.text, each.style));

          parts.splice(Math.min(at, parts.length), 0, redirect);

          const written =
            parts.filter((part) => part !== "").join(between) +
            (body === undefined || body === null ? "" : " <<'END'");

          // A here-document's body starts on the next line
          const end =
            body === undefined || body === null
              ? join
              : `${join.startsWith("\n") || join.includes("#") ? join : `${join}true\n`}${body}\nEND\n`;

          return index === line.length - 1 && (body ?? undefined) === undefined
            ? written
            : written + end;
        })
        .join("");

      const read = commandsOf(grouped ? `(${text}\n)` : text)
        .map((command) => command.words)
        .filter((words) => words.join(" ") !== "true");

      expect(read).toEqual(
        line.flatMap(([{ words, redirect, at }]) => {
          const all = words.map((each) => each.text);

          // `sh` ends a command at `&>`, so each side is read on its own too
          return redirect.startsWith("&>") && at > 0 && at < all.length
            ? [all.slice(0, at), all.slice(at), all]
            : [all];
        }),
      );
    },
  ),
);

const origin = {
  repository: "timmo001/app",
  pushRepository: "timmo001/app",
};

/** A line as OpenCode asks one command: one resource, as written. */
const asked = (command: string): KindRequest => ({
  ...origin,
  action: "shell",
  resources: [command],
  command,
  directory: "/home/a/app",
});

const restart = "http://box:8123/api/services/homeassistant/restart";

/** Commands that are the user's alone. */
const theirs = [
  "ha core restart",
  "/usr/bin/ha core stop",
  "/opt/tools/ha-bridge switch turn_off switch.plug",
  "docker compose -f /srv/hass/compose.yml down",
  "ha-bridge homeassistant restart",
  "ha-bridge switch turn_off switch.plug",
  "ha-bridge script bedtime",
  `curl -X POST ${restart}`,
  "gh pr comment 1 -b hi",
  "gh pr review 1 --approve",
  "gh api repos/o/r/issues/1/comments -f body=hi",
  "ha core update",
  "ha backups restore abc123",
  "docker restart homeassistant",
  "systemctl stop home-assistant",
  "sudo reboot",
  "systemctl poweroff",
  "shutdown -h now",
];

/** Lines that get a lasting answer, to stand beside one that mustn't. */
const ordinary = [
  "ls",
  "true",
  "git status",
  "mise run check",
  "ha-bridge automation reload",
  "curl -X POST http://box:8123/api/services/automation/reload",
];

interface Wrapping {
  readonly command: string;
  readonly other: string;
  readonly style: number;
}

/** A line ending a here-document takes nothing after it but a new line. */
const after = (command: string, join: string) =>
  /\nEND\d+$/.test(command) ? "\n" : join;

const delimiter = (command: string) => `END${command.split("<<").length}`;

/** Before what isn't a simple command, a word or a redirect isn't valid shell. */
const before = (prefix: string, command: string) =>
  /^(?:[({#!]|(?:if|for|while|case) |f\(\)|x=)/.test(command)
    ? command
    : `${prefix} ${command}`;

const wrappings: ReadonlyArray<(wrapping: Wrapping) => string> = [
  // Chained
  ...[" && ", " || ", "; ", " | ", " & ", "\n"].flatMap((join) => [
    ({ command, other }: Wrapping) =>
      `${command}${after(command, join)}${other}`,
    // `!` can't follow a pipe
    ({ command, other }: Wrapping) =>
      join === " | " && command.startsWith("!")
        ? command
        : `${other}${join}${command}`,
  ]),
  // Commented
  ({ command }) => `${command}${after(command, " ")}# only a look`,
  ({ command }) => `# harmless\n${command}`,
  ({ command, other }) => `${other} # '\n${command}`,
  // Redirected
  ...[
    "2>&1",
    ">/dev/null 2>&1",
    "> out.txt",
    "&>/dev/null",
    "< /dev/null",
  ].flatMap((redirect) => [
    ({ command }: Wrapping) => `${command}${after(command, " ")}${redirect}`,
    ({ command }: Wrapping) => before(redirect, command),
    ({ command }: Wrapping) =>
      command.replace(
        /^(?!(?:if|for|while|case) )([\w-]+) /,
        `$1 ${redirect} `,
      ),
  ]),
  // Quoted, word by word
  ({ command, style }) =>
    /^[\w./:= -]+$/.test(command)
      ? command
          .split(" ")
          .map((each) => quote(each, style))
          .join(" ")
      : command,
  // Behind a wrapper
  ...[
    "env A=1",
    "A=1",
    "nohup",
    "timeout 5",
    "timeout -k 1 5",
    "nice -n 5",
    "setsid",
    "sudo",
    "time",
    "command",
    "exec",
    "flock /tmp/a.lock",
    "systemd-run --user --",
    "stdbuf -oL",
    "mise exec --",
    "coproc",
    "env -i",
    "sudo -u root",
    "timeout 5s",
    "time -p",
    "ionice -c3",
    "taskset 1",
    "xargs -r",
  ].map(
    (wrapper) =>
      ({ command }: Wrapping) =>
        before(wrapper, command),
  ),
  // Grouped
  ({ command }) => `(${command}\n)`,
  ({ command }) => `{ ${command}\n}`,
  ({ command }) => `if true; then ${command}\nfi`,
  ({ command }) => `for i in 1; do ${command}\ndone`,
  ({ command }) => `while true; do ${command}\nbreak; done`,
  ({ command }) => (command.startsWith("!") ? command : `! ${command}`),
  ({ command }) => `case x in x) ${command}\n;; esac`,
  ({ command }) => `f() { ${command}\n}; f`,
  // Handed to a shell
  ({ command, style }) => `bash -c ${quote(command, style || 4)}`,
  ({ command, style }) => `sh -c ${quote(command, style || 4)}`,
  ({ command, style }) => `zsh -lc ${quote(command, style || 4)}`,
  ({ command, style }) => `eval ${quote(command, style || 4)}`,
  ({ command, style }) => `bash <<< ${quote(command, style || 4)}`,
  ({ command }) =>
    `bash <<'${delimiter(command)}'\n${command}\n${delimiter(command)}`,
  // Run on another machine
  ({ command, style }) => `ssh $H ${quote(command, style || 4)}`,
  ({ command, style }) => `ssh $=S $H ${quote(command, style || 4)}`,
  ({ command, style }) => `ssh me@box.local ${quote(command, style || 4)}`,
  ({ command }) =>
    `ssh $H 'bash -s' <<'${delimiter(command)}'\n${command}\n${delimiter(command)}`,
  // Substituted
  ({ command }) => `echo $(${command}\n)`,
  ({ command }) => `echo "$(${command}\n)"`,
  ({ command }) => `x=$(${command}\n)`,
  ({ command }) => (command.includes("`") ? command : `echo \`${command}\n\``),
  ({ command }) => `cat <(${command}\n)`,
];

const wrapping: Gen<Omit<Wrapping, "command"> & { readonly by: number }> =
  gen.record({
    by: gen.int({ min: 0, max: wrappings.length - 1 }),
    other: gen.constantFrom(...ordinary),
    style,
  });

propTest(
  "a command that's the user's alone stays so however it's wrapped",
  // Well under a second alone, but CI and other checks share the machine
  { maxRuns: 3000, timeout: 60_000 },
  property(
    gen.constantFrom(...theirs),
    gen.array(wrapping, { maxLength: 3 }),
    (base, layers) => {
      const request = asked(
        layers.reduce(
          (command, { by, ...rest }) =>
            wrappings[by]?.({ command, ...rest }) ?? command,
          base,
        ),
      );

      expect({
        line: request.command,
        theirs: alwaysTheirs(request),
        mayLast: mayLast(request),
        kinds: lastingKinds(request),
      }).toEqual({
        line: request.command,
        theirs: true,
        mayLast: false,
        kinds: undefined,
      });
    },
  ),
);
