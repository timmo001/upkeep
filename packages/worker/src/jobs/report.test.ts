/**
 * A report run's standalone page is written where it stays after the run,
 * and the Inbox message carries it as an attachment.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { checkPage } from "@upkeep/report-page";
import type { Reports } from "@upkeep/api";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import * as InboxTell from "../InboxTell";
import { writePage } from "./report";

const definition: Reports.ReportDefinition = {
  id: "example",
  title: "Example",
  description: null,
  kind: "agent",
  schedule: null,
  enabled: true,
  inbox: { enabled: true },
  repos: [],
  prompt: "Say hello",
  model: null,
  sections: [],
  summary: true,
  createdAt: 0,
  updatedAt: 0,
};

test("the page is a clean file under the state folder, named for the report and date", async () => {
  const written = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "report-" });

      const file = yield* writePage(definition, {
        at: Date.UTC(2026, 11, 16, 9),
        date: "2026-12-16",
        summary: "Hello",
        summaryModel: null,
        markdown: "## Hello\n\nAll well.",
        data: null,
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ XDG_STATE_HOME: state, HOME: "/x" }),
          ),
        ),
      );

      return { state, file, html: yield* fs.readFileString(file) };
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunServices.layer))),
  );

  expect(written.file).toBe(
    `${written.state}/upkeep/reports/example/example-2026-12-16.html`,
  );
  expect(written.html).toContain("All well.");
  expect(checkPage(written.html)).toEqual({ errors: [], warnings: [] });
});

test("an Inbox message can carry attachments", () => {
  const message: InboxTell.Message = {
    project_path: "/work",
    body: "Done",
    idempotency_key: "key",
    attachments: ["/state/example.html"],
  };

  expect(JSON.parse(JSON.stringify(message)).attachments).toEqual([
    "/state/example.html",
  ]);
});
