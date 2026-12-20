/**
 * The `catch-up` step: the gate of the Home Assistant catch-up. `check` reads
 * what changed in the areas he follows since the last edition (the wiki's
 * interests page, narrowed by his settings and the call): pull requests
 * merged, and issues and discussions touched, through GitHub search, plus
 * what's assigned to him. Each is tagged by the pure rules (`tags.ts`), and
 * unless a `behaviour` or `assigned` item fell in the window it finds nothing
 * and only logs how quiet it was. It also notices when he's been working in a
 * repository he doesn't follow (`dabble.ts`). While he's away it does nothing,
 * so the next window covers all the time away. `act` moves the cursor to the
 * window's end and hands the findings, in order, to the agent after it.
 */
import { Api, GitHub, Graphql, type GitHubError } from "@timmo001/effect-gh";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  type Finding,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Clock, Effect, Option, Schema } from "effect";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import {
  type Activity,
  dabbling,
  knownRepos,
  quietDays,
  windowDays,
} from "./dabble.ts";
import { type Area, areaOf, followed, parseAreas } from "./interests.ts";
import { counted, pictures, Plan, plan, sorted, tagOf } from "./tags.ts";

const failure = (error: GitHubError) => githubFailure("catch-up", error);

const failed = (message: string) =>
  new StepFailed({ step: "catch-up", message, transient: false });

const day = 24 * 60 * 60 * 1000;

/** How far back the first edition looks. */
const firstWindow = 3 * day;

const perSearch = 50;

const Cursor = Schema.Struct({ at: Schema.Number });

const Seen = Schema.Struct({ at: Schema.Number });

const SearchItem = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  repository_url: Schema.String,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: Schema.NullOr(
    Schema.Struct({ login: Schema.String, type: Schema.String }),
  ),
  pull_request: Schema.optionalKey(Schema.Struct({})),
});

const Found = Schema.Struct({ items: Schema.Array(SearchItem) });

const DiscussionDocument = `
query ($q: String!, $first: Int!) {
  search(query: $q, type: DISCUSSION, first: $first) {
    nodes {
      ... on Discussion {
        title
        url
        body
        number
        repository { nameWithOwner }
        author { login __typename }
        labels(first: 20) { nodes { name } }
      }
    }
  }
}
`;

const Discussions = Schema.Struct({
  search: Schema.Struct({
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          title: Schema.String,
          url: Schema.String,
          body: Schema.String,
          number: Schema.Int,
          repository: Schema.Struct({ nameWithOwner: Schema.String }),
          author: Schema.NullOr(
            Schema.Struct({ login: Schema.String, __typename: Schema.String }),
          ),
          labels: Schema.NullOr(
            Schema.Struct({
              nodes: Schema.Array(
                Schema.NullOr(Schema.Struct({ name: Schema.String })),
              ),
            }),
          ),
        }),
      ),
    ),
  }),
});

/** An item read, before it is tagged. */
interface Read {
  readonly url: string;
  readonly repo: string;
  readonly title: string;
  readonly kind: "pull" | "issue" | "discussion";
  readonly labels: ReadonlyArray<string>;
  readonly body: string;
  readonly author: string;
  readonly bot: boolean;
  readonly assigned: boolean;
  readonly area: string;
}

const isRepo = Schema.is(RepoSlug);

const Data = Schema.Struct({
  tag: Schema.String,
  area: Schema.String,
  url: Schema.String,
  title: Schema.String,
  pictures: Schema.Array(Schema.String),
  /** Where the next window starts, once the agent has the findings. */
  windowEnd: Schema.Number,
  coordinator: Schema.String,
  repo: Schema.optionalKey(Schema.String),
});

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

const quote = (label: string) => (/[\s,]/.test(label) ? `"${label}"` : label);

const scope = (area: Area) =>
  [
    ...area.repos.map((repo) => `repo:${repo}`),
    ...(area.labels.length > 0
      ? [`label:${area.labels.map(quote).join(",")}`]
      : []),
  ].join(" ");

const repoOf = (url: string) =>
  url.slice(url.indexOf("/repos/") + "/repos/".length);

