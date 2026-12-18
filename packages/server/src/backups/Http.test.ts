/**
 * `GET /api/backups/<id>` streams the recorded file to a dashboard or CLI
 * token; no token is a 401, another scope a 401 and an unknown id a 404.
 */
import { expect, test } from "bun:test";
import * as Infra from "@upkeep/api/infra/Service";
import { bearer } from "@upkeep/api/protocol";
import { Effect, Redacted } from "effect";
import { layerFile, serve } from "../settings/testing.ts";
import { route, backupsPath } from "./Http.ts";

const get = (id: string, token?: string) =>
  new Request(`http://upkeep${backupsPath}/${id}`, {
    headers: token === undefined ? {} : { authorization: bearer(token) },
  });

test("a backup downloads as the file it recorded, to dashboard and CLI tokens only", async () => {
  const outcome = await Effect.runPromise(
    serve(route, layerFile([]), (fetch) =>
      Effect.gen(function* () {
        const infra = yield* Infra.Service;

        const dashboard = yield* infra.issueToken({
          name: "dash",
          scope: "dashboard",
        });

        const plugin = yield* infra.issueToken({
          name: "plug",
          scope: "plugin",
        });

        const backup = yield* infra.backup();

        const download = yield* fetch(
          get(backup.id, Redacted.value(dashboard.secret)),
        );

        const bytes = new Uint8Array(
          yield* Effect.promise(() => download.arrayBuffer()),
        );

        return {
          backup,
          bytes,
          header: new TextDecoder().decode(bytes.slice(0, 15)),
          statuses: [
            download.status,
            (yield* fetch(get(backup.id))).status,
            (yield* fetch(get(backup.id, Redacted.value(plugin.secret))))
              .status,
            (yield* fetch(get("bak_nothing", Redacted.value(dashboard.secret))))
              .status,
          ],
        };
      }),
    ),
  );

  expect(outcome.statuses).toEqual([200, 401, 401, 404]);
  expect(outcome.bytes.byteLength).toBe(outcome.backup.bytes);
  expect(outcome.header).toBe("SQLite format 3");
});
