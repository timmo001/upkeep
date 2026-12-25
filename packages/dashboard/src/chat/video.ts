/**
 * Kept videos, played by `gw-video` for both chats. A player's `src` is the
 * file's id. Once it's played or saved it asks for an address made for that one
 * file, with the page's token in a header, and again when the address runs out.
 * Its code is loaded only once a message has a video.
 */
import { RequestFileLink, requestFilesPath } from "@upkeep/api/files";
import type { ResolveVideo } from "@timmo001/groundwork-ui/gw-video.ts";
import { Schema } from "effect";
import { css, html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { send, type Server } from "../shell/plain-http.ts";

const decodeLink = Schema.decodeUnknownPromise(RequestFileLink);

/** A player's `resolveSrc`. Make it once: a player given another starts over. */
export const videoAddress =
  (server: () => Server | undefined): ResolveVideo =>
  async ({ src, signal }) => {
    const to = server();

    if (to === undefined) return undefined;

    try {
      const { url, download } = await decodeLink(
        await send(
          to,
          `${requestFilesPath}/${src}/link`,
          { method: "POST" },
          signal,
        ),
      );

      const absolute = (path: string) => new URL(path, to.base).href;

      return {
        src: absolute(url),
        ...(download !== undefined && { download: absolute(download) }),
      };
    } catch {
      return undefined;
    }
  };

/** A browser keeps a failed import, so only a reload can ask for it again. */
let unavailable = false;

const waiting = new Set<() => void>();

/** Each `loaded` runs once, when the player arrives or can't be loaded, for its videos to draw again. */
export const loadPlayer = (loaded: () => void) => {
  if (unavailable || customElements.get("gw-video") !== undefined) return;

  if (waiting.size === 0)
    void import("@timmo001/groundwork-ui/define/gw-video.ts")
      .catch(() => {
        unavailable = true;
      })
      .then(() => {
        for (const draw of waiting) draw();

        waiting.clear();
      });

  waiting.add(loaded);
};

/**
 * What a `gw-video` holds until it's defined, the size of the player before
 * Play. The player's own slot for its children is hidden, so this goes then.
 */
const videoFrame = (name: string) =>
  html`<span class="video-frame">
    <span class="video-stage"
      >${
        unavailable
          ? "This video couldn't be loaded. Reload the page to try again."
          : nothing
      }</span
    >
    <span class="video-name">${name}</span>
  </span>`;

/** For a player written in a reply, which no template of ours draws. */
export const fillVideoFrame = (video: HTMLElement, name: string) =>
  render(videoFrame(name), video);

/** A message's attached videos, under its words. */
export const videoList = ({
  videos,
  address,
  loaded,
}: {
  readonly videos: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
  }>;
  readonly address: ResolveVideo;
  readonly loaded: () => void;
}) => {
  loadPlayer(loaded);

  return html`<ul class="videos" aria-label="Videos">
    ${repeat(
      videos,
      (video) => video.id,
      (video) =>
        html`<li>
          <gw-video src=${video.id} name=${video.name} .resolveSrc=${address}
            >${videoFrame(video.name)}</gw-video
          >
        </li>`,
    )}
  </ul>`;
};

/** As wide as a large picture, which a bubble as narrow as its words would otherwise squeeze: a column that can shrink, so it never widens one past the page. */
export const videoStyles = css`
  .videos {
    display: grid;
    grid-template-columns: minmax(0, 34rem);
    gap: var(--gw-space-2, 0.5rem);
    margin: var(--gw-space-2, 0.5rem) 0 0;
    padding: 0;
    list-style: none;
  }

  .videos li {
    min-width: 0;
  }

  gw-video:not(:defined) {
    display: block;
  }

  .video-frame {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
    border-radius: var(--gw-radius-panel, 0.5rem);
    background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
  }

  .video-stage {
    display: grid;
    box-sizing: border-box;
    place-content: center;
    aspect-ratio: 16 / 9;
    padding-inline: var(--gw-space-4, 1rem);
    text-align: center;
  }

  /* As tall as the player's bar: its Save button, and the room it leaves for touch */
  .video-name {
    box-sizing: border-box;
    align-content: center;
    min-block-size: calc(
      2rem * var(--gw-control-scale, 1) + 2 *
        max(
          var(--gw-space-1, 0.25rem),
          (var(--gw-target-min, 0px) - 2rem) / 2
        ) +
        var(--gw-border-width, 1px)
    );
    padding-inline: var(--gw-space-2, 0.5rem);
    overflow: hidden;
    border-block-start: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;
