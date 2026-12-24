/**
 * The chat's full-size pictures, in Groundwork's viewer. Its own Download
 * works in a browser; the app drops a blob's download link, so there the press
 * is taken and saved the app's way. Open original is left out: it would open
 * an attached SVG as a page of Upkeep's own, and the app has no tab for it.
 */
import "@timmo001/groundwork-ui/define/gw-image-viewer.ts";

import { GwImageViewer } from "@timmo001/groundwork-ui/gw-image-viewer.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { css, html } from "lit";
import { ref, type Ref } from "lit/directives/ref.js";
import { androidApp } from "../android-app.ts";
import { save } from "./files.ts";

export interface Shown {
  readonly src: string;
  readonly name: string;
}

const toastNotSaved = () => {
  toast("Couldn't get the picture", { tone: "danger", key: "picture" });
};

const saveShown = async (
  { src, name }: Shown,
  failed: (name: string) => void,
) => {
  try {
    const reply = await fetch(src);

    // An error's words are never saved as the picture
    if (!reply.ok) throw new Error(`The server answered ${reply.status}`);

    const contents = await reply.blob();
    const kind = contents.type.split("/")[1]?.split("+")[0];

    await save(
      {
        name:
          /\.[a-z0-9]+$/i.test(name) || !kind
            ? name
            : `${name}.${kind === "jpeg" ? "jpg" : kind}`,
        mime: contents.type,
      },
      contents,
    );
  } catch {
    failed(name);
  }
};

const inApp = (failed: (name: string) => void) => ({
  capture: true,
  handleEvent: (event: Event) => {
    const viewer = event.currentTarget;

    if (androidApp === undefined || !(viewer instanceof GwImageViewer)) return;

    const pressed = event
      .composedPath()
      .some(
        (target) =>
          target instanceof Element &&
          target.getAttribute("part") === "download",
      );

    const image = viewer.images[viewer.index];

    if (!pressed || !(image instanceof Object)) return;

    event.stopPropagation();
    void saveShown({ src: image.src, name: image.name ?? "Picture" }, failed);
  },
});

// Its close is its own, not the chat's around it
const stop = (event: Event) => event.stopPropagation();

/** `failed` says a save didn't happen, where a toast isn't the page's way. */
export const pictureViewer = (
  viewer: Ref<GwImageViewer>,
  failed: (name: string) => void = toastNotSaved,
) =>
  html`<gw-image-viewer
    ${ref(viewer)}
    @close=${stop}
    @click=${inApp(failed)}
  ></gw-image-viewer>`;

export const pictureViewerStyles = css`
  gw-image-viewer::part(open-original) {
    display: none;
  }
`;
