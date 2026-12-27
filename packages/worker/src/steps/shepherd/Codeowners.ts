/**
 * A repository's CODEOWNERS file, read as GitHub reads it: who owns the files
 * a pull request changes. Shepherd trusts them only where GitHub won't say who
 * can write to the repository, so the file always comes from the base branch,
 * never the pull request's own, and anything that can't be read owns nothing.
 */
import { Api, type GitHubError } from "@timmo001/effect-gh";
import { Effect, Option, Schema } from "effect";
import { githubFailure } from "../../runtime/GitHub.ts";

interface Rule {
  readonly pattern: RegExp;
  /** Logins, lowercased. */
  readonly users: ReadonlyArray<string>;
  /** Teams as `org/team`, lowercased. */
  readonly teams: ReadonlyArray<string>;
}

const segment = (text: string) =>
  text
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*+/g, "[^/]*")
    .replace(/\?/g, "[^/]");

/** A CODEOWNERS pattern, which follows gitignore's rules for paths. */
const matcher = (pattern: string) => {
  const directory = pattern.endsWith("/");
  const trimmed = pattern.replace(/\/+$/, "");
  const parts = trimmed.replace(/^\//, "").split("/");
  const last = parts.at(-1);

  const body = parts
    .map((part, index) => {
      const end = index === parts.length - 1;

      if (part === "**") return end ? ".*" : "(?:[^/]+/)*";

      return end ? segment(part) : `${segment(part)}/`;
    })
    .join("");

  // Naming a directory takes in what's under it, but `docs/*` only its files
  const under = directory
    ? "/.*"
    : last === "*" || last === "**"
      ? ""
      : "(?:/.*)?";

  return new RegExp(
    `^${trimmed.includes("/") ? "" : "(?:.*/)?"}${body}${under}$`,
  );
};

/** The rules of a CODEOWNERS file, in its order. */
export const parseCodeowners = (text: string): ReadonlyArray<Rule> =>
  text.split("\n").flatMap((line) => {
    const words = line.trim().split(/(?<!\\)\s+/);
    const comment = words.findIndex((word) => word.startsWith("#"));

    const [pattern, ...owners] =
      comment === -1 ? words : words.slice(0, comment);

    // A section header, as some other hosts write them, is no rule
    if (
      pattern === undefined ||
      pattern === "" ||
      pattern.startsWith("[") ||
      pattern.startsWith("^[")
    )
      return [];

    const named = owners
      .filter((owner) => owner.startsWith("@"))
      .map((owner) => owner.slice(1).toLowerCase());

    return [
      {
        pattern: matcher(pattern.replace(/\\ /g, " ")),
        users: named.filter((owner) => !owner.includes("/")),
        teams: named.filter((owner) => owner.includes("/")),
      },
    ];
  });

/**
 * Who owns any of the files. The last rule matching a file wins, so one
 * without owners leaves it unowned.
 */
export const ownersFor = (
  rules: ReadonlyArray<Rule>,
  files: ReadonlyArray<string>,
) => {
  const matched = files.flatMap((file) => {
    const rule = rules.findLast((each) => each.pattern.test(file));

    return rule === undefined ? [] : [rule];
  });

  return {
    users: new Set(matched.flatMap((rule) => rule.users)),
    teams: new Set(matched.flatMap((rule) => rule.teams)),
  };
};

/** Where GitHub looks for the file, in its order. */
const places = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/**
 * Whether GitHub may answer on a later try, such as past a rate limit or an
 * outage. A verdict on someone is kept, so such a failure fails the read
 * instead of standing as a no.
 */
export const temporary = (error: GitHubError) =>
  githubFailure("shepherd", error).transient;

const readRules = Effect.fnUntraced(function* (repo: string, base: string) {
  for (const place of places) {
    const text = yield* Api.text({
      endpoint: `repos/${repo}/contents/${place}?ref=${encodeURIComponent(base)}`,
      method: "GET",
      headers: { accept: "application/vnd.github.raw+json" },
    }).pipe(
      Effect.map(Option.some),
      Effect.catchTag("GitHubHttpError", (error) =>
        error.status === 404
          ? Effect.succeed(Option.none<string>())
          : Effect.fail(error),
      ),
    );

    if (Option.isSome(text)) return parseCodeowners(text.value);
  }

  return [];
});

const Members = Schema.Array(Schema.Struct({ login: Schema.String }));

/** A team's members, or none when GitHub won't say, such as a secret team's. */
const membersOf = (org: string, team: string) =>
  Api.json(
    {
      endpoint: `orgs/${org}/teams/${encodeURIComponent(team)}/members?per_page=100`,
      method: "GET",
    },
    Members,
  ).pipe(
    Effect.map((members) =>
      members.map((member) => member.login.toLowerCase()),
    ),
    Effect.catchIf(
      (error) => !temporary(error),
      () => Effect.succeed<Array<string>>([]),
    ),
  );

/** The logins, lowercased, that own any of the files on the base branch. */
export const codeOwners = Effect.fnUntraced(
  function* (repo: string, base: string, files: ReadonlyArray<string>) {
    const { users, teams } = ownersFor(yield* readRules(repo, base), files);
    const [owner = ""] = repo.toLowerCase().split("/");

    // Only a team of the repository's own organisation can own its code
    const members = yield* Effect.forEach(
      [...teams].filter((each) => each.startsWith(`${owner}/`)),
      (each) => membersOf(owner, each.slice(owner.length + 1)),
    );

    const owners: ReadonlySet<string> = new Set([...users, ...members.flat()]);

    return owners;
  },
  // A file that can't be read might outrank the next place, so look no further
  Effect.catchIf(
    (error) => !temporary(error),
    (error) =>
      Effect.logWarning(`Couldn't read CODEOWNERS: ${error.message}`).pipe(
        Effect.as<ReadonlySet<string>>(new Set()),
      ),
  ),
);
