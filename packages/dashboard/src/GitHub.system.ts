/**
 * The Issues and PRs sheet's browser suite (named `GitHub` for the area it
 * covers). The server starts with a store of kept items, as a collection
 * leaves it: work and personal ones, a crossover one, an issue, a
 * notification and one hidden for good, with the work-time split off, so the
 * sheet opens on All. GitHub itself is out of reach, so a
 * detail is never readable; the list, its filters, picking, stepping, hiding
 * and the approval's Undo are what the trial drives, at three widths, with a
 * link with `?repo=` that opens the sheet on one repository (with the empty
 * notice for one with nothing), the Shepherd view (seeded with watched pull
 * requests) filtering by repository like the list, and the browser's Forward
 * after a phone's Back, which restores the address's repository.
 *
 * Invariants: the sheet lists exactly the kept items its scope, search,
 * repository and chosen kinds let through, with an item hidden for good shown
 * whatever the scope, and an issue shown as its pull request's line only where
 * it needs no more than the pull request; what needs the person comes first,
 * then each repository's items together, the most pressing first; a row says
 * what it is, names its repository where no heading does, and what it closes
 * or what fixes it, as its page does; and the Shepherd view the watched pull
 * requests its search and repository let through; the address names the
 * repository the filter shows, however the address got there;
 * what is hidden is what the store says is hidden; the page is the list, the
 * detail or both by its width; a picked item has its detail and "N of M"
 * among its group; an approval waiting shows its Undo; and nothing reads the
 * list again or collects by itself (one list for each change feed opened, at
 * most one detail read for each item, or for each time one the sheet
 * doesn't keep is opened).
 */
import { RepoSlug } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import {
  PullRequestFound,
  sections,
  type SignalKind,
} from "@upkeep/api/pull-requests";
import { DateTime, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  type Action,
  choice,
  expect,
  rightTest,
  rowsOf,
} from "./live/suite.ts";
import { serverView } from "./system-harness.ts";

const area = "upkeep-pull-requests";

// "playback" lists an issue with the pull request closing it that Shepherd is on, and not the other one
const queries = ["fix", "kestrel", "playback", "zzz", ""];

/** The repositories a link can open the sheet on: two with items, one with only a watched pull request, one with nothing. */
const repos = ["acme/thing", "timmo001/kestrel", "acme/watched", "acme/empty"];

const View = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      kind: Schema.Literals(["pull", "issue", "notification"]),
      repo: Schema.String,
      number: Schema.NullOr(Schema.Number),
      author: Schema.NullOr(Schema.String),
      labels: Schema.Array(Schema.String),
      links: Schema.Array(
        Schema.Struct({
          url: Schema.String,
          repo: Schema.String,
          number: Schema.Number,
          title: Schema.String,
        }),
      ),
      work: Schema.Boolean,
      crossover: Schema.Boolean,
      hiding: Schema.Literals(["none", "until-changed", "forever"]),
    }),
  ),
  /** The pull requests Shepherd looks after. */
  watched: Schema.Array(
    Schema.Struct({ repo: Schema.String, number: Schema.Number }),
  ),
});

interface Seeded {
  readonly number: number;
  readonly repo: string;
  readonly kind: "pull" | "issue" | "notification";
  readonly title: string;
  readonly author: string;
  readonly yours: boolean;
  readonly work: boolean;
  readonly crossover?: boolean;
  readonly signals: ReadonlyArray<SignalKind>;
  readonly labels?: ReadonlyArray<string>;
  readonly forever?: boolean;
  /** The numbers of the issues a pull request closes. */
  readonly closes?: ReadonlyArray<number>;
}

