/**
 * The Activity sheet's GitHub browser suite (on its GitHub tab). The server starts with Attention
 * rows for several coordinators (Core's among them): pull requests, issues,
 * review requests that ask him, and a failing CI run each. Mid-trial it takes
 * workflow runs in through `github.ingest`, the way the webhook does, so a
 * failing run changes (or adds) one row and a passing one removes it, and the
 * page can resize and open at another coordinator.
 *
 * Invariants: the panel shows exactly the selected coordinator's rows (or with
 * All, every coordinator's), ones
 * that ask him first and marked, each linking to Decisions where the server
 * holds it; a change lands in its row in place; nothing refetches (the rows
 * are read once for each stream opened, and nothing but the button refreshes).
 */
import { DeliveryId, RepoSlug } from "@upkeep/api/ids";
import * as GitHub from "@upkeep/api/github/Service";
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import { DateTime, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sha } from "./live/seed.ts";
import {
  type Action,
  choice,
  expect,
  rightTest,
  rowsOf,
} from "./live/suite.ts";
import { serverView } from "./system-harness.ts";

const coordinators = ["general", "upkeep", "kestrel", "home-assistant"];

/** The repositories a workflow can run in, each routed to the coordinator that has it. */
const repos = [
  "timmo001/upkeep",
  "timmo001/kestrel",
  "home-assistant/core",
  "someone/else",
];

const workflows = ["CI", "Lint"];

const queries = ["ci", "failing", "zzz", ""];

type Act =
  | { kind: "fail"; repo: string; workflow: string; delivery: string }
  | { kind: "pass"; repo: string; workflow: string; delivery: string };

const View = Schema.Struct({
  attention: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        repo: Schema.String,
        number: Schema.NullOr(Schema.Number),
        kind: Schema.String,
        state: Schema.String,
        title: Schema.String,
        asksYou: Schema.Boolean,
      }),
    ),
  ),
  asking: Schema.Array(Schema.String),
});

interface Row {
  readonly coordinator: string;
  readonly url: string;
  readonly repo: string;
  readonly kind: string;
  readonly number?: number;
  readonly title: string;
  readonly state: string;
  readonly asksYou?: boolean;
}

const rows: ReadonlyArray<Row> = [
  {
    coordinator: "upkeep",
    url: "https://github.com/timmo001/upkeep/pull/10",
    repo: "timmo001/upkeep",
    kind: "review-request",
    number: 10,
    title: "Review the rebuild",
    state: "open",
    asksYou: true,
  },
  {
    coordinator: "upkeep",
    url: "https://github.com/timmo001/upkeep/issues/11",
    repo: "timmo001/upkeep",
    kind: "issue",
    number: 11,
    title: "Tidy the log",
    state: "open",
  },
  {
    coordinator: "upkeep",
    url: "https://github.com/timmo001/upkeep/actions/runs/1",
    repo: "timmo001/upkeep",
    kind: "ci",
    title: "CI failing",
    state: "failure",
  },
  {
    coordinator: "kestrel",
    url: "https://github.com/timmo001/kestrel/pull/20",
    repo: "timmo001/kestrel",
    kind: "pull-request",
    number: 20,
    title: "Faster playback",
    state: "open",
  },
  {
    coordinator: "home-assistant",
    url: "https://github.com/home-assistant/core/pull/30",
    repo: "home-assistant/core",
    kind: "review-request",
    number: 30,
    title: "Add a sensor",
    state: "open",
    asksYou: true,
  },
  {
    coordinator: "home-assistant",
    url: "https://github.com/home-assistant/core/actions/runs/2",
    repo: "home-assistant/core",
    kind: "ci",
    title: "CI failing",
    state: "failure",
  },
  {
    coordinator: "general",
    url: "https://github.com/someone/else/issues/40",
    repo: "someone/else",
    kind: "mention",
    number: 40,
    title: "You were mentioned",
    state: "open",
  },
  // Not a web address, so the panel shows it and never links to it
  {
    coordinator: "kestrel",
    url: "javascript:alert(1)",
    repo: "timmo001/kestrel",
    kind: "issue",
    title: "A link that isn't one",
    state: "open",
  },
];

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);

  for (const row of rows)
    yield* sql`INSERT INTO attention_items
      (coordinator, url, repo, kind, number, title, state, asks_you, updated_at)
      VALUES (${row.coordinator}, ${row.url}, ${row.repo}, ${row.kind},
        ${row.number ?? null}, ${row.title}, ${row.state},
        ${row.asksYou === true ? 1 : 0}, ${now})`;

  const held = yield* Held.Service;

  for (const row of rows)
    if (row.asksYou === true && row.number !== undefined)
      yield* held.hold({
        kind: "asks-you",
        coordinator: CoordinatorId.make(row.coordinator),
        title: row.title,
        summary: `Your review is requested on ${row.repo}#${row.number}`,
        choices: [],
        about: { repo: RepoSlug.make(row.repo), number: row.number },
      });
}).pipe(Effect.orDie);

