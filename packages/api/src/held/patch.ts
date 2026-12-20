/**
 * The patch cap for a review item's stored change, a pure module: Held keeps
 * at most `maxPatchBytes` of `git format-patch` text per item. A binary file,
 * or one that wouldn't fit, is replaced by its `diff --git` line and a note
 * naming its size, and the result is marked partial, so landing uses the kept
 * worktree instead of the stored patch.
 */
import { maxPatchBytes } from "./Schema.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytesOf = (text: string) => encoder.encode(text).length;

/** Each commit's mail header and each file's diff start a segment. */
const boundary = /(?=^(?:diff --git |From [0-9a-f]{40} ))/m;

const isBinary = (segment: string) =>
  /^(?:GIT binary patch|Binary files )/m.test(segment);

const note = (segment: string, size: number, why: string) => {
  const line = segment.split("\n", 1)[0] ?? "";

  return `${line}\n# Upkeep kept none of this file: ${size} bytes, ${why}\n`;
};

/** The longest whole-character prefix of `text` that fits in `limit` bytes. */
const truncate = (text: string, limit: number) =>
  decoder.decode(encoder.encode(text).slice(0, Math.max(0, limit - 3)));

export interface CappedPatch {
  readonly patch: string;
  readonly partial: boolean;
}

export const capPatch = (
  patch: string,
  limit: number = maxPatchBytes,
): CappedPatch => {
  const segments = patch.split(boundary);

  const isFile = (segment: string) => segment.startsWith("diff --git ");

  let room =
    limit -
    segments.reduce(
      (total, segment) => (isFile(segment) ? total : total + bytesOf(segment)),
      0,
    );

  let partial = false;

  const kept = segments.map((segment) => {
    if (!isFile(segment)) return segment;

    const size = bytesOf(segment);

    if (isBinary(segment)) {
      partial = true;

      return note(segment, size, "binary");
    }

    if (size > room) {
      partial = true;

      return note(segment, size, `over the ${limit} byte cap`);
    }

    room -= size;

    return segment;
  });

  const capped = kept.join("");

  if (bytesOf(capped) <= limit) return { patch: capped, partial };

  return { patch: truncate(capped, limit), partial: true };
};