const seeded: ReadonlyArray<Seeded> = [
  {
    number: 1,
    repo: "acme/thing",
    kind: "pull",
    title: "Fix the playback stutter",
    author: "someone",
    yours: false,
    work: true,
    signals: ["review-requested"],
    labels: ["bug"],
    closes: [6],
  },
  {
    number: 2,
    repo: "acme/thing",
    kind: "pull",
    title: "Add a sensor",
    author: "maintainer",
    yours: false,
    work: true,
    signals: ["approvable"],
    labels: ["enhancement", "priority: 1"],
    closes: [6],
  },
  {
    number: 3,
    repo: "acme/thing",
    kind: "pull",
    title: "Tidy the log",
    author: "someone",
    yours: false,
    work: true,
    signals: ["reviewable"],
    closes: [10],
  },
  {
    number: 4,
    repo: "acme/thing",
    kind: "pull",
    title: "Fix the build",
    author: "timmo001",
    yours: true,
    work: true,
    signals: ["failing-checks"],
    labels: ["a", "b", "c", "d", "e"],
  },
  {
    number: 5,
    repo: "timmo001/kestrel",
    kind: "pull",
    title: "Draft the playback rewrite",
    author: "timmo001",
    yours: true,
    work: false,
    signals: ["draft"],
  },
  {
    number: 6,
    repo: "timmo001/kestrel",
    kind: "issue",
    title: "Playback skips",
    author: "someone",
    yours: false,
    work: false,
    signals: [],
  },
  {
    number: 7,
    repo: "timmo001/kestrel",
    kind: "pull",
    title: "Tune the buffer",
    author: "timmo001",
    yours: true,
    work: false,
    crossover: true,
    signals: [],
  },
  {
    number: 8,
    repo: "acme/thing",
    kind: "notification",
    title: "You were mentioned",
    author: "someone",
    yours: false,
    work: true,
    signals: ["unread"],
  },
  {
    number: 9,
    repo: "acme/thing",
    kind: "pull",
    title: "Hidden for good",
    author: "someone",
    yours: false,
    work: true,
    signals: [],
    forever: true,
  },
  {
    number: 10,
    repo: "acme/thing",
    kind: "issue",
    title: "The sensor drops out",
    author: "someone",
    yours: false,
    work: true,
    signals: ["mentioned"],
  },
];

/** The pull requests Shepherd looks after: two of a repository with items (one of them on the sheet), one of another, and one of a repository the sheet has nothing in. */
const shepherded = [
  { repo: "acme/thing", number: 1 },
  { repo: "acme/thing", number: 77 },
  { repo: "timmo001/kestrel", number: 5 },
  { repo: "acme/watched", number: 3 },
];

const urlOf = (item: Seeded) =>
  `https://github.com/${item.repo}/${item.kind === "issue" ? "issues" : "pull"}/${item.number}`;

const encode = Schema.encodeSync(PullRequestFound);

/** What the item closes, or what closes it, as a collection reads them. */
const linksOf = (item: Seeded) =>
  seeded.flatMap((other) =>
    (item.closes?.includes(other.number) ?? false) ||
    (other.closes?.includes(item.number) ?? false)
      ? [
          {
            url: urlOf(other),
            repo: RepoSlug.make(other.repo),
            number: other.number,
            title: other.title,
            state: "OPEN" as const,
          },
        ]
      : [],
  );

/** The issue that needs more than the pull request closing it, so it keeps its own row. */
const pressing = "https://github.com/acme/thing/issues/10";

/** Lifted above the repositories, in this order. */
const lifted: ReadonlyArray<string> = ["needs-you", "approve", "decide"];

const kinds = {
  pull: ["Pull request", "PR"],
  issue: ["Issue", "Issue"],
  notification: ["Notification", "Notification"],
} as const;

/** The words as they read, however the page breaks its lines. */
const spaced = (text: string) =>
  text.replaceAll("\u2060", "").replace(/\s+/g, " ");

