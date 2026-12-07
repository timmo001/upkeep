/**
 * Spotting a change in a source a repository follows, one link at a time,
 * cheaply: a GitHub repository's latest release or newest matching tag, a
 * feed's newest entry, or a hash of a page's text, or of one section of it,
 * with its markup stripped so a layout change doesn't count.
 */
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { HttpClient } from "effect/http";
import { type Follow, latest, type Source } from "./jobs/drift";

export class SourceError extends Schema.TaggedError<SourceError>()(
  "SourceError",
  { message: Schema.String },
) {}

const githubRepository =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;

/** How a link's change is spotted: the source's `follow`, or a guess from the link. */
export const followOf = (source: Source, link: string): Follow => {
  if (source.follow !== undefined) return source.follow;

  if (githubRepository.test(link))
    return source.tags === undefined ? "release" : "tags";

  return /(\.xml|\.atom|\.rss|\/feed\/?|\/rss\/?)$/i.test(link)
    ? "feed"
    : "page";
};

/** The `owner/name` a GitHub link points at. */
const repositoryOf = (link: string) => githubRepository.exec(link)?.[1];

/** Text without scripts, styles, tags or runs of whitespace. */
export const plainText = (html: string) =>
  html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The part of a page under the heading whose text contains `heading`, up to
 * the next heading at the same level or above, as plain text. Undefined when
 * no heading matches.
 */
export const sectionOf = (html: string, heading: string) => {
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
  const wanted = heading.trim().toLowerCase();

  const index = headings.findIndex((match) =>
    plainText(match[2] ?? "")
      .toLowerCase()
      .includes(wanted),
  );

  const start = headings[index];

  if (start === undefined) return undefined;

  const level = Number(start[1]);
  const from = (start.index ?? 0) + start[0].length;

  const next = headings
    .slice(index + 1)
    .find((match) => Number(match[1]) <= level);

  return plainText(html.slice(from, next?.index ?? html.length));
};

/** A short hash that changes when the text does. */
export const hashOf = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The id of a feed's newest entry: the first Atom entry or RSS item. */
export const newestEntry = (feed: string) => {
  const entry = /<(entry|item)\b[\s\S]*?<\/\1>/i.exec(feed)?.[0];

  if (entry === undefined) return undefined;

  const id =
    /<id>([\s\S]*?)<\/id>/i.exec(entry)?.[1] ??
    /<guid\b[^>]*>([\s\S]*?)<\/guid>/i.exec(entry)?.[1] ??
    /<link\b[^>]*href="([^"]+)"/i.exec(entry)?.[1] ??
    /<link>([\s\S]*?)<\/link>/i.exec(entry)?.[1];

  return id?.trim();
};

const fetchText = (link: string) =>
  HttpClient.get(link, {
    headers: { "user-agent": "upkeep-sources", accept: "*/*" },
  }).pipe(
    Effect.filterOrFail(
      (response) => response.status < 400,
      (response) =>
        new SourceError({ message: `${link} answered ${response.status}` }),
    ),
    Effect.flatMap((response) => response.text),
    Effect.timeout("30 seconds"),
    Effect.mapError((cause) =>
      cause instanceof SourceError
        ? cause
        : new SourceError({
            message: `Couldn't read ${link}: ${String(cause)}`,
          }),
    ),
  );

interface Options {
  readonly cwd: string;
  readonly trusted: string;
}

/** What a link shows now: a tag, a feed entry's id, or a hash of its text. */
export const seen = Effect.fnUntraced(function* (
  source: Source,
  link: string,
  options: Options,
) {
  const follow = followOf(source, link);

  if (follow === "release" || follow === "tags") {
    const repo = repositoryOf(link);

    if (repo === undefined)
      return yield* new SourceError({
        message: `${link} isn't a GitHub repository, so it has no ${follow === "release" ? "releases" : "tags"} to follow`,
      });

    return yield* latest(
      follow === "release" ? { repo } : { repo, tags: source.tags ?? "" },
      options,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new SourceError({
            message: `Couldn't read ${repo}'s ${follow === "release" ? "latest release" : "tags"}: ${String(cause)}`,
          }),
      ),
    );
  }

  const text = yield* fetchText(link);

  if (follow === "feed") {
    const entry = newestEntry(text);

    if (entry === undefined)
      return yield* new SourceError({ message: `${link} has no feed entries` });

    return entry;
  }

  if (source.section === undefined) return hashOf(plainText(text));

  const section = sectionOf(text, source.section);

  if (section === undefined)
    return yield* new SourceError({
      message: `${link} has no heading containing "${source.section}"`,
    });

  return hashOf(section);
});
