/**
 * The files people attach to requests from home: a row each in
 * `request_files` and the bytes in a file of their own under the state
 * folder's `requests`, readable by the server's user alone (0600 in a 0700
 * folder). An upload is written to a part file and renamed once it's whole,
 * and belongs to its token's thread until a request binds it. It's part of
 * Requests, but a service of its own, since Sessions reads a wake's files as
 * it delivers it and a revoked token's files go with it, both below Requests.
 * Uploads no request bound within an hour are swept away.
 */
import { RequestId } from "@upkeep/api/ids";
import { RequestFile, RequestFileId } from "@upkeep/api/requests/Schema";
import {
  type Attachment,
  maxAttachmentBytes,
} from "@upkeep/api/sessions/Schema";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Base64 } from "effect/encoding";
import type { PlatformError } from "effect/PlatformError";
import { SqlClient } from "effect/sql";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";

/** How long an upload waits for a request to bind it. */
const unboundFor = Duration.hours(1);

export const isFileId = Schema.is(RequestFileId);

export class FileTooLarge extends Schema.TaggedError<FileTooLarge>()(
  "FileTooLarge",
  { message: Schema.String },
) {}

export interface Upload {
  /** The token it came from. */
  readonly thread: string;
  readonly name: string;
  readonly mime: string;
}

export interface Kept {
  readonly file: RequestFile;
  readonly thread: string;
  readonly body: Stream.Stream<Uint8Array>;
}

export class Files extends Context.Service<
  Files,
  {
    /** Keeps `body` as a new file of the thread's, up to the cap; a body that fails or is over it leaves nothing. */
    readonly write: <E>(
      upload: Upload,
      body: Stream.Stream<Uint8Array, E>,
    ) => Effect.Effect<RequestFile, E | FileTooLarge | PlatformError>;
    readonly read: (id: string) => Effect.Effect<Option.Option<Kept>>;
    /** Gives the request these files, or none of them when any isn't an unbound one of the thread's. */
    readonly bind: (input: {
      readonly thread: string;
      readonly request: RequestId;
      readonly files: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<ReadonlyArray<RequestFile>>>;
    /** Sets a request's files free for another to bind. */
    readonly unbind: (request: RequestId) => Effect.Effect<void>;
    /** The thread's files by the request that has them. */
    readonly byRequest: (
      thread: string,
    ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<RequestFile>>>;
    /** These files as a session is sent them; one that's gone is left out. */
    readonly attachments: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Attachment>>;
    /** Deletes every file of the thread's. */
    readonly remove: (thread: string) => Effect.Effect<void>;
    /** Deletes the uploads no request has bound in an hour. */
    readonly sweep: () => Effect.Effect<void>;
  }
>()("@upkeep/server/requests/Files") {}

/** Where the bytes go: the state folder, or memory in the tests. */
interface Disk {
  readonly write: <E>(
    id: string,
    body: Stream.Stream<Uint8Array, E>,
  ) => Effect.Effect<number, E | PlatformError>;
  readonly read: (
    id: string,
  ) => Effect.Effect<Option.Option<Stream.Stream<Uint8Array>>>;
  readonly remove: (id: string) => Effect.Effect<void>;
}

const joined = (chunks: ReadonlyArray<Uint8Array>) => {
  const bytes = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  );

  let at = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }

  return bytes;
};

const memory = (): Disk => {
  const kept = new Map<string, Uint8Array>();

  return {
    write: (id, body) =>
      Stream.runCollect(body).pipe(
        Effect.map((chunks) => {
          const bytes = joined(chunks);

          kept.set(id, bytes);

          return bytes.length;
        }),
      ),
    read: (id) =>
      Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(kept.get(id)), (bytes) =>
          Stream.make(bytes),
        ),
      ),
    remove: (id) =>
      Effect.sync(() => {
        kept.delete(id);
      }),
  };
};

const folderDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig;

  const folder = `${stateDir}/requests`;
  const fileOf = (id: string) => `${folder}/${id}`;
  const partOf = (id: string) => `${fileOf(id)}.part`;

  const ensure = fs
    .makeDirectory(folder, { recursive: true, mode: 0o700 })
    .pipe(Effect.andThen(fs.chmod(folder, 0o700)), Effect.orDie);

  const drop = (file: string) =>
    fs.remove(file, { force: true }).pipe(Effect.ignore);

  return {
    write: <E>(id: string, body: Stream.Stream<Uint8Array, E>) =>
      Effect.gen(function* () {
        yield* ensure;

        const part = partOf(id);

        yield* Stream.run(body, fs.sink(part, { mode: 0o600 })).pipe(
          Effect.andThen(fs.chmod(part, 0o600)),
          Effect.andThen(fs.rename(part, fileOf(id))),
          Effect.onError(() => drop(part)),
        );

        return Number((yield* fs.stat(fileOf(id))).size);
      }),
    read: (id: string) =>
      Effect.map(fs.exists(fileOf(id)).pipe(Effect.orDie), (exists) =>
        exists
          ? Option.some(fs.stream(fileOf(id)).pipe(Stream.orDie))
          : Option.none<Stream.Stream<Uint8Array>>(),
      ),
    remove: (id: string) =>
      drop(fileOf(id)).pipe(Effect.andThen(drop(partOf(id)))),
  } satisfies Disk;
});

/** A name to show and to download as: one line, with no folders in it. */
const cleanName = (name: string) => {
  const clean = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}/\\]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  return clean === "" ? "file" : Array.from(clean).slice(0, 200).join("");
};

const mimePattern = /^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/;

/** The bare type, without parameters; plain bytes when it isn't one. */
const cleanMime = (mime: string) => {
  const essence = (mime.split(";")[0] ?? "").trim().toLowerCase();

  return mimePattern.test(essence) ? essence : "application/octet-stream";
};

interface Row {
  readonly id: string;
  readonly thread: string;
  readonly request_id: string | null;
  readonly name: string;
  readonly mime: string;
  readonly bytes: number;
}

const decodeFile = Schema.decodeUnknownEffect(RequestFile);

const fileOfRow = (row: Row) =>
  decodeFile({
    id: row.id,
    name: row.name,
    mime: row.mime,
    bytes: row.bytes,
  }).pipe(Effect.orDie);

