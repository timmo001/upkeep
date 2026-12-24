/**
 * What a picture or a `file://` link in a message's Markdown draws as. Only a
 * picture held in the message or served by Upkeep loads by itself: one from
 * another site is a link, so a message can't make the page send anything out.
 * One that is only a path on a machine is the copy the server kept of it, by
 * the `data-kept` id the page fills in, or a line naming it.
 */
import type { RequestFile } from "@upkeep/api/files";
import type { MessageMedia } from "@upkeep/api/sessions/Schema";
import { sizeLabel } from "./attachments.ts";
import { escapeText } from "./markdown-blocks.ts";

/** What a kept video's line says. */
export const videoLine = (file: RequestFile, unsaved: boolean) =>
  `${file.name} · ${unsaved ? "couldn't get it" : sizeLabel(file.bytes)}`;

/** Why a file the server has no copy of isn't here. */
const lost = {
  refused: "not copied",
  "too-big": "too big to copy",
  missing: "not found",
  gone: "no longer kept",
  kept: "no longer kept",
} satisfies Record<MessageMedia["status"], string>;

const raster = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/i;

const videoName = /\.(?:mp4|webm|mov|m4v)$/i;

/** Whether the page asks for this picture as it draws the message: nothing but these. */
export const loads = (src: string) => {
  const origin = globalThis.location?.origin;

  return (
    raster.test(src) ||
    src.startsWith("/api/") ||
    (origin !== undefined && src.startsWith(`${origin}/api/`))
  );
};

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const siteOf = (href: string) => {
  try {
    return new URL(href, "https://unknown.invalid").hostname;
  } catch {
    return "";
  }
};

/**
 * A picture or video that is only a path, with no copy to show: a line naming
 * it, which never asks the server for it.
 */
const localMedia = (href: string, alt: string, why = "not shown here") => {
  const data = /^data:/i.test(href);
  const path = data ? "" : decoded(href.replace(/^file:(?:\/\/)?/i, ""));

  const name = data
    ? alt
    : escapeText(path.split(/[?#]/)[0]?.split("/").pop() ?? "");

  const kind = videoName.test(path) ? "Video" : "Picture";
  const titled = path === "" ? "" : ` title="${escapeText(path)}"`;

  return `<span data-local-media${titled}>${kind} ${why}${name === "" ? "" : `: ${name}`}</span>`;
};

/** A kept video, however it was written: a line to press that saves it. */
const keptVideo = (file: RequestFile) =>
  `<gw-button data-kept="${escapeText(file.id)}">${escapeText(videoLine(file, false))}</gw-button>`;

/** A link to a kept file: a picture's words open it, and a video is its line. */
export const keptLink = (file: RequestFile, words: string) =>
  file.mime.startsWith("video/")
    ? keptVideo(file)
    : `<button data-kept="${escapeText(file.id)}">${words}</button>`;

export const picture = ({
  href,
  title,
  alt,
  linked,
  media,
}: {
  readonly href: string;
  readonly title: string | null | undefined;
  /** Already escaped. */
  readonly alt: string;
  /** Inside a link, which can't hold another. */
  readonly linked: boolean;
  /** What the server says became of the file at this path. */
  readonly media: MessageMedia | undefined;
}) => {
  const titled = title ? ` title="${escapeText(title)}"` : "";

  if (loads(href))
    return `<img src="${escapeText(href)}" alt="${alt}"${titled} loading="lazy">`;

  const file = media?.status === "kept" ? media.file : undefined;

  if (file !== undefined && !linked)
    return file.mime.startsWith("video/")
      ? keptVideo(file)
      : `<img data-kept="${escapeText(file.id)}" alt="${alt}"${titled}>`;

  if (media !== undefined && file === undefined)
    return localMedia(href, alt, lost[media.status]);

  if (!/^(?:https?:)?\/\//i.test(href)) return localMedia(href, alt);

  const site = siteOf(href);
  const label = `${alt === "" ? "Picture" : alt}${site === "" ? "" : ` (${escapeText(site)})`}`;

  // One inside a link can't hold another, and `//site` isn't followed
  return linked || href.startsWith("//")
    ? label
    : `<a href="${escapeText(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
};

/** A `file://` link as its words, with the path they stand for. */
export const fileRef = (href: string, written: string, label: string) => {
  const path = decoded(href.replace(/^file:(?:\/\/)?/i, ""));

  return written === path || written === href
    ? `<span data-file-ref>${escapeText(path)}</span>`
    : `<span data-file-ref title="${escapeText(path)}">${label}<span data-aside> (${escapeText(path)})</span></span>`;
};
