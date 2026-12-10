/**
 * What an agent in one of Upkeep's runs is told of the wiki, and the entries
 * it sends back. It reads the pages straight from the notes vault; it sends
 * entries as a fenced `wiki` block of JSON in what it says last, which this
 * files with the run, so the agent needs nothing but the worker to reach the
 * server, as with standing notes.
 */
import { Api, type Domain } from "@upkeep/api";
import { Effect, Option, Result, Schema } from "effect";
import { Yaml } from "effect/encoding";
import { reason } from "./Failure";
import { Reporter } from "./Reporter";
import * as RunLog from "./RunLog";

/** The text of a fenced block in what the agent said, such as ```wiki. */
export const fenced = (said: string | null, name: string) =>
  new RegExp(
    String.raw`^\`\`\`${name}[ \t]*\n([\s\S]*?)\n\`\`\`[ \t]*$`,
    "m",
  ).exec(said ?? "")?.[1];

/**
 * How the agent reads the wiki and sends what it learned. `pages` names the
 * pages most likely to cover the work, such as `sources/wcag-2-2`.
 */
export const prompt = (pages: ReadonlyArray<string> = []) =>
  [
    'Upkeep\'s wiki keeps what\'s known about each repository, its layout, architecture, conventions, tooling and quirks under `repos/<owner>/<name>`, and what\'s been learned from the outside sources they use, such as libraries, platforms, specs, design systems, tools and devices, under `sources/`, with the decisions made on them. Using it is part of the work, not a choice: read what it has on the repository and on everything the work touches before you change anything, and look there again before researching a repository or an outside source yourself. Upkeep\'s `wiki_search` operation finds pages by words, or with `"meaning": true` by what a plain question means, and `wiki_page` reads one by its path, through the `upkeep` Code Mode namespace, or `upkeep agent call wiki_search` with `{"query": "..."}` on stdin.',
    pages.length === 0
      ? "Search it for what the work is about first."
      : `Read ${pages.map((page) => `\`${page}\``).join(", ")} first, where they exist, then search it for what the work touches.`,
    'When you learn something lasting about a repository\'s code or an outside source that the next agent would otherwise research again, answer one of a page\'s `[!TODO]` gaps, or a decision is made on one, send it for the wiki: end your summary with a fenced block tagged `wiki` holding a JSON array of entries, each `{ "about": <the source\'s name, or the repository\'s owner/name>, "text": <one finding in plain words>, "links": [<where you learned it>], "repos": [<owner/name it touches>] }`. Don\'t edit the wiki yourself. Leave out what its pages already say and anything only about this run. Never send how agents should work: that belongs in skills and AGENTS.md.',
  ].join("\n\n");

const Frontmatter = Schema.Struct({
  /** A topic page's own title, such as Architecture. */
  title: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  repos: Schema.optionalKey(Schema.Array(Schema.String)),
  links: Schema.optionalKey(Schema.Array(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A day, which YAML may have read as a date. */
  checked: Schema.optionalKey(Schema.Union([Schema.String, Schema.Date])),
});

const dayOf = (value: string | Date | undefined) =>
  value === undefined
    ? null
    : value instanceof Date
      ? value.toISOString().slice(0, 10)
      : value;

/**
 * A wiki page as the search index keeps it: its path without `.md`, its
 * title, kind, links and tags from its frontmatter, and its text. A topic
 * page under a repository or source goes by its own `title`. A page whose
 * frontmatter can't be read is still indexed, by its file name.
 */
export const pageOf = (
  path: string,
  text: string,
): Omit<Domain.WikiPage, "at"> => {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const name = path.split("/").at(-1) ?? path;

  const parsed =
    match === null
      ? undefined
      : Result.getOrUndefined(Yaml.parse(match[1] ?? ""));

  const front = Schema.decodeUnknownOption(Frontmatter)(parsed).pipe(
    Option.getOrUndefined,
  );

  return {
    path,
    title: front?.title ?? front?.source ?? front?.repo ?? name,
    kind: front?.kind ?? null,
    repos: front?.repos ?? (front?.repo === undefined ? [] : [front.repo]),
    links: front?.links ?? [],
    tags: front?.tags ?? [],
    checked: dayOf(front?.checked),
    body: (match?.[2] ?? text).trim(),
  };
};

const Entries = Schema.fromJsonString(Schema.Array(Api.WikiEntryInput));

/**
 * Send the entries the agent wrote in its `wiki` block. A block that isn't
 * an array of entries is logged and skipped rather than failing the run.
 */
export const record = Effect.fnUntraced(function* (said: string | null) {
  const block = fenced(said, "wiki");

  if (block === undefined) return [];

  const entries = yield* Schema.decodeUnknownEffect(Entries)(block).pipe(
    Effect.catch((cause) =>
      RunLog.warn(
        `Skipped the agent's wiki entries, which weren't a list of entries: ${String(cause)}`,
      ).pipe(Effect.as([])),
    ),
  );

  if (entries.length === 0) return [];

  yield* (yield* Reporter).addWikiEntries(entries).pipe(
    Effect.andThen(
      RunLog.info(
        `Sent ${entries.length} ${entries.length === 1 ? "entry" : "entries"} for the wiki: ${entries.map((entry) => entry.about).join(", ")}`,
      ),
    ),
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't send the wiki entries: ${reason(cause)}`),
    ),
  );

  return entries;
});
