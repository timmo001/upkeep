/**
 * A message's HTML on the page. Its folds are made open or shut as they were
 * left, so one stays open while a reply streams and after its row scrolls away
 * and back, and its pictures are buttons that open them. A change redraws only
 * from the first part that's different, so what was selected before it stays.
 * A file the server kept gets its address once it's drawn, without a redraw;
 * a video is a player, told where to ask for one.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";

import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import type { ResolveVideo } from "@timmo001/groundwork-ui/gw-video.ts";
import type { RequestFile } from "@upkeep/api/files";
import { css, noChange } from "lit";
import { type ChildPart, Directive, directive } from "lit/directive.js";
import type { Shown } from "./picture-viewer.ts";
import { fillVideoFrame, loadPlayer } from "./video.ts";

const foldKey = (scope: string, fold: Element) =>
  `fold:${scope}:${fold.getAttribute("data-fold")}`;

/**
 * A copy of what was made, as it goes on the page. The original is left as it
 * was made, to compare the next with.
 */
const dressed = (
  made: ReadonlyArray<ChildNode>,
  scope: string,
  open: (key: string, fallback: boolean) => boolean,
) => {
  const copy = document.createDocumentFragment();

  copy.append(...made.map((node) => node.cloneNode(true)));

  // CSS counts a numbered list's items, but can't read where it starts
  for (const list of copy.querySelectorAll("ol")) {
    if (list.start === 1) continue;

    const last = list.start + list.children.length - 1;

    list.style.setProperty("--gw-list-digits", `${`${last}`.length}`);
  }

  for (const fold of copy.querySelectorAll("gw-expansion[data-fold]")) {
    const written = fold.hasAttribute("open");

    fold.toggleAttribute("data-written-open", written);
    fold.toggleAttribute("open", open(foldKey(scope, fold), written));
  }

  for (const image of copy.querySelectorAll("img")) {
    if (image.closest("a") !== null) continue;

    const button = document.createElement("button");

    button.type = "button";
    button.className = "picture";
    button.ariaLabel = `Open ${image.alt || "picture"} full size`;
    image.replaceWith(button);
    button.append(image);
  }

  // Each waits for its file, with the line that says it didn't come
  for (const button of copy.querySelectorAll(
    "button[data-kept], button.picture:has(img[data-kept])",
  )) {
    const frame = document.createElement("span");
    const line = document.createElement("span");

    frame.setAttribute("data-kept-frame", "");
    line.setAttribute("data-local-media", "");
    line.hidden = true;
    button.setAttribute("type", "button");
    button.setAttribute("disabled", "");
    button.replaceWith(frame);
    frame.append(button, line);
  }

  return copy;
};

/**
 * Gives each file the server kept what the page has of it: a picture its
 * address, or the line saying it couldn't be fetched, and a video's player its
 * name and the way to its address.
 */
export const fillKept = (
  root: ParentNode,
  {
    file,
    address,
    player,
  }: {
    readonly file: (id: string) => RequestFile | undefined;
    /** "" while it's on its way, and none when it didn't come. */
    readonly address: (file: RequestFile) => string | undefined;
    readonly player: {
      readonly address: ResolveVideo;
      /** Runs once the player's code arrives or can't be loaded. */
      readonly loaded: () => void;
    };
  },
) => {
  for (const video of root.querySelectorAll("gw-video")) {
    const kept = file(video.dataset["kept"] ?? "");

    if (kept === undefined) continue;

    // The same values again leave one that's playing alone
    video.name = kept.name;
    video.src = kept.id;
    video.resolveSrc = player.address;
    fillVideoFrame(video, kept.name);
    loadPlayer(player.loaded);
  }

  for (const element of root.querySelectorAll("[data-kept]")) {
    if (!(element instanceof HTMLElement)) continue;

    const kept = file(element.dataset["kept"] ?? "");

    if (kept === undefined) continue;

    const button = element.closest("button");
    const line = button?.nextElementSibling;

    if (!button || !(line instanceof HTMLElement)) continue;

    const url = address(kept);

    button.hidden = url === undefined;
    button.disabled = !url;
    line.hidden = url !== undefined;
    line.textContent =
      element instanceof HTMLImageElement
        ? `Picture couldn't be fetched: ${kept.name}`
        : `${element.textContent} (${kept.name} couldn't be fetched)`;

    if (element instanceof HTMLImageElement) {
      if (!url) element.removeAttribute("src");
      else if (element.getAttribute("src") !== url) element.src = url;
    } else if (url) element.dataset["src"] = url;
    else delete element.dataset["src"];
  }
};

/**
 * Redraws what was made as `before` as `after`. `first` is the node drawn for
 * the first of them, and `end` the one past the last. The leading nodes that
 * are the same stay, and so does a box or fold that's the first to differ, its
 * inside redrawn the same way; the rest is drawn anew.
 */