const act = (action: Act) =>
  Effect.gen(function* () {
    const github = yield* GitHub.Service;
    const at = yield* DateTime.now;

    yield* github.ingest({
      events: [
        {
          delivery: DeliveryId.make(action.delivery),
          event: "workflow_run",
          action: "completed",
          repo: RepoSlug.make(action.repo),
          sha: sha(7),
          ref: "refs/heads/main",
          defaultBranch: true,
          conclusion: action.kind === "pass" ? "success" : "failure",
          workflow: action.workflow,
          url: `https://github.com/${action.repo}/actions/runs/${action.delivery}`,
          actor: "github-actions",
          bot: true,
          receivedAt: at,
        },
      ],
    });
  }).pipe(Effect.ignore);

const observe = Effect.gen(function* () {
  const github = yield* GitHub.Service;
  const held = yield* Held.Service;

  const attention: Record<
    string,
    ReadonlyArray<{
      url: string;
      repo: string;
      number: number | null;
      kind: string;
      state: string;
      title: string;
      asksYou: boolean;
    }>
  > = {};

  for (const name of coordinators)
    attention[name] = (yield* github.attention({
      coordinator: CoordinatorId.make(name),
    })).map((item) => ({
      url: item.url,
      repo: item.repo,
      number: item.number ?? null,
      kind: item.kind,
      state: item.state,
      title: item.title,
      asksYou: item.asksYou,
    }));

  const asking = (yield* held.list({
    kinds: ["asks-you"],
    states: ["open"],
  })).map((item) => `${item.about.repo}#${item.about.number}`);

  return { attention, asking };
}).pipe(Effect.orDie);

