/**
 * The user's lasting answers to permissions: what a request can be offered,
 * what covers it, and the table that keeps them. A request's unmasked text is
 * only read here to name its kinds and hash it; nothing unmasked is written.
 */
import {
  type Choice,
  type LastingChoice,
  type RecordedPermission,
  StandingAnswer,
} from "@upkeep/api/held/Schema";
import {
  isShell,
  lastingKinds,
  mayLast,
  namedRepository,
  whyNoLasting,
} from "@upkeep/api/held/kinds";
import {
  limitedKinds,
  readingCommands,
  whyNoLimited,
} from "@upkeep/api/held/limited";
import { RepoSlug } from "@upkeep/api/ids";
import { redactSecrets } from "@upkeep/api/held/redact";
import type * as Log from "@upkeep/api/log/Service";
import { DateTime, Effect, Predicate, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { newId } from "../store/ids.ts";
import { sha256HexText } from "../tokens/hash.ts";

const isFields = Schema.is(Schema.Record(Schema.String, Schema.Json));
const isRepoSlug = Schema.is(RepoSlug);

/** How far a choice reaches; the others are for the named repositories. */
const reaches = new Map([
  ["allow-owner", "owner"],
  ["allow-everywhere", "everywhere"],
]);

/** What a request's lasting answers are made from and matched against. */
export interface Lasting {
  readonly action: string;
  /** The one its call names, else the session's. */
  readonly repository?: string | undefined;
  readonly machine?: string | undefined;
  /** Why there's no lasting answer, when there's none to offer. */
  readonly why?: string | undefined;
  readonly session?: string | undefined;
  readonly work?: string | undefined;
  /** What an answer that ends with its agent or work would cover. */
  readonly limited?: ReadonlyArray<string> | undefined;
  /** Why there's none. */
  readonly whyLimited?: string | undefined;
  readonly workRepos: ReadonlyArray<string>;
  /** Every part as a kind, with `@` for a repository the call names. */
  readonly kinds?: ReadonlyArray<string> | undefined;
  readonly exact?:
    | {
        readonly hash: string;
        readonly shown: string;
        readonly resources: ReadonlyArray<string>;
        readonly folder: string;
      }
    | undefined;
}

/** A Code Mode or MCP tool's action, and its name. */
const call =
  /^(?:([a-z0-9-]+)\.(?:write|bot) ([a-z0-9_]+)|([a-z0-9-]+)_([a-z0-9_]*?__[a-z0-9_]+)$)/;

/**
 * The other actions whose resources say all they do, and what the exact answer
 * covers. An `edit`, `write` or `patch` names a file and not what's written, so
 * none of them is one.
 */
const plain = new Map([
  ["external_directory", undefined],
  ["read", "Reading that path and no other, from the same folder."],
  ["webfetch", "Fetching that address and no other, from the same folder."],
]);

const secretName = /passw|secret|token|api_?key|authorization|cookie/i;

const shownLength = 80;

const exactOnly = "Only these exact words, from the same folder.";

/** What the exact answer covers, for an action the resources don't say it all of. */
const exactly = (action: string) =>
  plain.get(action) ??
  (call.test(action)
    ? "Only this exact input, from the same folder."
    : exactOnly);

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

/** A tool's input in words, as a label says it, with its secrets hidden. */
const worded = (value: Schema.Json, key = ""): string => {
  if (Predicate.isString(value))
    return secretName.test(key) ? "[redacted]" : `“${redactSecrets(value)}”`;

  if (Array.isArray(value))
    return value.length === 0
      ? "none"
      : list(value.map((each) => worded(each, key)));

  if (value === null) return "none";

  if (Predicate.isBoolean(value)) return value ? "yes" : "no";

  if (!isFields(value)) return String(value);

  const fields = Object.entries(value).map(
    ([name, each]) =>
      `${name} ${isFields(each) ? `(${worded(each, name)})` : worded(each, name)}`,
  );

  return fields.join(", ") || "nothing";
};

/**
 * Stands for the checkout's folder in what's hashed. It has NULs, and a request
 * with one gets no exact answer, so nothing it says can be taken for it.
 */
const checkout = "\0checkout\0";

/** The checkout's folder marked, so a worktree or another clone compares alike. */
const relative = (root: string | undefined) => {
  if (root === undefined) return (text: string) => text;

  // Only a path that starts there, and is it or is inside it
  const folder = new RegExp(
    `(?<![^\\s"'=<>|;&(])${RegExp.escape(root)}(?![^\\s"'/<>|;&)])`,
    "g",
  );

  return (text: string) => text.replace(folder, checkout);
};

/** A value with every string changed and every object's keys in order. */
const mapped = (
  value: Schema.Json,
  change: (text: string, key: string) => string,
  key = "",
): Schema.Json => {
  if (Predicate.isString(value)) return change(value, key);

  if (Array.isArray(value))
    return value.map((each) => mapped(each, change, key));

  if (!isFields(value)) return value;

  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, each]) => [name, mapped(each, change, name)]),
  );
};

