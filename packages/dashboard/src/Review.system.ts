/**
 * The Review sheet's browser suite, over a held batch of wiki decision changes
 * (five proposals to two pages, two of them replacing the same entry). The
 * sheet opens with the page, by the first open item a review is for, and its
 * actions press a row, reject or approve the proposal picked, answer the batch
 * (Approve all, Reject all) and press j and k. It checks that every proposal
 * in the list is the server's, under the page it names, that the page beside it
 * is the one picked (and the address's) with an Approve and a Reject of its
 * own (unless it's the only one left, which names its page once and has
 * Reject all at the top, or is queued to land, which the page says once the
 * server has it queued), that the answers at the top are always the item's own
 * two, that changes replacing the same entry are said so once and hold
 * Approve all back until they're settled, and that j and k move between
 * proposals and stop at the ends, and that the toast a batch closes with says
 * how many were queued and how many rejected, as the server has them.
 *
 * The suite's wiki holds one stub page for each of the two paths, so the
 * proposals can be made, and what a diff draws is for `review/diff.test.ts`.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import * as Wiki from "@upkeep/api/wiki/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { seedPage } from "./live/seed.ts";
import { chooseInRowMenu, openRowMenu, serverView } from "./system-harness.ts";

const proposals = [
  ["repos/acme/thing", "Branch safety"],
  ["repos/acme/thing", "Branch safety"],
  ["repos/acme/thing", "Test runs"],
  ["sources/acme", "Release cadence"],
  ["sources/acme", "Automation style"],
] as const;

const pages = [
  ["repos/acme/thing", "repo"],
  ["sources/acme", "note"],
] as const;

const seed = Effect.gen(function* () {
  const wiki = yield* Wiki.Service;

  for (const [path, kind] of pages)
    yield* seedPage({
      path,
      title: path,
      kind,
      // Each entry proposed is already the user's decision, so changing it is held
      markdown: `---\ntitle: ${path}\n---\n\n## Decisions\n\n${[
        ...new Set(
          proposals.flatMap(([page, heading]) =>
            page === path ? [heading] : [],
          ),
        ),
      ]
        .map(
          (heading) =>
            `### ${heading}\n\nKind: design decision, set by the user\nSays: What the page already held.\n`,
        )
        .join("\n")}`,
    });

  for (const [index, [path, heading]] of proposals.entries())
    yield* wiki.propose({
      key: `review-${index}`,
      path: WikiPath.make(path),
      kind: "decision",
      heading,
      text: `Kind: design decision, set by him\n\n${heading}: written down so an agent follows it (${index}).\n`,
      why: `The suite's reason ${index}`,
      by: { coordinator: CoordinatorId.make("upkeep") },
      urgent: index === proposals.length - 1,
    });
});

const ServerView = Schema.Struct({
  proposals: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      path: Schema.String,
      heading: Schema.String,
      state: Schema.String,
    }),
  ),
});

const observe = Effect.gen(function* () {
  const all = yield* (yield* Wiki.Service).proposals();

  return {
    proposals: all.map((each) => ({
      id: each.id,
      path: each.path,
      heading: each.heading ?? "",
      state: each.state,
    })),
  };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      page: Schema.String,
      /** The row says it's queued to land. */
      queued: Schema.Boolean,
      /** It has a ⋮, so a menu. */
      more: Schema.Boolean,
    }),
  ),
  /** The change the last row menu entry was chosen on, and which entry; null before one, or after any other action. */
  fromMenu: Schema.NullOr(
    Schema.Struct({ id: Schema.String, pick: Schema.String }),
  ),
  /** The one picked, as the list marks it and as the address names it. */
  picked: Schema.NullOr(Schema.String),
  addressed: Schema.NullOr(Schema.String),
  /** The page of the one picked: its own Approve and Reject (or that it's queued to land). */
  detail: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      reject: Schema.Boolean,
      approve: Schema.Boolean,
      queued: Schema.Boolean,
    }),
  ),
  /** The page paths drawn as headings over the proposals, and whether every diff drawn is uncapped (true when none is drawn). */
  headings: Schema.Number,
  uncapped: Schema.Boolean,
  footer: Schema.Array(Schema.String),
  /** How many entries say their changes replace each other, whether the footer says why Approve all is off, and whether it is. */
  clashNotes: Schema.Number,
  blocked: Schema.Boolean,
  approveOff: Schema.Boolean,
  /** What the last press of a row found: the row, the one picked after, and what the address named; null before one, or after any other action. */
  pickPress: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      picked: Schema.NullOr(Schema.String),
      addressed: Schema.NullOr(Schema.String),
    }),
  ),
  /** What the last j or k found: the focused proposal's place before it and how many there were; null before one, or after any other action. */
  keyPress: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      before: Schema.Number,
      rows: Schema.Number,
    }),
  ),
  /** The focused proposal's place now, -1 for none. */
  at: Schema.Number,
  /** What the page's toast says, if one is showing. */
  toast: Schema.NullOr(Schema.String),
});

