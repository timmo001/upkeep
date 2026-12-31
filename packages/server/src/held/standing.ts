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
import { lastingKinds, mayLast, namedRepository } from "@upkeep/api/held/kinds";
import { redactSecrets } from "@upkeep/api/held/redact";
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

/** The other actions whose resources say all they do. */
const plain = /^(?:external_directory|read|edit|webfetch)$/;

const secretName = /passw|secret|token|api_?key|authorization|cookie/i;

const shownLength = 80;

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

/** The project's folder as `.`, so a worktree or another clone compares alike. */
const relative = (project: string) => {
  const folder = new RegExp(`${RegExp.escape(project)}(?![\\w.-])`, "g");

  return (text: string) => text.replace(folder, ".");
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
  const isShell = action === "shell" || action === "bash";
  const [, namespace, tool, server, mcp] = call.exec(action) ?? [];

  const name = namespace
    ? `${namespace}.${tool}`
    : server && `${server}.${mcp}`;

  // No text or input, no telling what it does
  if (
    directory === undefined ||
    (isShell && command === undefined) ||
    (name !== undefined && input.input === undefined) ||
    (!isShell && name === undefined && !plain.test(action))
  )
    return undefined;

  const project = directory.replace(/(?<=.)\/+$/, "");
  const here = relative(project);
  const folder = here(workdir ?? project);

  const given = input.input ?? null;

  const text = isShell
    ? command
    : name === undefined
      ? ""
      : JSON.stringify(mapped(given, here));

  const hash = yield* sha256HexText(
    JSON.stringify([here(action), text, resources.map(here), folder]),
  ).pipe(Effect.orDie);

  const hidden = () =>
    JSON.stringify(
      mapped(given, (value, key) =>
        secretName.test(key) ? "[redacted]" : redactSecrets(value),
      ),
    );

  const shown = isShell
    ? (command ?? "")
    : name === undefined
      ? `${action} ${resources.join(" ")}`
      : `${name} ${hidden()}`;

  return {
    hash,
    shown: redactSecrets(shown),
    resources: resources.map(redactSecrets),
    folder,
  };
});

