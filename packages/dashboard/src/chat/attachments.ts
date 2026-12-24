/**
 * What the composer holds to send beside its text, kept apart from the
 * element so it can be property-tested: which files fit under the caps the
 * contract sets (20 files, 100 MiB each, 250 MiB together), what a file with
 * no type is called, and how a size reads. A file is held as the browser gave
 * it, never read into memory or stored: the outbox keeps it for as long as the
 * page is open, through a failed send and a retry, and not after it closes.
 */
import {
  maxAttachmentBytes,
  maxAttachmentCount,
  maxAttachmentsBytes,
} from "@upkeep/api/files";

/** A file chosen, pasted or dropped, ready to send. */
export interface Attached {
  /** Tells it apart from another of the same name while it's held. */
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  /** Its size in bytes, which is what the caps count. */
  readonly bytes: number;
  /** The file itself, sent as it is. */
  readonly file: Blob;
  /** A temporary address to show an image from, when it is one. */
  readonly preview: string | undefined;
}

/** A file as it first arrives, before it is read. */
export interface Incoming {
  readonly name: string;
  readonly bytes: number;
}

/** A file that wasn't attached, with what to tell him. */
export interface Refusal {
  readonly name: string;
  readonly why: string;
  /** Refused only because the message holds as many files as it can. */
  readonly crowded?: true;
}

export interface Admitted {
  /** Which of the incoming files fit, by position, in the order they came. */
  readonly fits: ReadonlyArray<number>;
  readonly refused: ReadonlyArray<Refusal>;
}

/** What's said of the files refused, those over the count told together. */
export const refusalLines = (refused: ReadonlyArray<Refusal>) => {
  const crowded = refused.filter((each) => each.crowded);

  if (crowded.length < 2) return refused.map((each) => each.why);

  return [
    ...refused.flatMap((each) => (each.crowded ? [] : [each.why])),
    `A message holds at most ${maxAttachmentCount} files, so ${crowded.length} weren't attached`,
  ];
};

/** How many bytes read as `10 MiB`, `1.5 MiB`, `900 KiB` or `12 B`. */
export const sizeLabel = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;

  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;

  const mib = bytes / (1024 * 1024);

  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
};

/**
 * Which of the incoming files fit beside the ones already held: each at most
 * the per-file cap, all of them together at most the total cap, and no more of
 * them than the count cap. They're taken in order, so a file that would tip
 * the total over is refused and a smaller one after it can still fit.
 */
export const admit = (
  held: ReadonlyArray<{ readonly bytes: number }>,
  incoming: ReadonlyArray<Incoming>,
): Admitted => {
  let total = held.reduce((sum, each) => sum + each.bytes, 0);

  const fits: Array<number> = [];
  const refused: Array<Refusal> = [];

  incoming.forEach((file, index) => {
    if (file.bytes > maxAttachmentBytes) {
      refused.push({
        name: file.name,
        why: `${file.name} is over ${sizeLabel(maxAttachmentBytes)}, so it wasn't attached`,
      });

      return;
    }

    if (total + file.bytes > maxAttachmentsBytes) {
      refused.push({
        name: file.name,
        why: `${file.name} would take the attachments over ${sizeLabel(maxAttachmentsBytes)} together, so it wasn't attached`,
      });

      return;
    }

    if (held.length + fits.length >= maxAttachmentCount) {
      refused.push({
        name: file.name,
        why: `${file.name} wasn't attached: a message holds at most ${maxAttachmentCount} files`,
        crowded: true,
      });

      return;
    }

    total += file.bytes;
    fits.push(index);
  });

  return { fits, refused };
};

const byExtension = new Map([
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["json", "application/json"],
  ["csv", "text/csv"],
  ["log", "text/plain"],
  ["yml", "text/yaml"],
  ["yaml", "text/yaml"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["pdf", "application/pdf"],
]);

/** The type a file goes with: the one the browser gave, or one read from its extension, or plain bytes. */
export const mimeOf = (name: string, type: string) => {
  if (type !== "") return type;

  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";

  return byExtension.get(extension) ?? "application/octet-stream";
};

const generic = /^image\.(png|jpe?g|gif|webp)$/i;

/** A pasted screenshot arrives as `image.png`; the Nth of the page gets a name that tells them apart. */
export const nameOf = (name: string, type: string, count: number) => {
  if (name !== "" && !generic.test(name)) return name;

  const extension = (type.split("/")[1] ?? "bin").replace("jpeg", "jpg");

  return `pasted-image-${count}.${extension}`;
};

/** The size of files whose upload is long enough to wait for. */
const slowFrom = 1024 * 1024;

/** `Sending`, with how far its files have got when they're big enough to wait for. */
export const sendingLabel = (sent: number | undefined, total: number) =>
  sent === undefined || total < slowFrom || sent >= total
    ? "Sending"
    : `Sending · ${Math.floor((sent / total) * 100)}%`;
