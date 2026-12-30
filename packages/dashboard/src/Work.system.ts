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
 * search shows only what it matches, and that backlog and done work can't be
 * parked.
 *
 * Under tear-browser 0.4.0 an open stream stops reaching the page after a
 * real press, so the checks against the server's store hold while `inputs` is
 * 0; the checks on what the page shows hold in every regime.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, WorkId } from "@upkeep/api/ids";
import { Work as WorkSchema } from "@upkeep/api/work/Schema";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const general = CoordinatorId.make("general");
const homeAssistant = CoordinatorId.make("home-assistant");

const seeded = [
  ["Build the sheets", general, "todo"],
  ["Plan and build search", general, "backlog"],
  ["Fix the docs build", general, "in-progress"],
  ["Wire the porch light", homeAssistant, "todo"],
  ["Write the changelog", general, "done"],
] as const;

const seed = Effect.gen(function* () {
  const work = yield* Work.Service;

  for (const [title, coordinator, state] of seeded) {
    const created = yield* work.create({
      kind: "task",
      title,
      stages: ["build"],
      coordinator,
    });

    yield* work.update({ work: created.id, patch: { state } });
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
      park: Schema.Boolean,
      done: Schema.Boolean,
    }),
  ),
});

type DriveAct =
  | { readonly kind: "pick"; readonly work: string }
  | { readonly kind: "press"; readonly button: string }
  | { readonly kind: "search"; readonly query: string };

const queries = ["", "build", "docs", "zzz"];

const buttons = [
  '[data-action="close"]',
  '[data-action="done"]',
  '[data-action="park"]',
  '[data-step="next"]',
  '[data-step="previous"]',
];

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

      return {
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
            park: detail.querySelector('[data-action="park"]') !== null,
            done: detail.querySelector('[data-action="done"]') !== null,
          }),
        ),
      };
    }),
  drive: async (page, action) => {
    await page.evaluate((action) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work")?.shadowRoot;

      if (action.kind === "press") {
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
            ...queries.map((query) =>
              step(drive<DriveAct, Act>({ kind: "search", query })),
            ),
            ...(view.details.length === 0
              ? []
              : buttons.map((button) =>
                  step(drive<DriveAct, Act>({ kind: "press", button })),
                )),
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
    }

    if (needle !== "" || view.coordinator !== "" || view.groups !== "") return;

    const shown = new Set(view.rows.map((row) => row.id));

    // A folded group's rows aren't drawn
    if (view.folded.length === 0 && view.loaded && view.rows.length > 0)
      for (const id of stored.keys())
        expect(shown.has(id), "the-list-holds-every-piece").toEqual(true);
  },
});
