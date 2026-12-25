/**
 * Kept videos, played by `gw-video` for both chats. A player's `src` is the
 * file's id. Once it's played or saved it asks for an address made for that one
 * file, with the page's token in a header, and again when the address runs out.
 * Its code is loaded only once a message has a video.
 */
import { RequestFileLink, requestFilesPath } from "@upkeep/api/files";
import type { ResolveVideo } from "@timmo001/groundwork-ui/gw-video.ts";
import { Schema } from "effect";
import { css, html } from "lit";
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

/** `loaded` runs when the player first arrives, as the players on the page have just grown. */
export const loadPlayer = (loaded: () => void) => {
  if (customElements.get("gw-video") === undefined)
    void import("@timmo001/groundwork-ui/define/gw-video.ts").then(loaded);
};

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
          <gw-video
            src=${video.id}
            name=${video.name}
            .resolveSrc=${address}
          ></gw-video>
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
`;
