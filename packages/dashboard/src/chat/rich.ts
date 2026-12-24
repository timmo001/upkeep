/**
 * Turns the `pre[data-rich]` blocks `markdown.ts` leaves into a Mermaid
 * drawing or the dashboard's one diff (`<upkeep-diff>`), loading each library the first time a
 * message on screen needs it. A block that can't be drawn stays as the source
 * text it was. Each block is handled once, marked by `data-enriched`.
 */
import { uuid } from "../shell/uuid.ts";

const unique = () => `mermaid-${uuid().replaceAll("-", "")}`;

/**
 * A diagram that could name a picture or a style from elsewhere, which Mermaid
 * would load as it draws: a node's `img`, a sequence actor's `properties` icon
 * and CSS in a style line, written plainly or spelt out. It stays as source.
 */
export const couldLoad = (source: string) =>
  /url\s*\(|@import|image-set|\bproperties\s|@\{[\s\S]*(?:img|\\)|(?:classDef|style|linkStyle)\b[^\n]*(?:\\|\/\*|#(?:x0*(?:75|55|72|52|6c|4c|28|5c|40);?|(?:0*(?:117|85|114|82|108|76|40|92|64)|lpar|bsol|commat);)|&#0*(?:117|85|114|82|108|76|40|92|64)(?!\d))/i.test(
    source,
  );

const drawMermaid = async (block: HTMLElement, source: string) => {
  if (couldLoad(source)) throw new Error("It could load from elsewhere");

  const { default: mermaid } = await import("mermaid");

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    // A diagram's own settings can't bring CSS of their own
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "maxEdges",
      "suppressErrorRendering",
      "dompurifyConfig",
      "themeCSS",
      "themeVariables",
      "fontFamily",
      "altFontFamily",
    ],
    theme: matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "default",
  });

  const { svg } = await mermaid.render(unique(), source);

  block.replaceChildren();
  block.insertAdjacentHTML("afterbegin", svg);
};

const drawDiff = async (block: HTMLElement, source: string) => {
  await import("../diff/index.ts");

  const diff = document.createElement("upkeep-diff");

  diff.patch = source;
  block.replaceChildren(diff);
};

/** Draws every undrawn rich block under `root`; resolves when each has been tried. */
export const enrich = (root: ParentNode): Promise<void> => {
  const blocks = [...root.querySelectorAll("pre")].filter(
    (block) =>
      block.dataset["rich"] !== undefined &&
      block.dataset["enriched"] === undefined,
  );

  return Promise.all(
    blocks.map(async (block) => {
      block.dataset["enriched"] = "pending";

      const source = block.textContent ?? "";

      try {
        if (block.dataset["rich"] === "mermaid")
          await drawMermaid(block, source);
        else await drawDiff(block, source);

        block.dataset["enriched"] = "done";
      } catch {
        block.replaceChildren(source);
        block.dataset["enriched"] = "failed";
      }
    }),
  ).then(() => undefined);
};
