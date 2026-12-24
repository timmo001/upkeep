/**
 * A message's HTML on the page. Its folds are made open or shut as they were
 * left, so one stays open while a reply streams and after its row scrolls away
 * and back, and its pictures are buttons that open them. A change redraws only
 * from the first part that's different, so what was selected before it stays.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";

import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import { css, noChange } from "lit";
import { type ChildPart, Directive, directive } from "lit/directive.js";
import type { Shown } from "./picture-viewer.ts";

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

  return copy;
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
 * The picture a press in a message's HTML was on, if it was on one: all the
 * pictures of that text, and which of them it was.
 */
export const pressedPicture = (event: Event) => {
  const button = event
    .composedPath()
    .find(
      (target) =>
        target instanceof HTMLButtonElement &&
        target.classList.contains("picture"),
    );

  if (button === undefined || !(event.currentTarget instanceof Element))
    return undefined;

  const images = [...event.currentTarget.querySelectorAll("img")].filter(
    (image) => image.parentElement?.matches("button.picture"),
  );

  const at = images.findIndex((image) => image.parentElement === button);

  if (at < 0) return undefined;

  const pictures: ReadonlyArray<Shown> = images.map((image) => ({
    src: image.src,
    name: image.alt || "Picture",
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

  /* Deep nesting stops stepping in before it runs out of width */
  :is(.body, .reasoning) :is(ul, ol) :is(ul, ol) :is(ul, ol) :is(ul, ol) {
    padding-inline-start: var(--gw-space-3, 0.75rem);
  }

  :is(.body, .reasoning) blockquote blockquote blockquote blockquote {
    padding-inline-start: 0;
    border: 0;
  }
`;