const redraw = (
  parent: Node,
  first: ChildNode | null,
  end: Node | null,
  before: NodeListOf<ChildNode>,
  after: NodeListOf<ChildNode>,
  dress: (made: ReadonlyArray<ChildNode>) => DocumentFragment,
) => {
  let shown = first;
  let at = 0;

  while (shown !== end && before[at]?.isEqualNode(after[at] ?? null)) {
    shown = shown?.nextSibling ?? null;
    at++;
  }

  const was = before[at];
  const next = after[at];

  if (
    shown !== end &&
    shown instanceof Element &&
    was instanceof Element &&
    next instanceof Element &&
    next.matches("gw-alert, gw-expansion") &&
    next.cloneNode(false).isEqualNode(was.cloneNode(false))
  ) {
    redraw(
      shown,
      shown.firstChild,
      null,
      was.childNodes,
      next.childNodes,
      dress,
    );
    shown = shown.nextSibling;
    at++;
  }

  while (shown !== null && shown !== end) {
    const following: ChildNode | null = shown.nextSibling;

    shown.remove();
    shown = following;
  }

  parent.insertBefore(dress([...after].slice(at)), end);
};

class MessageHtml extends Directive {
  private drawn:
    | {
        readonly scope: string;
        readonly html: string;
        /** As the HTML read, before the page or a diagram changed it. */
        readonly made: DocumentFragment;
      }
    | undefined;

  render(
    html: string,
    /** What the folds' states are kept under: the message's own id. */
    scope: string,
    open: (key: string, fallback: boolean) => boolean,
  ) {
    return dressed([...this.make(html, scope).childNodes], scope, open);
  }

  override update(
    part: ChildPart,
    [html, scope, open]: Parameters<MessageHtml["render"]>,
  ) {
    const last = this.drawn;

    if (last?.scope === scope && last.html === html) return noChange;

    if (last?.scope !== scope || part.startNode === null)
      return this.render(html, scope, open);

    redraw(
      part.parentNode,
      part.startNode.nextSibling,
      part.endNode,
      last.made.childNodes,
      this.make(html, scope).childNodes,
      (made) => dressed(made, scope, open),
    );

    return noChange;
  }

  private make(html: string, scope: string) {
    const template = document.createElement("template");

    template.innerHTML = html;
    this.drawn = { scope, html, made: template.content };

    return template.content;
  }
}

export const messageHtml = directive(MessageHtml);

/**
 * Watches tables and code blocks inside a message root so each gets a keyboard
 * tab stop (`tabindex="0"`) only while it overflows, and keeps it while it has
 * focus, as Groundwork's `gw-markdown` does.
 */
export class ScrollStops {
  private readonly root: ShadowRoot;
  private observed = new WeakSet<Element>();
  private readonly fit = new ResizeObserver((entries) => {
    const focused = this.root.activeElement;

    // Every read before any write, so layout is worked out once
    const stops = entries.map(({ target }) => ({
      target,
      stop:
        target === focused ||
        target.scrollWidth > target.clientWidth ||
        target.scrollHeight > target.clientHeight,
    }));

    for (const { target, stop } of stops)
      if (stop) target.setAttribute("tabindex", "0");
      else target.removeAttribute("tabindex");
  });

  private readonly recheck = ({ target }: Event) => {
    const scroller =
      target instanceof Element ? target.closest("pre, table") : null;

    if (scroller !== null && scroller.closest(".body, .reasoning") !== null) {
      this.fit.unobserve(scroller);
      this.fit.observe(scroller);
    }
  };

  private readonly onToggle = ({ target }: Event) => {
    if (target instanceof Element) this.watch(true, target);
  };

  private readonly afterFonts = () => {
    void document.fonts?.ready.then(() => this.watch(true));
  };

  constructor(root: ShadowRoot) {
    this.root = root;
  }

  connect() {
    for (const type of ["load", "error", "focusout"])
      this.root.addEventListener(type, this.recheck, true);

    this.root.addEventListener("toggle", this.onToggle, true);
    document.fonts?.addEventListener("loading", this.afterFonts);
    this.afterFonts();
  }

  disconnect() {
    for (const type of ["load", "error", "focusout"])
      this.root.removeEventListener(type, this.recheck, true);

    this.root.removeEventListener("toggle", this.onToggle, true);
    document.fonts?.removeEventListener("loading", this.afterFonts);
    this.fit.disconnect();
    this.observed = new WeakSet();
  }

  watch(recheck = false, within: ParentNode = this.root) {
    const inside =
      within instanceof Element && within.closest(".body, .reasoning") !== null;

    for (const scroller of within.querySelectorAll(
      inside ? "pre, table" : ":is(.body, .reasoning) :is(pre, table)",
    )) {
      if (!recheck && this.observed.has(scroller)) continue;

      this.observed.add(scroller);
      this.fit.unobserve(scroller);
      this.fit.observe(scroller);
    }
  }
}

