/**
 * Downloads a backup file: `GET /api/backups/<id>` for the dashboard, the
 * CLI and workers, streamed as the file is. An unknown id, or a file that's gone,
 * is a 404.
 */
import { Effect, FileSystem } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { locate } from "./Backups.ts";

export const backupsPath = "/api/backups";

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

export const route = HttpRouter.add(
  "GET",
  `${backupsPath}/:id`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const fs = yield* FileSystem.FileSystem;
    const { id = "" } = yield* HttpRouter.params;

    yield* authorize(request.headers, "dashboard", "cli", "worker");

    const backup = yield* locate(id);

    return HttpServerResponse.stream(fs.stream(backup.file), {
      contentType: "application/vnd.sqlite3",
      headers: { "content-disposition": `attachment; filename="${id}.db"` },
    });
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
      BackupNotFound: () => Effect.succeed(refused(404, "No such backup")),
    }),
  ),
);
