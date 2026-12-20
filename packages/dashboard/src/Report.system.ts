/**
 * The Reports sheet's browser suite, over a Daily summary the Log keeps and
 * the link its run entry carries: the page opens at that link, so the sheet
 * is `?sheet=report&id=<the report's id>`, and it draws the report as the
 * page `@upkeep/report-page` makes, in a frame that can run the page's script
 * but not touch the dashboard.
 *
 * Invariants: the link in the Log's entry opens the report it names, once
 * (one `log.report` call and no list read); the frame is titled with the
 * report's title and carries its Markdown; the address names the sheet and
 * the report while it's open.
 */
import { CoordinatorId, RunId } from "@upkeep/api/ids";
import { reportLink } from "@upkeep/api/log/report";
import * as Log from "@upkeep/api/log/Service";
import { Output } from "@upkeep/api/steps";
import { expect } from "@anomaly/tear/mbt";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";

const id = "daily-summary:2026-12-20";
const title = "Daily summary for 20 December";
const sentence = "Two reviews landed and nothing failed.";

const seed = Effect.gen(function* () {
  const log = yield* Log.Service;

  yield* log.append({
    kind: "run",
    text: "Daily summary done",
    notable: true,
    level: "info",
    coordinator: CoordinatorId.make("general"),
    run: RunId.make("run_summary"),
    data: {
      outputs: [
        Output.cases.Report.make({
          id,
          title,
          markdown: `# ${title}\n\n${sentence}\n`,
        }),
      ],
    },
  });
}).pipe(Effect.orDie);

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  title: Schema.NullOr(Schema.String),
  /** The frame's page carries the report's own sentence. */
  drawn: Schema.Boolean,
  sandbox: Schema.NullOr(Schema.String),
  sheet: Schema.NullOr(Schema.String),
  id: Schema.NullOr(Schema.String),
});

export default sheetTest<
  { readonly kind: "look" },
  never,
  typeof ViewSchema.Type
>({
  id: "report",
  maxSteps: 1,
  // What the report's link says after `/?sheet=`
  sheet: reportLink("", id).replace("/?sheet=", ""),
  seed,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(async (needle) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-report")?.shadowRoot;

      const frame = root?.querySelector("iframe");
      const url = new URL(location.href);

      const source =
        frame?.src.startsWith("blob:") === true
          ? await (await fetch(frame.src)).text()
          : "";

      return {
        present: frame != null,
        title: frame?.getAttribute("title") ?? null,
        drawn: source.includes(needle),
        sandbox: frame?.getAttribute("sandbox") ?? null,
        sheet: url.searchParams.get("sheet"),
        id: url.searchParams.get("id"),
      };
    }, sentence),
  drive: async () => undefined,
  choices: () => [
    step(drive<{ readonly kind: "look" }, never>({ kind: "look" })),
  ],
  check: (_w, snap, view) => {
    expect(view.sheet, "the-link-opens-the-report-sheet").toEqual("report");
    expect(view.id, "the-address-names-the-report").toEqual(id);

    if (!view.present) return;

    expect(view.title, "the-frame-is-titled-with-the-report").toEqual(title);
    expect(view.drawn, "the-frame-carries-the-report's-markdown").toEqual(true);

    expect(
      view.sandbox,
      "the-frame-runs-the-page-but-cannot-touch-the-dashboard",
    ).toEqual("allow-scripts");

    expect(snap.rpcCalls["log.report"] ?? 0, "the-report-is-read-once").toEqual(
      1,
    );

    expect(
      snap.rpcCalls["log.reports"] ?? 0,
      "no-list-is-read-for-a-report-named-in-the-link",
    ).toEqual(0);
  },
});