export const check = Effect.fn("catch-up.check")(function* (
  input: StepInput<"catch-up">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const infra = yield* Infra;
  const runs = yield* Runs;
  const wiki = yield* Wiki;
  const now = yield* Clock.currentTimeMillis;
  const client = yield* access.asUser();

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const status = yield* runs.workTime();

  if (status.away) {
    yield* runLog.info(
      "The user is away, so the catch-up waits until they are back",
    );

    return [];
  }

  const settings = yield* infra.settings();

  const page = (yield* wiki.index()).find(
    (entry) => entry.kind === "interests",
  );

  if (page === undefined) {
    yield* runLog.warn(
      "There's no interests page in the wiki, so nothing to follow",
    );

    return [];
  }

  const areas = followed(
    parseAreas(
      (yield* wiki.page({ path: page.path }).pipe(Effect.orDie)).markdown,
    ),
    settings.interests,
    input.areas,
  );

  const cursorKey = `edition:${input.coordinator}`;
  const cursor = Option.getOrUndefined(yield* state.get(cursorKey, Cursor));
  const since = cursor?.at ?? now - firstWindow;

  const tagged = new Map<string, Read>();

  const keep = (item: Read) => {
    const had = tagged.get(item.url);

    if (had === undefined || (item.assigned && !had.assigned))
      tagged.set(item.url, item);
  };

  const search = (q: string) =>
    read(
      Api.json(
        {
          endpoint: "search/issues",
          method: "GET",
          query: { q, per_page: perSearch, sort: "updated" },
        },
        Found,
      ),
    );

  const fromSearch = (
    found: typeof Found.Type,
    area: string,
    assigned: boolean,
  ) => {
    for (const hit of found.items) {
      const repo = repoOf(hit.repository_url);

      keep({
        url: hit.html_url,
        repo,
        title: hit.title,
        kind: hit.pull_request === undefined ? "issue" : "pull",
        labels: hit.labels.map((label) => label.name),
        body: hit.body ?? "",
        author: hit.user?.login ?? "",
        bot:
          hit.user?.type === "Bot" || /\[bot\]$/i.test(hit.user?.login ?? ""),
        assigned,
        area,
      });
    }
  };

  for (const area of areas) {
    if (area.repos.length === 0) {
      yield* runLog.warn(
        `${area.name} names no repositories, so it can't be read`,
      );

      continue;
    }

    const where = scope(area);

    fromSearch(
      yield* search(`is:pr is:merged merged:>=${iso(since)} ${where}`),
      area.name,
      false,
    );
    fromSearch(
      yield* search(`is:issue updated:>=${iso(since)} ${where}`),
      area.name,
      false,
    );

    const discussions = yield* read(
      Graphql.query(
        DiscussionDocument,
        {
          q: `updated:>=${iso(since)} ${where}`,
          first: perSearch,
        },
        Discussions,
      ),
    );

    for (const node of discussions.search.nodes) {
      if (node === null) continue;

      keep({
        url: node.url,
        repo: node.repository.nameWithOwner,
        title: node.title,
        kind: "discussion",
        labels: (node.labels?.nodes ?? []).flatMap((label) =>
          label === null ? [] : [label.name],
        ),
        body: node.body,
        author: node.author?.login ?? "",
        bot: node.author?.__typename === "Bot",
        assigned: false,
        area: area.name,
      });
    }
  }

  const mine = (q: string) =>
    search(`${q} updated:>=${iso(since)}`).pipe(
      Effect.map((found) => found.items),
    );

  const assigned = [
    ...(yield* mine("assignee:@me")),
    ...(yield* mine("is:pr review-requested:@me")),
  ];

  for (const hit of assigned) {
    const repo = repoOf(hit.repository_url);
    const area = areaOf(areas, repo);

    // What's assigned to him elsewhere isn't in the areas he follows
    if (area === undefined) continue;

    keep({
      url: hit.html_url,
      repo,
      title: hit.title,
      kind: hit.pull_request === undefined ? "issue" : "pull",
      labels: hit.labels.map((label) => label.name),
      body: hit.body ?? "",
      author: hit.user?.login ?? "",
      bot: false,
      assigned: true,
      area: area.name,
    });
  }

  const items = [...tagged.values()].map((item) => ({
    item,
    tag: tagOf(item),
  }));

  const decided = plan(items.map((each) => each.tag));

  if (Plan.$is("Quiet")(decided)) {
    if (!context.hold) yield* state.set(cursorKey, Cursor, { at: now });

    yield* runLog.info(decided.why);

    return [];
  }

  const findings: Array<Finding> = sorted(
    items.filter((each) => each.tag !== "skip"),
  ).map(({ item, tag }): Finding => {
    const data = {
      tag: counted(tag),
      area: item.area,
      url: item.url,
      title: item.title,
      pictures: [...pictures(item.body)],
      windowEnd: now,
      coordinator: input.coordinator,
      repo: item.repo,
    };

    return {
      key: `catch-up:${input.coordinator}:${item.url}`,
      kind: counted(tag),
      summary: `${item.area}: ${item.title}`,
      ...(isRepo(item.repo) && { repo: item.repo }),
      data: encodeData(data),
    };
  });

  const dabble = yield* dabbles(areas, now, context.hold, search);

  if (dabble !== undefined) findings.push(dabble(input.coordinator, now));

  return findings;
});

