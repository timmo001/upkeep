/**
 * What a picture or a `file://` link in a message's Markdown draws as. Only a
 * picture held in the message or served by Upkeep loads by itself: one from
 * another site is a link, so a message can't make the page send anything out,
 * and one that is only a path on a machine is a line naming it.
 */
import { escapeText } from "./markdown-blocks.ts";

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
 * A picture or video that is only a path: a line naming it, which never asks
 * the server for it. Where its contents would plug in.
 */
const localMedia = (href: string, alt: string) => {
  const data = /^data:/i.test(href);
  const path = data ? "" : decoded(href.replace(/^file:(?:\/\/)?/i, ""));

  const name = data
    ? alt
    : escapeText(path.split(/[?#]/)[0]?.split("/").pop() ?? "");

  const kind = videoName.test(path) ? "Video" : "Picture";
  const titled = path === "" ? "" : ` title="${escapeText(path)}"`;

  return `<span data-local-media${titled}>${kind} not shown here${name === "" ? "" : `: ${name}`}</span>`;
};

export const picture = ({
  href,
  title,
  alt,
  linked,
}: {
  readonly href: string;
  readonly title: string | null | undefined;
  /** Already escaped. */
  readonly alt: string;
  /** Inside a link, which can't hold another. */
  readonly linked: boolean;
}) => {
  if (loads(href))
    return `<img src="${escapeText(href)}" alt="${alt}"${title ? ` title="${escapeText(title)}"` : ""} loading="lazy">`;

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