/** Nothing when no lasting answer may be offered or matched for a request. */
export const lastingOf = Effect.fnUntraced(function* (
  input: RecordedPermission,
) {
  if (!mayLast(input)) return undefined;

  const named = namedRepository(input);
  const repository = named ?? input.repository;
  const kinds = lastingKinds(input);
  const exact = repository === undefined ? undefined : yield* exactOf(input);

  return {
    action: redactSecrets(input.action),
    ...(repository !== undefined && { repository }),
    workRepos: input.workRepos ?? [],
    ...(kinds !== undefined && {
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

/** The kinds as a label names them: `cd` and `echo` only when alone. */
const named = (kinds: ReadonlyArray<string>) => {
  const names = unique(
    kinds.map((kind) => kind.replace(/^shell /, "").replaceAll(" @", "")),
  );

  const main = names.filter((name) => name !== "cd" && name !== "echo");

  return list((main.length > 0 ? main : names).map(code));
};

const shortened = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();

  return line.length <= shownLength
    ? line
    : `${line.slice(0, shownLength - 1)}\u2026`;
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

  const { repository, kinds, exact } = lasting;
  const what = kinds && named(kinds);

  const covered =
    kinds && list(unique(kinds.map((k) => k.replace(/^shell /, ""))).map(code));

  const offer = (
    to: Array<Choice>,
    id: LastingChoice,
    label: string,
    where: string,
  ) =>
    to.push({
      id,
      label,
      detail: `Covers ${where}, on every machine. It can be removed in Settings.`,
    });

  if (what !== undefined && repository !== undefined)
    offer(
      before,
      "allow-project",
      `Always allow ${what} in ${repository}`,
      `${covered} when asked in ${repository}`,
    );

  if (exact !== undefined && repository !== undefined) {
    // For a folder the exact answer and its kind are the same thing
    if (lasting.action !== "external_directory" || what === undefined)
      offer(
        before,
        "allow-exact",
        `Always allow only ${code(shortened(exact.shown))} in ${repository}`,
        `exactly this command or call, run from the same folder, in ${repository}`,
      );
  }

  if (what === undefined) return { before, after };

  const work = workOf(lasting);

  if (work !== undefined)
    offer(
      before,
      "allow-work",
      `Always allow ${what} in ${list(work)}`,
      `${covered} when asked in ${list(work)}`,
    );

  if (repository !== undefined) {
    const owner = repository.split("/").at(-2);

    offer(
      after,
      "allow-owner",
      `Always allow ${what} in all ${owner} repositories`,
      `${covered} when asked in any ${owner} repository`,
    );
  }

  offer(
    after,
    "allow-everywhere",
    `Always allow ${what} everywhere`,
    `${covered} in every repository and folder, and asks Machines to add it to the global rules`,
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
}

const decode = Schema.decodeUnknownSync(StandingAnswer);

const toStanding = (row: Row): StandingAnswer =>
  decode({
    id: row.id,
    match: row.match,
    action: row.action,
    kinds: JSON.parse(row.kinds),
    ...(row.shown !== null && { shown: row.shown }),
    ...(row.resources !== null && { resources: JSON.parse(row.resources) }),
    ...(row.folder !== null && { folder: row.folder }),
    reach: row.reach,
    ...(row.repos !== null && { repos: JSON.parse(row.repos) }),
    ...(row.owner !== null && { owner: row.owner }),
    label: row.label,
    from: row.source,
    ...(row.held !== null && { held: row.held }),
    at: row.created_at,
    ...(row.used_at !== null && { used: row.used_at }),
  });

/** Whether an answer is for the request's repository. */
const reachesIt = (row: Row, repository: string | undefined) => {
  if (row.reach === "everywhere") return true;

  if (repository === undefined) return false;

  if (row.reach === "owner") return repository.split("/").at(-2) === row.owner;

  const repos: ReadonlyArray<string> = JSON.parse(row.repos ?? "[]");

  return repos.includes(repository);
};

/** Whether an answer in force lets a request through. */
const covers = (row: Row, lasting: Lasting) => {
  if (!reachesIt(row, lasting.repository)) return false;

  if (row.match === "exact") return row.hash === lasting.exact?.hash;

  const kinds: ReadonlyArray<string> = JSON.parse(row.kinds);

  return lasting.kinds?.every((kind) => kinds.includes(kind)) === true;
};

export const make = (sql: SqlClient.SqlClient) => {
  const active = sql<Row>`SELECT * FROM standing_answers
    WHERE removed_at IS NULL ORDER BY created_at DESC, id DESC`.pipe(
    Effect.orDie,
  );

  /** The answer that covers a request, if any. */
  const find = (lasting: Lasting | undefined) =>
    lasting === undefined
      ? Effect.succeed(undefined)
      : active.pipe(
          Effect.map((rows) => {
            const row = rows.find((each) => covers(each, lasting));

            return row && toStanding(row);
          }),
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
    const isExact = choice === "allow-exact";
    const id = yield* newId("standing");
    const at = DateTime.formatIso(yield* DateTime.now);

    const repos =
      choice === "allow-project" || isExact
        ? [lasting.repository]
        : choice === "allow-work"
          ? workOf(lasting)
          : undefined;

    const reach = reaches.get(choice) ?? "repos";

    const exact = isExact ? lasting.exact : undefined;

    yield* sql`INSERT INTO standing_answers (
      id, match, action, kinds, hash, shown, resources, folder, reach, repos,
      owner, label, source, held, created_at
    ) VALUES (
      ${id}, ${isExact ? "exact" : "kind"}, ${lasting.action},
      ${JSON.stringify(isExact ? [] : (lasting.kinds ?? []))},
      ${exact?.hash ?? null}, ${exact?.shown ?? null},
      ${exact === undefined ? null : JSON.stringify(exact.resources)},
      ${exact?.folder ?? null}, ${reach},
      ${repos === undefined ? null : JSON.stringify(repos)},
      ${reach === "owner" ? (lasting.repository?.split("/").at(-2) ?? null) : null},
      ${input.label}, ${input.from}, ${input.held}, ${at}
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
    list: () => active.pipe(Effect.map((rows) => rows.map(toStanding))),
  };
};