/** Keeps a press on one of a message's folds. */
export const foldToggled = (
  event: Event,
  scope: string,
  toggled: (key: string, open: boolean, fallback: boolean) => void,
) => {
  const fold = event.target;

  if (!(fold instanceof GwExpansion) || !fold.hasAttribute("data-fold")) return;

  // Its toggle isn't the row's around it
  event.stopPropagation();
  toggled(
    foldKey(scope, fold),
    fold.open,
    fold.hasAttribute("data-written-open"),
  );
};

/**
 * The picture a press in a message's HTML was on, if it was on one, or on a
 * link to one: all the pictures of that text, and which of them it was.
 */
export const pressedPicture = (event: Event) => {
  const button = event
    .composedPath()
    .find(
      (target) =>
        target instanceof HTMLButtonElement &&
        target.matches(".picture, [data-kept]"),
    );

  if (button === undefined || !(event.currentTarget instanceof Element))
    return undefined;

  const shown = [
    ...event.currentTarget.querySelectorAll(
      "button.picture, button[data-kept]",
    ),
  ].flatMap((each) => {
    if (!(each instanceof HTMLButtonElement)) return [];

    const image = [...each.children].find(
      (child) => child instanceof HTMLImageElement,
    );

    // A kept one still on its way, or that didn't come, has no address
    const src =
      image === undefined
        ? each.dataset["src"]
        : image.getAttribute("src") === null
          ? undefined
          : image.src;

    const name =
      (image === undefined ? each.textContent : image.alt) || "Picture";

    return src ? [{ button: each, src, name }] : [];
  });

  const at = shown.findIndex((each) => each.button === button);

  if (at < 0) return undefined;

  const pictures: ReadonlyArray<Shown> = shown.map(({ src, name }) => ({
    src,
    name,
  }));

  return { pictures, at };
};

/** The pieces a message can hold beside plain text, wherever it's drawn. */
export const messageStyles = css`
  :is(.body, .reasoning) :is(gw-alert, gw-expansion) {
    display: block;
    margin-block: 0 var(--gw-space-3, 0.75rem);
  }

  :is(.body, .reasoning) > :is(gw-alert, gw-expansion):last-child {
    margin-block-end: 0;
  }

  :is(.body, .reasoning) :is(gw-alert, gw-expansion) > :last-child {
    margin-block-end: 0;
  }

  :is(.body, .reasoning) [data-raw] {
    white-space: pre-wrap;
  }

  :is(.body, .reasoning) [data-file-ref] {
    font-family: var(--gw-font-mono, monospace);
    font-size: 0.9em;
  }

  :is(.body, .reasoning) [data-aside] {
    position: absolute;
    overflow: hidden;
    clip-path: inset(50%);
    inline-size: 1px;
    block-size: 1px;
    white-space: nowrap;
  }

  :is(.body, .reasoning) [data-local-media] {
    color: var(--gw-color-text-secondary, GrayText);
    font-size: var(--gw-font-size-s, 0.875rem);
  }

  /* Its frame is there before its bytes, so nothing moves as it loads */
  .picture {
    display: block;
    box-sizing: border-box;
    inline-size: min(100%, 34rem);
    aspect-ratio: 16 / 9;
    padding: 0;
    border: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
    border-radius: var(--gw-radius-control, 0.375rem);
    background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
    cursor: zoom-in;
    overflow: hidden;
  }

  .picture img {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: scale-down;
  }

  /* One a tool returned, in its row */
  .picture.shot {
    inline-size: min(100%, 25rem);
  }

  .picture[hidden] {
    display: none;
  }

  [data-kept-frame] {
    display: contents;
  }

  :is(.body, .reasoning) gw-video {
    inline-size: min(100%, 34rem);
    margin-block: var(--gw-space-2, 0.5rem);
  }

  .picture:disabled {
    cursor: progress;
  }

  /* A kept picture written as a link keeps its words, and looks like one */
  button[data-kept] {
    padding: 0;
    border: 0;
    background: none;
    color: var(--gw-color-link, LinkText);
    font: inherit;
    text-align: start;
    text-decoration: underline;
    cursor: zoom-in;
  }

  button[data-kept]:disabled {
    cursor: progress;
  }

  /* Deep nesting stops stepping in before it runs out of width */
  :is(.body, .reasoning) :is(ul, ol) :is(ul, ol) :is(ul, ol) :is(ul, ol) {
    padding-inline-start: var(--gw-space-3, 0.75rem);
  }

  :is(.body, .reasoning) blockquote blockquote blockquote blockquote {
    padding-inline-start: 0;
    border: 0;
  }
`;
