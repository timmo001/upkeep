/**
 * `tooling.yml`: the file at a repository's root that records the releases of
 * the tools it wraps, configures or forks (`tools`) and the outside sources
 * it follows, such as specs and docs (`sources`). A pure module lifted from
 * the old drift job. `decode` refuses a tool that isn't `owner/name`, is
 * listed twice or has an invalid `tags` pattern, and a source with no name,
 * no links, a link that isn't https, nothing to look for or an invalid
 * pattern. `recordReviewed` rewrites one tool's `reviewed` line and leaves
 * the rest as written, comments included.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Option, Result, Schema } from "effect";
import * as YAML from "yaml";

export const toolingFile = "tooling.yml";

export class ToolingInvalid extends Schema.TaggedError<ToolingInvalid>()(
  "ToolingInvalid",
  { message: Schema.String },
) {}

/** One tool the repository depends on, with the release last reviewed. */
export const Tool = Schema.Struct({
  /** GitHub repository whose releases are followed. */
  repo: RepoSlug,
  /** Release tag last reviewed. */
  reviewed: Schema.String,
  /** Follow the newest tag matching this pattern, not the latest release. */
  tags: Schema.optionalKey(Schema.String),
  /** Follow prereleases too, read from the repository's tags. */
  prereleases: Schema.optionalKey(Schema.Boolean),
  /** Command run with the tag to refresh what the repository derives. */
  update: Schema.optionalKey(Schema.String),
  /** Files a pin move touches; any other change needs a review. */
  pins: Schema.optionalKey(Schema.Array(Schema.String)),
  /** One line on what to review. */
  review: Schema.optionalKey(Schema.String),
});

export interface Tool extends Schema.Schema.Type<typeof Tool> {}

/** How a source's change is spotted. */
export const Follow = Schema.Literals(["release", "tags", "feed", "page"]);

export type Follow = typeof Follow.Type;

/**
 * Something outside the repository it keeps up with, such as a spec, a design
 * system or a tool's docs, which an agent reads against the repository with
 * `look`.
 */
export const Source = Schema.Struct({
  /** What it's called, such as `WCAG 2.2`: the wiki page it feeds. */
  name: Schema.String,
  links: Schema.Array(Schema.String),
  /** How a change is spotted; guessed from each link when missing. */
  follow: Schema.optionalKey(Follow),
  /** For `tags`: the newest tag matching this pattern. */
  tags: Schema.optionalKey(Schema.String),
  /** For `page`: the heading whose section is watched, not the whole page. */
  section: Schema.optionalKey(Schema.String),
  /** What to look for, in plain words. */
  look: Schema.Array(Schema.String),
});

export interface Source extends Schema.Schema.Type<typeof Source> {}

/** Fields tooling-drift's pull requests used are allowed and ignored. */
const ToolingFile = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Tool)),
  sources: Schema.optionalKey(Schema.Array(Source)),
});

export interface Tooling {
  readonly tools: ReadonlyArray<Tool>;
  readonly sources: ReadonlyArray<Source>;
}

const invalid = (message: string) =>
  new ToolingInvalid({ message: `${toolingFile}: ${message}` });

const firstLine = (text: string) => text.split("\n")[0] ?? text;

/** Whether a string is a regular expression. */
export const validPattern = (pattern: string) =>
  Option.isSome(Option.liftThrowable(() => new RegExp(pattern))());

const problemWith = (
  tools: ReadonlyArray<Tool>,
  sources: ReadonlyArray<Source>,
) => {
  const seen = new Set<string>();

  for (const tool of tools) {
    if (tool.tags !== undefined && !validPattern(tool.tags))
      return `${tool.repo} tags ${JSON.stringify(tool.tags)} isn't a valid pattern`;

    if (seen.has(tool.repo.toLowerCase()))
      return `${tool.repo} is listed more than once`;

    seen.add(tool.repo.toLowerCase());
  }

  const names = new Set<string>();

  for (const source of sources) {
    const problem =
      source.name.trim() === ""
        ? "a source has no name"
        : names.has(source.name.toLowerCase())
          ? `${source.name} is listed more than once`
          : source.links.length === 0
            ? `${source.name} has no links`
            : source.look.length === 0
              ? `${source.name} says nothing to look for`
              : source.links.some((link) => !link.startsWith("https://"))
                ? `${source.name} has a link that isn't https`
                : source.tags !== undefined && !validPattern(source.tags)
                  ? `${source.name} tags ${JSON.stringify(source.tags)} isn't a valid pattern`
                  : undefined;

    if (problem !== undefined) return problem;

    names.add(source.name.toLowerCase());
  }

  return undefined;
};

/** Decodes `tooling.yml`, refusing malformed or repeated entries. An empty file follows nothing. */
export const decode = (text: string): Result.Result<Tooling, ToolingInvalid> =>
  Result.try({
    try: () => YAML.parse(text, { logLevel: "error" }) ?? {},
    catch: (cause) =>
      invalid(
        `isn't valid YAML: ${cause instanceof Error ? firstLine(cause.message) : String(cause)}`,
      ),
  }).pipe(
    Result.flatMap((value) =>
      Schema.decodeUnknownResult(ToolingFile)(value).pipe(
        Result.mapError((error) =>
          invalid(
            `doesn't match the expected shape: ${firstLine(error.message)}`,
          ),
        ),
      ),
    ),
    Result.flatMap((file) => {
      const tools = file.tools ?? [];
      const sources = file.sources ?? [];
      const problem = problemWith(tools, sources);

      return problem === undefined
        ? Result.succeed({ tools, sources })
        : Result.fail(invalid(problem));
    }),
  );

const sameRepository = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

/** Quotes a tag YAML would read as something else, such as 20261028.0. */
const yamlTag = (tag: string) => {
  const parsed = Result.try({
    try: () => YAML.parse(tag, { logLevel: "error" }),
    catch: () => tag,
  });

  return Result.isSuccess(parsed) && parsed.success === tag
    ? tag
    : JSON.stringify(tag);
};

/**
 * Rewrites one tool's `reviewed` line and leaves everything else as written,
 * comments included. Returns the text unchanged when the tool is absent.
 */
export const recordReviewed = (text: string, repo: string, tag: string) => {
  let current: string | undefined;

  return text
    .split("\n")
    .map((line) => {
      const start = /^\s*-\s*repo:\s*(?<repo>.*?)\s*$/.exec(line)?.groups?.repo;

      if (start !== undefined) {
        current = start.replace(/^"|"$/g, "");

        return line;
      }

      const prefix = /^(?<prefix>\s+reviewed:\s*).*$/.exec(line)?.groups
        ?.prefix;

      return prefix !== undefined &&
        current !== undefined &&
        sameRepository(current, repo)
        ? `${prefix}${yamlTag(tag)}`
        : line;
    })
    .join("\n");
};
