/**
 * How an answered item leaves a list: it fades where it is, then is taken
 * out, and everything after it slides up to close the gap, on Groundwork's
 * motion (`animateLayout`). Nothing else moves, so answering ten in a row
 * never shoves the list about. Under reduced motion it just goes.
 */
import {
  animateLayout,
  fadeEasing,
  motionDuration,
  reducedMotion,
} from "@timmo001/groundwork-ui";

/** The id a list's item is followed by while it slides. */
const keyOf = (item: Element) => item.getAttribute("data-key");

const tokens = ["--gw-motion-fast", "--gw-motion-normal", "--gw-motion-slow"];

/**
 * Groundwork's motion helpers read a duration token with `parseFloat`, and the
 * production build writes the tokens in seconds (`.15s`), which they read as
 * a fraction of a millisecond, so nothing fades or slides. Writing each token
 * on the element in milliseconds, which the build leaves alone, gives them
 * the length they expect. Remove this when Groundwork reads the unit.
 */
export const inMilliseconds = (element: HTMLElement) => {
  const style = getComputedStyle(element);

  for (const token of tokens) {
    const value = style.getPropertyValue(token).trim();
    const time = Number.parseFloat(value);

    if (Number.isFinite(time) && value.endsWith("s") && !value.endsWith("ms"))
      element.style.setProperty(token, `${time * 1000}ms`);
  }
};

/**
 * Fades `row` out, then runs `remove` (which takes it from `list`'s children)
 * with the other children sliding to where it leaves them. `outer` also
 * slides, for what sits beside the list in its host and moves with it.
 */
export const leave = async (
  row: Element | null | undefined,
  list: ParentNode | null | undefined,
  remove: () => void | Promise<void>,
  outer?: ParentNode,
) => {
  if (list instanceof HTMLElement) inMilliseconds(list);

  if (outer instanceof ShadowRoot && outer.host instanceof HTMLElement)
    inMilliseconds(outer.host);

  if (row instanceof HTMLElement && !reducedMotion()) {
    inMilliseconds(row);

    const duration = motionDuration(row, "--gw-motion-fast", 150);

    // A hidden tab never runs its animations, so the fade can't hold the answer up past its own length
    await Promise.race([
      row
        .animate([{ opacity: 1 }, { opacity: 0 }], {
          duration,
          easing: fadeEasing,
          fill: "forwards",
        })
        .finished.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, duration + 100)),
    ]);
  }

  const inList = (change: () => void | Promise<void>) =>
    list === null || list === undefined
      ? change()
      : animateLayout(list, change, { key: keyOf });

  if (outer === undefined || outer === list) return inList(remove);

  // What sits beside the list slides by what the list gave up
  return animateLayout(outer, () => inList(remove));
};
