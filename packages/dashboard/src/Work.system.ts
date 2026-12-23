/**
 * The Work sheet's browser suite, over a store seeded with two projects, three
 * goals and work with different stage sets and states, one of them owned by
 * another coordinator and one holding a branch. The sheet is a wide one
 * (three quarters of the window up to a cap), with the list or the board on the left and the picked work on the
 * right (a page of its own on a phone). Its actions switch between the list
 * and the board, filter them (search, coordinator, state chips, kind,
 * repository), fold a group, pick work with a press (a row or a card), the
 * keys (up and down, and across the board's columns) or a jump from the
 * command menu, close the detail with Escape, go back from a phone's detail
 * page, advance work, move it to a stage, move it to one it can't have, and
 * (on the server) advance, rename and create work and change its state. It
 * checks that the list is the server's own tree under the filters, in order,
 * that the board holds the same work in a column for each state, that each
 * piece of work shows only the stages it has and sits on one of them, that
 * only the picked work has a detail and the page is the list or the detail
 * where the width makes them pages, that a pick opens that work and keeps it
 * in the address, that a key lands on the card the board's keys say and
 * Escape closes the detail and returns the focus, that a refused move says
 * which stages it can take, and that a change on the server moves one row or
 * card and loads nothing again.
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
import {
  chooseInRowMenu,
  openRowMenu,
  pickInMenu,
  serverView,
} from "./system-harness.ts";
import { boardStep, isBoardKey } from "./work/board.ts";
import {
  buildTree,
  columnsOf,
  everyWork,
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

  const moving = yield* work.create({
    goal: rebuild.id,
    kind: "task",
    title: "Move the log into the sheet",
    stages: ["build", "review"],
    coordinator: general,
  });

  const shipped = yield* work.create({
    goal: docs.id,
    kind: "task",
    title: "Write the changelog",
    stages: ["build"],
    coordinator: general,
  });

  yield* work.update({ work: moving.id, patch: { state: "in-progress" } });
  yield* work.update({ work: shipped.id, patch: { state: "done" } });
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
  width: Schema.Number,
  loaded: Schema.Boolean,
  page: Schema.NullOr(Schema.String),
  selected: Schema.String,
  /** The address's `work`, which is the picked work. */
  address: Schema.String,
  layout: Schema.String,
  /** The board alone has the sheet, with the detail not beside it. */
  alone: Schema.Boolean,
  query: Schema.String,
  coordinator: Schema.String,
  states: Schema.Array(Schema.String),
  kind: Schema.String,
  repo: Schema.String,
  folded: Schema.Array(Schema.String),
  /** The filters a narrow list folds behind one Filters button: whether it is there, how many it says are set, whether they are open and whether the folded ones show. */
  fold: Schema.Struct({
    folding: Schema.Boolean,
    count: Schema.Number,
    open: Schema.Boolean,
    secondaryShown: Schema.Boolean,
  }),
  count: Schema.NullOr(
    Schema.Struct({ shown: Schema.Number, total: Schema.Number }),
  ),
  /** What the chips say they would show. */
  chips: Schema.Record(Schema.String, Schema.Number),
  /** The groups drawn, with whether each is open. */
  groups: Schema.Array(
    Schema.Struct({ id: Schema.String, open: Schema.Boolean }),
  ),
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.String,
      goal: Schema.NullOr(Schema.String),
      current: Schema.Boolean,
      focusable: Schema.Boolean,
    }),
  ),
  /** The board's columns, with the count in each heading and the cards it holds. */
  columns: Schema.Array(
    Schema.Struct({
      state: Schema.String,
      count: Schema.Number,
      cards: Schema.Array(Schema.String),
    }),
  ),
  cards: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.String,
      column: Schema.String,
      stage: Schema.String,
      current: Schema.Boolean,
      focusable: Schema.Boolean,
    }),
  ),
  details: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      stages: Schema.Array(Schema.String),
      current: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      claims: Schema.Number,
      titleField: Schema.NullOr(Schema.String),
      bodyField: Schema.NullOr(Schema.String),
      canSave: Schema.Boolean,
      hasBack: Schema.Boolean,
    }),
  ),
  focused: Schema.NullOr(Schema.String),
  /** `work:state` just asked for from a row's menu, read once. */
  fromMenu: Schema.String,
});

