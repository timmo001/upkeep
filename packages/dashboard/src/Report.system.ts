/**
 * The Reports sheet's browser suite, over 25 reports the Log keeps. The page
 * opens at the link a run's Log entry carries, so the sheet is
 * `?sheet=report&id=<the report's id>`: the list of reports beside the report
 * (on a narrow screen one or the other), which it draws as the page
 * `@upkeep/report-page` makes, in a frame that can run the page's script but
 * not touch the dashboard. From there the model presses the header's Back to
 * the list, Load more, a row and the browser's Back, in any order.
 *
 * Invariants: the address names the sheet, and names the report only while
 * one is open; an open report's frame is titled with it and carries its
 * Markdown; on a narrow screen its page offers Back to the list; the list
 * counts every report and shows 20 at a time, never more than it has asked
 * for, with Load more exactly while some are unshown; its times are local,
 * not the stored UTC form; no raw `<button>` sits in the sheet; the browser's
 * Back returns from a report opened from the list to that list, and the
 * control does too.
 */
import { CoordinatorId, RunId } from "@upkeep/api/ids";
import { reportLink } from "@upkeep/api/log/report";
import * as Log from "@upkeep/api/log/Service";
import { Output } from "@upkeep/api/steps";
import { expect } from "@anomaly/tear/mbt";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";

const total = 25;
const shownAtOnce = 20;
const body = "The body of the report.";

const ids = Array.from(
  { length: total },
  (_, index) => `landing:${String(index + 1).padStart(2, "0")}`,
);

const linked = ids[3] ?? "landing:04";

const seed = Effect.gen(function* () {
  const log = yield* Log.Service;

  for (const id of ids)
    yield* log.append({
      kind: "run",
      text: `Landing ${id} done`,
      notable: true,
      level: "info",
      coordinator: CoordinatorId.make("general"),
      run: RunId.make(`run_${id}`),
      data: {
        outputs: [
          Output.cases.Report.make({
            id,
            title: `Report ${id}`,
            markdown: `# Report ${id}\n\n${body}\n`,
          }),
        ],
      },
    });
}).pipe(Effect.orDie);

const ViewSchema = Schema.Struct({
  mode: Schema.Literals(["list", "report", "none"]),
  rows: Schema.Array(Schema.Struct({ id: Schema.String, time: Schema.String })),
  count: Schema.NullOr(Schema.String),
  more: Schema.Boolean,
  back: Schema.Boolean,
  rawButtons: Schema.Number,
  /** The frame's title, and whether its page carries the report's body. */
  title: Schema.NullOr(Schema.String),
  drawn: Schema.Boolean,
  sandbox: Schema.NullOr(Schema.String),
  /** The open report's id as the frame names it. */
  shownId: Schema.NullOr(Schema.String),
  sheet: Schema.NullOr(Schema.String),
  id: Schema.NullOr(Schema.String),
  /** Whether the current history entry is one the list pushed on opening a report. */
  pushed: Schema.Boolean,
  /** What fills the sheet: both side by side, the list, or the report. */
  page: Schema.NullOr(Schema.String),
  /** The row the list marks as the one picked. */
  picked: Schema.NullOr(Schema.String),
});

