/**
 * Just enough of a shell to read a command: its simple commands, their words
 * with the quoting taken off, their here-documents, and the scripts they hand
 * to an interpreter.
 */

export interface Command {
  readonly words: Array<string>;
  readonly heredocs: Array<string>;
  /** The words and here-documents the shell still expands something in. */
  readonly expanded: Set<string>;
}

/** What the shell expands: a variable, a substitution or backticks. */
const expansion = /^(?:\$[\w{(@*#?$![-]|`)/;

const ansi = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["r", "\r"],
]);

export const commandsOf = (text: string): ReadonlyArray<Command> => {
  const commands: Array<Command> = [];

  const pending: Array<{
    delimiter: string;
    tabs: boolean;
    quoted: boolean;
    into: Command;
  }> = [];

  const empty = (): Command => ({
    words: [],
    heredocs: [],
    expanded: new Set(),
  });

  let command = empty();
  let word: string | undefined;
  let expands = false;
  /** The next word is a here-string, read as a here-document. */
  let herestring = false;
  /** The next word is a redirect's target, not an argument. */
  let target = false;
  let at = 0;
  /** How many of the words were read before each place the line may part. */
  let splits: Array<number> = [];
  /** The command is inside a `<(` or `>(`. */
  let substitution = false;

  const add = (more: string) => {
    word = (word ?? "") + more;
  };

  const endWord = () => {
    if (word === undefined) return;

    if (!target) command.words.push(word);
    else if (herestring) command.heredocs.push(word);

    if (expands) command.expanded.add(word);

    target = false;
    herestring = false;
    expands = false;
    word = undefined;
  };

  const endCommand = () => {
    endWord();

    // `&>` redirects in bash, but ends a command in `sh`: read it both ways. A
    // `case` in a `$(` may part one too
    const parts = [0, ...splits].flatMap((from, part) => {
      const words = command.words.slice(from, splits[part]);

      return words.length > 0 ? [words] : [];
    });

    if (parts.length > 1)
      commands.push(...parts.map((words) => ({ ...command, words })));

    splits = [];

    // Read without its first word too, which may pass for the redirect's target
    if (substitution && command.words.length > 1)
      commands.push({ ...command, words: command.words.slice(1) });

    substitution = false;

    if (command.words.length > 0 || command.heredocs.length > 0)
      commands.push(command);
    else if (pending.some((each) => each.into === command))
      commands.push(command);

    command = empty();
  };

  /** From a `(`, everything to its match, quotes and all. */
  const parens = () => {
    let depth = 0;
    const from = at;
    let quote = "";

    for (; at < text.length; at++) {
      const char = text.charAt(at);

      if (char === "\\" && quote !== "'") at++;
      else if (quote !== "") quote = char === quote ? "" : quote;
      else if (char === "'" || char === '"') quote = char;
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) break;
    }

    return text.slice(from, at + 1);
  };

  for (; at < text.length; at++) {
    const char = text.charAt(at);
    const next = text.charAt(at + 1);

    if (expansion.test(char + next)) expands = true;

    if (char === " " || char === "\t") endWord();
    else if (char === "\n") {
      endCommand();

      for (const here of pending.splice(0)) {
        const body: Array<string> = [];

        while (at < text.length - 1) {
          const end = text.indexOf("\n", at + 1);
          const stop = end === -1 ? text.length : end;
          const raw = text.slice(at + 1, stop);
          const line = here.tabs ? raw.replace(/^\t+/, "") : raw;

          at = end === -1 ? text.length - 1 : end;

          if (line === here.delimiter) break;

          body.push(line);
        }

        const document = body.join("\n");

        here.into.heredocs.push(document);

        if (!here.quoted && /\$[\w{(]|`/.test(document))
          here.into.expanded.add(document);
      }
    } else if (char === "#" && word === undefined) {
      const end = text.indexOf("\n", at);

      at = end === -1 ? text.length : end - 1;
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      const stop = end === -1 ? text.length : end;

      add(text.slice(at + 1, stop));
      at = stop;
    } else if (char === '"') {
      let depth = 0;
      /** How deep a `$(case` still open is: its patterns' `)` close nothing. */
      let cased = 0;

      add("");

      for (at++; at < text.length; at++) {
        const inner = text.charAt(at);
        const after = text.charAt(at + 1);

        if (inner === "\\" && '"\\$`\n'.includes(after)) {
          if (after !== "\n") add(after);

          at++;
          continue;
        }

        if (inner === '"' && depth === 0) break;

        if (expansion.test(inner + after)) expands = true;

        if (inner === "$" && after === "(") {
          depth++;

          if (/^\$\(\s*case\s/.test(text.slice(at, at + 12))) cased = depth;
        } else if (inner === ")" && depth > 0 && depth !== cased) depth--;
        else if (/^[\s;]esac(?![\w-])/.test(text.slice(at, at + 6))) cased = 0;

        add(inner);
      }

      // Quoted, the whole `case` is in the word, so read what it runs there
      const from = word?.search(/\$\(\s*case\s/) ?? -1;

      if (from >= 0) commands.push(...commandsOf(word?.slice(from + 2) ?? ""));
    } else if (char === "$" && next === "'") {
      add("");

      for (at += 2; at < text.length && text.charAt(at) !== "'"; at++) {
        if (text.charAt(at) !== "\\") {
          add(text.charAt(at));
          continue;
        }

        const after = text.charAt(++at);

        add(ansi.get(after) ?? (`'"\\`.includes(after) ? after : `\\${after}`));
      }
    } else if (char === "$" && next === "(") {
      at++;

      const inside = parens();

      add(`$${inside}`);

      // A `case` pattern's `)` isn't the end: what follows is a command too
      if (/^\(\s*case\s/.test(inside)) {
        endWord();
        splits.push(command.words.length);
      }
    } else if (char === "\\") {
      at++;

      if (next !== "\n") add(next);
    } else if (char === "<" && next === "<" && text.charAt(at + 2) !== "<") {
      endWord();

      const found =
        /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(
          text.slice(at),
        );

      if (found === null) continue;

      pending.push({
        delimiter: found[2] ?? found[3] ?? found[4] ?? "",
        tabs: found[1] === "-",
        quoted: found[4] === undefined || found[0].includes("\\"),
        into: command,
      });
      at += found[0].length - 1;
    } else if (char === ">" || char === "<") {
      // A file descriptor before the arrow belongs to it
      if (word !== undefined && /^\d$/.test(word)) word = undefined;

      endWord();

      herestring = text.startsWith("<<<", at);

      while ("<>&|".includes(text.charAt(at + 1)) && at + 1 < text.length) at++;

      // `<(` and `>(` run what's inside, so its first word is no target
      if (text.charAt(at + 1) === "(") {
        at++;
        endCommand();
        substitution = true;
      } else target = true;
    } else if (char === "&" && next === ">") {
      endWord();
      splits.push(command.words.length);
    } else if (";&|()".includes(char)) endCommand();
    else add(char);
  }

  endCommand();

  return commands;
};

export const basename = (path: string) =>
  path.slice(path.replace(/\/+$/, "").lastIndexOf("/") + 1);

const assignment = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

const wrappers = new Set([
  "env",
  "nohup",
  "sudo",
  "pkexec",
  "time",
  "exec",
  "command",
  "nice",
  "setsid",
  "timeout",
  "do",
  "then",
  "else",
  "if",
  "elif",
  "while",
  "until",
  "!",
  "{",
]);

/** Each wrapper's options that take the next word as their value. */
const valued = new Map([
  ["env", /^(?:-[iv0]*[uCa]|--unset|--chdir|--argv0)$/],
  ["exec", /^-[cl]*a$/],
  ["nice", /^(?:-n|--adjustment)$/],
  ["pkexec", /^--user$/],
  [
    "sudo",
    /^(?:-[AbEHknPS]*[CDghpRrTtu]|--chdir|--group|--prompt|--user|--host)$/,
  ],
  ["time", /^(?:-[apqv]*[fo]|--format|--output)$/],
  ["timeout", /^(?:-[fpv]*[ks]|--kill-after|--signal)$/],
]);

/** The words a wrapper runs, past its own options; none when it runs nothing. */
const wrapped = (
  wrapper: string,
  words: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  let at = 1;

  for (; at < words.length; at++) {
    const word = words[at] ?? "";

    if (word === "--") {
      at++;
      break;
    }

    if (!word.startsWith("-")) break;

    // It only says where a program is
    if (wrapper === "command" && /^-p*[vV]/.test(word)) return [];

    const split =
      wrapper === "env"
        ? /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s.exec(word)
        : null;

    if (split !== null) {
      const text = split[1] || (words[++at] ?? "");

      return [
        "env",
        ...(commandsOf(text)[0]?.words ?? []),
        ...words.slice(at + 1),
      ];
    }

    if (valued.get(wrapper)?.test(word)) at++;
  }

  // `timeout` takes how long before the command
  return words.slice(wrapper === "timeout" ? at + 1 : at);
};

/** A command's words from the program it really runs. */
export const unwrap = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const [first, second] = words;

  if (first === undefined) return words;

  if (assignment.test(first)) return unwrap(words.slice(1));

  const wrapper = first.replace(/^\/(?:usr\/)?bin\//, "");

  if (wrappers.has(wrapper)) {
    const rest = unwrap(wrapped(wrapper, words));

    // With nothing to run, the wrapper is what runs
    return rest.length === 0 ? words : rest;
  }

  const separator = words.indexOf("--");
  const runner = basename(first);

  if (
    separator !== -1 &&
    ((runner === "dot" && second === "run") ||
      (runner === "mise" && (second === "exec" || second === "x")))
  )
    return unwrap(words.slice(separator + 1));

  return words;
};

/** A substitution that only finds a program, such as `$(mise which bun)`: the command it runs and the program it finds. */
export const lookupOf = (word: string) => {
  const found =
    /^\$\(\s*((?:mise which|which|command -v|type -p) +([\w.+-]+))\s*\)$/.exec(
      word,
    );

  return found?.[1] === undefined || found[2] === undefined
    ? undefined
    : { command: found[1], program: found[2] };
};

/** The name of the file a word runs, or nothing when only running it would tell. */
export const programOf = (word: string) => {
  const name = lookupOf(word)?.program ?? basename(word);

  return /^-|^$|[$`()]/.test(name) ? undefined : name;
};

/** Whether the words only set variables, so no program of their own runs. */
export const onlySets = (words: ReadonlyArray<string>) =>
  words.length > 0 && words.every((word) => assignment.test(word));

export interface Script {
  readonly language: "python" | "js" | "ts" | "bash";
  readonly code: string;
  /** The host an `ssh` runs it on. */
  readonly host?: string;
}

const shells = /^(?:sh|bash|zsh|dash)$/;

const python = /^python(?:\d(?:\.\d+)?)?$/;

/** The options of `ssh` that take a value. */
const sshValued = /^-[bcDEeFIiJLlmOoPpQRSWw]$/;

const flagValue = (words: ReadonlyArray<string>, flag: RegExp) => {
  const at = words.findIndex((word) => flag.test(word));

  return at === -1 ? undefined : words[at + 1];
};

/** Whether the program reads its script from standard input. */
const readsInput = (args: ReadonlyArray<string>) =>
  args[0] === "-" || args[0] === "-s" || args.every((a) => a.startsWith("-"));

const scriptsIn = (command: Command, depth: number): Array<Script> => {
  const words = unwrap(command.words);
  const [first, ...args] = words;

  if (first === undefined || depth > 3) return [];

  const program = basename(first);
  const [input] = command.heredocs;

  const given = (flag: RegExp) =>
    flagValue(args, flag) ?? (readsInput(args) ? input : undefined);

  if (python.test(program)) {
    const code = given(/^-c$/);

    return code === undefined ? [] : [{ language: "python", code }];
  }

  if (program === "node" || program === "bun" || program === "deno") {
    const code = given(/^(?:-e|--eval|-p|--print)$/);

    return code === undefined
      ? []
      : [{ language: program === "node" ? "js" : "ts", code }];
  }

  if (shells.test(program)) {
    const code = given(/^-[a-z]*c$/);

    if (code === undefined) return [];

    const inner = scriptsOf(code, depth + 1);

    return inner.length > 0 ? inner : [{ language: "bash", code }];
  }

  if (program === "ssh") {
    let at = 0;

    while (args[at]?.startsWith("-"))
      at += sshValued.test(args[at] ?? "") ? 2 : 1;

    const host = args[at];

    if (host === undefined) return [];

    const remote = args.slice(at + 1);

    const found =
      input === undefined
        ? scriptsOf(remote.join(" "), depth + 1)
        : remote.length === 0
          ? [{ language: "bash" as const, code: input }]
          : scriptsIn(
              {
                words: commandsOf(remote.join(" "))[0]?.words ?? [],
                heredocs: [input],
                expanded: new Set(),
              },
              depth + 1,
            );

    return found.map((script) => ({ ...script, host }));
  }

  return [];
};

/** The scripts a command hands to an interpreter; a short one-liner reads fine where it is. */
export const scriptsOf = (text: string, depth = 0): Array<Script> =>
  commandsOf(text)
    .flatMap((command) => scriptsIn(command, depth))
    .filter((script) => script.code.includes("\n") || script.code.length > 80);