const exactOf = Effect.fnUntraced(function* (input: RecordedPermission) {
  const { action, resources, command, directory, workdir } = input;
  const shell = isShell(action);
  const [, namespace, tool, server, mcp] = call.exec(action) ?? [];

  const name = namespace
    ? `${namespace}.${tool}`
    : server && `${server}.${mcp}`;

  // No text or input, no telling what it does
  if (
    directory === undefined ||
    (shell && command === undefined) ||
    (name !== undefined && input.input === undefined) ||
    (!shell && name === undefined && !plain.has(action)) ||
    JSON.stringify([action, command, resources, workdir, input.input]).includes(
      "\\u0000",
    )
  )
    return undefined;

  // A checkout of no repository has nothing to compare by, so its full folder
  const here = relative(
    input.repository === undefined
      ? undefined
      : input.root?.replace(/(?<=.)\/+$/, ""),
  );

  const session = directory.replace(/(?<=.)\/+$/, "");

  // Where it runs, in full: the same relative folder from two places isn't one
  const folder = here(
    !workdir
      ? session
      : workdir.startsWith("/")
        ? workdir
        : `${session}/${workdir}`,
  );

  const given = input.input ?? null;

  const text = shell
    ? command
    : name === undefined
      ? ""
      : JSON.stringify(mapped(given, here));

  // The checkout's repository too: a call naming another still reads from here
  const hash = yield* sha256HexText(
    JSON.stringify([
      here(action),
      text,
      resources.map(here),
      folder,
      input.repository ?? null,
    ]),
  ).pipe(Effect.orDie);

  const shown = shell
    ? (command ?? "")
    : name === undefined
      ? `${action} ${resources.join(" ")}`
      : `${name} with ${worded(given)}`;

  return {
    hash,
    shown: redactSecrets(shown),
    resources: resources.map(redactSecrets),
    folder: folder.replace(checkout, "."),
  };
});

/**
 * A request's lasting facts. One no lasting answer may be offered or matched
 * for has only why.
 */
export const lastingOf = Effect.fnUntraced(function* (
  input: RecordedPermission,
) {
  const named = namedRepository(input);

  // A bare name (`gh.repo_create` with no owner) or a URL isn't a repository
  // slug Settings can read back, so only an `owner/name` stands in for one
  const repository =
    named !== undefined && isRepoSlug(named) ? named : input.repository;

  const facts = {
    action: redactSecrets(input.action),
    ...(repository !== undefined && { repository }),
    machine: input.machine,
    session: input.session,
    ...(input.work !== undefined && { work: input.work }),
    workRepos: input.workRepos ?? [],
  };

  if (!mayLast(input))
    return { ...facts, why: whyNoLasting(input) } satisfies Lasting;

  const kinds = lastingKinds(input);
  const limited = limitedKinds(input);
  const exact = yield* exactOf(input);

  return {
    ...facts,
    why: whyNoLasting(input),
    ...(limited !== undefined
      ? { limited }
      : { whyLimited: redactSecrets(whyNoLimited(input)) }),
    ...(kinds !== undefined &&
      kinds.length > 0 && {
        kinds: kinds.map((kind) =>
          named === undefined
            ? kind
            : kind
                .split(" ")
                .map((word) => (word === named ? "@" : word))
                .join(" "),
        ),
      }),
    ...(exact !== undefined && { exact }),
  } satisfies Lasting;
});

const list = (items: ReadonlyArray<string>) =>
  items.length < 3
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

const code = (text: string) =>
  text.includes("`") ? `"${text}"` : `\`${text}\``;

/** Folder kinds as a label says them. */
const reaching = (kinds: ReadonlyArray<string>) =>
  `reaching ${list(
    unique(
      kinds.map((kind) =>
        code(kind.replace(/^external_directory |\/\*$/g, "")),
      ),
    ),
  )}`;

