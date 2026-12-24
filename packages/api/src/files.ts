/**
 * Files attached to a message, from home or to a session from the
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

/** Extensions of files that hold secrets: a session's read rules refuse them, and a reply never sends one. */
export const secretExtensions: ReadonlySet<string> = new Set([
  "env",
  "envrc",
  "key",
  "pem",
  "p12",
  "pfx",
]);

/** How much of a file its type is read from. */
export const sniffBytes = 64;

const startsWith = (head: Uint8Array, bytes: ReadonlyArray<number>, at = 0) =>
  bytes.every((byte, index) => head[at + index] === byte);

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

/** The picture type a file's first bytes say it is; none for anything else. */
export const sniffedType = (head: Uint8Array): string | undefined => {
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";

  if (startsWith(head, [0xff, 0xd8, 0xff])) return "image/jpeg";

  if (startsWith(head, ascii("GIF87a")) || startsWith(head, ascii("GIF89a")))
    return "image/gif";

  if (startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8))
    return "image/webp";

  return undefined;
};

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
