/**
 * The Work sheet's browser suite, over a store seeded with work in several
 * states for two coordinators. The sheet is the queue as one table, grouped as
 * the server's `work.queue` groups it, with the picked piece beside it (a page
 * of its own on a phone). Its actions pick a row, go back, step to the next or
 * previous piece, mark done, park, search, and (on the server) create, rename
 * and finish work. It checks that only the picked piece has a detail and a
 * narrow sheet shows the list or that piece, that every row shows the server's
 * title and only backlog and done work sits in those groups, that the list
 * with nothing searched holds every piece outside a folded group, that a
 * search shows only what it matches, that the group buttons and coordinator
 * choices count the server's work, that backlog and done work can't be parked
 * and only done work is put back, that a known Inbox thread has its button,
 * that a move the server never gets goes back with a word, and that a stage a
 * piece hasn't got is refused with the ones it has.
 *
 * Under tear-browser 0.4.0 an open stream stops reaching the page after a
 * real press, so the checks against the server's store hold while `inputs` is
 * 0; the checks on what the page shows hold in every regime.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, InboxThreadId, WorkId } from "@upkeep/api/ids";
import { Link, Work as WorkSchema } from "@upkeep/api/work/Schema";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { drive, sheetTest, step } from "./search/suite.ts";
import { chooseInRowMenu, openRowMenu, serverView } from "./system-harness.ts";

const general = CoordinatorId.make("general");
const homeAssistant = CoordinatorId.make("home-assistant");
const thread = InboxThreadId.make("thr_seeded");

/** The one seeded with an Inbox thread whose address the server knows. */
const threaded = "Build the sheets";

const seeded = [
  [threaded, general, "todo"],
  ["Plan and build search", general, "backlog"],
  ["Fix the docs build", general, "in-progress"],
  ["Wire the porch light", homeAssistant, "todo"],
  ["Tidy the changelog", general, "todo"],
  ["Write the changelog", general, "done"],
] as const;

