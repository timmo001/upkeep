/**
 * The Work sheet's browser suite, over a store seeded with two projects, three
 * goals and work with different stage sets, one of them owned by another
 * coordinator and one holding a branch. Its actions switch the tree and the
 * board, filter them, open a piece of work, advance it, move it to a stage,
 * move it to one it can't have, and (on the server) advance, rename and create
 * work and change its state. It checks that the tree and the board are the
 * same work in the same order as the server's own tree, that each piece of
 * work shows only the stages it has and sits on one of them, that a refused
 * move says which stages it can take, and that a change on the server moves
 * one row and loads nothing again.
 *
 * Under tear-browser 0.4.0 an open stream stops reaching the page after a
 * real press, so the checks against the server's store hold while `inputs` is
 * 0; the checks on what the page shows hold in every regime.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import {
  BranchClaim,
  Goal,
  type Kind,
  Project,
  Work as WorkSchema,
  type Stage,
  type State,
} from "@upkeep/api/work/Schema";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";
import {
  buildTree,
  columns,
  everyWork,
  matches,
  noFilter,
  shown,
  states,
} from "./work/tree.ts";

const general = CoordinatorId.make("general");
const homeAssistant = CoordinatorId.make("home-assistant");
const repo = Schema.decodeSync(RepoSlug)("timmo001/upkeep");

const seed = Effect.gen(function* () {
  const work = yield* Work.Service;

  const upkeep = yield* work.createProject({ title: "Upkeep" });
  const home = yield* work.createProject({ title: "Home" });

  const rebuild = yield* work.createGoal({
    project: upkeep.id,
    title: "Rebuild",
  });

  const docs = yield* work.createGoal({ project: upkeep.id, title: "Docs" });
  const lights = yield* work.createGoal({ project: home.id, title: "Lights" });

  const first = yield* work.create({
    goal: rebuild.id,
    kind: "task",
    title: "Build the sheets",
    stages: ["build"],
    coordinator: general,
    repos: [repo],
  });

  yield* work.create({
    goal: rebuild.id,
    kind: "feature",
    title: "Plan and build search",
    stages: ["research", "spec", "build", "review"],
    coordinator: general,
  });

  const bug = yield* work.create({
    goal: docs.id,
    kind: "bug",
    title: "Fix the docs build",
    stages: ["build", "review"],
    coordinator: general,
  });

  yield* work.update({ work: bug.id, patch: { state: "todo" } });
  yield* work.create({
    kind: "research",
    title: "Look at the shell",
    stages: ["research"],
    coordinator: general,
  });
  yield* work.create({
    goal: lights.id,
    kind: "task",
    title: "Wire the porch light",
    stages: ["build"],
    coordinator: homeAssistant,
  });

  yield* work.workOn({ work: first.id, repo, branch: "wave5/c3" });
}).pipe(Effect.orDie);

type Act =
  | { readonly advance: string }
  | { readonly state: string }
  | { readonly rename: string }
  | { readonly create: number };

const byTitle = (title: string) =>
  Effect.flatMap(Work.Service, (work) => work.list({})).pipe(
    Effect.map((all) => all.find((found) => found.title === title)),
  );

const nextState = (state: State): State =>
  states[(states.indexOf(state) + 1) % states.length] ?? "backlog";

const act = (action: Act) =>
  Effect.gen(function* () {
    const work = yield* Work.Service;

    if ("create" in action) {
      const goals = yield* work.goals({});

      const goal = goals[0];

      if (goal === undefined)
        return yield* work.create({
          kind: "task",
          title: `Late ${action.create}`,
          stages: ["build"],
          coordinator: general,
        });

      return yield* work.create({
        goal: goal.id,
        kind: "task",
        title: `Late ${action.create}`,
        stages: ["build"],
        coordinator: general,
      });
    }

    const found = yield* byTitle(
      "advance" in action
        ? action.advance
        : "state" in action
          ? action.state
          : action.rename,
    );

    if (found === undefined) return;

    if ("advance" in action) return yield* work.advance({ work: found.id });

    if ("state" in action)
      return yield* work.update({
        work: found.id,
        patch: { state: nextState(found.state) },
      });

    return yield* work.update({
      work: found.id,
      patch: { title: `${found.title} again` },
    });
  }).pipe(Effect.ignore);

const ServerView = Schema.Struct({
  projects: Schema.Array(Project),
  goals: Schema.Array(Goal),
  work: Schema.Array(WorkSchema),
  claims: Schema.Array(BranchClaim),
});

const observe = Effect.gen(function* () {
  const work = yield* Work.Service;

  return {
    projects: Schema.encodeSync(Schema.Array(Project))(yield* work.projects()),
    goals: Schema.encodeSync(Schema.Array(Goal))(yield* work.goals({})),
    work: Schema.encodeSync(Schema.Array(WorkSchema))(yield* work.list({})),
    claims: Schema.encodeSync(Schema.Array(BranchClaim))(
      yield* work.claims({}),
    ),
  };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  mode: Schema.NullOr(Schema.String),
  coordinator: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.Number),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.String,
      column: Schema.NullOr(Schema.String),
      goal: Schema.NullOr(Schema.String),
      stages: Schema.Array(Schema.String),
      current: Schema.NullOr(Schema.String),
      open: Schema.Boolean,
      error: Schema.NullOr(Schema.String),
      claims: Schema.Number,
      titleField: Schema.NullOr(Schema.String),
      bodyField: Schema.NullOr(Schema.String),
      canSave: Schema.Boolean,
    }),
  ),
});

type DriveAct =
  | { readonly kind: "mode"; readonly to: "tree" | "board" }
  | {
      readonly kind: "filter";
      readonly field: "coordinator" | "state" | "kind";
      readonly value: string;
    }
  | { readonly kind: "toggle"; readonly work: string }
  | { readonly kind: "advance"; readonly work: string }
  | { readonly kind: "stage"; readonly work: string; readonly stage: Stage }
  | { readonly kind: "refuse"; readonly work: string }
  | { readonly kind: "retitle"; readonly work: string }
  | { readonly kind: "state"; readonly work: string; readonly state: State };

const allStages: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

const kinds: ReadonlyArray<Kind> = ["task", "bug", "feature", "research"];

const filterValues = {
  coordinator: ["all", "general", "home-assistant"],
  state: ["all", ...states],
  kind: ["all", "task", "bug", "feature", "research"],
};

/** What the refused-move message promises: the stages the work does have. */
const refusal = "isn't a stage this work can move to";

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "work",
  maxSteps: 14,
  sheet: "work",
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work")?.shadowRoot;

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const valueOf = (selector: string) => {
        const field: unknown = root?.querySelector(selector);

        return field instanceof HTMLElement && "value" in field
          ? String(field.value)
          : null;
      };

      const count =
        text(root?.querySelector("[data-count]"))?.match(/\d+/)?.[0] ?? null;

      const fieldValue = (element: Element | null | undefined) =>
        element instanceof HTMLElement && "value" in element
          ? String(element.value)
          : null;

      return {
        present: root != null,
        mode: valueOf("[data-view]"),
        coordinator: valueOf('[data-filter="coordinator"]'),
        state: valueOf('[data-filter="state"]'),
        kind: valueOf('[data-filter="kind"]'),
        count: count === null ? null : Number(count),
        items: [...(root?.querySelectorAll("li.work[data-work]") ?? [])].map(
          (li) => ({
            id: li.getAttribute("data-work") ?? "",
            title: text(li.querySelector("h5")) ?? "",
            state: li.getAttribute("data-state") ?? "",
            column:
              li.closest("[data-column]")?.getAttribute("data-column") ?? null,
            goal:
              li.closest("[data-goal]")?.getAttribute("data-goal") ??
              (li.closest("[data-loose]") === null ? null : "loose"),
            stages: [...li.querySelectorAll("[data-stage]")].map(
              (each) => each.getAttribute("data-stage") ?? "",
            ),
            current:
              li
                .querySelector("[data-stage][data-current]")
                ?.getAttribute("data-stage") ?? null,
            open: li.querySelector("[data-detail]") !== null,
            error: text(li.querySelector("[data-error]")),
            claims: li.querySelectorAll("[data-claim]").length,
            titleField: fieldValue(li.querySelector('[data-field="title"]')),
            bodyField: fieldValue(li.querySelector('[data-field="body"]')),
            canSave:
              li.querySelector("[data-save]") !== null &&
              !li.querySelector("[data-save]")?.hasAttribute("disabled"),
          }),
        ),
      };
    }),
  drive: async (page, action) => {
    const pressIn = (work: string, selector: string) =>
      page.evaluate(
        ({ work, selector }) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work")
            ?.shadowRoot?.querySelector(`li.work[data-work="${work}"]`);

          const target = card?.querySelector(selector);

          // A disclosure is pressed at its summary row, inside the component
          const summary = target?.shadowRoot?.querySelector("summary");

          if (summary instanceof HTMLElement) summary.click();
          else if (
            target instanceof HTMLElement &&
            !target.hasAttribute("disabled")
          )
            target.click();
        },
        { work, selector },
      );

    const set = (scope: string | undefined, selector: string, value: string) =>
      page.evaluate(
        ({ scope, selector, value }) => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work")?.shadowRoot;

          const from =
            scope === undefined
              ? root
              : root?.querySelector(`li.work[data-work="${scope}"]`);

          const field = from?.querySelector(selector);

          if (field instanceof HTMLElement) {
            Object.assign(field, { value });
            field.dispatchEvent(new Event("change", { bubbles: true }));
          }
        },
        { scope, selector, value },
      );

    const opened = (work: string) =>
      page.evaluate((work) => {
        const card = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-work")
          ?.shadowRoot?.querySelector(`li.work[data-work="${work}"]`);

        return card?.querySelector("[data-detail]") !== null;
      }, work);

    const open = async (work: string) => {
      if (!(await opened(work))) await pressIn(work, "[data-toggle]");
    };

    switch (action.kind) {
      case "mode":
        return set(undefined, "[data-view]", action.to);
      case "filter":
        return set(undefined, `[data-filter="${action.field}"]`, action.value);
      case "toggle":
        return pressIn(action.work, "[data-toggle]");
      case "advance":
        await open(action.work);

        return pressIn(action.work, "[data-advance]");
      case "stage":
        await open(action.work);

        return set(action.work, '[data-field="stage"]', action.stage);
      case "refuse": {
        await open(action.work);

        const refused = await page.evaluate((work) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work")
            ?.shadowRoot?.querySelector(`li.work[data-work="${work}"]`);

          const stages = [
            ...(card?.querySelectorAll("[data-stage]") ?? []),
          ].map((each) => each.getAttribute("data-stage") ?? "");

          const current = card
            ?.querySelector("[data-stage][data-current]")
            ?.getAttribute("data-stage");

          const order = ["research", "spec", "build", "review"];
          const at = current == null ? -1 : stages.indexOf(current);

          return (
            order.find((stage) => !stages.includes(stage)) ??
            (at >= 0 ? stages[0] : undefined) ??
            null
          );
        }, action.work);

        if (refused === null) return;

        await set(action.work, '[data-field="stage"]', refused);

        return;
      }

      case "retitle": {
        await open(action.work);

        return page.evaluate(async (work) => {
          const element = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work");

          const card = () =>
            element?.shadowRoot?.querySelector(`li.work[data-work="${work}"]`);

          const field: unknown = card()?.querySelector('[data-field="title"]');

          if (!(field instanceof HTMLElement) || !("value" in field)) return;

          const original = String(field.value);

          const type = (value: string) => {
            Object.assign(field, { value });
            field.dispatchEvent(new Event("input", { bubbles: true }));
          };

          type(`${original.trim()} again  `);

          if (
            element !== null &&
            element !== undefined &&
            "updateComplete" in element
          )
            await element.updateComplete;

          const save = card()?.querySelector("[data-save]");

          if (save instanceof HTMLElement && !save.hasAttribute("disabled"))
            save.click();
          else type(original);
        }, action.work);
      }

      case "state":
        await open(action.work);

        return set(action.work, '[data-field="state"]', action.state);
    }
  },
  choices: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "work" } }),
      step({ page: { kind: "close" } }),
      step({ server: { create: server.work.length } }),
      ...server.work.flatMap((found) => [
        step<DriveAct, Act>({ server: { advance: found.title } }),
        step<DriveAct, Act>({ server: { state: found.title } }),
        step<DriveAct, Act>({ server: { rename: found.title } }),
      ]),
    ];

    if (!view.present) return out;

    out.push(
      step(drive<DriveAct, Act>({ kind: "mode", to: "tree" })),
      step(drive<DriveAct, Act>({ kind: "mode", to: "board" })),
      ...filterValues.coordinator.map((value) =>
        step(
          drive<DriveAct, Act>({ kind: "filter", field: "coordinator", value }),
        ),
      ),
      ...filterValues.state.map((value) =>
        step(drive<DriveAct, Act>({ kind: "filter", field: "state", value })),
      ),
      ...filterValues.kind.map((value) =>
        step(drive<DriveAct, Act>({ kind: "filter", field: "kind", value })),
      ),
    );

    for (const row of view.items) {
      out.push(
        step(drive<DriveAct, Act>({ kind: "toggle", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "advance", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "refuse", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "retitle", work: row.id })),
        ...allStages.map((stage) =>
          step(drive<DriveAct, Act>({ kind: "stage", work: row.id, stage })),
        ),
        ...states.map((state) =>
          step(drive<DriveAct, Act>({ kind: "state", work: row.id, state })),
        ),
      );
    }

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    if (!view.present) return;

    const stored = new Map(
      server.work.map((found) => [String(found.id), found]),
    );

    for (const row of view.items) {
      if (row.current !== null)
        expect(
          row.stages.includes(row.current),
          "work-sits-on-a-stage-it-has",
        ).toEqual(true);

      if (row.error !== null && row.error.includes(refusal)) {
        const has = stored.get(row.id)?.stages ?? [];

        expect(
          row.error.endsWith(
            `It has: ${has.length === 0 ? "none" : has.join(", ")}.`,
          ),
          "refusal-names-the-stages-the-work-has",
        ).toEqual(true);
      }

      const held = stored.get(row.id);

      if (row.canSave && held !== undefined)
        expect(
          row.titleField?.trim() !== held.title || row.bodyField !== held.body,
          "a-saved-title-leaves-nothing-to-save",
        ).toEqual(true);
    }

    if (snap.inputs > 0) return;

    const filter = {
      ...noFilter,
      coordinator: [general, homeAssistant].find(
        (each) => each === view.coordinator,
      ),
      state: states.find((each) => each === view.state),
      kind: kinds.find((each) => each === view.kind),
    };

    const tree = buildTree(server.projects, server.goals, server.work);
    const wanted = everyWork(shown(tree, filter)).map((found) => found.id);

    expect(view.count, "count-is-the-work-shown").toEqual(wanted.length);

    if (view.mode === "board") {
      for (const column of columns(tree, filter))
        expect(
          view.items
            .filter((row) => row.column === column.state)
            .map((row) => row.id),
          "board-column-holds-the-servers-work-in-its-state",
        ).toEqual(column.work.map((found) => found.id));
    } else {
      expect(
        view.items.map((row) => row.id),
        "tree-holds-the-servers-work-in-tree-order",
      ).toEqual(wanted);
    }

    expect(
      view.items.map((row) => row.id).toSorted(),
      "tree-and-board-show-the-same-work",
    ).toEqual(
      server.work
        .filter((found) => matches(found, filter))
        .map((found) => found.id)
        .toSorted(),
    );
    // The sessions column also loads `work.list` with its own `work.changes`:
    // each area lists once for each stream it opens, and the command menu
    // lists once with no stream as the page gets its server, so a change that
    // refetches puts the lists ahead of the streams plus that one
    expect(snap.rpcCalls["work.list"], "work-changes-refetch-nothing").toEqual(
      (snap.rpcCalls["work.changes"] ?? 0) + 1,
    );

    for (const row of view.items) {
      const found = stored.get(row.id);

      expect(found === undefined, "shown-work-is-in-the-store").toEqual(false);
      expect(row.stages, "work-shows-only-its-own-stages").toEqual(
        found?.stages ?? [],
      );
      expect(row.current, "work-shows-its-stage").toEqual(found?.stage ?? null);
      expect(row.state, "work-shows-its-state").toEqual(found?.state ?? "");
      expect(row.title, "work-shows-its-title").toEqual(found?.title ?? "");

      if (row.open)
        expect(row.claims, "claimed-branches-are-listed").toEqual(
          server.claims.filter((claim) => claim.work === row.id).length,
        );
    }
  },
});