/** The kinds a label names, and those it leaves out: `cd` and `echo` beside others. */
const named = (kinds: ReadonlyArray<string>) => {
  if (kinds[0]?.startsWith("external_directory "))
    return { label: reaching(kinds), also: undefined };

  const names = unique(
    kinds.map((kind) => kind.replace(/^shell /, "").replaceAll(" @", "")),
  );

  const main = names.filter((name) => name !== "cd" && name !== "echo");
  const shown = main.length > 0 ? main : names;
  const rest = names.filter((name) => !shown.includes(name));

  return {
    label: list(shown.map(code)),
    also:
      rest.length > 0
        ? `Also covers ${list(rest.map(code))} beside it.`
        : undefined,
  };
};

/** Something long as its first line, and how much more there is. */
const shortened = (text: string) => {
  const [first = "", ...rest] = text.trim().split("\n");
  const line = first.trim().replace(/\s+/g, " ");
  // At a word's end, unless that would leave little of it
  const space = line.lastIndexOf(" ", shownLength);

  const kept =
    line.length <= shownLength
      ? line.length
      : space > shownLength / 2
        ? space
        : shownLength;

  const cut = line.length - kept;

  const more =
    rest.length > 0
      ? ` (and ${rest.length} more line${rest.length === 1 ? "" : "s"})`
      : cut > 0
        ? ` (and ${cut} more character${cut === 1 ? "" : "s"})`
        : "";

  return {
    head: cut > 0 ? `${line.slice(0, kept)}\u2026` : line,
    more,
  };
};

/** What an exact answer's label says is asked: a command, or a tool and its input. */
const asWritten = (action: string, shown: string) => {
  const { head, more } = shortened(shown);
  const tool = call.test(action) ? head.indexOf(" with ") : -1;

  // Its input is words, so only the tool's name is code
  return tool < 0 || head.includes("`")
    ? `${code(head)}${more}`
    : `${code(head.slice(0, tool))}${head.slice(tool)}${more}`;
};

/** What an answer covers beyond its label, on the card and in Settings alike. */
const detailOf = (match: string, action: string, also: string | undefined) => {
  if (match === "exact") return exactly(action);

  // For a folder the exact answer and its kind are the same thing
  return action === "external_directory"
    ? "Access to that folder and all in it, whatever is run there."
    : also;
};

/** An answer for one folder says which, as its label says only "this folder". */
const folderDetail = (action: string, folder: string, machine: string) =>
  `${exactly(action).replace(
    "the same folder",
    () => `${code(folder)} on ${machine}`,
  )}`;

/** What every answer for a while covers beside what its label names. */
const asksToo =
  "An answer that ends also covers `which`, `command -v` and a listed program's `--help` or `--version`.";

/** Where a tool's answer covers less than every call of it. */
const narrowed = new Map([
  ["gh repo_create", " of a private repository"],
  ["dot git_commit", " that neither amends nor pushes"],
]);

/**
 * An answer for a program, a tool or a folder whatever is done with it: what
 * its label says after who gives it, and what it leaves out. The detail's first
 * line is short enough to sit under its button; a card folds the rest away.
 */
const limitedWords = (kinds: ReadonlyArray<string>) => {
  const theirs = "What's always yours still asks.";
  const [first = ""] = kinds;

  if (first.startsWith("external_directory "))
    return {
      what: reaching(kinds),
      detail: `Access to that folder and all in it, whatever is run there.\n${asksToo} ${theirs}`,
    };

  const main = kinds.filter((kind) => !kind.startsWith("help "));

  // A line that only asks about programs
  if (main.length === 0) {
    const asked = kinds.map((kind) => kind.slice("help ".length));
    const lookups = asked.filter((name) => /^(?:which|command -v)$/.test(name));
    const programs = asked.filter((name) => !lookups.includes(name));

    return {
      what: list([
        ...(programs.length > 0
          ? [
              `asking ${list(programs.map(code))} for \`--help\` or \`--version\``,
            ]
          : []),
        ...lookups.map(code),
      ]),
      detail: `${theirs}\n${asksToo}`,
    };
  }

  if (first.startsWith("tool ")) {
    const [, namespace, tool] =
      /^tool ([a-z0-9-]+)\.write ([a-z0-9_]+)$/.exec(first) ?? [];

    const name = `${namespace} ${tool}`;

    return {
      what: `every ${code(name)}${narrowed.get(name) ?? ""}`,
      detail: `Any input but one that forces, deletes, amends or pushes.\n${asksToo} ${theirs}`,
    };
  }

  const { label, also } = named(
    main.flatMap((kind) => {
      const commands = readingCommands(kind.replace(/^shell /, ""));

      return commands.length > 0
        ? commands.map((command) => `${kind} ${command}`)
        : [kind];
    }),
  );

  const pushing = main.some((kind) => /^shell git push\b| --push\b/.test(kind))
    ? " Pushes only to your own repository, or one Upkeep tracks or the work names."
    : "";

  const renders = main.includes("shell termctrl")
    ? " `termctrl video` writes the video it names."
    : "";

  return {
    what: `every ${label}`,
    detail: `Any files, but never to force, delete, overwrite or run something else.\n${theirs}${also === undefined ? "" : ` ${also}`}${pushing}${renders} ${asksToo}`,
  };
};

