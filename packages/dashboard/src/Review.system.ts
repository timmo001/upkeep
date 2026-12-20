/**
 * The Review sheet's browser suite, over a held batch of wiki decision changes
 * (four proposals to two pages). The sheet opens with the page, by the first
 * open item a review is for, and its actions reject one proposal from the
 * page, answer the batch (Approve all, Reject all) and press j and k. It
 * checks that every proposal drawn is the server's, under the page it names,
 * with a Reject of its own, that the footer is always the item's own two
 * answers, and that j and k move between proposals and stop at the ends.
 *
 * The suite's wiki has no pages, so every change reads as a new page and what
 * a diff draws is for `review/diff.test.ts`.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import * as Wiki from "@upkeep/api/wiki/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const proposals = [
  ["repos/acme/thing", "Branch safety"],
  ["repos/acme/thing", "Test runs"],
  ["sources/acme", "Release cadence"],
  ["sources/acme", "Automation style"],
] as const;

const seed = Effect.gen(function* () {
  const wiki = yield* Wiki.Service;

  for (const [index, [path, heading]] of proposals.entries())
    yield* wiki.propose({
      key: `review-${index}`,
      path: WikiPath.make(path),
      kind: "decision",
      heading,
      text: `Kind: design decision, set by him\n\n${heading}: written down so an agent follows it.\n`,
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
      reject: Schema.Boolean,
    }),
  ),
  footer: Schema.Array(Schema.String),
  /** What the last j or k found: the focused proposal's place before and after, and how many there were; null before one. */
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
});

type DriveAct =
  | { readonly kind: "reject-first" }
  | { readonly kind: "answer"; readonly answer: "approve" | "reject" }
  | { readonly kind: "key"; readonly key: "j" | "k" };

export default sheetTest<DriveAct, never, typeof ViewSchema.Type>({
  id: "review",
  maxSteps: 6,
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

      return {
        present: root != null,
        rows: rows.map((li) => ({
          id: li.getAttribute("data-proposal") ?? "",
          page: li.closest("[data-page]")?.getAttribute("data-page") ?? "",
          reject: li.querySelector("[data-reject]") != null,
        })),
        footer: [
          ...(root?.querySelectorAll("[data-footer] [data-answer]") ?? []),
        ]
          .map((each) => each.getAttribute("data-answer") ?? "")
          .toSorted(),
        keyPress: JSON.parse(document.body.dataset["keyPress"] ?? "null"),
        at: focused === null ? -1 : rows.indexOf(focused),
      };
    }),
  drive: (page, action) =>
    page.evaluate((act) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

      if (act.kind !== "key") delete document.body.dataset["keyPress"];

      if (act.kind === "reject-first") {
        const button = root?.querySelector("[data-reject]");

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
    }, action),
  choices: (_w, _snap, view) => {
    // No resize: a viewport change with a gw-code diff drawn never settles under Tear
    const out = [step(drive<DriveAct, never>({ kind: "key", key: "j" }))];

    if (!view.present || view.rows.length === 0) return out;

    return [
      ...out,
      step(drive<DriveAct, never>({ kind: "reject-first" })),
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

    for (const row of view.rows) {
      expect(pathOf.get(row.id), "every-proposal-drawn-is-the-servers").toEqual(
        row.page,
      );
      expect(row.reject, "every-proposal-has-a-reject").toEqual(true);
    }

    if (view.present && view.rows.length > 0)
      expect(view.footer, "the-footer-is-the-items-two-answers").toEqual([
        "approve",
        "reject",
      ]);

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
