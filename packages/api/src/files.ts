/**
 * Files attached to a message, to General from home or to a session from the
 * chat. Too big for a message on a socket, each goes to the server over plain
 * HTTP first, and messages and workers name it by id.
 */
import { Schema } from "effect";

/**
 * Where the files go: `POST ?name=` with the file as the body, and
 * `GET /<id>` to read one back.
 */
export const requestFilesPath = "/api/requests/files";

/** The types shown as pictures; every other file is downloaded. */
export const pictureTypes: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** The most one attached file holds: 100 MiB. */
export const maxAttachmentBytes = 100 * 1024 * 1024;

/** The most one message's files hold together: 250 MiB. */
export const maxAttachmentsBytes = 250 * 1024 * 1024;

/** A file's id, as the store makes them; anything else never names a file. */
export const RequestFileId = Schema.String.check(
  Schema.isPattern(/^file_[0-9A-Z]{26}$/),
);

export const RequestFile = Schema.Struct({
  id: RequestFileId,
  name: Schema.NonEmptyString,
  mime: Schema.NonEmptyString,
  bytes: Schema.Int,
});

export interface RequestFile extends Schema.Schema.Type<typeof RequestFile> {}