const seed = Effect.gen(function* () {
  const work = yield* Work.Service;
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO inbox_threads (id, subject, door) VALUES (${thread}, 'Sheets', 'station')`;
  yield* sql`INSERT INTO inbox_addresses (door, url) VALUES ('station', 'https://inbox.example/')`;

  for (const [title, coordinator, state] of seeded) {
    const created = yield* work.create({
      kind: "task",
      title,
      stages: ["build"],
      coordinator,
    });

    yield* work.update({ work: created.id, patch: { state } });

    if (title === threaded)
      yield* work.link({
        work: created.id,
        link: Link.cases.Thread.make({ thread }),
      });
  }
}).pipe(Effect.orDie);

type Act =
  | { readonly create: number }
  | { readonly rename: string }
  | { readonly finish: string };

const act = (action: Act) =>
  Effect.gen(function* () {
    const work = yield* Work.Service;

    if ("create" in action)
      return yield* work.create({
        kind: "task",
        title: `Late ${action.create}`,
        stages: ["build"],
        coordinator: general,
      });

    const found = (yield* work.list({})).find(
      (each) =>
        each.id === ("rename" in action ? action.rename : action.finish),
    );

    if (found === undefined) return;

    return yield* work.update({
      work: found.id,
      patch:
        "rename" in action
          ? { title: `${found.title} again` }
          : { state: "done" },
    });
  }).pipe(Effect.ignore);

const ServerView = Schema.Struct({ work: Schema.Array(WorkSchema) });

const observe = Effect.gen(function* () {
  const work = yield* Work.Service;

  return {
    work: Schema.encodeSync(Schema.Array(WorkSchema))(yield* work.list({})),
  };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  width: Schema.Number,
  loaded: Schema.Boolean,
  page: Schema.NullOr(Schema.String),
  selected: Schema.String,
  query: Schema.String,
  coordinator: Schema.String,
  groups: Schema.String,
  folded: Schema.Array(Schema.String),
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      group: Schema.String,
      title: Schema.String,
    }),
  ),
  details: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      park: Schema.Boolean,
      done: Schema.Boolean,
      putBack: Schema.Boolean,
      thread: Schema.Boolean,
      busy: Schema.Boolean,
      /** The words under the piece when the server refuses it. */
      refusal: Schema.String,
    }),
  ),
  /** The piece last asked for a stage it hasn't got, until something else is asked of it. */
  refused: Schema.String,
  /** Each group button's count, by its label. */
  counts: Schema.Record(Schema.String, Schema.Number),
  /** Each coordinator choice's count, by its label. */
  coordinators: Schema.Record(Schema.String, Schema.Number),
});

type DriveAct =
  | { readonly kind: "pick"; readonly work: string }
  | { readonly kind: "press"; readonly button: string }
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "fail-move"; readonly work: string }
  | { readonly kind: "refuse" };

const queries = ["", "build", "docs", "home assistant", "zzz"];

const buttons = [
  '[data-action="close"]',
  '[data-action="done"]',
  '[data-action="park"]',
  '[data-action="put-back"]',
  '[data-step="next"]',
  '[data-step="previous"]',
];

type Page = Parameters<
  Parameters<typeof sheetTest<DriveAct, Act, unknown>>[0]["drive"]
>[0];

/** Each row's group, in the order the table draws them. */
const drawn = (page: Page) =>
  page.evaluate(() =>
    [
      ...(document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work")
        ?.shadowRoot?.querySelector("gw-table")
        ?.shadowRoot?.querySelectorAll("[data-title]") ?? []),
    ]
      .map(
        (row) =>
          `${row.getAttribute("data-work")}:${row.getAttribute("data-group")}`,
      )
      .join(" "),
  );

/** Whether `words` show anywhere on the page, a toast's or the detail's. */
const says = (page: Page, words: string) =>
  page.evaluate((words) => {
    const within = (node: Node): boolean =>
      (node instanceof Element &&
        node.shadowRoot !== null &&
        within(node.shadowRoot)) ||
      (node.nodeType === Node.TEXT_NODE &&
        node.textContent?.includes(words) === true) ||
      [...node.childNodes].some(within);

    return within(document.body);
  }, words);

/** Asks again until `holds`, for what follows the server's answer. */
const eventually = async (
  page: Page,
  holds: () => Promise<boolean>,
  name: string,
) => {
  for (let turn = 0; turn < 200; turn += 1) {
    if (await holds()) return;

    // A turn of the page's own, so what it sent or drew can arrive
    await page.evaluate(() => 0);
  }

  throw new Error(name);
};

/**
 * Moves a row with the call to the server cut off: it must go back, with a
 * word. Cut in the page's own `fetch`, which the client reads at each call:
 * Tear answers it without the network, so a route never sees it.
 */
const failMove = async (page: Page, work: string) => {
  const row = page.locator(`upkeep-work tr[data-key="row:${work}"]`);

  if (!(await row.isVisible())) return;

  const before = await drawn(page);

  // Moving it clears what the piece was last refused
  await page.evaluate(() => {
    const element = document
      .querySelector("upkeep-app")
      ?.shadowRoot?.querySelector("upkeep-work");

    if (element instanceof HTMLElement) delete element.dataset["refused"];
  });

  const cuts = () =>
    page.evaluate(() => Number(document.documentElement.dataset["cuts"] ?? 0));

  await page.evaluate(() => {
    const flags = document.documentElement.dataset;

    flags["cut"] = "on";
    flags["cuts"] = "0";

    if (flags["wrapped"] === "yes") return;

    const real = window.fetch;

    flags["wrapped"] = "yes";
    Object.assign(window, {
      fetch: async (...call: Parameters<typeof real>) => {
        const sent = await new Response(call[1]?.body).text();

        if (flags["cut"] !== "on" || !sent.includes('"work.update"'))
          return real(...call);

        flags["cuts"] = String(Number(flags["cuts"]) + 1);
        throw new TypeError("Failed to fetch");
      },
    });
  });

  await openRowMenu(row, "right");

  if (
    (await chooseInRowMenu(row, "top")) ||
    (await chooseInRowMenu(row, "park"))
  ) {
    await eventually(
      page,
      async () => (await cuts()) > 0,
      "a-move-asks-the-server",
    );
    await eventually(
      page,
      () => says(page, "The server didn't answer. Try again."),
      "a-failed-move-says-so",
    );
    await eventually(
      page,
      async () => (await drawn(page)) === before,
      "a-failed-move-goes-back",
    );
  }

  await page.evaluate(() => {
    document.documentElement.dataset["cut"] = "off";
  });
};

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "work",
  maxSteps: 14,
  horizonMs: 1500,
  sheet: "work",
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const element = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work");

      const root = element?.shadowRoot;

      const dataset = (name: string) =>
        element instanceof HTMLElement ? (element.dataset[name] ?? "") : "";

      const table = root?.querySelector("gw-table")?.shadowRoot;
      const counts: Record<string, number> = {};

      for (const button of table
        ?.querySelector("gw-filter-bar")
        ?.shadowRoot?.querySelectorAll("[data-value]") ?? []) {
        const [label, count] = button.children;

        if (label !== undefined && count !== undefined)
          counts[label.textContent?.trim() ?? ""] = Number(count.textContent);
      }

      const coordinators: Record<string, number> = {};

      const select = table
        ?.querySelector("gw-filter-bar")
        ?.shadowRoot?.querySelector("gw-select");

      // One count a choice: a label with two wouldn't read
      for (const option of select?.options ?? []) {
        const found = String(option.label).match(/^([^()]+) \((\d+)\)$/);

        if (found?.[1] !== undefined) coordinators[found[1]] = Number(found[2]);
      }

      return {
        counts,
        coordinators,
        present: root != null,
        width: window.innerWidth,
        loaded: dataset("load") === "ready",
        page: dataset("page") === "" ? null : dataset("page"),
        selected: dataset("selected"),
        query: dataset("query"),
        coordinator: dataset("coordinator"),
        groups: dataset("groups"),
        folded: dataset("folded")
          .split(",")
          .filter((each) => each !== ""),
        rows: [...(table?.querySelectorAll("[data-title]") ?? [])].map(
          (row) => ({
            id: row.getAttribute("data-work") ?? "",
            group: row.getAttribute("data-group") ?? "",
            title: row.getAttribute("data-title") ?? "",
          }),
        ),
        details: [...(root?.querySelectorAll("[data-detail]") ?? [])].map(
          (detail) => ({
            id: detail.getAttribute("data-detail") ?? "",
            title: detail.querySelector("h2")?.textContent?.trim() ?? "",
            park: detail.querySelector('[data-action="park"]') !== null,
            done: detail.querySelector('[data-action="done"]') !== null,
            putBack: detail.querySelector('[data-action="put-back"]') !== null,
            thread: detail.querySelector('[data-action="thread"]') !== null,
            busy:
              detail
                .querySelector("[data-advance]")
                ?.hasAttribute("disabled") === true,
            refusal:
              detail.querySelector("[data-error]")?.textContent?.trim() ?? "",
          }),
        ),
        refused: dataset("refused"),
      };
    }),
  drive: async (page, action) => {
    if (action.kind === "fail-move") return failMove(page, action.work);

    await page.evaluate((action) => {
      const element = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work");

      const root = element?.shadowRoot;

      // Asks the open piece for a stage it hasn't got. The server answers
      // between steps, so `check` reads what it said
      if (action.kind === "refuse") {
        const detail = root?.querySelector("[data-detail]");
        const field = detail?.querySelector('[data-field="stage"]');
        const advance = detail?.querySelector("[data-advance]");

        if (
          !(element instanceof HTMLElement && field instanceof HTMLElement) ||
          advance?.hasAttribute("disabled") === true
        )
          return;

        element.dataset["refused"] = detail?.getAttribute("data-detail") ?? "";
        Object.assign(field, { value: "review" });
        field.dispatchEvent(
          new Event("change", { bubbles: true, composed: true }),
        );

        return;
      }

      if (action.kind === "press") {
        if (element instanceof HTMLElement) delete element.dataset["refused"];

        const button = root?.querySelector(action.button);

        if (button instanceof HTMLElement) button.click();

        return;
      }

      const table = root?.querySelector("gw-table")?.shadowRoot;

      if (action.kind === "pick") {
        const press = table?.querySelector(
          `tr[data-key="row:${CSS.escape(action.work)}"] td > .press`,
        );

        if (press instanceof HTMLElement) press.click();

        return;
      }

      const find = (within: ParentNode): HTMLInputElement | undefined => {
        const found = within.querySelector('input[type="search"]');

        if (found instanceof HTMLInputElement) return found;

        for (const each of within.querySelectorAll("*")) {
          const inner = each.shadowRoot && find(each.shadowRoot);

          if (inner) return inner;
        }

        return undefined;
      };

      const field = table && find(table);

      if (!field) return;

      field.value = action.query;
      field.dispatchEvent(
        new Event("input", { bubbles: true, composed: true }),
      );
    }, action);
  },
  choices: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    return [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "work" } }),
      step({ page: { kind: "close" } }),
      step({ server: { create: server.work.length } }),
      ...server.work.flatMap((found) => [
        step<DriveAct, Act>({ server: { rename: found.id } }),
        step<DriveAct, Act>({ server: { finish: found.id } }),
      ]),
      ...(view.present
        ? [
            ...view.rows.map((row) =>
              step(drive<DriveAct, Act>({ kind: "pick", work: row.id })),
            ),
            ...view.rows
              .filter((row) => row.group !== "backlog" && row.group !== "done")
              .map((row) =>
                step(drive<DriveAct, Act>({ kind: "fail-move", work: row.id })),
              ),
            ...queries.map((query) =>
              step(drive<DriveAct, Act>({ kind: "search", query })),
            ),
            ...(view.details.length === 0
              ? []
              : [
                  step(drive<DriveAct, Act>({ kind: "refuse" })),
                  ...buttons.map((button) =>
                    step(drive<DriveAct, Act>({ kind: "press", button })),
                  ),
                ]),
          ]
        : []),
    ];
  },
  settling: (view) => view.present && !view.loaded,
  check: (w, snap, view) => {
    if (!view.present) return;

    expect(
      view.details.length <= 1,
      "only-the-picked-work-has-a-detail",
    ).toEqual(true);

    for (const detail of view.details)
      expect(detail.id, "the-detail-is-the-picked-work").toEqual(view.selected);

    if (view.width < 960)
      expect(view.page, "a-narrow-screen-shows-the-list-or-the-detail").toEqual(
        view.selected === "" ? "list" : "detail",
      );

    const needle = view.query.trim().toLowerCase();

    // A search also reads the agent, the id and what's said, so only a title match is certain
    if (needle === "zzz")
      expect(view.rows.length, "a-search-with-no-match-shows-nothing").toEqual(
        0,
      );

    if (snap.inputs > 0) return;

    const stored = new Map(
      serverView(w, ServerView).work.map((each) => [each.id, each]),
    );

    for (const row of view.rows) {
      const held = stored.get(WorkId.make(row.id));

      if (needle === "home assistant")
        expect(held?.coordinator, "a-coordinators-name-finds-its-work").toEqual(
          homeAssistant,
        );

      expect(held?.title, "a-row-shows-the-servers-title").toEqual(row.title);
      expect(
        row.group === "backlog" || row.group === "done",
        "backlog-and-done-work-sits-in-its-group",
      ).toEqual(held?.state === "backlog" || held?.state === "done");
    }

    for (const detail of view.details) {
      const state = stored.get(WorkId.make(detail.id))?.state;

      expect(detail.done, "done-work-cant-be-marked-done-again").toEqual(
        state !== "done",
      );
      expect(detail.park, "backlog-and-done-work-cant-be-parked").toEqual(
        state !== "done" && state !== "backlog",
      );
      expect(detail.putBack, "only-done-work-is-put-back").toEqual(
        state === "done",
      );
      expect(detail.thread, "a-known-inbox-thread-has-its-button").toEqual(
        detail.title.startsWith(threaded),
      );

      if (detail.id === view.refused && !detail.busy)
        expect(detail.refusal, "a-refused-stage-says-which-it-has").toEqual(
          "review isn't a stage this work can move to. It has: build.",
        );
    }

    if (needle !== "" || view.coordinator !== "" || view.groups !== "") return;

    if (view.loaded && view.rows.length > 0) {
      const works = [...stored.values()];

      const inState = (...states: ReadonlyArray<string>) =>
        works.filter((each) => states.includes(each.state)).length;

      for (const [label, count] of [
        ["On you", 0],
        ["Working", 0],
        ["Waiting", 0],
        ["Nobody on it", inState("in-progress", "review")],
        ["Queued", inState("todo")],
        ["Backlog", inState("backlog")],
      ] as const)
        expect(
          view.counts[label] ?? 0,
          "a-group-button-counts-its-work",
        ).toEqual(count);

      expect(
        view.coordinators["General"] ?? 0,
        "a-coordinator-counts-its-work",
      ).toEqual(works.filter((each) => each.coordinator === general).length);
      expect(
        Object.values(view.coordinators).reduce((sum, count) => sum + count, 0),
        "the-coordinators-count-all-the-work",
      ).toEqual(works.length);
    }

    const shown = new Set(view.rows.map((row) => row.id));

    // A folded group's rows aren't drawn
    if (view.folded.length === 0 && view.loaded && view.rows.length > 0)
      for (const id of stored.keys())
        expect(shown.has(id), "the-list-holds-every-piece").toEqual(true);
  },
});
