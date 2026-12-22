/**
 * Attached files on the page, for both chats: each sent ahead of its message,
 * as it is, over plain HTTP, and read back with the page's token in a header,
 * never in an address.
 */
import { RequestFile, requestFilesPath } from "@upkeep/api/files";
import { Schema } from "effect";
import { androidApp } from "../android-app.ts";
import { call, sendFile, type Server } from "../shell/plain-http.ts";
import type { Attached } from "./attachments.ts";

const decodeFile = Schema.decodeUnknownPromise(RequestFile);

/** Sends a message's files one at a time, and answers the ids to send with it. */
export const upload = async (
  server: Server,
  files: ReadonlyArray<Attached>,
  options: {
    readonly signal: AbortSignal;
    /** How many bytes of them all have gone so far. */
    readonly progress: (sent: number) => void;
    /** Each one as the server has it. */
    readonly kept?: (id: string, file: Attached) => void;
  },
) => {
  const ids: Array<string> = [];
  let before = 0;

  for (const file of files) {
    const reply = await sendFile(
      server,
      `${requestFilesPath}?name=${encodeURIComponent(file.name)}`,
      file.file,
      {
        type: file.mime,
        signal: options.signal,
        progress: (sent) => options.progress(before + sent),
      },
    );

    const { id } = await decodeFile(reply);

    before += file.bytes;
    options.kept?.(id, file);
    ids.push(id);
  }

  return ids;
};

/** A stored file's contents. */
export const stored = async (
  server: Server,
  file: { readonly id: string; readonly mime: string },
) => {
  const reply = await call(server, `${requestFilesPath}/${file.id}`);

  return new Blob([await reply.blob()], { type: file.mime });
};

/** Saves a file under its name: the app's own way in the app, which drops a blob's download link. */
export const save = async (
  file: { readonly name: string; readonly mime: string },
  contents: Blob,
) => {
  if (androidApp !== undefined) {
    await androidApp.saveFile({ name: file.name, type: file.mime, contents });

    return;
  }

  const url = URL.createObjectURL(contents);
  const link = document.createElement("a");

  link.href = url;
  link.download = file.name;
  link.click();
  URL.revokeObjectURL(url);
};