const make = (disk: Disk) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rowOf = (id: string) =>
      sql<Row>`SELECT * FROM request_files WHERE id = ${id}`.pipe(
        orDieSql,
        Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      );

    const discard = (ids: ReadonlyArray<{ readonly id: string }>) =>
      Effect.forEach(ids, (row) => disk.remove(row.id), { discard: true });

    const write = <E>(upload: Upload, body: Stream.Stream<Uint8Array, E>) =>
      Effect.gen(function* () {
        const id = yield* newId("file");
        const name = cleanName(upload.name);
        const mime = cleanMime(upload.mime);
        const at = DateTime.formatIso(yield* DateTime.now);

        // The row goes first, so whatever a stopped upload leaves is swept
        yield* sql`INSERT INTO request_files (id, thread, name, mime, bytes, at)
          VALUES (${id}, ${upload.thread}, ${name}, ${mime}, 0, ${at})`.pipe(
          orDieSql,
        );

        let size = 0;

        const bytes = yield* disk
          .write(
            id,
            body.pipe(
              Stream.mapEffect((chunk) => {
                size += chunk.length;

                return size > maxAttachmentBytes
                  ? Effect.fail(
                      new FileTooLarge({
                        message: `${name} is over ${maxAttachmentBytes / 1024 / 1024} MiB`,
                      }),
                    )
                  : Effect.succeed(chunk);
              }),
            ),
          )
          .pipe(
            Effect.onError(() =>
              sql`DELETE FROM request_files WHERE id = ${id}`.pipe(orDieSql),
            ),
          );

        const kept = yield* sql<{
          readonly id: string;
        }>`UPDATE request_files SET bytes = ${bytes} WHERE id = ${id} RETURNING id`.pipe(
          orDieSql,
        );

        // Its token was revoked while it was arriving
        if (kept.length === 0) yield* disk.remove(id);

        return { id, name, mime, bytes } satisfies RequestFile;
      });

    const read = Effect.fn("Files.read")(function* (id: string) {
      const row = yield* rowOf(id);

      if (Option.isNone(row)) return Option.none<Kept>();

      const body = yield* disk.read(id);

      if (Option.isNone(body)) return Option.none<Kept>();

      return Option.some<Kept>({
        file: yield* fileOfRow(row.value),
        thread: row.value.thread,
        body: body.value,
      });
    });

    const unbind = Effect.fn("Files.unbind")(function* (request: RequestId) {
      yield* sql`UPDATE request_files SET request_id = NULL
        WHERE request_id = ${request}`.pipe(orDieSql);
    });

    const bind = Effect.fn("Files.bind")(function* (input: {
      readonly thread: string;
      readonly request: RequestId;
      readonly files: ReadonlyArray<string>;
    }) {
      const rows = yield* sql<Row>`UPDATE request_files
        SET request_id = ${input.request}
        WHERE thread = ${input.thread} AND request_id IS NULL
          AND ${sql.in("id", input.files)}
        RETURNING *`.pipe(orDieSql);

      if (rows.length !== input.files.length) {
        yield* unbind(input.request);

        return Option.none<ReadonlyArray<RequestFile>>();
      }

      const found = new Map(rows.map((row) => [row.id, row]));

      return Option.some(
        yield* Effect.forEach(
          input.files.flatMap((id) => found.get(id) ?? []),
          fileOfRow,
        ),
      );
    });

    const byRequest = Effect.fn("Files.byRequest")(function* (thread: string) {
      const rows = yield* sql<Row>`SELECT * FROM request_files
        WHERE thread = ${thread} AND request_id IS NOT NULL ORDER BY rowid`.pipe(
        orDieSql,
      );

      const files = new Map<string, Array<RequestFile>>();

      for (const row of rows) {
        const request = row.request_id ?? "";

        files.set(request, [
          ...(files.get(request) ?? []),
          yield* fileOfRow(row),
        ]);
      }

      return files;
    });

    const attachments = Effect.fn("Files.attachments")(function* (
      ids: ReadonlyArray<string>,
    ) {
      const found = yield* Effect.forEach(ids, (id) =>
        Effect.gen(function* () {
          const kept = yield* read(id);

          if (Option.isNone(kept)) return [];

          const { file, body } = kept.value;
          const data = Base64.encode(joined(yield* Stream.runCollect(body)));

          return [{ name: file.name, mime: file.mime, data }];
        }),
      );

      return found.flat();
    });

    const remove = Effect.fn("Files.remove")(function* (thread: string) {
      yield* discard(
        yield* sql<{
          readonly id: string;
        }>`DELETE FROM request_files WHERE thread = ${thread} RETURNING id`.pipe(
          orDieSql,
        ),
      );
    });

    const sweep = Effect.fn("Files.sweep")(function* () {
      const before = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, unboundFor),
      );

      yield* discard(
        yield* sql<{
          readonly id: string;
        }>`DELETE FROM request_files
          WHERE request_id IS NULL AND at < ${before} RETURNING id`.pipe(
          orDieSql,
        ),
      );
    });

    return Files.of({
      write,
      read,
      bind,
      unbind,
      byRequest,
      attachments,
      remove,
      sweep,
    });
  });

export const layerMemory = Layer.effect(
  Files,
  Effect.suspend(() => make(memory())),
);

/** The state folder's files, with uploads nothing bound swept at the start and hourly. */
export const layer = Layer.effect(
  Files,
  Effect.gen(function* () {
    const files = yield* make(yield* folderDisk);

    yield* files.sweep().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Sweeping request files failed", cause),
      ),
      Effect.repeat(Schedule.spaced("1 hour")),
      Effect.forkScoped,
    );

    return files;
  }),
);
