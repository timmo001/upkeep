/**
 * The catch-up job: sort what changed since you last caught up into areas,
 * then have an agent write it up for the Catch up page. It sends the
 * worker's area rules, so the server sorts what comes in between runs; checks
 * the groups an area hasn't placed yet, from the files a pull request touches
 * or what the decision model makes of it; adds each area's search hits, by
 * their labels or else the decision model, each asked about once; and then
 * asks a quick model for a headline and a few sentences per section. It
 * runs on weekday mornings and whenever the page's Refresh asks.
 */
import { Api } from "@timmo001/effect-gh";
import { Domain } from "@upkeep/api";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Clock, Effect, FileSystem, Option, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";
import * as Decisions from "../Decisions";
import { reason } from "../Failure";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { run } from "./bump";
import { Found, subjectOf } from "./timeline";

/** How many groups one run asks the decision model about, newest first. */
const maxDecisions = 40;

/** How many groups of a section the agent reads. */
const maxGroups = 25;

/** How many hits each area search reads. */
const maxHits = 50;

/** How likely an item must be about an area to stay, by default. */
const defaultMin = 0.5;

class NoAgent extends Schema.TaggedError<NoAgent>()("NoAgent", {}) {
  override get message() {
    return "No model to write the catch-up: set catchUp.agent, or attention.agent, in the worker's settings";
  }
}

class NoWrite extends Schema.TaggedError<NoWrite>()("NoWrite", {
  reply: Schema.String,
}) {
  override get message() {
    return `The agent's reply wasn't the JSON asked for: ${this.reply.slice(0, 300)}`;
  }
}

/** How many actions a write-up offers at most. */
const maxActions = 4;

/**
 * What the agent writes: a headline, a paragraph per section, and what it
 * recommends doing. Its actions are read loosely and checked after, so one
 * with a mistyped repository drops on its own rather than losing the lot.
 */
