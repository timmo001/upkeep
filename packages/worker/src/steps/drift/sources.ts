/**
 * Sources: outside things a repository follows, such as specs, design systems
 * and docs, listed in its `tooling.yml`. This spots a change in one, a link
 * at a time and cheaply: a GitHub repository's latest release or newest
 * matching tag, a feed's newest entry, or a hash of a page's text, or of one
 * section of it, with its markup stripped so a layout change doesn't count.
 * The pure rules, lifted from the old `Sources.ts`, are separate from the
 * reads, and from the planner that keeps what was last seen, decides which
 * changes this run takes (at most `sourcesPerRun`, oldest change first) and
 * leaves the rest, their cursors unmoved, for the next.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient } from "effect/http";
import { failure, RepoProblem } from "./Problem.ts";
import { latest } from "./releases.ts";
import type { Follow, Source } from "./tooling.ts";

const githubRepository =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;

/** How a link's change is spotted: the source's `follow`, or a guess from the link. */
export const followOf = (
  source: Pick<Source, "follow" | "tags">,
  link: string,
): Follow => {
  if (source.follow !== undefined) return source.follow;

  if (githubRepository.test(link))
    return source.tags === undefined ? "release" : "tags";

  return /(\.xml|\.atom|\.rss|\/feed\/?|\/rss\/?)$/i.test(link)
    ? "feed"
    : "page";
};

/** The `owner/name` a GitHub link points at. */
const repositoryOf = (link: string) =>
  Schema.decodeUnknownOption(RepoSlug)(githubRepository.exec(link)?.[1]);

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
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;

    const hex = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(text),
    );

    return hex.slice(0, 16);
  }).pipe(Effect.provide(Digest.layerWebCrypto), Effect.orDie);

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

/**
 * A link's body. A 4xx is the repository's own problem (its link is wrong);
 * a 5xx, a timeout or a lost connection will pass.
 */
const fetchText = Effect.fn("drift.sources.fetch")(function* (link: string) {
  const lost = (cause: { readonly message: string }) =>
    failure(`Couldn't read ${link}: ${cause.message}`, true);

  const response = yield* HttpClient.get(link, {
    headers: { "user-agent": "upkeep-sources", accept: "*/*" },
  }).pipe(Effect.timeout("30 seconds"), Effect.mapError(lost));

  if (response.status >= 500)
    return yield* failure(`${link} answered ${response.status}`, true);

  if (response.status >= 400)
    return yield* new RepoProblem({
      message: `${link} answered ${response.status}`,
    });

  return yield* response.text.pipe(Effect.mapError(lost));
});

/** What a link shows now: a tag, a feed entry's id, or a hash of its text. */
export const seen = Effect.fn("drift.sources.seen")(function* (
  source: Source,
  link: string,
) {
  const follow = followOf(source, link);

  if (follow === "release" || follow === "tags") {
    const repo = repositoryOf(link);

    if (Option.isNone(repo))
      return yield* new RepoProblem({
        message: `${link} isn't a GitHub repository, so it has no ${follow === "release" ? "releases" : "tags"} to follow`,
      });

    return yield* latest({
      repo: repo.value,
      ...(follow === "tags" && { tags: source.tags ?? "" }),
    });
  }

  const text = yield* fetchText(link);

  if (follow === "feed") {
    const entry = newestEntry(text);

    if (entry === undefined)
      return yield* new RepoProblem({ message: `${link} has no feed entries` });

    return entry;
  }

  if (source.section === undefined) return yield* hashOf(plainText(text));

  const section = sectionOf(text, source.section);

  if (section === undefined)
    return yield* new RepoProblem({
      message: `${link} has no heading containing "${source.section}"`,
    });

  return yield* hashOf(section);
});

/** What each link of a source showed, by link. */
export const Values = Schema.Record(Schema.String, Schema.String);

export type Values = typeof Values.Type;

/** What drift remembers of one source: what it last showed, and when a change was first noticed. */
export const SourceState = Schema.Struct({
  values: Values,
  changedAt: Schema.optionalKey(Schema.Number),
});

export interface SourceState extends Schema.Schema.Type<typeof SourceState> {}

/** A repository's sources' state, by source name. */
export const SourcesState = Schema.Record(Schema.String, SourceState);

export type SourcesState = typeof SourcesState.Type;

/** What a `sources` finding carries: what to look for, where, and what the links showed before and now. */
export const SourceData = Schema.Struct({
  source: Schema.String,
  look: Schema.Array(Schema.String),
  links: Schema.Array(Schema.String),
  from: Schema.String,
  to: Schema.String,
  /** What each link shows now, which `act` makes the new cursor. */
  values: Values,
});

export interface SourceData extends Schema.Schema.Type<typeof SourceData> {}

export const decodeSourceData = Schema.decodeUnknownOption(SourceData);

export const encodeSourceData = Schema.encodeSync(SourceData);

/** The values as the line a finding shows: the value alone for one link, else one `link: value` line each. */
export const show = (values: Values) => {
  const entries = Object.entries(values);

  return entries.length === 1
    ? (entries[0]?.[1] ?? "")
    : entries.map(([link, value]) => `${link}: ${value}`).join("\n");
};

/** Whether any link shows something other than before; a link with no earlier value counts. */
export const differs = (from: Values, to: Values) =>
  Object.entries(to).some(([link, value]) => from[link] !== value);

/** What a source did this run: nothing, a first sight to seed, or a change. */
export type Seen =
  | { readonly kind: "same" }
  | { readonly kind: "seed" }
  | { readonly kind: "changed"; readonly changedAt: number };

/**
 * Compares what a source shows now with its cursor. No cursor seeds it, with
 * no finding. A change keeps the time it was first noticed, so the oldest is
 * taken first.
 */
export const compare = (
  now: number,
  state: SourceState | undefined,
  current: Values,
): Seen => {
  if (state === undefined) return { kind: "seed" };

  return differs(state.values, current)
    ? { kind: "changed", changedAt: state.changedAt ?? now }
    : { kind: "same" };
};

/**
 * The cursor a source keeps after a look. A first sight seeds it. A change
 * keeps what it showed before, until `act` moves it, and when it was first
 * noticed. A source back at its remembered value forgets that time, so a later
 * change isn't dated from an old one.
 */
export const cursorAfter = (
  before: SourceState | undefined,
  current: Values,
  seen: Seen,
): SourceState => {
  switch (seen.kind) {
    case "seed":
      return { values: current };
    case "same":
      return { values: before?.values ?? current };
    case "changed":
      return {
        values: before?.values ?? current,
        changedAt: seen.changedAt,
      };
  }
};

export interface Change {
  readonly repo: string;
  readonly name: string;
  readonly changedAt: number;
}

/** At most `limit` changes, the oldest first; ties go by repository and name. */
export const oldest = <C extends Change>(
  changes: ReadonlyArray<C>,
  limit: number,
) =>
  changes
    .toSorted(
      (a, b) =>
        a.changedAt - b.changedAt ||
        a.repo.localeCompare(b.repo) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, Math.max(0, limit));