type DriveAct =
  | { readonly kind: "reject-first" }
  | { readonly kind: "approve-first" }
  | { readonly kind: "row"; readonly index: number }
  | { readonly kind: "answer"; readonly answer: "approve" | "reject" }
  | { readonly kind: "key"; readonly key: "j" | "k" }
  | {
      readonly kind: "menu";
      readonly index: number;
      readonly via: "right" | "key" | "hold";
      readonly pick: "approve" | "reject" | null;
    };

export default sheetTest<DriveAct, never, typeof ViewSchema.Type>({
  id: "review",
  maxSteps: 9,
  sheet: "review",
  seed,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

      const rows = [...(root?.querySelectorAll("li[data-proposal]") ?? [])];
      const focused = root?.activeElement?.closest("li[data-proposal]") ?? null;
      const detail = root?.querySelector("[data-detail]");

      return {
        present: root != null,
        rows: rows.map((li) => ({
          id: li.getAttribute("data-proposal") ?? "",
          page: li.closest("[data-page]")?.getAttribute("data-page") ?? "",
          queued: li.textContent?.includes("Queued to land") === true,
          more: li.querySelector("[data-menu-trigger]") !== null,
        })),
        fromMenu: JSON.parse(document.body.dataset["fromMenu"] ?? "null"),
        picked:
          root
            ?.querySelector("li[data-proposal][aria-current=true]")
            ?.getAttribute("data-proposal") ?? null,
        addressed: new URL(location.href).searchParams.get("change"),
        detail:
          detail == null
            ? null
            : {
                id: detail.getAttribute("data-detail") ?? "",
                reject: detail.querySelector("[data-reject]") != null,
                approve: detail.querySelector("[data-approve]") != null,
                queued: detail.querySelector("[data-queued]") != null,
              },
        headings: root?.querySelectorAll(".group h4").length ?? 0,
        uncapped: [...(root?.querySelectorAll("upkeep-diff") ?? [])].every(
          (diff) => getComputedStyle(diff).maxHeight === "none",
        ),
        footer: [
          ...(root?.querySelectorAll("[data-footer] [data-answer]") ?? []),
        ]
          .map((each) => each.getAttribute("data-answer") ?? "")
          .toSorted(),
        clashNotes: root?.querySelectorAll("[data-clash-note]").length ?? 0,
        blocked: root?.querySelector("[data-blocked]") != null,
        approveOff:
          root
            ?.querySelector("[data-footer] [data-answer=approve]")
            ?.hasAttribute("disabled") === true,
        pickPress:
          document.body.dataset["pickPress"] === undefined
            ? null
            : {
                id: document.body.dataset["pickPress"],
                picked:
                  root
                    ?.querySelector("li[data-proposal][aria-current=true]")
                    ?.getAttribute("data-proposal") ?? null,
                addressed: new URL(location.href).searchParams.get("change"),
              },
        keyPress: JSON.parse(document.body.dataset["keyPress"] ?? "null"),
        at: focused === null ? -1 : rows.indexOf(focused),
        // The one toaster every toast goes to; answers have their own toast in it too
        toast:
          Array.from(
            document
              .querySelector("body > gw-toaster")
              ?.shadowRoot?.querySelectorAll(".toast") ?? [],
            (shown) => shown.textContent,
          ).find((text) => /^(Queued to land|Rejected)/.test(text)) ?? null,
      };
    }),
  drive: async (page, action) => {
    await page.evaluate(() => {
      delete document.body.dataset["fromMenu"];
    });

    if (action.kind === "menu") {
      const row = page
        .locator("upkeep-review li[data-proposal]")
        .nth(action.index);

      if ((await row.count()) === 0) return;

      await page.evaluate(() => {
        delete document.body.dataset["keyPress"];
        delete document.body.dataset["pickPress"];
      });
      await openRowMenu(row, action.via);

      if (action.pick === null) {
        await row.evaluate((element) => {
          const menu = element.closest("gw-context-menu");

          if (menu !== null && "close" in menu) menu.close();
        });

        return;
      }

      await row.evaluate((element, pick) => {
        document.body.dataset["fromMenu"] = JSON.stringify({
          id: element.getAttribute("data-proposal"),
          pick,
        });
      }, action.pick);

      if (!(await chooseInRowMenu(row, action.pick)))
        throw new Error("a-changes-menu-has-approve-and-reject");

      return;
    }

    await page.evaluate((act) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

      if (act.kind !== "key") delete document.body.dataset["keyPress"];

      if (act.kind !== "row") delete document.body.dataset["pickPress"];

      if (act.kind === "row") {
        const row = root?.querySelectorAll("li[data-proposal]")[act.index];

        if (!(row instanceof HTMLElement)) return;

        row.click();

        document.body.dataset["pickPress"] =
          row.getAttribute("data-proposal") ?? "";

        return;
      }

      if (act.kind === "reject-first") {
        const button = root
          ?.querySelector("[data-reject]")
          ?.shadowRoot?.querySelector("gw-button");

        if (button instanceof HTMLElement) button.click();

        return;
      }

      if (act.kind === "approve-first") {
        const button = root
          ?.querySelector("[data-approve]")
          ?.shadowRoot?.querySelector("gw-button");

        if (button instanceof HTMLElement) button.click();

        return;
      }

      if (act.kind === "answer") {
        const button = root?.querySelector(
          `[data-footer] [data-answer=${act.answer}]`,
        );

        if (button instanceof HTMLElement) button.click();

        return;
      }

      const placeOf = () => {
        const rows = [...(root?.querySelectorAll("li[data-proposal]") ?? [])];
        const focused = root?.activeElement?.closest("li[data-proposal]");

        return {
          rows: rows.length,
          at: focused == null ? -1 : rows.indexOf(focused),
        };
      };

      const before = placeOf();

      let target: Element | null = document.activeElement;

      while (target?.shadowRoot?.activeElement)
        target = target.shadowRoot.activeElement;

      (target ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: act.key,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );

      document.body.dataset["keyPress"] = JSON.stringify({
        key: act.key,
        before: before.at,
        rows: before.rows,
      });
    }, action);
  },
  choices: (w, _snap, view) => {
    // No resize: a viewport change with a diff drawn never settles under Tear
    const out = [step(drive<DriveAct, never>({ kind: "key", key: "j" }))];

    if (!view.present || view.rows.length === 0) return out;

    // A change's row has a menu while the batch holds others and it isn't queued
    const menus = view.rows.flatMap((row, index) =>
      view.rows.length === 1 || row.queued
        ? []
        : (["right", "key", "hold"] as const).map((via, at) =>
            step(
              drive<DriveAct, never>({
                kind: "menu",
                index,
                via,
                pick:
                  ([null, "approve", "reject"] as const)[(w.step + at) % 3] ??
                  null,
              }),
            ),
          ),
    );

    // Once a change is decided on its own the walk carries on one change at a time, so a batch can close on its last
    const started =
      view.rows.length < proposals.length ||
      view.rows.some((row) => row.queued);

    const presses = view.rows.map((_row, index) =>
      step(drive<DriveAct, never>({ kind: "row", index })),
    );

    if (started)
      return [
        ...out,
        ...presses,
        ...menus,
        step(drive<DriveAct, never>({ kind: "reject-first" })),
        step(drive<DriveAct, never>({ kind: "approve-first" })),
        step(drive<DriveAct, never>({ kind: "approve-first" })),
        step(drive<DriveAct, never>({ kind: "reject-first" })),
        step(drive<DriveAct, never>({ kind: "answer", answer: "approve" })),
        step(drive<DriveAct, never>({ kind: "answer", answer: "reject" })),
      ];

    return [
      ...out,
      ...presses,
      ...menus,
      step(drive<DriveAct, never>({ kind: "reject-first" })),
      step(drive<DriveAct, never>({ kind: "approve-first" })),
      step(drive<DriveAct, never>({ kind: "key", key: "k" })),
      step(drive<DriveAct, never>({ kind: "answer", answer: "approve" })),
      step(drive<DriveAct, never>({ kind: "answer", answer: "reject" })),
    ];
  },
  check: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    const pathOf = new Map(
      server.proposals.map((each) => [each.id, each.path]),
    );

    const lone = view.rows.length === 1;

    const stateOf = new Map(
      server.proposals.map((each) => [each.id, each.state]),
    );

    for (const row of view.rows)
      expect(row.more, "a-change-has-a-menu-while-it-can-be-decided").toEqual(
        !lone && !row.queued,
      );

    if (view.fromMenu?.pick === "approve")
      expect(
        stateOf.get(view.fromMenu.id),
        "approve-from-the-menu-queues-the-change",
      ).toEqual("queued");

    if (view.fromMenu?.pick === "reject")
      expect(
        stateOf.get(view.fromMenu.id) ?? "rejected",
        "reject-from-the-menu-rejects-the-change",
      ).toEqual("rejected");

    // The closing toast says what happened to the batch, as the server has it: every change is queued or rejected by then
    const said = view.toast;

    if (
      said !== null &&
      (said.startsWith("Queued to land") || said.startsWith("Rejected"))
    ) {
      const queued = server.proposals.filter(
        (each) => each.state === "queued",
      ).length;

      const mixed = /^Queued to land: (\d+), rejected: (\d+)$/.exec(said);

      if (mixed !== null) {
        expect(
          Number(mixed[1]),
          "the-closing-toast-counts-what-was-queued",
        ).toEqual(queued);
        expect(
          Number(mixed[2]),
          "the-closing-toast-counts-what-was-rejected",
        ).toEqual(proposals.length - queued);
      } else if (said.startsWith("Queued to land")) {
        expect(
          queued,
          "a-toast-of-everything-queued-follows-no-rejection",
        ).toEqual(proposals.length);
      } else {
        expect(queued, "a-toast-of-rejection-follows-nothing-queued").toEqual(
          0,
        );
      }
    }

    for (const row of view.rows) {
      expect(pathOf.get(row.id), "every-proposal-drawn-is-the-servers").toEqual(
        row.page,
      );
      expect(
        row.queued,
        "a-proposal-says-queued-to-land-only-once-the-server-has-queued-it",
      ).toEqual(row.queued && stateOf.get(row.id) === "queued");
    }

    // The page of the one picked has its own Approve and Reject, or says it's queued to land, and none when it's the only one
    if (view.detail !== null) {
      expect(
        view.detail.reject,
        "a-proposal-has-its-own-reject-unless-it-is-the-only-one",
      ).toEqual(!lone && !view.detail.queued);
      expect(
        view.detail.approve,
        "a-proposal-has-its-own-approve-beside-its-reject",
      ).toEqual(view.detail.reject);
      expect(
        view.detail.queued,
        "the-page-says-queued-to-land-only-once-the-server-has-queued-it",
      ).toEqual(view.detail.queued && stateOf.get(view.detail.id) === "queued");
    }

    // The sheet is a wide one here (60rem or more), so a list and a page sit side by side: one is always picked, and the address names it
    if (view.present && view.rows.length > 0) {
      expect(
        view.picked !== null,
        "a-wide-sheet-always-has-one-picked",
      ).toEqual(true);
      expect(view.addressed, "the-address-names-the-one-picked").toEqual(
        view.picked,
      );
      expect(view.detail?.id ?? null, "the-page-is-the-one-picked").toEqual(
        view.picked,
      );
    }

    // Pressing a row picks it
    if (view.pickPress !== null) {
      expect(view.pickPress.picked, "a-pressed-row-is-picked").toEqual(
        view.pickPress.id,
      );
      expect(view.pickPress.addressed, "a-picked-row-is-addressed").toEqual(
        view.pickPress.id,
      );
    }

    // The only proposal left names its page once, and its diff runs the pane's height
    if (view.present && lone) {
      expect(view.headings, "the-only-proposal-names-its-page-once").toEqual(0);
      expect(view.uncapped, "the-only-proposals-diff-is-not-capped").toEqual(
        true,
      );
    }

    if (view.present && view.rows.length > 0)
      expect(view.footer, "the-footer-is-the-items-two-answers").toEqual([
        "approve",
        "reject",
      ]);

    // Changes that replace the same entry are said so once each, and until they're settled Approve all is off with the reason beside it
    const headingOf = new Map(
      server.proposals.map((each) => [each.id, each.heading]),
    );

    const entries = Map.groupBy(
      view.rows,
      (row) => `${row.page}|${headingOf.get(row.id) ?? ""}`,
    );

    const clashes = [...entries.values()].filter((rows) => rows.length > 1);

    if (view.present && view.rows.length > 0) {
      expect(view.clashNotes, "each-clash-is-said-once").toEqual(
        clashes.length,
      );
      expect(
        view.approveOff,
        "approve-all-is-off-while-there-is-a-clash",
      ).toEqual(clashes.length > 0);
      expect(view.blocked, "the-reason-shows-while-approve-all-is-off").toEqual(
        clashes.length > 0,
      );
    }

    const press = view.keyPress;

    if (press === null || press.rows !== view.rows.length) return;

    // j goes down and k up, one at a time, and neither leaves the list
    if (press.before >= 0) {
      const expected =
        press.key === "j"
          ? Math.min(press.before + 1, press.rows - 1)
          : Math.max(press.before - 1, 0);

      expect(view.at, "j-and-k-move-by-one-and-stop-at-the-ends").toEqual(
        expected,
      );
    }
  },
});