const Written = Schema.Struct({
  headline: Schema.String,
  paragraphs: Schema.Array(Domain.CatchUpParagraph),
  actions: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      why: Schema.String,
      repo: Schema.String,
      repos: Schema.Array(Schema.String),
      prompt: Schema.String,
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

const repoName = /^[\w.-]+\/[\w.-]+$/;

/** The actions worth offering: each with a real start repository, and an ID. */
export const actionsOf = (
  written: typeof Written.Type,
): Array<Domain.CatchUpAction> =>
  written.actions
    .filter((action) => repoName.test(action.repo) && action.prompt !== "")
    .slice(0, maxActions)
    .map((action, index) => ({
      id: `action-${index + 1}`,
      title: action.title,
      why: action.why,
      repo: action.repo,
      repos: action.repos.filter((repo) => repoName.test(repo)),
      prompt: action.prompt.slice(0, 4000),
    }));

const decodeWritten = Schema.decodeUnknownOption(
  Schema.fromJsonString(Written),
);

/** The JSON object in the agent's reply, without OpenCode's header lines. */
const writtenOf = (output: string) => {
  const text = stripVTControlCharacters(output)
    .split("\n")
    .filter((line) => !line.startsWith("> "))
    .join("\n");

  return decodeWritten(
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  );
};

/** A group in an area that hasn't placed it yet, with the area's settings. */
interface Candidate {
  readonly group: Domain.CatchUpGroup;
  readonly area: Settings.CatchUpArea;
  readonly id: string;
}

/** The groups the areas with paths or a topic haven't placed yet, newest first. */
export const candidatesOf = (
  page: Domain.CatchUp,
  areas: ReadonlyArray<Settings.CatchUpArea>,
): Array<Candidate> => {
  const byId = new Map(
    areas.map((area) => [Domain.catchUpAreaId(area.name), area]),
  );

  return page.sections
    .flatMap((section) => {
      const area = byId.get(section.id);

      return area === undefined
        ? []
        : section.groups
            .filter((group) => group.unchecked)
            .map((group) => ({ group, area, id: section.id }));
    })
    .toSorted((a, b) => b.group.lastAt - a.group.lastAt);
};

const Files = Schema.Array(Schema.Struct({ filename: Schema.String }));

/** Whether a pull request touches one of the area's paths. */
const byPaths = Effect.fnUntraced(function* (
  candidate: Candidate,
  paths: ReadonlyArray<string>,
  now: number,
) {
  const { group, id } = candidate;
  const subject = group.subject;

  if (subject === null || subject.kind !== "pull_request")
    return {
      key: group.key,
      area: id,
      keep: false,
      why: "not a pull request, so it touches no paths",
      subject: null,
      at: now,
    } satisfies Domain.CatchUpPlacement;

  const files = yield* Api.json(
    {
      endpoint: `repos/${group.repo}/pulls/${subject.number}/files`,
      method: "GET",
      query: { per_page: 100 },
    },
    Files,
  );

  const touched = files.find((file) =>
    paths.some((path) => file.filename.startsWith(path)),
  );

  return {
    key: group.key,
    area: id,
    keep: touched !== undefined,
    why:
      touched === undefined
        ? `touches none of ${paths.join(", ")}`
        : `touches ${touched.filename}`,
    subject: null,
    at: now,
  } satisfies Domain.CatchUpPlacement;
});

/** An item as the decision model reads it. */
const Item = Schema.Struct({
  repo: Schema.String,
  title: Schema.String,
  kind: Schema.String,
  labels: Schema.Array(Schema.String),
});

const Answer = Schema.Struct({
  probability: Schema.Number.check(
    Schema.isBetween({ minimum: 0, maximum: 1 }),
  ),
});

/** How likely the decision model thinks an item is about `about`. */
const likelihood = Effect.fnUntraced(function* (
  item: typeof Item.Type,
  about: string,
  model: Settings.DecisionModel,
  opencode: string,
) {
  const statement = `is about ${about}`;

  if (model.provider !== "opencode") {
    const Fits = Decision.make({
      input: Schema.Struct({ item: Item }),
      decisions: {
        fits: Decision.probability({
          instructions: `\`item\`, a GitHub issue or pull request, ${statement}`,
          criteria: {
            false: `Something else in the same repository, not about ${about}`,
            true: `Work on ${about}`,
          },
        }),
      },
    });

    return yield* DecisionModel.DecisionModel.pipe(
      Effect.flatMap((decisions) =>
        decisions.decide(Fits, { input: { item } }),
      ),
      Effect.map(({ answers }) => answers.fits.probability),
      Effect.provide(Decisions.layer(model)),
    );
  }

  const { probability } = yield* Decisions.decideByAgent({
    answer: Answer,
    prompt: [
      `Say how likely this GitHub issue or pull request ${statement}. Don't use any tools: reply with only one line of JSON, \`{"probability": ...}\`, a number from 0 to 1, and nothing else.`,
      "",
      JSON.stringify(item, null, 2),
    ].join("\n"),
    title: "Upkeep catch-up decision",
    model,
    opencode,
  });

  return probability;
});

/** Whether a group is about the area's topic, by the decision model. */
const byTopic = Effect.fnUntraced(function* (
  candidate: Candidate,
  about: string,
  model: Settings.DecisionModel,
  opencode: string,
  now: number,
) {
  const { group, area, id } = candidate;
  const min = area.min ?? defaultMin;

  const probability = yield* likelihood(
    {
      repo: group.repo,
      title: group.subject?.title ?? group.items[0]?.title ?? "",
      kind: group.subject?.kind ?? group.items[0]?.kind ?? "item",
      labels: group.subject?.labels ?? [],
    },
    about,
    model,
    opencode,
  );

  const percent = Math.round(probability * 100);

  return {
    key: group.key,
    area: id,
    keep: probability >= min,
    why: `${percent}% about ${about} (${Decisions.by(model)})`,
    subject: null,
    at: now,
  } satisfies Domain.CatchUpPlacement;
});

/**
 * Place a group by the area's paths, or else by its topic when there's a
 * decision model, or not at all.
 */
const place = Effect.fnUntraced(function* (
  candidate: Candidate,
  model: Settings.DecisionModel | undefined,
  opencode: string,
  now: number,
) {
  const { paths, about } = candidate.area;

  if (paths !== undefined)
    return Option.some(yield* byPaths(candidate, paths, now));

  if (about !== undefined && model !== undefined)
    return Option.some(yield* byTopic(candidate, about, model, opencode, now));

  return Option.none<Domain.CatchUpPlacement>();
});

/**
 * Each area's search hits since `since`, as placements carrying their
 * subject, all in until `judgeHits` settles them.
 */
const searchHits = Effect.fnUntraced(function* (
  areas: ReadonlyArray<Settings.CatchUpArea>,
  since: number,
  now: number,
) {
  const date = new Date(since).toISOString().slice(0, 10);
  const prefix = "https://api.github.com/repos/";

  const found = yield* Effect.forEach(
    areas.flatMap((area) =>
      (area.searches ?? []).map((search) => ({ area, search })),
    ),
    ({ area, search }) => {
      const q = search.replaceAll("{since}", date);

      return Api.json(
        {
          endpoint: "search/issues",
          method: "GET",
          query: { q, per_page: maxHits },
        },
        Found,
      ).pipe(
        Effect.map(({ items }) =>
          items.map((issue): Domain.CatchUpPlacement => {
            const repo = issue.repository_url.slice(prefix.length);
            const subject = subjectOf(repo, issue);

            return {
              key: subject.key,
              area: Domain.catchUpAreaId(area.name),
              keep: true,
              why: `found by "${q}"`,
              subject,
              at:
                issue.updated_at === undefined
                  ? now
                  : Date.parse(issue.updated_at),
            };
          }),
        ),
        Effect.catchCause((cause) =>
          RunLog.warn(`Couldn't search "${q}": ${reason(cause)}`).pipe(
            Effect.as([]),
          ),
        ),
      );
    },
    { concurrency: 2 },
  );

  // Once per area, however many of its searches found it
  return [
    ...new Map(
      found.flat().map((hit) => [`${hit.key}\u0000${hit.area}`, hit] as const),
    ).values(),
  ];
});

/** A search hit with the call made on it. */
const settled = (
  hit: Domain.CatchUpPlacement,
  keep: boolean,
  why: string,
): Domain.CatchUpPlacement => ({
  key: hit.key,
  area: hit.area,
  keep,
  why,
  subject: hit.subject,
  at: hit.at,
});

/** The first of the area's labels a subject has, ignoring case. */
const labelOf = (
  subject: Domain.TimelineSubject,
  area: Settings.CatchUpArea,
) => {
  const has = new Set(subject.labels.map((label) => label.toLowerCase()));

  return (area.labels ?? []).find((label) => has.has(label.toLowerCase()));
};

/**
 * Settle each search hit: one of its area's labels puts it in, then an
 * answer kept from an earlier run, then the decision model, up to `budget`
 * new questions. A hit in an area without a topic goes in as found, and one
 * past the budget waits for the next run.
 */
const judgeHits = Effect.fnUntraced(function* (
  hits: ReadonlyArray<Domain.CatchUpPlacement>,
  areas: ReadonlyArray<Settings.CatchUpArea>,
  earlier: ReadonlyArray<Domain.CatchUpPlacement>,
  model: Settings.DecisionModel | undefined,
  opencode: string,
  budget: number,
) {
  const byId = new Map(
    areas.map((area) => [Domain.catchUpAreaId(area.name), area]),
  );

  const kept = new Map(
    earlier.map((placement) => [
      `${placement.key}\u0000${placement.area}`,
      placement,
    ]),
  );

  let asked = 0;

  const judged = yield* Effect.forEach(
    hits,
    (hit) => {
      const area = byId.get(hit.area);
      const subject = hit.subject;

      if (area === undefined || subject === null)
        return Effect.succeed(Option.none<Domain.CatchUpPlacement>());

      const label = labelOf(subject, area);

      if (label !== undefined)
        return Effect.succeed(
          Option.some(settled(hit, true, `labelled ${label}`)),
        );

      const before = kept.get(`${hit.key}\u0000${hit.area}`);

      if (before !== undefined && !before.why.startsWith("found by"))
        return Effect.succeed(
          Option.some(settled(hit, before.keep, before.why)),
        );

      if (area.about === undefined || model === undefined)
        return Effect.succeed(Option.some(hit));

      if (asked >= budget)
        return Effect.succeed(Option.none<Domain.CatchUpPlacement>());

      asked += 1;

      const about = area.about;
      const min = area.min ?? defaultMin;

      return likelihood(
        {
          repo: subject.key.split("#")[0] ?? "",
          title: subject.title,
          kind: subject.kind,
          labels: subject.labels,
        },
        about,
        model,
        opencode,
      ).pipe(
        Effect.map((probability) =>
          Option.some(
            settled(
              hit,
              probability >= min,
              `${Math.round(probability * 100)}% about ${about} (${Decisions.by(model)})`,
            ),
          ),
        ),
        // One that couldn't be checked waits for the next run
        Effect.catchCause((cause) =>
          RunLog.warn(
            `Couldn't check ${hit.key} for ${area.name}: ${reason(cause)}`,
          ).pipe(Effect.as(Option.none<Domain.CatchUpPlacement>())),
        ),
      );
    },
    { concurrency: 4 },
  );

  return judged.flatMap(Option.toArray);
});

/** A group as the agent reads it, in one line. */
const describeGroup = (group: Domain.CatchUpGroup) => {
  const title = group.subject?.title ?? group.items[0]?.title ?? group.key;
  const number = group.subject === null ? "" : `#${group.subject.number} `;
  const state = group.subject === null ? "" : `[${group.subject.state}] `;

  const done = [
    ...new Set(
      group.items.map(
        (item) =>
          `${item.action}${item.actor === null ? "" : ` by ${item.actor}`}`,
      ),
    ),
  ].slice(0, 4);

  return `- ${state}${group.repo} ${number}${title}${done.length === 0 ? "" : `: ${done.join(", ")}`}`;
};

/** The prompt: how to write it, then Needs doing now and each section. */
export const promptFor = (page: Domain.CatchUp, period: Domain.Period) =>
  [
    "You're writing a catch-up for a developer in Upkeep, a tool that keeps their repositories and their consumers up to date.",
    `Below is what other people and tools changed in their repositories over ${Domain.describePeriod(period)}, sorted into sections. Their own work is left out: they already know it.`,
    "",
    'Reply with only one JSON object: {"headline": "...", "paragraphs": [{"section": "<id>", "text": "..."}], "actions": [{"title": "...", "why": "...", "repo": "owner/name", "repos": ["owner/name"], "prompt": "..."}]}.',
    "The headline is one sentence on what matters most. Write one paragraph for Needs doing now when it has anything, with the section id `now`, and one for each section below that has anything, with its id.",
    "Each paragraph is two to four short sentences of plain UK English: most important first, related changes grouped rather than listed, repositories by their short names, and what it means for them where that's clear. Don't invent anything that isn't below, and don't use headings, lists or em dashes.",
    `Then list up to ${maxActions} actions: concrete things the developer should do that an agent could start on, such as fixing what several failures share, answering a review, or looking into a revert. Leave actions empty when nothing below calls for one, and never offer one just to read something. For each, \`title\` says what to do in a few words, \`why\` says in one sentence what in the list calls for it, \`repo\` is the full \`owner/name\` the agent should start in (the repository the fix belongs in, which may be the shared one behind several failures), \`repos\` lists every repository it touches, and \`prompt\` is what to ask that agent, with the details from below it needs. Take versions, package names and causes only from the error lines quoted with \`>\`, never from memory.`,
    "",
    "## Needs doing now [id: now]",
    ...(page.now.length === 0
      ? ["Nothing."]
      : page.now.flatMap((item) => [
          `- ${item.kind}: ${item.title} (${item.repo})${item.detail === null ? "" : `, ${item.detail}`}${item.stack ? ", others in its stack wait on it" : ""}`,
          // A failure's error lines, so versions and causes come from the log
          ...(item.excerpt === null
            ? []
            : item.excerpt.split("\n").map((line) => `    > ${line}`)),
        ])),
    ...page.sections.flatMap((section) => [
      "",
      `## ${section.title} [id: ${section.id}]${section.context === null ? "" : ` (${section.context})`}`,
      ...section.groups.slice(0, maxGroups).map(describeGroup),
      ...(section.groups.length > maxGroups
        ? [`- and ${section.groups.length - maxGroups} more`]
        : []),
      ...section.automation.map(
        (each) =>
          `- Upkeep itself pushed ${each.count} ${each.count === 1 ? "change" : "changes"} to ${each.repo}`,
      ),
    ]),
  ].join("\n");

export const catchUp = Effect.fnUntraced(function* () {
  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const agent = Settings.catchUpAgent(settings);

  if (agent === undefined) return yield* new NoAgent();

  const areas = settings.catchUp?.areas ?? [];
  const opencode = settings.heal?.opencode ?? "opencode2";
  const now = yield* Clock.currentTimeMillis;

  // 1. The rules, so the server sorts what comes in between runs
  yield* reporter.catchUpRules({
    areas: areas.map((area) => ({
      name: area.name,
      context: area.context,
      repos: area.repos,
      labels: area.labels ?? [],
      checked: area.paths !== undefined || area.about !== undefined,
    })),
    workSites: settings.attention?.work ?? [],
    priorityRepos: settings.catchUp?.priorityRepos ?? [],
    hubAt: settings.catchUp?.hubAt ?? 8,
  });

  const before = yield* reporter.catchUpPage();
  const since = Math.min(before.from.work, before.from.personal);

  // 2. Placements for what the areas haven't checked, and their search hits
  const candidates = candidatesOf(before, areas);
  const model = settings.heal?.decisions;

  // Without a model, an area's topic can't narrow it, so say so
  const unjudged = areas.filter(
    (area) => area.about !== undefined && area.paths === undefined,
  );

  if (model === undefined && unjudged.length > 0)
    yield* RunLog.warn(
      `No heal.decisions model to check ${unjudged.map((area) => area.name).join(", ")} against its topic, so everything found goes in`,
    );

  const asked = candidates.filter(
    (candidate) =>
      candidate.area.paths !== undefined ||
      (candidate.area.about !== undefined && model !== undefined),
  );

  if (asked.length > maxDecisions)
    yield* RunLog.info(
      `Checking the newest ${maxDecisions} of ${asked.length} groups; the rest wait for the next run`,
    );

  // A group that couldn't be checked stays unchecked rather than dropped
  const placed = yield* Effect.forEach(
    asked.slice(0, maxDecisions),
    (candidate) =>
      place(candidate, model, opencode, now).pipe(
        Effect.catchCause((cause) =>
          RunLog.warn(
            `Couldn't check ${candidate.group.key} for ${candidate.area.name}: ${reason(cause)}`,
          ).pipe(Effect.as(Option.none<Domain.CatchUpPlacement>())),
        ),
      ),
    { concurrency: 4 },
  );

  // Search hits: labels first, then answers kept from earlier runs, then the
  // decision model with what the groups left of the run's questions
  const found = yield* searchHits(areas, since, now);
  const earlier = yield* reporter.catchUpPlaced();

  const hits = yield* judgeHits(
    found,
    areas,
    earlier,
    model,
    opencode,
    Math.max(0, maxDecisions - Math.min(asked.length, maxDecisions)),
  );

  const placements = [...placed.flatMap(Option.toArray), ...hits];

  if (placements.length > 0) yield* reporter.catchUpPlacements(placements);

  yield* RunLog.info(
    `Placed ${placed.filter(Option.isSome).length} groups, and ${hits.filter((hit) => hit.keep).length} of ${found.length} search hits are in their areas${hits.length < found.length ? `, ${found.length - hits.length} wait for the next run` : ""}`,
  );

  const page = yield* reporter.catchUpPage();

  if (page.now.length === 0 && page.sections.length === 0)
    return yield* summary("Nothing to catch up on");

  // 3. The write-up
  const period: Domain.Period = { from: since, to: now, unread: false };

  const written =
    agent.variant === undefined
      ? agent.model
      : `${agent.model}#${agent.variant}`;

  yield* reporter.report({
    period,
    agent: { model: agent.model, variant: agent.variant ?? null },
  });

  yield* RunLog.info(
    `Asking ${written} to write up ${page.sections.length} sections and ${page.now.length} things that need doing now`,
  );

  // A week of changes is too long for one argument, so it goes as a file
  const fs = yield* FileSystem.FileSystem;
  const file = join(tmpdir(), `upkeep-catch-up-${now}.md`);

  yield* fs.writeFileString(file, promptFor(page, period));

  const output = yield* run(
    opencode,
    [
      "run",
      "--model",
      written,
      "--title",
      "Upkeep catch up",
      "--file",
      file,
      "Write the catch-up the attached file asks for.",
    ],
    { cwd: tmpdir(), trusted: tmpdir() },
  ).pipe(Effect.ensuring(fs.remove(file).pipe(Effect.ignore)));

  const answer = writtenOf(output);

  if (Option.isNone(answer)) return yield* new NoWrite({ reply: output });

  yield* reporter.catchUpWrite({
    run: reporter.runId ?? "local",
    at: yield* Clock.currentTimeMillis,
    from: since,
    to: now,
    model: written,
    headline: answer.value.headline,
    paragraphs: answer.value.paragraphs,
    actions: actionsOf(answer.value),
  });

  yield* summary(answer.value.headline);
});