const workOf = ({ repository, workRepos }: Lasting) => {
  const work = unique(workRepos);

  return repository !== undefined &&
    work.length > 1 &&
    work.includes(repository)
    ? work
    : undefined;
};

/** The lasting choices a card offers, those before Deny and those below it. */
export const choicesFor = (lasting: Lasting | undefined) => {
  const before: Array<Choice> = [];
  const after: Array<Choice> = [];

  if (lasting === undefined) return { before, after };

  const { repository, kinds, exact, limited, session } = lasting;
  const names = kinds && named(kinds);
  const what = names?.label;
  const also = detailOf("kind", lasting.action, names?.also);

  // Only what the label doesn't say
  const offer = (
    to: Array<Choice>,
    id: LastingChoice,
    label: string,
    detail = also,
  ) => to.push({ id, label, ...(detail !== undefined && { detail }) });

  if (what !== undefined && repository !== undefined)
    offer(before, "allow-project", `Always allow ${what} in ${repository}`);

  if (
    exact !== undefined &&
    repository !== undefined &&
    lasting.action !== "external_directory"
  )
    offer(
      before,
      "allow-exact",
      `Always allow only ${asWritten(lasting.action, exact.shown)} in ${repository}`,
      detailOf("exact", lasting.action, names?.also),
    );

  // With no repository, its folder is all there is to keep it to
  if (
    exact !== undefined &&
    repository === undefined &&
    lasting.machine !== undefined
  )
    offer(
      before,
      "allow-folder",
      lasting.action === "external_directory"
        ? `Always allow only reaching ${list(exact.resources.map(code))} from this folder`
        : `Always allow only ${asWritten(lasting.action, exact.shown)} in this folder`,
      folderDetail(lasting.action, exact.folder, lasting.machine),
    );

  if (what !== undefined) {
    const work = workOf(lasting);

    if (work !== undefined)
      offer(before, "allow-work", `Always allow ${what} in ${list(work)}`);

    if (repository !== undefined) {
      const owner = repository.split("/").at(-2);

      offer(
        after,
        "allow-owner",
        `Always allow ${what} in all ${owner} repositories`,
      );
    }

    const machines = "Also asks Machines to put it in every agent's rules.";

    offer(
      after,
      "allow-everywhere",
      `Always allow ${what} everywhere`,
      also === undefined ? machines : `${also} ${machines}`,
    );
  }

  // After the others before Deny, and first below it
  if (limited !== undefined) {
    const words = limitedWords(limited);

    if (session !== undefined)
      offer(
        before,
        "allow-agent",
        `Allow ${words.what} from this agent until it ends`,
        words.detail,
      );

    if (lasting.work !== undefined)
      after.unshift({
        id: "allow-until-done",
        label: `Allow ${words.what} on this work until it's done`,
        detail: words.detail,
      });
  }

  return { before, after };
};

interface Row {
  readonly id: string;
  readonly match: string;
  readonly action: string;
  readonly kinds: string;
  readonly hash: string | null;
  readonly shown: string | null;
  readonly resources: string | null;
  readonly folder: string | null;
  readonly reach: string;
  readonly repos: string | null;
  readonly owner: string | null;
  readonly label: string;
  readonly source: string;
  readonly held: string | null;
  readonly created_at: string;
  readonly used_at: string | null;
  readonly machine: string | null;
  readonly session: string | null;
  readonly work: string | null;
  readonly session_title?: string | null;
  readonly work_title?: string | null;
}

const decode = Schema.decodeUnknownSync(StandingAnswer);

