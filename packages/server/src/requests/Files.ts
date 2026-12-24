/**
 * The files attached to messages, from home or to a session from
 * the chat: a row each in `request_files` and the bytes in a file of their
 * own under the state folder's `requests`, readable by the server's user
 * alone (0600 in a 0700 folder). An upload is written to a part file and
 * renamed once it's whole, and belongs to its uploader's thread (`thread.ts`)
 * until a message binds it, so one light token can't send another's. A reply's
 * pictures and videos, sent by its worker, are bound to the message and moved
 * to the user's thread (`sessions.recordMedia`). It's a
 * service of its own, since Sessions reads a message's files as it delivers it
 * and a revoked light token's files go with it, both below Requests. Uploads
 * nothing bound within an hour are swept away, and every file 30 days after it
 * arrived.
 */
import {
  maxAttachmentBytes,
  maxAttachmentCount,
  maxAttachmentsBytes,
  pictureTypes,
  RequestFile,
  RequestFileId,
  sniffBytes,
  sniffedType,
  videoTypes,
} from "@upkeep/api/files";
import { NotDelivered } from "@upkeep/api/requests/Schema";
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
import type { PlatformError } from "effect/PlatformError";
import { SqlClient } from "effect/sql";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";

/** How long an upload waits for a message to bind it. */
const unboundFor = Duration.hours(1);

/** How long a file is kept. */
const keptFor = Duration.days(30);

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
  /** The message it went with was there at a start from scratch. */
  readonly cleared: boolean;
  readonly source: Source;
}

/** Where a kept file's bytes are, so a part of it is read without the rest. */
export type Source = { readonly path: string } | { readonly bytes: Uint8Array };

