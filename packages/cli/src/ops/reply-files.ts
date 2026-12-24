/**
 * A reply's files. The server takes upload ids only, so each path named is
 * checked, uploaded with the caller's token and swapped for its id before the
 * call. A path that can't go stops the reply before anything is sent.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- it reads the input as given, before the operation's schema decodes it */
import {
  maxAttachmentBytes,
  maxAttachmentsBytes,
  RequestFile,
  RequestFileId,
  requestFilesPath,
  secretExtensions,
  sniffBytes,
  sniffedType,
} from "@upkeep/api/files";
import { NotDelivered } from "@upkeep/api/requests/Schema";
import { folder as stateFolder } from "@upkeep/worker/cutoff/Guard";
import {
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import type { Connection } from "../client.ts";
import { clientPath } from "../connection.ts";
import { OpFailed } from "./run.ts";
import type { Operation } from "./table.ts";

const reply = "requests.reply";

const notSent = (message: string, refused: "no-file" | "too-big" = "no-file") =>
  new OpFailed({
    op: reply,
    failure: Schema.encodeSync(NotDelivered)(
      new NotDelivered({
        refused,
        message: `${message}, so nothing was sent`,
      }),
    ),
  });

const isFileId = Schema.is(RequestFileId);

const withPaths = Schema.is(
  Schema.Struct({ files: Schema.Array(Schema.String) }),
);

const secretNames = new Set([
  ".netrc",
  ".npmrc",
  ".pgpass",
  ".git-credentials",
  "auth.json",
]);

const secretFolders = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".password-store",
]);

const privateKey =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-|AGE-SECRET-KEY-1|age-secret-key-1/;

/** How much of a file's start is looked at: a key may come after lines of comments. */
const headBytes = Math.max(sniffBytes, 4096);

const secret = (name: string) =>
  /^\.env(\.|$)/i.test(name) ||
  secretNames.has(name.toLowerCase()) ||
  secretExtensions.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());

/** Upkeep's own config and state folders, as named and as what they link to. */
const ownFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const serverState = Option.filter(
    yield* Config.option(Config.String("UPKEEP_STATE_DIR")),
    (value) => value !== "",
  );

  const named = [
    path.dirname(yield* clientPath),
    yield* stateFolder,
    ...Option.toArray(serverState),
  ].map((folder) => path.resolve(folder));

  const real = yield* Effect.forEach(named, (folder) =>
    fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder)),
  );

  return [...named, ...real];
}).pipe(Effect.orDie);

/**
 * An upload named by id goes only to a server that takes files on a reply,
 * which says so as it serves one: an older one would send the words without it.
 */
const known = Effect.fnUntraced(function* (connection: Connection, id: string) {
  const response = yield* HttpClient.execute(
    HttpClientRequest.head(
      new URL(`${requestFilesPath}/${id}`, connection.server),
    ).pipe(HttpClientRequest.bearerToken(Redacted.value(connection.token))),
  ).pipe(Effect.mapError(() => notSent(`${id} couldn't be checked`)));

  if (response.status !== 200)
    return yield* notSent(`${id} isn't an upload on the server`);

  if (response.headers["accept-ranges"] !== "bytes")
    return yield* notSent(
      "The server takes no files on a reply: it may need updating",
    );

  return id;
});

/** A path's file, when it may be sent: a regular one that can be read, within the cap and no secret. */
const checked = Effect.fnUntraced(function* (
  given: string,
  own: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const unreadable = () => notSent(`${given} isn't a file that can be read`);

  // A link is judged by what it points at
  const real = yield* fs.realPath(given).pipe(Effect.mapError(unreadable));
  const found = yield* fs.stat(real).pipe(Effect.mapError(unreadable));

  if (found.type !== "File")
    return yield* notSent(`${given} isn't a regular file`);

  const secretPath = (file: string) =>
    secret(path.basename(file)) ||
    path
      .dirname(file)
      .split(path.sep)
      .some((part) => secretFolders.has(part)) ||
    own.some((folder) => file.startsWith(`${folder}${path.sep}`));

  if (secretPath(path.resolve(given)) || secretPath(real))
    return yield* notSent(`${given} may hold secrets`);

  const size = Number(found.size);

  if (size > maxAttachmentBytes)
    return yield* notSent(
      `${given} is over ${maxAttachmentBytes / 1024 / 1024} MiB`,
      "too-big",
    );

  const head = yield* Stream.runCollect(
    fs.stream(real, { bytesToRead: headBytes }),
  ).pipe(
    Effect.map((chunks) => Buffer.concat(chunks)),
    Effect.mapError(() => notSent(`${given} couldn't be read`)),
  );

  if (privateKey.test(head.toString("latin1")))
    return yield* notSent(`${given} may hold secrets`);

  return { given, real, name: path.basename(given), size, head };
});

const upload = Effect.fnUntraced(function* (
  connection: Connection,
  file: Effect.Success<ReturnType<typeof checked>>,
) {
  const fs = yield* FileSystem.FileSystem;

  const url = new URL(requestFilesPath, connection.server);
  url.searchParams.set("name", file.name);

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bearerToken(Redacted.value(connection.token)),
      HttpClientRequest.bodyStream(fs.stream(file.real), {
        contentType: sniffedType(file.head) ?? "application/octet-stream",
        contentLength: file.size,
      }),
    ),
  ).pipe(
    Effect.mapError(() =>
      notSent(`${file.given} couldn't be uploaded to the server`),
    ),
  );

  if (response.status === 403)
    return yield* notSent(
      `The server takes no files on a reply from this token: it may need updating`,
    );

  if (response.status !== 200)
    return yield* notSent(
      `The server refused ${file.given} (${response.status})`,
      response.status === 413 ? "too-big" : "no-file",
    );

  return (yield* HttpClientResponse.schemaBodyJson(RequestFile)(response).pipe(
    Effect.mapError(() =>
      notSent(`The server's answer to ${file.given} wasn't understood`),
    ),
  )).id;
});

/** The input of a reply with each path in `files` uploaded; any other input as given. */
export const withReplyFiles = (
  op: Operation,
  connection: Connection,
  input: unknown,
) =>
  Effect.gen(function* () {
    if (op.tag !== reply || !withPaths(input)) return input;

    const own = yield* ownFolders;

    const files = yield* Effect.forEach(
      input.files,
      Effect.fnUntraced(function* (given) {
        return isFileId(given) ? given : yield* checked(given, own);
      }),
    );

    const total = files.reduce(
      (sum, file) => sum + (Predicate.isString(file) ? 0 : file.size),
      0,
    );

    if (total > maxAttachmentsBytes)
      return yield* notSent(
        `The files are over ${maxAttachmentsBytes / 1024 / 1024} MiB together`,
        "too-big",
      );

    return {
      ...input,
      files: yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (file) {
          return yield* Predicate.isString(file)
            ? known(connection, file)
            : upload(connection, file);
        }),
      ),
    };
  }).pipe(Effect.provide(connection.http ?? FetchHttpClient.layer));
