/**
 * The Commits sheet's browser suite. GitHub is out of reach of the test
 * server, so no commit is ever listed: what the trial drives is the sheet's
 * scope. It opens for the coordinator the page follows (`?sheet=commits`), the
 * model switches it to every coordinator and to one of them, and the sheet
 * reads again for each, saying so when GitHub can't be reached. A link with
 * `?repo=` opens it on one repository (across every coordinator), and the
 * model follows such a link, then clears the filter again, and goes Back and
 * Forward over an entry it pushed, the sheet staying mounted.
 *
 * Invariants: the address names the sheet; the coordinator select says the
 * scope the sheet is reading for, and the repository select starts at any
 * repository or the one the address names, which the address always says,
 * after Back and Forward too;
 * once a read is done with nothing listed, the table says it has
 * no commits or the sheet says why; and the sheet has no raw `<button>` of
 * its own.
 */
import { expect } from "@anomaly/tear/mbt";
import { Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";

const ViewSchema = Schema.Struct({
  sheet: Schema.NullOr(Schema.String),
  scope: Schema.String,
  /** The repository the address names, from `?repo=`; empty without one. */
  address: Schema.String,
  repo: Schema.String,
  load: Schema.String,
  coordinatorSelect: Schema.NullOr(Schema.String),
  repoSelect: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.String),
  table: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  rawButtons: Schema.Number,
});

type Action =
  | { readonly kind: "look" }
  | { readonly kind: "scope"; readonly value: string }
  /** The page opens again at a link to the sheet on one repository, or on none. */
  | { readonly kind: "link"; readonly repo: string | null }
  | { readonly kind: "any-repository" }
  /** The page keeps its address as an entry of its own, as a sheet that pushed one would, so Back has somewhere to land. */
  | { readonly kind: "entry" }
  | { readonly kind: "back" }
  | { readonly kind: "forward" };

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "commits",
  maxSteps: 6,
  sheet: "commits",
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const host = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-commits");

      const root = host?.shadowRoot;

      const value = (selector: string) => {
        const select = root?.querySelector(selector);

        return select != null && "value" in select
          ? String(select.value)
          : null;
      };

      return {
        sheet: new URL(location.href).searchParams.get("sheet"),
        address: new URL(location.href).searchParams.get("repo") ?? "",
        scope: host instanceof HTMLElement ? (host.dataset["scope"] ?? "") : "",
        repo: host instanceof HTMLElement ? (host.dataset["repo"] ?? "") : "",
        load: host instanceof HTMLElement ? (host.dataset["load"] ?? "") : "",
        coordinatorSelect: value('gw-select[data-filter="coordinator"]'),
        repoSelect: value('gw-select[data-filter="repo"]'),
        count: root?.querySelector("[data-count]")?.textContent?.trim() ?? null,
        table: root?.querySelector("gw-table") != null,
        error: root?.querySelector("[data-error]")?.textContent?.trim() ?? null,
        rawButtons: Array.from(root?.querySelectorAll("button") ?? []).filter(
          (button) => button.closest("gw-table, gw-select") === null,
        ).length,
      };
    }),
  drive: async (page, action) => {
    if (action.kind === "link") {
      const url = new URL(page.url());

      if (action.repo === null) url.searchParams.delete("repo");
      else url.searchParams.set("repo", action.repo);

      await page.goto(url.href);

      return;
    }

    if (action.kind === "entry") {
      await page.evaluate(() => {
        history.pushState({ tearEntry: true }, "", location.href);
      });

      return;
    }

    if (action.kind === "back" || action.kind === "forward") {
      // Back only from an entry the trial pushed, so it never leaves the page; the page's popstate lands in a task of its own
      await page.evaluate(
        (what) =>
          new Promise<void>((resolve) => {
            const pushed = history.state?.tearEntry === true;

            if (what === "back" && !pushed) {
              resolve();

              return;
            }

            addEventListener("popstate", () => resolve(), { once: true });
            setTimeout(resolve, 150);

            if (what === "back") history.back();
            else history.forward();
          }),
        action.kind,
      );

      return;
    }

    await page.evaluate((what) => {
      if (what.kind === "look") return;

      const filter = what.kind === "scope" ? "coordinator" : "repo";

      const select = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-commits")
        ?.shadowRoot?.querySelector(`gw-select[data-filter="${filter}"]`);

      if (select != null && "value" in select) {
        select.value = what.kind === "scope" ? what.value : "all";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }, action);
  },
  choices: () => [
    step(drive<Action, never>({ kind: "look" })),
    step(drive<Action, never>({ kind: "scope", value: "all" })),
    step(drive<Action, never>({ kind: "scope", value: "kestrel" })),
    step(drive<Action, never>({ kind: "link", repo: "timmo001/upkeep" })),
    step(drive<Action, never>({ kind: "link", repo: null })),
    step(drive<Action, never>({ kind: "any-repository" })),
    step(drive<Action, never>({ kind: "entry" })),
    step(drive<Action, never>({ kind: "back" })),
    step(drive<Action, never>({ kind: "forward" })),
  ],
  check: (_w, _snap, view) => {
    expect(view.sheet, "the-address-names-the-commits-sheet").toEqual(
      "commits",
    );
    expect(view.rawButtons, "the-sheet-has-no-raw-button").toEqual(0);

    if (view.scope !== "")
      expect(
        view.coordinatorSelect,
        "the-coordinator-select-says-the-scope-read-for",
      ).toEqual(view.scope);

    if (view.scope !== "")
      expect(
        view.address,
        "the-address-names-the-repository-the-sheet-filters-to",
      ).toEqual(view.repo);

    expect(view.repoSelect ?? "all", "the-repository-starts-at-any").toEqual(
      view.repo === "" ? "all" : view.repo,
    );

    if (view.load === "ready")
      expect(
        view.table || view.error !== null,
        "a-finished-read-shows-the-table-or-says-why-not",
      ).toEqual(true);
  },
});
