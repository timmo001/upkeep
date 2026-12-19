/**
 * Turns the `pre[data-rich]` blocks `markdown.ts` leaves into a Mermaid
 * drawing or a `@pierre/diffs` diff, loading each library the first time a
 * message on screen needs it. A block that can't be drawn stays as the source
 * text it was. Each block is handled once, marked by `data-enriched`.
 */
const unique = () => `mermaid-${crypto.randomUUID().replaceAll("-", "")}`;

const drawMermaid = async (block: HTMLElement, source: string) => {
  const { default: mermaid } = await import("mermaid");

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "default",
  });

  const { svg } = await mermaid.render(unique(), source);

  block.replaceChildren();
  block.insertAdjacentHTML("afterbegin", svg);
};

const drawDiff = async (block: HTMLElement, source: string) => {
  const { FileDiff, parsePatchFiles } = await import("@pierre/diffs");

  const files = parsePatchFiles(source).flatMap((patch) => patch.files);

  if (files.length === 0) throw new Error("No files in the diff");

  block.replaceChildren();

  for (const fileDiff of files) {
    const wrapper = document.createElement("div");

    block.append(wrapper);
    new FileDiff({ diffStyle: "unified", overflow: "wrap" }).render({
      fileDiff,
      containerWrapper: wrapper,
    });
  }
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