type Action =
  | { readonly kind: "look" }
  | { readonly kind: "back" }
  | { readonly kind: "more" }
  | { readonly kind: "open"; readonly which: "first" | "last" }
  | { readonly kind: "browser-back" };

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "report",
  maxSteps: 6,
  // What the report's link says after `/?sheet=`
  sheet: reportLink("", linked).replace("/?sheet=", ""),
  seed,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(async (needle) => {
      const host = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-report");

      const root = host?.shadowRoot;

      const frame = root?.querySelector("iframe");
      const url = new URL(location.href);

      const source =
        frame?.src.startsWith("blob:") === true
          ? await (await fetch(frame.src)).text()
          : "";

      const rows = Array.from(
        root?.querySelectorAll("[data-report-row]") ?? [],
      );

      return {
        mode: frame != null ? "report" : rows.length > 0 ? "list" : "none",
        rows: rows.map((row) => ({
          id: row.getAttribute("data-report-row") ?? "",
          time: row.querySelector(".muted")?.textContent?.trim() ?? "",
        })),
        count: root?.querySelector("[data-count]")?.textContent?.trim() ?? null,
        more: root?.querySelector('[data-action="more"]') != null,
        back: root?.querySelector('[data-action="back"]') != null,
        rawButtons: root?.querySelectorAll("button").length ?? 0,
        title: frame?.getAttribute("title") ?? null,
        drawn: source.includes(needle),
        sandbox: frame?.getAttribute("sandbox") ?? null,
        shownId: frame?.getAttribute("data-report") ?? null,
        sheet: url.searchParams.get("sheet"),
        id: url.searchParams.get("id"),
        pushed: Object.hasOwn(Object(history.state), "upkeepReportFromList"),
        page:
          host instanceof HTMLElement ? (host.dataset["page"] ?? null) : null,
        picked:
          root
            ?.querySelector("[data-report-row][aria-current=true]")
            ?.getAttribute("data-report-row") ?? null,
      };
    }, body),
  drive: async (page, action) => {
    // Starts the press and returns: the answer arrives for `look` to read
    await page.evaluate((what) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-report")?.shadowRoot;

      const press = (selector: string) => {
        const button = root?.querySelector(selector);

        if (button instanceof HTMLElement) button.click();
      };

      switch (what.kind) {
        case "look":
          return;

        case "back":
          press('[data-action="back"]');

          return;

        case "browser-back":
          history.back();

          return;

        case "more":
          press('[data-action="more"]');

          return;

        case "open": {
          const all = Array.from(
            root?.querySelectorAll("[data-report-row]") ?? [],
          );

          const row = what.which === "first" ? all[0] : all.at(-1);

          if (row instanceof HTMLElement) row.click();
        }
      }
    }, action);
  },
  choices: (_w, _snap, view) => [
    step(drive<Action, never>({ kind: "look" })),
    ...(view.page === "detail"
      ? [step(drive<Action, never>({ kind: "back" }))]
      : []),
    ...(view.pushed
      ? [step(drive<Action, never>({ kind: "browser-back" }))]
      : []),
    ...(view.more && view.page !== "detail"
      ? [step(drive<Action, never>({ kind: "more" }))]
      : []),
    ...(view.rows.length > 0 && view.page !== "detail"
      ? [
          step(drive<Action, never>({ kind: "open", which: "first" })),
          step(drive<Action, never>({ kind: "open", which: "last" })),
        ]
      : []),
  ],
  check: (_w, snap, view) => {
    expect(view.sheet, "the-address-names-the-report-sheet").toEqual("report");
    expect(view.rawButtons, "the-sheet-has-no-raw-button").toEqual(0);

    if (view.mode === "report") {
      expect(view.id, "the-address-names-the-open-report").toEqual(
        view.shownId,
      );

      expect(view.title, "the-frame-is-titled-with-the-report").toEqual(
        `Report ${view.shownId}`,
      );

      expect(view.drawn, "the-frame-carries-the-report's-markdown").toEqual(
        true,
      );

      expect(
        view.sandbox,
        "the-frame-runs-the-page-but-cannot-touch-the-dashboard",
      ).toEqual("allow-scripts");

      // On a narrow screen the report is a page of its own with a way back; beside the list there is nothing to go back to
      expect(
        view.back,
        "a-report-page-offers-back-to-the-list-and-none-beside-it",
      ).toEqual(view.page === "detail");

      expect(
        (snap.rpcCalls["log.report"] ?? 0) >= 1,
        "an-open-report-was-read",
      ).toEqual(true);
    }

    if (view.page === "split" && view.id !== null && view.rows.length > 0)
      expect(
        view.picked === null || view.picked === view.id,
        "the-list-marks-the-open-report",
      ).toEqual(true);

    if (view.rows.length > 0) {
      const asked = snap.rpcCalls["log.reports"] ?? 0;

      if (view.page === "list")
        expect(view.id, "the-list-has-no-report-in-the-address").toEqual(null);

      expect(view.count, "the-list-counts-every-report").toEqual(
        `${total} reports`,
      );

      expect(
        view.rows.length >= shownAtOnce,
        "the-list-is-the-first-20-at-least",
      ).toEqual(true);

      expect(
        view.rows.length <= Math.min(total, shownAtOnce * asked),
        "the-list-never-shows-more-than-it-asked-for",
      ).toEqual(true);

      expect(
        view.more,
        "load-more-shows-exactly-while-some-are-unshown",
      ).toEqual(view.rows.length < total);

      expect(
        new Set(view.rows.map((row) => row.id)).size,
        "no-report-is-listed-twice",
      ).toEqual(view.rows.length);

      for (const row of view.rows) {
        expect(row.time !== "", "a-row-has-a-time").toEqual(true);

        expect(
          /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(row.time),
          "times-are-local-not-the-stored-utc-form",
        ).toEqual(false);
      }
    }
  },
});
