/**
 * Reports in the Log, a pure module: which reports a run's closing entry
 * carries, where the dashboard opens one, and which reach the Inbox. A report
 * has no page of its own outside the dashboard: it opens in the Reports sheet
 * at `?sheet=report&id=`, behind the dashboard's sign-in.
 */
import { Option, Schema } from "effect";
import { Output } from "../steps.ts";

/** A run entry's `data`: the outputs the run made, beside whatever else it records. */
const RunData = Schema.StructWithRest(
  Schema.Struct({ outputs: Schema.Array(Output) }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const decodeRunData = Schema.decodeUnknownOption(RunData);
const encodeRunData = Schema.encodeSync(RunData);

/** The reports in a run entry's `data`, in the order the run made them; data that isn't a run's outputs has none. */
export const reportsIn = (data: Schema.Json | undefined) =>
  Option.match(decodeRunData(data), {
    onNone: () => [],
    onSome: (run) => run.outputs.filter(Output.guards.Report),
  });

/**
 * Where a report opens: its sheet on the dashboard at `base`, or relative to
 * the page the link is read on when the server has no public address.
 */
export const reportLink = (base: string, id: string) =>
  `${base.replace(/\/+$/, "")}/?sheet=report&id=${encodeURIComponent(id)}`;

/**
 * A run entry's `data` with each report reduced to its reference: its `link`
 * set to its sheet and its markdown left out, since `log_reports` keeps the
 * markdown once. Any other data comes back as it is.
 */
export const referenceReports = (
  data: Schema.Json,
  base: string,
): Schema.Json =>
  Option.match(decodeRunData(data), {
    onNone: () => data,
    onSome: (run) =>
      encodeRunData({
        ...run,
        outputs: run.outputs.map((output) =>
          Output.guards.Report(output)
            ? Output.cases.Report.make({
                id: output.id,
                title: output.title,
                markdown: "",
                link: reportLink(base, output.id),
              })
            : output,
        ),
      }),
  });

/** The reports that reach the Inbox: the Daily summary and landing reports, by their ids. */
export const reachesInbox = (id: string) =>
  id.startsWith("daily-summary:") || id.startsWith("landing:");
