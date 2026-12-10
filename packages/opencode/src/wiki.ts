/**
 * The wiki for any OpenCode session, not only Upkeep's runs: the agent is
 * told the summary and decisions of its repository's wiki page when the
 * session starts, and after it pushes it's reminded to file what it settled
 * with `wiki_add`. Upkeep's own runs get both through their prompts too.
 */
import { Effect, Option, Schema } from "effect";
import { runCommand, runUpkeep } from "./upkeep";

const Page = Schema.Struct({ path: Schema.String, body: Schema.String });

type Page = typeof Page.Type;

const decodePage = Schema.decodeUnknownEffect(Schema.fromJsonString(Page));

/** Decisions longer than this are given by their headings only. */
const decisionsLimit = 4000;

/** The `owner/name` of a GitHub remote's URL, over SSH or HTTPS. */
export const repoOf = (url: string) => {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
    url.trim(),
  );

  return match === null ? null : `${match[1]}/${match[2]}`;
};

const remote = (directory: string, name: string) =>
  runCommand("git", ["-C", directory, "remote", "get-url", name], {
    timeout: "5 seconds",
  }).pipe(
    Effect.map(repoOf),
    Effect.orElseSucceed(() => null),
  );

/** The repositories a checkout works on: its upstream first, as a fork's is. */
const reposOf = (directory: string) =>
  Effect.all([remote(directory, "upstream"), remote(directory, "origin")]).pipe(
    Effect.map((repos) => [...new Set(repos.filter((repo) => repo !== null))]),
  );

const pageOf = (repo: string) =>
  runUpkeep(["agent", "call", "wiki_page"], {
    stdin: JSON.stringify({ path: `repos/${repo}` }),
    timeout: "15 seconds",
  }).pipe(Effect.flatMap(decodePage), Effect.option);

/**
 * What the agent is told of a repository's page: its summary, and its
 * decisions in full or, when they run long, by their headings.
 */
export const brief = (repo: string, page: Page) => {
  const sections = page.body.split(/\n(?=## )/);

  const summary =
    sections.find((section) => section.startsWith("## Summary")) ??
    sections[0] ??
    "";

  const decisions = sections.find((section) => /^## Decisions\b/.test(section));

  const headings = (decisions ?? "")
    .split("\n")
    .filter((line) => line.startsWith("### "))
    .map((line) => `- ${line.slice(4)}`);

  const shown =
    decisions === undefined
      ? null
      : decisions.length <= decisionsLimit || headings.length === 0
        ? decisions.trim()
        : [
            "## Decisions",
            "Too long to give here in full. The decisions, by heading:",
            headings.join("\n"),
          ].join("\n\n");

  return [
    `Upkeep's wiki has a page on ${repo}, \`${page.path}\`. Its summary${shown === null ? "" : " and decisions"} follow. Read the whole page with Upkeep's \`wiki_page\` operation before you change anything. Follow the decisions it records, and ask before going against one.`,
    summary.trim(),
    shown,
  ]
    .filter((part) => part !== null && part !== "")
    .join("\n\n");
};

/**
 * What the agent in a session at `directory` is told of the wiki: the brief
 * of the first of its repositories with a page, or nothing.
 */
export const briefFor = (directory: string) =>
  Effect.gen(function* () {
    for (const repo of yield* reposOf(directory)) {
      const page = yield* pageOf(repo);

      if (Option.isSome(page)) return { repo, text: brief(repo, page.value) };
    }

    return null;
  });

const PushInput = Schema.Struct({
  code: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
});

/** The fields of a tool call's input that say whether it pushed. */
export const decodePushInput = (input: typeof Schema.Unknown.Type) =>
  Option.getOrElse(Schema.decodeUnknownOption(PushInput)(input), () => ({
    code: undefined,
    command: undefined,
  }));

/**
 * Whether a tool call pushed: `dot.git_commit` with `push: true` in a Code
 * Mode script, or `dot git commit --push` or `git push` in the shell.
 */
export const pushed = (
  tool: string,
  { code, command }: typeof PushInput.Type,
) => {
  if (tool === "execute")
    return /git_commit\s*\(\s*\{[^}]*\bpush\s*:\s*true/.test(code ?? "");

  if (tool === "shell" || tool === "bash")
    return /\bdot\s+git\s+commit\b[^\n]*--push|\bgit\s+push\b/.test(
      command ?? "",
    );

  return false;
};

/** The note after a push, asking the agent to file what it settled. */
export const pushNote = (repo: string | null) => {
  const about = repo ?? "the repository";

  return `You pushed. If this session settled a decision on ${about}, or learned something lasting about it that its wiki page doesn't say yet, file it now with Upkeep's \`wiki_add\` operation (about: "${repo ?? "owner/name"}", one finding per entry, with links). Leave out what the page already says and anything only about this session. Otherwise carry on, and don't mention this note.`;
};