const ascending = (numbers: ReadonlyArray<number>) =>
  numbers.toSorted((a, b) => a - b);

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const infra = yield* Infra.Service;
  const now = (yield* DateTime.now).epochMilliseconds;

  yield* infra.setSettings(
    Object.assign({}, yield* infra.settings(), { quietFollowsWorkTime: false }),
  );

  for (const item of seeded) {
    const url = urlOf(item);
    const labels = item.labels ?? [];
    const links = linksOf(item);

    const data = encode({
      url,
      kind: item.kind,
      repo: RepoSlug.make(item.repo),
      number: item.number,
      title: item.title,
      author: item.author,
      yours: item.yours,
      work: item.work,
      crossover: item.crossover ?? false,
      priority: null,
      github:
        item.kind === "notification"
          ? null
          : {
              createdAt: now - 86_400_000,
              avatar: null,
              comments: item.number % 3,
              labelColors: Object.fromEntries(
                labels.map((label) => [label, "d73a4a"]),
              ),
              review: null,
              headSha: item.kind === "pull" ? "a".repeat(40) : null,
              checks:
                item.kind === "pull"
                  ? { state: "SUCCESS", passed: 2, total: 2 }
                  : null,
            },
      youActedLast: false,
      involved: true,
      activityAt: now - item.number * 60_000,
      updatedAt: now - item.number * 60_000,
      signals: item.signals.map((kind) => ({ kind, detail: null })),
      labels,
      ...(links.length > 0 && { links }),
      notification:
        item.kind === "notification"
          ? {
              id: String(item.number),
              reason: "mention",
              unread: true,
              updatedAt: now,
            }
          : null,
      fingerprint: `seed-${item.number}`,
    });

    yield* sql`INSERT INTO pull_request_items (url, data, first_seen, changed_at)
      VALUES (${url}, ${JSON.stringify(data)}, ${now}, ${now})`;

    if (item.forever === true)
      yield* sql`INSERT INTO pull_request_hidden (url, mode, fingerprint, at)
        VALUES (${url}, 'forever', ${`seed-${item.number}`}, ${now})`;
  }

  yield* sql`INSERT OR REPLACE INTO pull_request_meta (key, value)
    VALUES ('refreshed', ${String(now)})`;

  const at = DateTime.formatIso(yield* DateTime.now);

  for (const found of shepherded)
    yield* sql`INSERT INTO shepherd_prs
      (repo, number, setting, hours, state, stopped, seen, added_at, updated_at)
      VALUES (${found.repo}, ${found.number}, NULL, NULL, 'watching', NULL, NULL, ${at}, ${at})`;
}).pipe(Effect.orDie);

const observe = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    readonly url: string;
    readonly data: string;
  }>`SELECT url, data FROM pull_request_items`;

  const hidden = yield* sql<{
    readonly url: string;
    readonly mode: string;
  }>`SELECT url, mode FROM pull_request_hidden`;

  const watched = yield* sql<{
    readonly repo: string;
    readonly number: number;
  }>`SELECT repo, number FROM shepherd_prs`;

  const modes = new Map(hidden.map((row) => [row.url, row.mode]));

  return {
    watched: watched.map((row) => ({ repo: row.repo, number: row.number })),
    items: rows.map((row) => {
      const found = Schema.decodeUnknownSync(
        Schema.fromJsonString(PullRequestFound),
      )(row.data);

      const mode = modes.get(row.url);

      return {
        url: found.url,
        title: found.title,
        kind: found.kind,
        repo: found.repo,
        number: found.number,
        author: found.author,
        labels: found.labels,
        links: found.links ?? [],
        work: found.work,
        crossover: found.crossover,
        hiding:
          mode === "forever"
            ? "forever"
            : mode === undefined
              ? "none"
              : "until-changed",
      };
    }),
  };
}).pipe(Effect.orDie);

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");

