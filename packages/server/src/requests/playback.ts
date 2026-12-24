/**
 * What lets a video play: byte ranges, and a short-lived address for one file,
 * since `<video>` can send no token. The address names the token it was made
 * for, and each use checks the file against that token again. Its key lives as
 * long as the process, so a restart ends every address.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Duration, Option } from "effect";

/** How long an address opens its file. */
export const linkLasts = Duration.minutes(15);

const key = randomBytes(32);

const signature = (
  id: string,
  token: string,
  expires: string,
  saves: boolean,
) =>
  createHmac("sha256", key)
    .update(`${id}\n${token}\n${expires}\n${saves ? "save" : "show"}`)
    .digest();

/** The query of the file's address for `token`, open until `expires` in epoch milliseconds, which saves the file when `saves` and shows it otherwise. `sig` is a name the server's errors redact; its log drops the query. */
export const signed = (
  id: string,
  token: string,
  expires: number,
  saves = false,
) =>
  new URLSearchParams({
    token,
    expires: `${expires}`,
    ...(saves && { download: "1" }),
    sig: signature(id, token, `${expires}`, saves).toString("hex"),
  }).toString();

/** The token an address was made for and whether it saves, when it's this file's, as it was made and not yet expired. */
export const signedFor = (id: string, query: URLSearchParams, now: number) => {
  const once = (name: string) => {
    const [value = "", ...more] = query.getAll(name);

    return more.length === 0 ? value : "";
  };

  const token = once("token");
  const expires = once("expires");
  const sig = once("sig");
  const saves = query.has("download");

  return (!saves || once("download") === "1") &&
    /^\d+$/.test(expires) &&
    /^[0-9a-f]{64}$/.test(sig) &&
    timingSafeEqual(
      Buffer.from(sig, "hex"),
      signature(id, token, expires, saves),
    ) &&
    Number(expires) > now
    ? Option.some({ token, saves })
    : Option.none<{ readonly token: string; readonly saves: boolean }>();
};

/** A part of a file, both ends counted. */
export interface Range {
  readonly start: number;
  readonly end: number;
}

/**
 * The part a `Range` header asks of `size` bytes: none when the whole file is
 * sent, as for no header or one this doesn't take (several ranges, another
 * unit), and `unsatisfiable` when nothing of the file is in it.
 */
export const rangeOf = (
  header: string | undefined,
  size: number,
): Range | "unsatisfiable" | undefined => {
  const [, from = "", to = ""] =
    /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "") ?? [];

  if (from === "") {
    if (to === "") return undefined;

    return Number(to) === 0 || size === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - Number(to)), end: size - 1 };
  }

  const start = Number(from);

  if (to !== "" && Number(to) < start) return undefined;

  if (start >= size) return "unsatisfiable";

  return { start, end: to === "" ? size - 1 : Math.min(Number(to), size - 1) };
};