/** The dabble finding this run would add, when he's been working in an unfollowed repository. */
const dabbles = Effect.fnUntraced(function* (
  areas: ReadonlyArray<Area>,
  now: number,
  hold: boolean,
  search: (q: string) => Effect.Effect<typeof Found.Type, StepFailed>,
) {
  const state = yield* StepState;
  const from = iso(now - windowDays * day);

  const kinds = [
    ["pull", `is:pr author:@me created:>=${from}`],
    ["review", `is:pr reviewed-by:@me updated:>=${from}`],
    ["comment", `commenter:@me updated:>=${from}`],
  ] as const;

  const activity: Array<Activity> = [];

  for (const [kind, q] of kinds)
    for (const hit of (yield* search(q)).items)
      activity.push({ repo: repoOf(hit.repository_url), kind });

  const known = yield* state.list("known:", Seen);
  const dabbled = yield* state.list("dabble:", Seen);

  const seeded = Option.isSome(yield* state.get("known-seeded", Seen));

  const { known: knownNow, seed } = knownRepos({
    saved: known.map((entry) => entry.key.slice("known:".length)),
    seeded,
    activity,
  });

  if (!hold) {
    for (const repo of seed)
      yield* state.set(`known:${repo}`, Seen, { at: now });

    if (!seeded) yield* state.set("known-seeded", Seen, { at: now });
  }

  const found = dabbling({
    activity,
    followed: areas.flatMap((area) => area.repos),
    known: knownNow,
    recent: new Set(
      dabbled
        .filter((entry) => entry.value.at > now - quietDays * day)
        .map((entry) => entry.key.slice("dabble:".length)),
    ),
  });

  if (found === undefined) return undefined;

  return (coordinator: string, windowEnd: number): Finding => ({
    key: `catch-up:${coordinator}:dabble:${found.repo}`,
    kind: "dabble",
    summary: `${found.repo}: ${found.why === "first" ? "a first pull request" : `${found.count} things`} in a repository you don't follow`,
    ...(isRepo(found.repo) && { repo: found.repo }),
    data: encodeData({
      tag: "dabble",
      area: found.repo,
      url: `https://github.com/${found.repo}`,
      title:
        found.why === "first"
          ? "A first pull request"
          : `${found.count} contributions in ${windowDays} days`,
      pictures: [],
      windowEnd,
      coordinator,
      repo: found.repo,
    }),
  });
});

export const act = Effect.fn("catch-up.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"catch-up">,
  context: StepContext,
) {
  const state = yield* StepState;
  const runLog = yield* RunLog;

  const decoded = findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return Option.isSome(data) ? [{ finding, data: data.value }] : [];
  });

  if (decoded.length !== findings.length || decoded.length === 0)
    return yield* failed("The catch-up check left a finding it can't read");

  const ranked = ["assigned", "behaviour", "fix", "dabble"];

  const rank = (tag: string) => {
    const at = ranked.indexOf(tag);

    return at < 0 ? ranked.length : at;
  };

  const order = decoded.toSorted((a, b) => rank(a.data.tag) - rank(b.data.tag));

  const end = Math.max(...decoded.map((each) => each.data.windowEnd));

  if (context.hold)
    return {
      outcome: "held",
      summary: `Would send an edition of ${order.length} items for ${input.coordinator}`,
      findings: order.map((each) => each.finding),
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  yield* state.set(`edition:${input.coordinator}`, Cursor, { at: end });

  for (const { data } of decoded) {
    if (data.tag !== "dabble" || data.repo === undefined) continue;

    yield* state.set(`dabble:${data.repo.toLowerCase()}`, Seen, { at: end });
    yield* state.set(`known:${data.repo.toLowerCase()}`, Seen, { at: end });
  }

  const count = (tag: string) =>
    decoded.filter((each) => each.data.tag === tag).length;

  yield* runLog.info(`Edition for ${input.coordinator}: ${order.length} items`);

  return {
    outcome: "done",
    summary: `${count("assigned")} assigned, ${count("behaviour")} behaviour, ${count("fix")} fixes${count("dabble") > 0 ? ", and a dabble to ask about" : ""}`,
    findings: order.map((each) => each.finding),
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "catch-up",
  CurrentRun | GitHubAccess | Infra | RunLog | Runs | StepState | Wiki
>({ id: "catch-up", check, act });
