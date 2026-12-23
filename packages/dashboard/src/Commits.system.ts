/**
 * The Commits sheet's browser suite. GitHub is out of reach of the test
 * server, so no commit is ever listed or read: what the trial drives is the
 * sheet's scope and the picked commit's place in the address. It opens for the
 * coordinator the page follows (`?sheet=commits`), the model switches it to
 * every coordinator and to one of them, and the sheet reads again for each,
 * saying so when GitHub can't be reached. A link with `?repo=` opens it on one
 * repository (across every coordinator), and the model follows such a link,
 * then clears the filter again, and goes Back and Forward over an entry it
 * pushed, the sheet staying mounted. A link with `?commit=` opens it on a
 * commit or a comparison, listed or not. A link with `?since=` opens it on the
 * commits made since then, and the model presses the Since button to show
 * every commit again.
 *
 * Invariants: the address names the sheet; the coordinator select says the
 * scope the sheet is reading for, and the repository select starts at any
 * repository or the one the address names, which the address always says,
 * after Back and Forward too; the Since button shows exactly when the address
 * names a time, which the sheet reads from; a commit or comparison in the
 * address is the one picked, and never filters the list; its detail names it
 * and offers Open in GitHub whether or not it could be read, and with none
 * picked the detail asks for one; once a read is done with nothing listed, the
 * list says it has no commits or the sheet says why; and the only raw
 * `<button>`s are the rows.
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
  /** The commit or comparison the address names, from `?commit=`; empty without one. */
  commit: Schema.String,
  /** The time the address names, from `?since=`; empty without one. */
  sinceAddress: Schema.String,
  since: Schema.String,
  sinceButton: Schema.Boolean,
  selected: Schema.String,
  /** What the detail's top row names. */
  where: Schema.NullOr(Schema.String),
  github: Schema.Boolean,
  asks: Schema.Boolean,
  load: Schema.String,
  coordinatorSelect: Schema.NullOr(Schema.String),
  repoSelect: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.String),
  rows: Schema.Number,
  empty: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  rawButtons: Schema.Number,
});

type Action =
  | { readonly kind: "look" }
  | { readonly kind: "scope"; readonly value: string }
  /**
   * The page opens again at a link to the sheet with one of its parameters
   * set, or without it: a repository, a commit or comparison, or the time to
   * list the commits since.
   */
  | {
      readonly kind: "link";
      readonly name: "repo" | "commit" | "since";
      readonly to: string | null;
    }
  | { readonly kind: "any-time" }
  | { readonly kind: "any-repository" }
  /** The page keeps its address as an entry of its own, as a sheet that pushed one would, so Back has somewhere to land. */
  | { readonly kind: "entry" }
  | { readonly kind: "back" }
  | { readonly kind: "forward" };

const commit = `timmo001/upkeep@${"a".repeat(40)}`;
const range = `timmo001/upkeep@${"a".repeat(40)}...${"b".repeat(40)}`;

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

      const data = host instanceof HTMLElement ? host.dataset : undefined;
      const address = new URL(location.href).searchParams;

      return {
        sheet: address.get("sheet"),
        address: address.get("repo") ?? "",
        commit: address.get("commit") ?? "",
        sinceAddress: address.get("since") ?? "",
        since: data?.["since"] ?? "",
        sinceButton: root?.querySelector('[data-filter="since"]') != null,
        scope: data?.["scope"] ?? "",
        repo: data?.["repo"] ?? "",
        selected: data?.["selected"] ?? "",
        load: data?.["load"] ?? "",
        where:
          root?.querySelector(".commit-top .where")?.textContent?.trim() ??
          null,
        github:
          root?.querySelector('.commit-top [data-action="github"]') != null,
        asks:
          root?.querySelector(
            '.pane.detail > gw-empty-state[heading="Pick a commit"]',
          ) != null,
        coordinatorSelect: value('gw-select[data-filter="coordinator"]'),
        repoSelect: value('gw-select[data-filter="repo"]'),
        count: root?.querySelector("[data-count]")?.textContent?.trim() ?? null,
        rows: root?.querySelectorAll("[data-row]").length ?? 0,
        empty: root?.querySelector("[data-empty]") != null,
        error: root?.querySelector("[data-error]")?.textContent?.trim() ?? null,
        rawButtons: Array.from(root?.querySelectorAll("button") ?? []).filter(
          (button) =>
            !button.classList.contains("open") &&
            button.closest("gw-select") === null,
        ).length,
      };
    }),
  drive: async (page, action) => {
    if (action.kind === "link") {
      const url = new URL(page.url());

      if (action.to === null) url.searchParams.delete(action.name);
      else url.searchParams.set(action.name, action.to);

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
      // Back only from an entry the trial pushed, so it never leaves the page
      await page.evaluate((what) => {
        if (what === "forward") history.forward();
        else if (history.state?.tearEntry === true) history.back();
      }, action.kind);

      return;
    }

    await page.evaluate((what) => {
      if (what.kind === "look") return;

      if (what.kind === "any-time") {
        const button = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-commits")
          ?.shadowRoot?.querySelector('[data-filter="since"]');

        if (button instanceof HTMLElement) button.click();

        return;
      }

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
    step(
      drive<Action, never>({
        kind: "link",
        name: "repo",
        to: "timmo001/upkeep",
      }),
    ),
    step(drive<Action, never>({ kind: "link", name: "repo", to: null })),
    step(drive<Action, never>({ kind: "link", name: "commit", to: commit })),
    step(drive<Action, never>({ kind: "link", name: "commit", to: null })),
    step(drive<Action, never>({ kind: "link", name: "commit", to: range })),
    step(
      drive<Action, never>({
        kind: "link",
        name: "since",
        to: "1797940000000",
      }),
    ),
    step(drive<Action, never>({ kind: "any-time" })),
    step(drive<Action, never>({ kind: "any-repository" })),
    step(drive<Action, never>({ kind: "entry" })),
    step(drive<Action, never>({ kind: "back" })),
    step(drive<Action, never>({ kind: "forward" })),
  ],
  check: (_w, _snap, view) => {
    expect(view.sheet, "the-address-names-the-commits-sheet").toEqual(
      "commits",
    );
    expect(view.rawButtons, "the-only-raw-buttons-are-the-rows").toEqual(0);
    expect(view.selected, "the-commit-in-the-address-is-picked").toEqual(
      view.commit,
    );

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

    expect(
      view.sinceButton,
      "the-since-button-shows-with-a-time-in-the-address",
    ).toEqual(view.sinceAddress !== "");

    if (view.scope !== "")
      expect(view.since, "the-sheet-reads-since-the-address-time").toEqual(
        view.sinceAddress,
      );

    if (view.commit === "")
      expect(view.asks, "with-no-commit-the-detail-asks-for-one").toEqual(true);
    else {
      expect(
        view.where?.startsWith(
          view.commit === range ? "aaaaaaa...bbbbbbb" : "aaaaaaa",
        ) === true,
        "the-detail-names-the-picked-commit",
      ).toEqual(true);
      expect(view.github, "a-picked-commit-offers-open-in-github").toEqual(
        true,
      );
    }

    if (view.load === "ready")
      expect(
        view.rows > 0 || view.empty || view.error !== null,
        "a-finished-read-shows-commits-or-says-why-not",
      ).toEqual(true);
  },
});
