/**
 * The Review sheet's browser suite, over a held batch of wiki decision changes
 * (five proposals to two pages, two of them replacing the same entry). The
 * sheet opens with the page, by the first open item a review is for, and its
 * actions reject or approve one proposal from the page, answer the batch (Approve all,
 * Reject all) and press j and k. It checks that every proposal drawn is the
 * server's, under the page it names, with an Approve and a Reject of its own (unless it's the
 * only one left, which is open, names its page once and has Reject all at the
 * foot, or is queued to land, which the row says once the server has it queued), that the footer
 * is always the item's own two answers, that changes replacing the same entry
 * are said so once and hold Approve all back until they're settled, and that j
 * and k move between proposals and stop at the ends, and that the toast a
 * batch closes with says how many were queued and how many rejected, as the
 * server has them.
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
import { serverView } from "./system-harness.ts";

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
      markdown: `---\ntitle: ${path}\n---\n\n## Decisions\n\n### Earlier\n\nKind: fact\nSays: What the page already held.\n`,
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
      reject: Schema.Boolean,
      approve: Schema.Boolean,
      /** The row says it's queued to land, in place of the two buttons. */
      queued: Schema.Boolean,
      open: Schema.Boolean,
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
  | { readonly kind: "answer"; readonly answer: "approve" | "reject" }
  | { readonly kind: "key"; readonly key: "j" | "k" };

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

      return {
        present: root != null,
        rows: rows.map((li) => ({
          id: li.getAttribute("data-proposal") ?? "",
          page: li.closest("[data-page]")?.getAttribute("data-page") ?? "",
          reject: li.querySelector("[data-reject]") != null,
          approve: li.querySelector("[data-approve]") != null,
          queued:
            li.querySelector("[data-queued]")?.textContent === "Queued to land",
          open: li.querySelector("gw-expansion")?.hasAttribute("open") === true,
        })),
        headings: root?.querySelectorAll(".group h4").length ?? 0,
        uncapped: [...(root?.querySelectorAll("gw-code") ?? [])].every(
          (code) =>
            getComputedStyle(code)
              .getPropertyValue("--gw-code-max-height")
              .trim() === "none",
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
        keyPress: JSON.parse(document.body.dataset["keyPress"] ?? "null"),
        at: focused === null ? -1 : rows.indexOf(focused),
        toast:
          document
            .querySelector("gw-toaster[data-held-toaster]")
            ?.shadowRoot?.querySelector(".toast")?.textContent ?? null,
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

      if (act.kind === "approve-first") {
        const button = root?.querySelector("[data-approve]");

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

    // Once a change is decided on its own the walk carries on one change at a time, so a batch can close on its last
    const started =
      view.rows.length < proposals.length ||
      view.rows.some((row) => row.queued);

    if (started)
      return [
        ...out,
        step(drive<DriveAct, never>({ kind: "reject-first" })),
        step(drive<DriveAct, never>({ kind: "approve-first" })),
        step(drive<DriveAct, never>({ kind: "approve-first" })),
        step(drive<DriveAct, never>({ kind: "reject-first" })),
        step(drive<DriveAct, never>({ kind: "answer", answer: "approve" })),
        step(drive<DriveAct, never>({ kind: "answer", answer: "reject" })),
      ];

    return [
      ...out,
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
        row.reject,
        "a-proposal-has-its-own-reject-unless-it-is-the-only-one",
      ).toEqual(!lone && !row.queued);
      expect(
        row.approve,
        "a-proposal-has-its-own-approve-beside-its-reject",
      ).toEqual(row.reject);
      expect(
        row.queued,
        "a-proposal-says-queued-to-land-only-once-the-server-has-queued-it",
      ).toEqual(row.queued && stateOf.get(row.id) === "queued");
    }

    // The only proposal left is open whatever its size, names its page once, and its diff runs the sheet's height
    if (view.present && lone) {
      expect(view.rows[0]?.open, "the-only-proposal-is-open").toEqual(true);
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