const toStanding = (row: Row): StandingAnswer => {
  const kinds: ReadonlyArray<string> = JSON.parse(row.kinds);
  const folder = row.reach === "folder";
  const untilEnd = row.reach === "agent" || row.reach === "work";

  const ends = (what: string, title: string | null | undefined) =>
    `Ends when ${what}${title ? ` “${title}”` : ""} ${what === "the agent" ? "ends" : "is done"}.`;

  const detail = untilEnd
    ? `${limitedWords(kinds).detail} ${
        row.reach === "agent"
          ? ends("the agent", row.session_title)
          : ends("the work", row.work_title)
      }`
    : folder
      ? folderDetail(row.action, row.folder ?? "", row.machine ?? "")
      : detailOf(row.match, row.action, named(kinds).also);

  return decode({
    id: row.id,
    match: row.match,
    action: row.action,
    kinds,
    // A folder's label already says it whole
    ...(row.shown !== null &&
      row.action !== "external_directory" && { shown: row.shown }),
    ...(row.resources !== null && { resources: JSON.parse(row.resources) }),
    ...(row.folder !== null && { folder: row.folder }),
    // A literal older dashboards don't know would lose them the whole list
    reach: folder || untilEnd ? "repos" : row.reach,
    ...(folder && { machine: row.machine }),
    ...(row.session !== null && { session: row.session }),
    ...(row.work !== null && { work: row.work }),
    ...(row.repos !== null && { repos: JSON.parse(row.repos) }),
    ...(row.owner !== null && { owner: row.owner }),
    // One saved before folders were said in words
    label: row.label.replace(
      /`external_directory ([^`]+?)(?:\/\*)?`/g,
      "reaching `$1`",
    ),
    ...(detail !== undefined && { detail }),
    from: row.source,
    ...(row.held !== null && { held: row.held }),
    at: row.created_at,
    ...(row.used_at !== null && { used: row.used_at }),
  });
};

/** A saved answer that could be read, beside its row for what the answer leaves out. */
interface Saved {
  readonly hash: string | null;
  readonly owner: string | null;
  readonly answer: StandingAnswer;
}

/**
 * Whether an answer is for the request's repository, its folder's machine, its
 * agent or its work.
 */
const reachesIt = (saved: Saved, lasting: Lasting) => {
  const { reach, repos, machine, session, work } = saved.answer;
  const { repository } = lasting;

  if (session !== undefined) return session === lasting.session;

  if (work !== undefined) return work === lasting.work;

  // Its hash holds the folder, which another machine's can spell the same
  if (machine !== undefined)
    return repository === undefined && machine === lasting.machine;

  if (reach === "everywhere") return true;

  if (repository === undefined) return false;

  if (reach === "owner") return repository.split("/").at(-2) === saved.owner;

  return repos?.some((each) => each === repository) ?? false;
};

/** Whether an answer in force lets a request through. */
const covers = (saved: Saved, lasting: Lasting) => {
  if (!reachesIt(saved, lasting)) return false;

  if (saved.answer.match === "exact") return saved.hash === lasting.exact?.hash;

  const { kinds, session, work } = saved.answer;

  if (session === undefined && work === undefined) {
    const asked = lasting.kinds ?? [];

    // `every` of nothing is true, so no kinds is never covered
    return asked.length > 0 && asked.every((kind) => kinds.includes(kind));
  }

  const asked = lasting.limited ?? [];

  // Any answer for a while covers what a program says about itself
  return (
    asked.length > 0 &&
    asked.every((kind) => kind.startsWith("help ") || kinds.includes(kind))
  );
};

export const make = (
  sql: SqlClient.SqlClient,
  log: Pick<Log.Interface, "append">,
) => {
  /** The rows already said to be unreadable, so each is one error and not one a request. */
  const reported = new Set<string>();

  // One that can't be read covers nothing and stops no other
  const read = (row: Row) =>
    Effect.try((): Saved => ({
      hash: row.hash,
      owner: row.owner,
      answer: toStanding(row),
    })).pipe(
      Effect.catch(() => {
        if (reported.has(row.id)) return Effect.void;

        reported.add(row.id);

        return log
          .append({
            kind: "system",
            level: "error",
            notable: true,
            text: `A saved answer can't be read, so it covers nothing and isn't listed: ${row.id}, “${row.label}”`,
          })
          .pipe(Effect.asVoid);
      }),
    );

  /**
   * Takes away each answer whose agent has ended or been replaced, or whose
   * work is done. It's removed, so work opened again doesn't bring it back.
   */
  const sweep = Effect.gen(function* () {
    const at = DateTime.formatIso(yield* DateTime.now);

    yield* sql`UPDATE standing_answers SET removed_at = ${at}
      WHERE removed_at IS NULL AND (
        (session IS NOT NULL AND EXISTS (
          SELECT 1 FROM sessions AS s
          WHERE (s.id = standing_answers.session AND s.state = 'ended')
            OR s.replaces = standing_answers.session))
        OR (work IS NOT NULL AND EXISTS (
          SELECT 1 FROM work AS w
          WHERE w.id = standing_answers.work AND w.state = 'done'))
      )`;
  }).pipe(Effect.orDie);

  const rows = sql<Row>`SELECT a.*,
      (SELECT title FROM sessions WHERE id = a.session) AS session_title,
      (SELECT title FROM work WHERE id = a.work) AS work_title
    FROM standing_answers AS a
    WHERE a.removed_at IS NULL ORDER BY a.created_at DESC, a.id DESC`;

  const active = sweep.pipe(
    Effect.andThen(rows),
    Effect.orDie,
    Effect.flatMap((rows) => Effect.forEach(rows, read)),
    Effect.map((rows) => rows.flatMap((each) => each ?? [])),
  );

  /** The answer that covers a request, if any. */
  const find = (lasting: Lasting | undefined) =>
    lasting === undefined
      ? Effect.succeed(undefined)
      : active.pipe(
          Effect.map(
            (rows) => rows.find((each) => covers(each, lasting))?.answer,
          ),
        );

  const used = Effect.fnUntraced(function* (id: string) {
    const at = DateTime.formatIso(yield* DateTime.now);

    yield* sql`UPDATE standing_answers SET used_at = ${at} WHERE id = ${id}`.pipe(
      Effect.orDie,
    );
  });

  /** Saves the answer a card's choice asks for. */
  const save = Effect.fnUntraced(function* (input: {
    readonly lasting: Lasting;
    readonly choice: LastingChoice;
    readonly label: string;
    readonly from: "dashboard" | "inbox";
    readonly held: string;
  }) {
    const { lasting, choice } = input;
    const folder = choice === "allow-folder";
    const isExact = folder || choice === "allow-exact";
    const agent = choice === "allow-agent";
    const untilDone = choice === "allow-until-done";
    const untilEnd = agent || untilDone;
    const id = yield* newId("standing");
    const at = DateTime.formatIso(yield* DateTime.now);

    const repos =
      folder || untilEnd
        ? undefined
        : choice === "allow-project" || isExact
          ? [lasting.repository]
          : choice === "allow-work"
            ? workOf(lasting)
            : undefined;

    const reach = folder
      ? "folder"
      : agent
        ? "agent"
        : untilDone
          ? "work"
          : (reaches.get(choice) ?? "repos");

    const exact = isExact ? lasting.exact : undefined;
    const kinds = untilEnd ? lasting.limited : lasting.kinds;

    yield* sql`INSERT INTO standing_answers (
      id, match, action, kinds, hash, shown, resources, folder, reach, repos,
      owner, label, source, held, created_at, machine, session, work
    ) VALUES (
      ${id}, ${isExact ? "exact" : "kind"}, ${lasting.action},
      ${JSON.stringify(isExact ? [] : (kinds ?? []))},
      ${exact?.hash ?? null}, ${exact?.shown ?? null},
      ${exact === undefined ? null : JSON.stringify(exact.resources)},
      ${exact?.folder ?? null}, ${reach},
      ${repos === undefined ? null : JSON.stringify(repos)},
      ${reach === "owner" ? (lasting.repository?.split("/").at(-2) ?? null) : null},
      ${input.label}, ${input.from}, ${input.held}, ${at},
      ${folder ? (lasting.machine ?? null) : null},
      ${agent ? (lasting.session ?? null) : null},
      ${untilDone ? (lasting.work ?? null) : null}
    )`.pipe(Effect.orDie);

    return id;
  });

  const remove = Effect.fnUntraced(function* (id: string) {
    const at = DateTime.formatIso(yield* DateTime.now);

    yield* sql`UPDATE standing_answers SET removed_at = ${at}
      WHERE id = ${id} AND removed_at IS NULL`.pipe(Effect.orDie);
  });

  return {
    find,
    save,
    used,
    remove,
    sweep,
    list: () =>
      active.pipe(Effect.map((rows) => rows.map((each) => each.answer))),
  };
};
