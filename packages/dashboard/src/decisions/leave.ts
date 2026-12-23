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
} from "@timmo001/groundwork-ui/motion.ts";

/** The id a list's item is followed by while it slides. */
const keyOf = (item: Element) => item.getAttribute("data-key");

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
  if (row instanceof HTMLElement && !reducedMotion()) {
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
