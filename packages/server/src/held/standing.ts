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
import { redactSecrets } from "@upkeep/api/held/redact";
import type * as Log from "@upkeep/api/log/Service";
import { DateTime, Effect, Predicate, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { newId } from "../store/ids.ts";
import { sha256HexText } from "../tokens/hash.ts";

const isFields = Schema.is(Schema.Record(Schema.String, Schema.Json));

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

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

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

  const hidden = () =>
    JSON.stringify(
      mapped(given, (value, key) =>
        secretName.test(key) ? "[redacted]" : redactSecrets(value),
      ),
    );

  const shown = shell
    ? (command ?? "")
    : name === undefined
      ? `${action} ${resources.join(" ")}`
      : `${name} ${hidden()}`;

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
  const repository = named ?? input.repository;

  const facts = {
    action: redactSecrets(input.action),
    ...(repository !== undefined && { repository }),
    machine: input.machine,
    workRepos: input.workRepos ?? [],
  };

  if (!mayLast(input))
    return { ...facts, why: whyNoLasting(input) } satisfies Lasting;

  const kinds = lastingKinds(input);
  const exact = yield* exactOf(input);

  return {
    ...facts,
    why: whyNoLasting(input),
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

/** The kinds a label names, and those it leaves out: `cd` and `echo` beside others. */
const named = (kinds: ReadonlyArray<string>) => {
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

const shortened = (text: string) => {
  // A line break ends a command, so it shows rather than running two together
  const line = text
    .trim()
    .replace(/\s*\n\s*/g, " \u21b5 ")
    .replace(/\s+/g, " ");

  return line.length <= shownLength
    ? line
    : `${line.slice(0, shownLength - 1)}\u2026`;
};

/** What an answer covers beyond its label, on the card and in Settings alike. */
const detailOf = (match: string, action: string, also: string | undefined) => {
  if (match === "exact") return plain.get(action) ?? exactOnly;

  // For a folder the exact answer and its kind are the same thing
  return action === "external_directory"
    ? "Access to that folder and all in it, whatever is run there."
    : also;
};

/** An answer for one folder says which, as its label says only "this folder". */
const folderDetail = (action: string, folder: string, machine: string) =>
  `${(plain.get(action) ?? exactOnly).replace(
    "the same folder",
    () => `${code(folder)} on ${machine}`,
  )}`;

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

  const { repository, kinds, exact } = lasting;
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
      `Always allow only ${code(shortened(exact.shown))} in ${repository}`,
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
        : `Always allow only ${code(shortened(exact.shown))} in this folder`,
      folderDetail(lasting.action, exact.folder, lasting.machine),
    );

  if (what === undefined) return { before, after };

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
}

const decode = Schema.decodeUnknownSync(StandingAnswer);

const toStanding = (row: Row): StandingAnswer => {
  const kinds: ReadonlyArray<string> = JSON.parse(row.kinds);
  const folder = row.reach === "folder";

  const detail = folder
    ? folderDetail(row.action, row.folder ?? "", row.machine ?? "")
    : detailOf(row.match, row.action, named(kinds).also);

  return decode({
    id: row.id,
    match: row.match,
    action: row.action,
    kinds,
    ...(row.shown !== null && { shown: row.shown }),
    ...(row.resources !== null && { resources: JSON.parse(row.resources) }),
    ...(row.folder !== null && { folder: row.folder }),
    // A literal older dashboards don't know would lose them the whole list
    reach: folder ? "repos" : row.reach,
    ...(folder && { machine: row.machine }),
    ...(row.repos !== null && { repos: JSON.parse(row.repos) }),
    ...(row.owner !== null && { owner: row.owner }),
    label: row.label,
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

/** Whether an answer is for the request's repository, or for its folder's machine. */
const reachesIt = (saved: Saved, lasting: Lasting) => {
  const { reach, repos, machine } = saved.answer;
  const { repository } = lasting;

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

  const { kinds } = saved.answer;
  const asked = lasting.kinds ?? [];

  // `every` of nothing is true, so no kinds is never covered
  return asked.length > 0 && asked.every((kind) => kinds.includes(kind));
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

  const active = sql<Row>`SELECT * FROM standing_answers
    WHERE removed_at IS NULL ORDER BY created_at DESC, id DESC`.pipe(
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
    const id = yield* newId("standing");
    const at = DateTime.formatIso(yield* DateTime.now);

    const repos = folder
      ? undefined
      : choice === "allow-project" || isExact
        ? [lasting.repository]
        : choice === "allow-work"
          ? workOf(lasting)
          : undefined;

    const reach = folder ? "folder" : (reaches.get(choice) ?? "repos");

    const exact = isExact ? lasting.exact : undefined;

    yield* sql`INSERT INTO standing_answers (
      id, match, action, kinds, hash, shown, resources, folder, reach, repos,
      owner, label, source, held, created_at, machine
    ) VALUES (
      ${id}, ${isExact ? "exact" : "kind"}, ${lasting.action},
      ${JSON.stringify(isExact ? [] : (lasting.kinds ?? []))},
      ${exact?.hash ?? null}, ${exact?.shown ?? null},
      ${exact === undefined ? null : JSON.stringify(exact.resources)},
      ${exact?.folder ?? null}, ${reach},
      ${repos === undefined ? null : JSON.stringify(repos)},
      ${reach === "owner" ? (lasting.repository?.split("/").at(-2) ?? null) : null},
      ${input.label}, ${input.from}, ${input.held}, ${at},
      ${folder ? (lasting.machine ?? null) : null}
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
    list: () =>
      active.pipe(Effect.map((rows) => rows.map((each) => each.answer))),
  };
};