type DriveAct =
  | { readonly kind: "query"; readonly value: string }
  | {
      readonly kind: "filter";
      readonly field: "coordinator" | "kind" | "repo";
      readonly value: string;
    }
  | { readonly kind: "chip"; readonly state: State }
  | { readonly kind: "view"; readonly value: "list" | "board" }
  | { readonly kind: "clear" }
  | { readonly kind: "filters" }
  | { readonly kind: "fold"; readonly group: string }
  | { readonly kind: "pick"; readonly work: string }
  | { readonly kind: "jump"; readonly work: string }
  | { readonly kind: "back" }
  | { readonly kind: "escape" }
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "advance"; readonly work: string }
  | { readonly kind: "stage"; readonly work: string; readonly stage: Stage }
  | { readonly kind: "refuse"; readonly work: string }
  | { readonly kind: "retitle"; readonly work: string }
  | { readonly kind: "state"; readonly work: string; readonly state: State }
  | {
      readonly kind: "menu";
      readonly work: string;
      readonly via: "right" | "key" | "hold";
    };

const allStages: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

const kinds: ReadonlyArray<Kind> = ["task", "bug", "feature", "research"];

const queries = ["", "build", "docs", "w", "zzz"];

const filterValues = {
  coordinator: ["all", "general", "home-assistant"],
  kind: ["all", ...kinds],
  repo: ["all", repo],
};