export default rightTest({
  id: "github",
  sheet: "pull-requests",
  maxSteps: 16,
  seed,
  observe,
  choices: (_w, snap) => {
    const list = rowsOf(snap, area).filter(
      (row) => row.data["kind"] !== undefined,
    );

    const host = snap.hosts[area] ?? {};
    const selected = host["selected"] ?? "";

    return [
      choice<Action>({ page: { kind: "resize", to: "wide" } }),
      choice<Action>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action>({ page: { kind: "resize", to: "phone" } }),
      ...list.map((row) =>
        choice<Action>({
          page: {
            kind: "press",
            selector: `${area} [data-row="${row.row}"] [data-open]`,
          },
        }),
      ),
      // Shepherd's rows have menus of their own, so every row is opened but the empty one
      ...rowsOf(snap, area)
        .filter((row) => row.row !== "empty")
        .flatMap((row) =>
          (["right", "key", "hold"] as const).map((via) =>
            choice<Action>({
              page: {
                kind: "menu",
                selector: `${area} li.item[data-row="${row.row}"]`,
                via,
              },
            }),
          ),
        ),
      ...(host["view"] === "shepherd"
        ? []
        : [
            choice<Action>({
              page: {
                kind: "press",
                selector: `${area} gw-filter-bar gw-segmented input:not(:checked)`,
              },
            }),
            ...["pull", "issue", "notification"].map((kind) =>
              choice<Action>({
                page: {
                  kind: "press",
                  selector: `${area} gw-filter-bar gw-button.choice[data-value="${kind}"]`,
                },
              }),
            ),
          ]),
      choice<Action>({
        page: {
          kind: "press",
          selector: `gw-sheet [data-sheet-actions] [data-action="shepherd"]`,
        },
      }),
      ...queries.map((value) =>
        choice<Action>({
          page: {
            kind: "fill",
            selector: `${area} gw-filter-bar gw-input input`,
            value,
          },
        }),
      ),
      choice<Action>({
        page: {
          kind: "tap",
          selector: `${area} gw-filter-bar gw-button.clear`,
        },
      }),
      choice<Action>({
        page: { kind: "tap", selector: `${area} [data-action="go-through"]` },
      }),
      ...[...repos, null].map((repo) =>
        choice<Action>({ page: { kind: "repo", repo } }),
      ),
      // The repository's is the bar's first select, wherever the width puts it
      ...["", ...repos].map((value) =>
        choice<Action>({
          page: {
            kind: "choose",
            selector: `${area} gw-filter-bar gw-select`,
            value,
          },
        }),
      ),
      choice<Action>({ page: { kind: "forward" } }),
      ...(selected !== ""
        ? [
            choice<Action>({
              page: {
                kind: "tap",
                selector: `${area} [data-part="links"] [data-item-link]`,
              },
            }),
          ]
        : []),
      ...(selected !== ""
        ? [
            choice<Action>({ page: { kind: "key", key: "j" } }),
            choice<Action>({ page: { kind: "key", key: "k" } }),
            choice<Action>({
              page: { kind: "tap", selector: `${area} [data-step="next"]` },
            }),
            choice<Action>({
              page: { kind: "tap", selector: `${area} [data-action="hide"]` },
            }),
            choice<Action>({
              page: {
                kind: "tap",
                selector: `${area} [data-action="hide-forever"]`,
              },
            }),
            choice<Action>({
              page: { kind: "tap", selector: `${area} [data-action="show"]` },
            }),
            choice<Action>({
              page: {
                kind: "tap",
                selector: `${area} [data-action="approve"]`,
              },
            }),
            choice<Action>({
              page: {
                kind: "tap",
                selector: `${area} gw-popover gw-button[value="approve"]`,
              },
            }),
            choice<Action>({
              page: { kind: "tap", selector: `${area} [data-action="undo"]` },
            }),
          ]
        : []),
      ...(selected !== "" && snap.width < 960
        ? [
            choice<Action>({
              page: { kind: "tap", selector: `${area} [data-back]` },
            }),
          ]
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const host = snap.hosts[area] ?? {};

    expect(
      snap.httpCalls["POST /api/pull-requests/refresh"] ?? 0,
      "nothing-collects-by-itself",
    ).toEqual(0);

    if (host["load"] !== "ready") return;

    // The address and the filter always say the same repository
    expect(
      host["repo"] ?? "",
      "the-address-names-the-repository-the-sheet-filters-to",
    ).toEqual(snap.repo);

    expect(
      snap.httpCalls["GET /api/pull-requests"] ?? 0,
      "the-list-is-read-once-for-each-feed-opened",
    ).toEqual(snap.httpCalls["GET /api/pull-requests/changes"] ?? 0);

    // A kept item is read once at most; one the sheet doesn't keep, once for each time it's opened
    const kept = new Set(view.items.map((item) => item.url));

    for (const [url, reads] of Object.entries(snap.detailReads))
      expect(
        reads <= (kept.has(url) ? 1 : (snap.pullOpens[url] ?? 0)),
        "a-detail-is-read-at-most-once-for-each-item",
      ).toEqual(true);

    expect(
      Number(host["count"]),
      "the-sheet-holds-what-the-store-keeps",
    ).toEqual(view.items.length);

    const all = rowsOf(snap, area);
    const detail = all.find((row) => row.row.startsWith("detail:"));
    const scope = host["scope"] ?? "all";
    const query = words(host["query"] ?? "");
    const repo = host["repo"] ?? "";
    const chosenKinds = words(host["kinds"] ?? "");

    // Where the width makes the list and the detail pages, one shows
    expect(
      host["page"],
      "the-page-is-the-list-the-detail-or-both-by-width",
    ).toEqual(
      snap.width < 960
        ? (host["selected"] ?? "") === ""
          ? "list"
          : "detail"
        : "split",
    );

    if (host["view"] === "list") {
      const shown = all.filter((row) => row.data["kind"] !== undefined);

      const inScope = (item: (typeof view.items)[number]) =>
        scope === "all" ||
        (scope === "work" ? item.work || item.crossover : !item.work);

      const expected = view.items.filter((item) => {
        const text = [
          item.title,
          `${item.repo}${item.number === null ? "" : `#${item.number}`}`,
          item.author ?? "",
          ...item.labels,
        ]
          .join(" ")
          .toLowerCase();

        return (
          (item.hiding === "forever" || inScope(item)) &&
          (repo === "" || item.repo === repo) &&
          (chosenKinds.length === 0 || chosenKinds.includes(item.kind)) &&
          query.every((word) => text.includes(word))
        );
      });

      // What needs nothing done elsewhere: not hidden, and not set aside
      const live = (item: (typeof view.items)[number]) =>
        item.hiding === "none" &&
        !(scope === "work" && item.crossover && !item.work);

      // An issue listed with a pull request that closes it, and needs no more
      // than it, is that pull request's line rather than a row of its own
      const folded = (item: (typeof view.items)[number]) =>
        item.kind === "issue" &&
        item.url !== pressing &&
        live(item) &&
        expected.some(
          (pull) =>
            pull.kind === "pull" &&
            live(pull) &&
            // What Shepherd is on sits below the repositories, so takes none
            !view.watched.some(
              (found) =>
                found.repo === pull.repo && found.number === pull.number,
            ) &&
            pull.links.some((link) => link.url === item.url),
        );

      const rows = expected.filter((item) => !folded(item));

      expect(
        shown.map((row) => row.row).toSorted(),
        "the-sheet-lists-the-items-its-scope-search-repository-and-kinds-let-through",
      ).toEqual(rows.map((item) => item.url).toSorted());

      // The live rows as drawn, top to bottom, without what Shepherd is on
      const drawn = shown.flatMap((row) => {
        const item = rows.find((each) => each.url === row.row);
        const section = row.data["section"] ?? "";

        return item !== undefined && live(item) && section !== "shepherd"
          ? [{ item, section }]
          : [];
      });

      const above = drawn.map(({ section }) =>
        lifted.includes(section) ? lifted.indexOf(section) : lifted.length,
      );

      expect(above, "what-needs-you-comes-first-across-repositories").toEqual(
        ascending(above),
      );

      const blocks: Array<typeof drawn> = [];

      for (const row of drawn.filter(
        (each) => !lifted.includes(each.section),
      )) {
        const block = blocks.at(-1);

        if (block?.[0]?.item.repo === row.item.repo) block.push(row);
        else blocks.push([row]);
      }

      expect(
        new Set(blocks.map((block) => block[0]?.item.repo)).size,
        "a-repository-has-its-items-together",
      ).toEqual(blocks.length);

      // A single quiet item may share the group at the end instead
      const headed = blocks.filter((block) => block.length > 1);

      const first = headed.map((block) =>
        Math.min(
          ...block.map(({ section }) =>
            sections.findIndex((each) => each === section),
          ),
        ),
      );

      expect(first, "repositories-come-by-their-most-pressing-item").toEqual(
        ascending(first),
      );

      // A repository with nothing to show says so, and nothing says it otherwise
      const said = all.find((row) => row.row === "empty");

      if (expected.length > 0)
        expect(said, "a-list-with-items-has-no-empty-notice").toEqual(
          undefined,
        );
      else if (repo !== "" && query.length === 0 && chosenKinds.length === 0)
        expect(
          said?.data["heading"],
          "a-repository-with-nothing-says-so-plainly",
        ).toEqual(`No open issues or PRs in ${repo}`);

      const lines = (item: (typeof view.items)[number]) =>
        item.links.map(
          (link) =>
            `${item.kind === "pull" ? "Closes" : "Fixed by"} ${link.repo}#${link.number} ${link.title}`,
        );

      for (const item of rows) {
        const row = shown.find((each) => each.row === item.url);
        const text = spaced(row?.text ?? "");

        expect(
          [row?.data["kind"], row?.data["title"]],
          "a-row-says-what-it-is",
        ).toEqual([item.kind, item.title]);

        for (const line of lines(item))
          expect(
            [line, text.includes(line)],
            "a-row-says-what-its-linked-to",
          ).toEqual([line, true]);

        const [across, under] = kinds[item.kind];
        const number = item.number === null ? "" : ` #${item.number}`;
        const named = `${across} · ${item.repo.split("/")[1]}${item.repo}${number}`;
        const short = `${under}${number}`;

        const block = blocks.find((each) =>
          each.some((drawnRow) => drawnRow.item.url === item.url),
        );

        // Under its repository's heading a row leaves the repository out
        if (block === undefined)
          expect(
            [named, text.includes(named)],
            "a-row-across-repositories-names-its-own",
          ).toEqual([named, true]);
        else if (block.length > 1) {
          expect(
            [short, text.includes(short)],
            "a-row-under-its-repository-says-what-it-is",
          ).toEqual([short, true]);
          expect(
            [named, text.includes(named)],
            "a-row-under-its-repository-leaves-it-out",
          ).toEqual([named, false]);
        }
      }

      const selected = host["selected"] ?? "";
      const picked = view.items.find((item) => item.url === selected);

      // A pull request or issue has its page whether or not the sheet keeps it
      if (selected !== "")
        expect(detail?.row, "the-picked-item-has-its-detail").toEqual(
          picked === undefined && !/\/(pull|issues)\/\d+$/.test(selected)
            ? undefined
            : `detail:${selected}`,
        );
      else expect(detail, "nothing-picked-has-no-detail").toEqual(undefined);

      if (detail !== undefined) {
        if (picked !== undefined)
          for (const line of lines(picked))
            expect(
              [line, spaced(detail.text).includes(line)],
              "the-open-item-says-what-its-linked-to",
            ).toEqual([line, true]);

        const place = /(\d+) of (\d+)/.exec(detail.text);

        if (place !== null) {
          const at = Number(place[1]);
          const total = Number(place[2]);

          expect(
            at >= 1 && at <= total && total <= shown.length,
            "an-item-stands-in-its-group",
          ).toEqual(true);
        }

        // A notification has no pull request to read, so its own words stand in, never a skeleton
        if (picked?.kind === "notification")
          expect(
            detail.text.includes("Open on GitHub"),
            "a-notification-has-its-own-detail",
          ).toEqual(true);

        // An approval counting down shows its Undo
        if ((host["approving"] ?? "").split(" ").includes(selected))
          expect(
            detail.text.includes("Undo"),
            "a-waiting-approval-shows-its-undo",
          ).toEqual(true);
      }
    }

    if (host["view"] === "shepherd" && host["shepherdLoad"] === "ready") {
      const shown = all.filter((row) => row.row.startsWith("https://"));
      const text = (host["query"] ?? "").toLowerCase();

      const expected = view.watched.filter((found) => {
        const item = view.items.find(
          (each) =>
            each.kind === "pull" &&
            each.number === found.number &&
            each.repo.toLowerCase() === found.repo.toLowerCase(),
        );

        return (
          (repo === "" || found.repo.toLowerCase() === repo.toLowerCase()) &&
          `${found.repo}#${found.number} ${item?.title ?? ""}`
            .toLowerCase()
            .includes(text)
        );
      });

      // The Shepherd view keeps the repository filter, and the address's repository narrows it too
      expect(
        shown.map((row) => row.row).toSorted(),
        "the-shepherd-view-lists-the-pull-requests-its-search-and-repository-let-through",
      ).toEqual(
        expected
          .map(
            (found) => `https://github.com/${found.repo}/pull/${found.number}`,
          )
          .toSorted(),
      );

      if (expected.length === 0)
        expect(
          all.find((row) => row.row === "empty")?.data["heading"],
          "a-shepherd-view-with-nothing-says-where",
        ).toEqual(
          repo === ""
            ? "Shepherd has nothing yet"
            : `Shepherd has nothing in ${repo}`,
        );
    }
  },
});
