/**
 * The Inbox line for a report: when a run ends with a Daily summary or a
 * landing report, one short message per report id goes through the Inbox's
 * door with the report's link, which opens its sheet on the dashboard; of
 * outputs sharing an id, the last is the one kept. It follows the Log's
 * run entries rather than the run, so Runs needn't know the Inbox, and a
 * report whose line can't be sent (the door is down) is just left in the Log.
 */
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import { reachesInbox, reportLink, reportsIn } from "@upkeep/api/log/report";
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect, Layer, Stream } from "effect";
import { ServerConfig } from "../store/Config.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const log = yield* Log;
    const inbox = yield* InboxService;
    const config = yield* ServerConfig;

    yield* log.tail({ kinds: ["run"], limit: 1 }).pipe(
      Stream.runForEach((entry) =>
        Effect.forEach(
          new Map(
            reportsIn(entry.data)
              .filter((report) => reachesInbox(report.id))
              .map((report) => [report.id, report]),
          ).values(),
          (report) =>
            inbox
              .send({
                subject: report.title,
                body: `${report.title}\n\n${reportLink(config.publicUrl, report.id)}`,
                ...(entry.coordinator !== undefined && {
                  coordinator: entry.coordinator,
                }),
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    `The report ${report.id} didn't reach the Inbox: ${error._tag}`,
                  ),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logError("The report Inbox line failed", cause),
      ),
      Effect.forkScoped,
    );
  }),
);
