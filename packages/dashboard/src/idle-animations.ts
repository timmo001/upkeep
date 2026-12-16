/**
 * Stops two of Groundwork 0.82.0's animations that run while they show
 * nothing, which made the phone's drawers open and close slowly. Neither
 * can be drawn by the compositor, so the main thread restyles every one of
 * them on every frame of a sheet's slide, and a sheet starts more for what
 * it holds:
 * - Every element in every component has two scroll-driven animations,
 *   `gw-scrollbar-edges-y` and `-x`, squaring a scrollbar thumb off at the
 *   ends of its track. Touch screens draw overlay scrollbars that ignore the
 *   thumb's styles, so they only run with a fine pointer.
 * - Every `gw-button` and `gw-menu-button` spins its loading ring forever,
 *   hidden until it's loading. It now spins only while loading.
 * Both belong fixed in Groundwork; this goes once it is.
 */
import { GwButton } from "@timmo001/groundwork-ui/gw-button.ts";
import { GwMenuButton } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { scrollbars } from "@timmo001/groundwork-ui/scrollbars.ts";

/** Each rule in a sheet's cascade layers, with the layer that holds it. */
const layered = (sheet: CSSStyleSheet) =>
  [...sheet.cssRules].flatMap((layer) =>
    layer instanceof CSSLayerBlockRule
      ? [...layer.cssRules].map((rule, index) => ({ layer, rule, index }))
      : [],
  );

for (const { layer, rule, index } of layered(scrollbars))
  if (
    rule instanceof CSSStyleRule &&
    rule.selectorText === "*" &&
    rule.style.animationName.includes("gw-scrollbar-edges")
  ) {
    layer.deleteRule(index);
    layer.insertRule(
      `@media (hover: hover) and (pointer: fine) { ${rule.cssText} }`,
      index,
    );
  }

for (const sheet of [...GwButton.styles, ...GwMenuButton.styles])
  for (const { layer, rule } of layered(sheet))
    if (
      rule instanceof CSSStyleRule &&
      rule.selectorText === ".ring" &&
      rule.style.animationName === "spin"
    ) {
      rule.style.animationPlayState = "paused";
      layer.insertRule(
        ":host([loading]) .ring { animation-play-state: running; }",
        layer.cssRules.length,
      );
    }