const groupIds = ["loose"];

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
      const element = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-work");

      const root = element?.shadowRoot;

      const text = (node: Element | null | undefined) =>
        node?.textContent?.trim() ?? null;

      const fieldValue = (node: Element | null | undefined) =>
        node instanceof HTMLElement && "value" in node
          ? String(node.value)
          : null;

      const dataset = (name: string) =>
        element instanceof HTMLElement ? (element.dataset[name] ?? "") : "";

      const count = text(root?.querySelector("[data-count]"))?.match(
        /(\d+) of (\d+)/,
      );

      const chips = Object.fromEntries(
        [...(root?.querySelectorAll("[data-filter-state]") ?? [])].map(
          (chip) => [
            chip.getAttribute("data-filter-state") ?? "",
            Number(chip.textContent?.match(/(\d+)\s*$/)?.[1] ?? "0"),
          ],
        ),
      );

      const active = root?.activeElement;
      const fromMenu = document.body.dataset["fromMenu"] ?? "";

      delete document.body.dataset["fromMenu"];

      return {
        fromMenu,
        present: root != null,
        width: window.innerWidth,
        loaded: dataset("load") === "ready",
        page:
          element instanceof HTMLElement
            ? (element.dataset["page"] ?? null)
            : null,
        selected: dataset("selected"),
        address: new URL(location.href).searchParams.get("work") ?? "",
        layout: dataset("view"),
        alone: root?.querySelector(".split[data-alone]") != null,
        query: dataset("query"),
        coordinator: dataset("coordinator"),
        states: dataset("states")
          .split(",")
          .filter((each) => each !== ""),
        kind: dataset("kind"),
        repo: dataset("repo"),
        folded: [
          ...(root?.querySelectorAll("[data-fold][aria-expanded='false']") ??
            []),
        ].map((each) => each.getAttribute("data-fold") ?? ""),
        fold: (() => {
          const toggle = root?.querySelector("[data-filters-toggle]");

          return {
            folding:
              toggle instanceof HTMLElement &&
              getComputedStyle(toggle).display !== "none",
            count: Number(text(toggle?.querySelector("[data-filters-count]"))),
            open: toggle?.getAttribute("aria-expanded") === "true",
            secondaryShown: [
              ...(root?.querySelectorAll(".bar .secondary") ?? []),
            ].some((each) => getComputedStyle(each).display !== "none"),
          };
        })(),
        count:
          count == null
            ? null
            : { shown: Number(count[1]), total: Number(count[2]) },
        chips,
        groups: [...(root?.querySelectorAll("[data-group]") ?? [])].map(
          (each) => ({
            id: each.getAttribute("data-group") ?? "",
            open:
              each
                .querySelector("[data-fold]")
                ?.getAttribute("aria-expanded") === "true",
          }),
        ),
        rows: [...(root?.querySelectorAll("li.item[data-work]") ?? [])].map(
          (li) => ({
            id: li.getAttribute("data-work") ?? "",
            title: li.getAttribute("data-title") ?? "",
            state: li.getAttribute("data-state") ?? "",
            goal:
              li.closest("[data-goal]")?.getAttribute("data-goal") ??
              (li.closest("[data-group='loose']") === null ? null : "loose"),
            current: li.getAttribute("aria-current") === "true",
            focusable:
              li.querySelector("[data-open]")?.getAttribute("tabindex") === "0",
          }),
        ),
        columns: [...(root?.querySelectorAll("[data-column]") ?? [])].map(
          (each) => ({
            state: each.getAttribute("data-column") ?? "",
            count: Number(
              each.querySelector("[data-column-count]")?.textContent?.trim() ??
                "0",
            ),
            cards: [...each.querySelectorAll("li.card[data-work]")].map(
              (li) => li.getAttribute("data-work") ?? "",
            ),
          }),
        ),
        cards: [...(root?.querySelectorAll("li.card[data-work]") ?? [])].map(
          (li) => ({
            id: li.getAttribute("data-work") ?? "",
            title: li.getAttribute("data-title") ?? "",
            state: li.getAttribute("data-state") ?? "",
            column:
              li.closest("[data-column]")?.getAttribute("data-column") ?? "",
            stage: li.getAttribute("data-stage") ?? "",
            current: li.getAttribute("aria-current") === "true",
            focusable:
              li.querySelector("[data-open]")?.getAttribute("tabindex") === "0",
          }),
        ),
        details: [...(root?.querySelectorAll("[data-detail]") ?? [])].map(
          (each) => ({
            id: each.getAttribute("data-detail") ?? "",
            title: text(each.querySelector("h2")) ?? "",
            stages: [...each.querySelectorAll("[data-stage]")].map(
              (stage) => stage.getAttribute("data-stage") ?? "",
            ),
            current:
              each
                .querySelector("[data-stage][data-current]")
                ?.getAttribute("data-stage") ?? null,
            error: text(each.querySelector("[data-error]")),
            claims: each.querySelectorAll("[data-claim]").length,
            titleField: fieldValue(each.querySelector('[data-field="title"]')),
            bodyField: fieldValue(each.querySelector('[data-field="body"]')),
            canSave:
              each.querySelector("[data-save]") !== null &&
              !each.querySelector("[data-save]")?.hasAttribute("disabled"),
            hasBack: each.querySelector("[data-back]") !== null,
          }),
        ),
        focused: active?.getAttribute("data-open") ?? null,
      };
    }),
  drive: async (page, action) => {
    const rootHandle = () =>
      page.evaluateHandle(
        () =>
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work")?.shadowRoot,
      );

    type RootHandle = Awaited<ReturnType<typeof rootHandle>>;

    const withRoot = async <R>(use: (root: RootHandle) => Promise<R>) => {
      const root = await rootHandle();

      try {
        return await use(root);
      } finally {
        await root.dispose();
      }
    };

    const press = (selector: string) =>
      withRoot((handle) =>
        handle.evaluate((root, selector) => {
          const target = root?.querySelector(selector);

          if (target instanceof HTMLElement && !target.hasAttribute("disabled"))
            target.click();
        }, selector),
      );

    const set = (selector: string, value: string, event: string) =>
      withRoot((handle) =>
        handle.evaluate(
          (root, arg) => {
            const field = root?.querySelector(arg.selector);

            if (field instanceof HTMLElement) {
              Object.assign(field, { value: arg.value });
              field.dispatchEvent(
                new Event(arg.event, { bubbles: true, composed: true }),
              );
            }
          },
          { selector, value, event },
        ),
      );

    const pick = (work: string) =>
      withRoot((handle) =>
        handle.evaluate((root, selector) => {
          const target = root?.querySelector(selector);

          if (
            target instanceof HTMLElement &&
            !target.hasAttribute("disabled")
          ) {
            target.click();

            return true;
          }

          return false;
        }, `[data-open="${work}"]`),
      );

    const picked = () =>
      page.evaluate(
        () =>
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-work")
            ?.getAttribute("data-selected") ?? "",
      );

    /** Whether the sheet shows this work as picked once it has drawn: a narrow screen swaps its pages a microtask later. Tear holds the page's timers while an action runs, so this waits on the sheet's own update, never a timeout. */
    const selectedSoon = (work: string) =>
      page.evaluate(async (wanted) => {
        const element = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-work");

        for (let turn = 0; turn < 5; turn += 1) {
          await Promise.resolve();

          if (element != null && "updateComplete" in element)
            await element.updateComplete;
        }

        return element?.getAttribute("data-selected") === wanted;
      }, work);

    const open = async (work: string) => {
      if ((await picked()) !== work) await pick(work);
    };

    switch (action.kind) {
      case "query":
        return set('[data-filter="query"]', action.value, "input");
      case "filter":
        return set(`[data-filter="${action.field}"]`, action.value, "change");
      case "chip":
        return press(`[data-filter-state="${action.state}"]`);
      case "view":
        return withRoot((handle) =>
          handle.evaluate((root, value) => {
            const segment = root
              ?.querySelector("[data-view]")
              ?.shadowRoot?.querySelector(`input[value="${value}"]`);

            if (segment instanceof HTMLElement) segment.click();
          }, action.value),
        );
      case "clear":
        return press('[data-action="clear-filters"]');
      case "filters":
        return press("[data-filters-toggle]");
      case "fold":
        return press(`[data-fold="${action.group}"]`);
      case "pick": {
        if ((await pick(action.work)) && !(await selectedSoon(action.work)))
          throw new Error(`Pressing ${action.work} didn't pick it`);

        return;
      }

      case "jump":
        return page.evaluate(pickInMenu, `work:${action.work}`);
      case "back":
        return press("[data-back]");
      case "escape": {
        const before = await picked();

        if (before === "") return;

        const closed = await withRoot((handle) =>
          handle.evaluate(async (root, work) => {
            const element = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-work");

            const detail = root?.querySelector("[data-detail]");

            if (root == null || detail == null) return "none";

            detail.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Escape",
                bubbles: true,
                composed: true,
                cancelable: true,
              }),
            );

            // Narrow Escape goes back through history, which settles on a later task: only a wide board is held to it here
            if (innerWidth < 960) return "none";

            for (let turn = 0; turn < 5; turn += 1) {
              await Promise.resolve();

              if (element != null && "updateComplete" in element)
                await element.updateComplete;
            }

            if (element?.getAttribute("data-selected") !== "")
              return "stayed open";

            const found = root.querySelector(
              `[data-open="${CSS.escape(work)}"]`,
            );

            return found === null || root.activeElement === found
              ? "closed"
              : "lost the focus";
          }, before),
        );

        if (closed !== "closed" && closed !== "none")
          throw new Error(`Escape on ${before}: the detail ${closed}`);

        return;
      }

      case "key": {
        const keyed = await withRoot((handle) =>
          handle.evaluate((root, key) => {
            const from = root?.querySelector(
              "[data-open]:focus, [data-open][tabindex='0']",
            );

            // A narrow detail page hides the board, and a hidden card can't take the focus
            if (
              root == null ||
              from == null ||
              from.getClientRects().length === 0
            )
              return null;

            const columns = [...root.querySelectorAll("[data-column]")].map(
              (column) =>
                [...column.querySelectorAll("[data-open]")].map(
                  (card) => card.getAttribute("data-open") ?? "",
                ),
            );

            from.dispatchEvent(
              new KeyboardEvent("keydown", {
                key,
                bubbles: true,
                composed: true,
                cancelable: true,
              }),
            );

            return {
              columns,
              from: from.getAttribute("data-open") ?? "",
              after: root.activeElement?.getAttribute("data-open") ?? null,
            };
          }, action.key),
        );

        if (
          keyed !== null &&
          keyed.columns.length > 0 &&
          isBoardKey(action.key)
        ) {
          const expected = boardStep(keyed.columns, keyed.from, action.key);

          if (expected !== undefined && keyed.after !== expected)
            throw new Error(
              `${action.key} from ${keyed.from} landed on ${keyed.after}, not ${expected}`,
            );
        }

        return;
      }

      case "advance":
        await open(action.work);

        return press("[data-detail] [data-advance]");
      case "stage":
        await open(action.work);

        return set(
          '[data-detail] [data-field="stage"]',
          action.stage,
          "change",
        );
      case "refuse": {
        await open(action.work);

        const refused = await withRoot((handle) =>
          handle.evaluate((root) => {
            const detail = root?.querySelector("[data-detail]");

            const stages = [
              ...(detail?.querySelectorAll("[data-stage]") ?? []),
            ].map((each) => each.getAttribute("data-stage") ?? "");

            const current = detail
              ?.querySelector("[data-stage][data-current]")
              ?.getAttribute("data-stage");

            const order = ["research", "spec", "build", "review"];
            const at = current == null ? -1 : stages.indexOf(current);

            const found =
              order.find((stage) => !stages.includes(stage)) ??
              (at >= 0 ? stages[0] : undefined) ??
              null;

            if (found !== null) {
              const field = root?.querySelector(
                '[data-detail] [data-field="stage"]',
              );

              if (field instanceof HTMLElement) {
                Object.assign(field, { value: found });
                field.dispatchEvent(
                  new Event("change", { bubbles: true, composed: true }),
                );
              }
            }
          }),
        );

        return refused;
      }

      case "retitle": {
        await open(action.work);

        return withRoot((handle) =>
          handle.evaluate(async (root) => {
            const element = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-work");

            const field: unknown = root?.querySelector(
              '[data-detail] [data-field="title"]',
            );

            if (!(field instanceof HTMLElement) || !("value" in field)) return;

            const original = String(field.value);

            const type = (value: string) => {
              Object.assign(field, { value });
              field.dispatchEvent(
                new Event("input", { bubbles: true, composed: true }),
              );
            };

            type(`${original.trim()} again  `);

            if (
              element !== null &&
              element !== undefined &&
              "updateComplete" in element
            )
              await element.updateComplete;

            const save = root?.querySelector("[data-detail] [data-save]");

            if (save instanceof HTMLElement && !save.hasAttribute("disabled"))
              save.click();
            else type(original);
          }),
        );
      }

      // The row's menu opens each way, and its State entry lands as the detail's select does
      case "menu": {
        const row = page.locator(`upkeep-work li[data-work="${action.work}"]`);

        if ((await row.count()) === 0) return;

        const shown = await row.getAttribute("data-state");
        const from = states.find((state) => state === shown);

        if (from === undefined) return;

        await openRowMenu(row, action.via);

        if (!(await chooseInRowMenu(row, `state:${nextState(from)}`)))
          throw new Error("a-rows-menu-sets-the-state-its-detail-does");

        // Checked on the next look, once the server's answer has landed
        return page.evaluate(
          (asked) => {
            document.body.dataset["fromMenu"] = asked;
          },
          `${action.work}:${nextState(from)}`,
        );
      }

      case "state":
        await open(action.work);

        return set(
          '[data-detail] [data-field="state"]',
          action.state,
          "change",
        );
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
      ...(["list", "board"] as const).flatMap((value) =>
        // The model spends most steps on rows and cards, so the view is offered
        // often enough that a run is sure to move between the two
        Array.from({ length: 8 }, () =>
          step(drive<DriveAct, Act>({ kind: "view", value })),
        ),
      ),
      ...queries.map((value) =>
        step(drive<DriveAct, Act>({ kind: "query", value })),
      ),
      ...states.map((state) =>
        step(drive<DriveAct, Act>({ kind: "chip", state })),
      ),
      ...(view.query !== "" ||
      view.states.length > 0 ||
      view.coordinator !== "" ||
      view.kind !== "" ||
      view.repo !== ""
        ? [step(drive<DriveAct, Act>({ kind: "clear" }))]
        : []),
      ...(view.fold.folding
        ? [step(drive<DriveAct, Act>({ kind: "filters" }))]
        : []),
      ...filterValues.coordinator.map((value) =>
        step(
          drive<DriveAct, Act>({ kind: "filter", field: "coordinator", value }),
        ),
      ),
      ...filterValues.kind.map((value) =>
        step(drive<DriveAct, Act>({ kind: "filter", field: "kind", value })),
      ),
      ...filterValues.repo.map((value) =>
        step(drive<DriveAct, Act>({ kind: "filter", field: "repo", value })),
      ),
      ...[...view.groups.map((group) => group.id), ...groupIds].map((group) =>
        step(drive<DriveAct, Act>({ kind: "fold", group })),
      ),
      ...["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].map(
        (key) => step(drive<DriveAct, Act>({ kind: "key", key })),
      ),
      ...(view.selected !== "" && (view.layout === "board" || view.width < 960)
        ? [step(drive<DriveAct, Act>({ kind: "escape" }))]
        : []),
      ...(view.page === "detail"
        ? [
            step(drive<DriveAct, Act>({ kind: "back" })),
            step<DriveAct, Act>({ page: { kind: "close" } }),
          ]
        : []),
    );

    for (const found of server.work)
      out.push(step(drive<DriveAct, Act>({ kind: "jump", work: found.id })));

    for (const row of [...view.rows, ...view.cards]) {
      out.push(
        step(drive<DriveAct, Act>({ kind: "pick", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "advance", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "refuse", work: row.id })),
        step(drive<DriveAct, Act>({ kind: "retitle", work: row.id })),
        ...allStages.map((stage) =>
          step(drive<DriveAct, Act>({ kind: "stage", work: row.id, stage })),
        ),
        ...states.map((state) =>
          step(drive<DriveAct, Act>({ kind: "state", work: row.id, state })),
        ),
        ...(["right", "key", "hold"] as const).map((via) =>
          step(drive<DriveAct, Act>({ kind: "menu", work: row.id, via })),
        ),
      );
    }

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    if (!view.present) return;

    // A narrow list folds its filters behind one Filters button that says how many are set; a wide one shows them all
    if (view.fold.folding) {
      expect(
        view.fold.count,
        "the-filters-button-says-how-many-are-set",
      ).toEqual(
        [
          view.query.trim() !== "",
          view.coordinator !== "",
          view.states.length > 0,
          view.kind !== "",
          view.repo !== "",
        ].filter(Boolean).length,
      );
      expect(
        view.fold.secondaryShown,
        "the-folded-filters-show-only-when-opened",
      ).toEqual(view.fold.open);
    } else
      expect(
        view.fold.secondaryShown,
        "a-wide-list-shows-every-filter",
      ).toEqual(true);

    const stored = new Map(
      server.work.map((found) => [String(found.id), found]),
    );

    const [asked = "", state] = view.fromMenu.split(":");

    if (asked !== "")
      expect(
        String(stored.get(asked)?.state),
        "a-rows-menu-lands-as-its-select-would",
      ).toEqual(state ?? "");

    // At most one piece of work has its detail, and it is the picked one
    expect(
      view.details.length <= 1,
      "only-the-picked-work-has-a-detail",
    ).toEqual(true);

    for (const detail of view.details) {
      expect(detail.id, "the-detail-is-the-picked-work").toEqual(view.selected);

      if (detail.current !== null)
        expect(
          detail.stages.includes(detail.current),
          "work-sits-on-a-stage-it-has",
        ).toEqual(true);

      if (detail.error !== null && detail.error.includes(refusal)) {
        const has = stored.get(detail.id)?.stages ?? [];

        expect(
          detail.error.endsWith(
            `It has: ${has.length === 0 ? "none" : has.join(", ")}.`,
          ),
          "refusal-names-the-stages-the-work-has",
        ).toEqual(true);
      }

      const held = stored.get(detail.id);

      if (detail.canSave && held !== undefined)
        expect(
          detail.titleField?.trim() !== held.title ||
            detail.bodyField !== held.body,
          "a-saved-title-leaves-nothing-to-save",
        ).toEqual(true);

      // On a phone the chevron is the way back, and only there
      expect(detail.hasBack, "the-back-chevron-is-on-a-narrow-detail").toEqual(
        view.width < 960,
      );
    }

    // Where the width makes the list and the detail pages, one shows
    if (view.width < 960) {
      expect(view.page, "a-narrow-screen-shows-the-list-or-the-detail").toEqual(
        view.selected === "" ? "list" : "detail",
      );

      if (view.page === "detail")
        expect(view.rows.length, "the-detail-page-has-no-list").toEqual(
          view.rows.length,
        );
    } else expect(view.page, "a-wide-screen-shows-both").toEqual("split");

    // Only the picked row or card is current, and the keys land on one of the list
    for (const row of [...view.rows, ...view.cards])
      expect(row.current, "the-picked-row-is-the-current-one").toEqual(
        row.id === view.selected,
      );

    expect(
      [...view.rows, ...view.cards].filter((row) => row.focusable).length <= 1,
      "one-row-takes-the-tab-stop",
    ).toEqual(true);

    // The list or the board is drawn, never both, and a wide board has the whole sheet until something is picked
    expect(
      view.layout === "board"
        ? view.rows.length === 0
        : view.cards.length === 0 && view.columns.length === 0,
      "the-list-and-the-board-are-not-both-drawn",
    ).toEqual(true);

    expect(
      view.alone,
      "a-wide-board-has-the-sheet-until-something-is-picked",
    ).toEqual(
      view.layout === "board" && view.width >= 960 && view.selected === "",
    );

    if (view.alone)
      expect(view.details.length, "an-alone-board-has-no-detail").toEqual(0);

    // Where the change is not a page swap, the address is the picked work
    if (view.page === "split")
      expect(view.address, "the-picked-work-is-in-the-address").toEqual(
        view.selected,
      );

    for (const row of [...view.rows, ...view.cards]) {
      const found = stored.get(row.id);

      if (snap.inputs === 0)
        expect(found === undefined, "shown-work-is-in-the-store").toEqual(
          false,
        );

      if (found !== undefined) {
        expect(row.state, "work-shows-its-state").toEqual(found.state);
        expect(row.title, "work-shows-its-title").toEqual(found.title);
      }
    }

    if (snap.inputs > 0 || !view.loaded) return;

    const filter = {
      ...noFilter,
      query: view.query,
      coordinator: [general, homeAssistant].find(
        (each) => each === view.coordinator,
      ),
      states: states.filter((each) => view.states.includes(each)),
      kind: kinds.find((each) => each === view.kind),
      repo: view.repo === repo ? repo : undefined,
    };

    const tree = buildTree(server.projects, server.goals, server.work);
    const under = shown(tree, filter);

    // The list is the server's own tree under the filters, in order, without a folded group's rows
    const open = (group: string) => !view.folded.includes(group);

    const wanted = [
      ...under.projects.flatMap((node) =>
        open(String(node.project.id))
          ? node.goals.flatMap((item) => item.work.map((found) => found.id))
          : [],
      ),
      ...(open("loose") ? under.loose.map((found) => found.id) : []),
    ];

    if (view.layout === "list")
      expect(
        view.rows.map((row) => row.id),
        "the-list-holds-the-servers-work-under-the-filters-in-tree-order",
      ).toEqual(wanted);

    // The board holds the same work under the same filters, by state, in the chips' order
    if (view.layout === "board" && everyWork(under).length > 0) {
      const columns = columnsOf(everyWork(under), filter);

      expect(
        view.columns.map((column) => column.state),
        "the-board-has-a-column-for-each-state-the-chips-allow",
      ).toEqual(columns.map((column) => column.state));

      expect(
        view.columns.map((column) => column.cards),
        "the-board-holds-the-servers-work-under-the-filters-by-state",
      ).toEqual(columns.map((column) => column.work.map((found) => found.id)));

      expect(
        view.columns.map((column) => column.count),
        "a-column-counts-its-cards",
      ).toEqual(columns.map((column) => column.work.length));

      for (const card of view.cards)
        expect(card.column, "a-card-is-in-its-states-column").toEqual(
          card.state,
        );
    }

    expect(
      view.count,
      "the-count-is-the-work-shown-of-the-work-there-is",
    ).toEqual({
      shown: everyWork(under).length,
      total: server.work.length,
    });

    // Each chip says how many pressing it would show, the other filters kept
    for (const state of states)
      expect(view.chips[state], "a-chip-counts-what-it-would-show").toEqual(
        everyWork(shown(tree, { ...filter, states: [state] })).length,
      );

    // The sessions column also loads `work.list` with its own `work.changes`:
    // each area lists once for each stream it opens, and the command menu
    // lists once with no stream as the page gets its server, so a change that
    // refetches puts the lists ahead of the streams plus that one
    expect(snap.rpcCalls["work.list"], "work-changes-refetch-nothing").toEqual(
      (snap.rpcCalls["work.changes"] ?? 0) + 1,
    );

    for (const detail of view.details) {
      const found = stored.get(detail.id);

      expect(detail.stages, "work-shows-only-its-own-stages").toEqual(
        found?.stages ?? [],
      );
      expect(detail.current, "work-shows-its-stage").toEqual(
        found?.stage ?? null,
      );
      expect(detail.title, "work-shows-its-title-in-its-detail").toEqual(
        found?.title ?? "",
      );
      expect(detail.claims, "claimed-branches-are-listed").toEqual(
        server.claims.filter((claim) => claim.work === detail.id).length,
      );
    }
  },
});