export default rightTest<never, Act>({
  id: "github",
  sheet: "activity",
  tab: "github",
  maxSteps: 14,
  seed,
  act,
  observe,
  choices: (w, snap) => {
    const github = rowsOf(snap, "upkeep-github");
    const host = snap.hosts["upkeep-github"] ?? {};
    const rows = github.filter((row) => row.data["kind"] !== undefined);

    return [
      choice<Action<never, Act>>({ page: { kind: "resize", to: "wide" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "phone" } }),
      ...coordinators.flatMap((name) =>
        name === snap.coordinator
          ? []
          : [
              choice<Action<never, Act>>({
                page: { kind: "coordinator", coordinator: name },
              }),
            ],
      ),
      ...rows.map((row) =>
        choice<Action<never, Act>>({
          page: {
            kind: "press",
            selector: `upkeep-github [data-row="${row.row}"] [data-open]`,
          },
        }),
      ),
      choice<Action<never, Act>>({
        page: { kind: "press", selector: "upkeep-github [data-filter-asks]" },
      }),
      choice<Action<never, Act>>({
        page: {
          kind: "press",
          selector: "upkeep-github [data-scope] input:not(:checked)",
        },
      }),
      ...queries.map((value) =>
        choice<Action<never, Act>>({
          page: {
            kind: "fill",
            selector: 'upkeep-github [data-filter="query"] input',
            value,
          },
        }),
      ),
      ...(host["selected"] !== "" && snap.width < 960
        ? [
            choice<Action<never, Act>>({
              page: { kind: "press", selector: "upkeep-github [data-back]" },
            }),
          ]
        : []),
      ...github.flatMap((row) =>
        row.row.startsWith("detail:") && row.text.includes("Open in Decisions")
          ? [
              choice<Action<never, Act>>({
                page: {
                  kind: "press",
                  selector: 'upkeep-github [data-action="decisions"]',
                },
              }),
            ]
          : [],
      ),
      ...(snap.inputs === 0
        ? repos.flatMap((repo) =>
            workflows.flatMap((workflow) => [
              choice<Action<never, Act>>({
                server: {
                  kind: "fail",
                  repo,
                  workflow,
                  delivery: `d${w.step}`,
                },
              }),
              choice<Action<never, Act>>({
                server: {
                  kind: "pass",
                  repo,
                  workflow,
                  delivery: `d${w.step}`,
                },
              }),
            ]),
          )
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const host = snap.hosts["upkeep-github"] ?? {};

    expect(
      snap.replaced["upkeep-github"] ?? 0,
      "a-change-lands-in-its-row",
    ).toEqual(0);
    expect(
      snap.rpcCalls["github.refreshAttention"] ?? 0,
      "nothing-refreshes-by-itself",
    ).toEqual(0);

    if (host["load"] !== "ready") return;

    expect(
      snap.rpcCalls["github.attention"] ?? 0,
      "rows-are-read-once-for-each-stream",
    ).toEqual(snap.rpcCalls["github.attentionChanges"] ?? 0);

    const all = rowsOf(snap, "upkeep-github");
    const shown = all.filter((row) => row.data["kind"] !== undefined);

    const everyone =
      host["everyone"] === "true"
        ? [
            ...new Map(
              Object.values(view.attention)
                .flat()
                .map((item) => [item.url, item]),
            ).values(),
          ]
        : (view.attention[snap.coordinator] ?? []);

    const query = (host["query"] ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    // The filter bar's own state is what the list is narrowed by
    const expected = everyone.filter((item) => {
      const text =
        `${item.title} ${item.repo}${item.number === null ? "" : `#${item.number}`} ${item.state}`.toLowerCase();

      return (
        query.every((word) => text.includes(word)) &&
        (host["asking"] !== "true" || item.asksYou) &&
        (host["kind"] === "" ||
          host["kind"] === undefined ||
          item.kind === host["kind"]) &&
        (host["repo"] === "" ||
          host["repo"] === undefined ||
          item.repo === host["repo"])
      );
    });

    expect(
      shown.map((row) => row.row).toSorted(),
      "the-panel-shows-the-coordinators-rows-under-its-filters",
    ).toEqual(expected.map((item) => item.url).toSorted());

    for (const item of expected) {
      const row = shown.find((each) => each.row === item.url);

      expect(
        [row?.data["kind"], row?.data["state"], row?.data["title"]],
        "a-row-says-what-it-is",
      ).toEqual([item.kind, item.state, item.title]);

      expect(row?.data["asksYou"], "asking-rows-are-marked").toEqual(
        String(item.asksYou),
      );

      expect(row?.data["linked"], "only-a-web-address-becomes-a-link").toEqual(
        String(item.url.startsWith("https://")),
      );
    }

    // Those that ask him come first
    const order = shown.map((row) => row.data["asksYou"] === "true");

    expect(order, "asking-rows-come-first").toEqual(
      order.toSorted((a, b) => Number(b) - Number(a)),
    );

    // Where the width makes the list and the detail pages, one shows
    expect(
      host["page"],
      "the-page-is-the-list-the-detail-or-both-by-width",
    ).toEqual(
      snap.width < 960
        ? host["selected"] === ""
          ? "list"
          : "detail"
        : "split",
    );

    // The picked item has its detail, which links to Decisions only when it asks
    const picked = everyone.find((item) => item.url === host["selected"]);
    const detail = all.find((row) => row.row.startsWith("detail:"));

    if (picked !== undefined) {
      expect(detail?.row, "the-picked-item-has-its-detail").toEqual(
        `detail:${picked.url}`,
      );
      expect(
        detail?.text.includes("Open in Decisions") ?? false,
        "asking-items-link-to-decisions",
      ).toEqual(picked.asksYou);
    } else expect(detail, "only-a-listed-item-has-a-detail").toEqual(undefined);

    // What asks him is held, so Decisions has it
    for (const item of everyone)
      if (item.asksYou) {
        const number = /(\d+)$/.exec(item.url)?.[1];

        const repo = item.url
          .replace("https://github.com/", "")
          .replace(/\/(pull|issues)\/\d+$/, "");

        expect(
          view.asking.includes(`${repo}#${number}`),
          "asking-rows-are-held",
        ).toEqual(true);
      }
  },
});