export class Files extends Context.Service<
  Files,
  {
    /** Keeps `body` as a new file of the thread's, up to the cap; a body that fails or is over it leaves nothing. */
    readonly write: <E>(
      upload: Upload,
      body: Stream.Stream<Uint8Array, E>,
    ) => Effect.Effect<RequestFile, E | FileTooLarge | PlatformError>;
    readonly read: (id: string) => Effect.Effect<Option.Option<Kept>>;
    /**
     * Binds these files to what they go with (a request, or a message to a
     * session), or none of them: each must be an unbound one of the thread's,
     * and together they hold at most a message's cap. `moveTo` puts them in
     * that thread as they're bound, as a reply's files go to whoever asked; it
     * needs a transaction around it, so a refusal moves nothing.
     */
    readonly bind: (input: {
      readonly thread: string;
      readonly to: string;
      readonly files: ReadonlyArray<string>;
      readonly moveTo?: string;
    }) => Effect.Effect<ReadonlyArray<RequestFile>, NotDelivered>;
    /** Sets the files bound to `to` free for another to bind. */
    readonly unbind: (to: string) => Effect.Effect<void>;
    /** The thread's files by what has them. */
    readonly byRequest: (
      thread: string,
    ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<RequestFile>>>;
    /** These files as a message names them, in order; one that's gone is left out. */
    readonly refs: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<RequestFile>>;
    /** Deletes every file of the thread's. */
    readonly remove: (thread: string) => Effect.Effect<void>;
    /** Deletes the uploads nothing has bound in an hour, and files 30 days old. */
    readonly sweep: () => Effect.Effect<void>;
  }
>()("@upkeep/server/requests/Files") {}

/**
 * Runs `use` with the files it names bound to a claim, so nobody sends a file
 * of another thread; a failure sets them free to send again. A message with a key of its
 * own claims under it, so sending it again with the same files still works.
 */
export const claiming =
  (thread: string, files: ReadonlyArray<string> | undefined, key?: string) =>
  <A, E, R>(use: Effect.Effect<A, E, R>) =>
    files === undefined
      ? use
      : Effect.gen(function* () {
          const store = yield* Files;

          const to =
            key === undefined
              ? yield* newId("claim")
              : `claim:${thread}:${key}`;

          yield* store.bind({ thread, to, files });

          return yield* use.pipe(Effect.tapError(() => store.unbind(to)));
        });

/** Where the bytes go: the state folder, or memory in the tests. */
interface Disk {
  readonly write: <E>(
    id: string,
    body: Stream.Stream<Uint8Array, E>,
  ) => Effect.Effect<number, E | PlatformError>;
  readonly find: (id: string) => Effect.Effect<Option.Option<Source>>;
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
    find: (id) =>
      Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(kept.get(id)), (bytes) => ({
          bytes,
        })),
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
    find: (id: string) =>
      Effect.map(fs.exists(fileOf(id)).pipe(Effect.orDie), (exists) =>
        exists
          ? Option.some<Source>({ path: fileOf(id) })
          : Option.none<Source>(),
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

const plainBytes = "application/octet-stream";

/** The bare type, without parameters; plain bytes when it isn't one. */
const cleanMime = (mime: string) => {
  const essence = (mime.split(";")[0] ?? "").trim().toLowerCase();

  return mimePattern.test(essence) ? essence : plainBytes;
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
        const claimed = cleanMime(upload.mime);
        const at = DateTime.formatIso(yield* DateTime.now);

        // The row goes first, so whatever a stopped upload leaves is swept
        yield* sql`INSERT INTO request_files (id, thread, name, mime, bytes, at)
          VALUES (${id}, ${upload.thread}, ${name}, ${claimed}, 0, ${at})`.pipe(
          orDieSql,
        );

        let size = 0;
        let head = new Uint8Array(0);

        const bytes = yield* disk
          .write(
            id,
            body.pipe(
              Stream.mapEffect((chunk) => {
                size += chunk.length;

                if (head.length < sniffBytes)
                  head = joined([
                    head,
                    chunk.subarray(0, sniffBytes - head.length),
                  ]);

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

        // What the bytes say it is, never what the client said for a type that's shown
        const found = sniffedType(head);

        const mime =
          found ??
          (pictureTypes.has(claimed) || videoTypes.has(claimed)
            ? plainBytes
            : claimed);

        const kept = yield* sql<{
          readonly id: string;
        }>`UPDATE request_files SET bytes = ${bytes}, mime = ${mime} WHERE id = ${id} RETURNING id`.pipe(
          orDieSql,
        );

        // Its token was revoked while it was arriving
        if (kept.length === 0) yield* disk.remove(id);

        return { id, name, mime, bytes } satisfies RequestFile;
      });

    const read = Effect.fn("Files.read")(function* (id: string) {
      const row = Option.fromUndefinedOr(
        (yield* sql<Row & { readonly cleared: number | null }>`
          SELECT request_files.*, requests.cleared FROM request_files
          LEFT JOIN requests ON requests.id = request_files.request_id
          WHERE request_files.id = ${id}`.pipe(orDieSql))[0],
      );

      if (Option.isNone(row)) return Option.none<Kept>();

      const source = yield* disk.find(id);

      if (Option.isNone(source)) return Option.none<Kept>();

      return Option.some<Kept>({
        file: yield* fileOfRow(row.value),
        thread: row.value.thread,
        cleared: row.value.cleared === 1,
        source: source.value,
      });
    });

    const unbind = Effect.fn("Files.unbind")(function* (to: string) {
      yield* sql`UPDATE request_files SET request_id = NULL
        WHERE request_id = ${to}`.pipe(orDieSql);
    });

    const bind = Effect.fn("Files.bind")(function* (input: {
      readonly thread: string;
      readonly to: string;
      readonly files: ReadonlyArray<string>;
      readonly moveTo?: string;
    }) {
      if (input.files.length === 0) return [];

      if (input.files.length > maxAttachmentCount)
        return yield* new NotDelivered({
          refused: "too-big",
          message: `A message holds at most ${maxAttachmentCount} files`,
        });

      const rows = yield* sql<Row>`UPDATE request_files
        SET request_id = ${input.to}, thread = ${input.moveTo ?? input.thread}
        WHERE thread = ${input.thread}
          AND (request_id IS NULL OR request_id = ${input.to})
          AND ${sql.in("id", input.files)}
        RETURNING *`.pipe(orDieSql);

      if (rows.length !== input.files.length) {
        yield* unbind(input.to);

        const missing = input.files.filter(
          (id) => !rows.some((row) => row.id === id),
        );

        return yield* new NotDelivered({
          refused: "no-file",
          message:
            input.moveTo === undefined
              ? "A file isn't here any more. Attach it again."
              : `${missing.join(", ")} isn't an upload of yours that's still free (unsent uploads go after an hour), so nothing was sent`,
        });
      }

      const total = rows.reduce((sum, row) => sum + row.bytes, 0);

      if (total > maxAttachmentsBytes) {
        yield* unbind(input.to);

        return yield* new NotDelivered({
          refused: "too-big",
          message: `The files are over ${maxAttachmentsBytes / 1024 / 1024} MiB together`,
        });
      }

      const found = new Map(rows.map((row) => [row.id, row]));

      return yield* Effect.forEach(
        input.files.flatMap((id) => found.get(id) ?? []),
        fileOfRow,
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

    const refs = Effect.fn("Files.refs")(function* (
      ids: ReadonlyArray<string>,
    ) {
      const found = yield* Effect.forEach(ids, (id) =>
        Effect.gen(function* () {
          const row = yield* rowOf(id);

          return Option.isNone(row) ? [] : [yield* fileOfRow(row.value)];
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
      const now = yield* DateTime.now;

      const unbound = DateTime.formatIso(
        DateTime.subtractDuration(now, unboundFor),
      );

      const old = DateTime.formatIso(DateTime.subtractDuration(now, keptFor));

      yield* discard(
        yield* sql<{
          readonly id: string;
        }>`DELETE FROM request_files
          WHERE (request_id IS NULL AND at < ${unbound}) OR at < ${old}
          RETURNING id`.pipe(orDieSql),
      );
    });

    return Files.of({
      write,
      read,
      bind,
      unbind,
      byRequest,
      refs,
      remove,
      sweep,
    });
  });

export const layerMemory = Layer.effect(
  Files,
  Effect.suspend(() => make(memory())),
);

/** The state folder's files, swept at the start and hourly. */
export const layer = Layer.effect(
  Files,
  Effect.gen(function* () {
    const files = yield* make(yield* folderDisk);

    yield* files.sweep().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Sweeping attached files failed", cause),
      ),
      Effect.repeat(Schedule.spaced("1 hour")),
      Effect.forkScoped,
    );

    return files;
  }),
);
