/**
 * Adds the PWA to the built dashboard through groundwork's build: the
 * manifest and icons from `pwa.config.ts` and the logo, the service worker
 * bundled to `sw.js` with the page's hashed files to keep for offline starts,
 * and the manifest link and theme colours in the page's `<head>`, beside an
 * Apple touch icon. Runs after the page is built.
 *
 * The build is split, so the diff viewer's highlighter, with a chunk per
 * language and theme, only loads when a diff shows. Only what a page loads
 * up front is kept for offline starts: the files the page names, what they
 * import and Just ask's page, not the chunks loaded on demand. The dashboard
 * is one of those, so a light token's phone never downloads it; the service
 * worker keeps it once a full token's page has fetched it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildPwa } from "@timmo001/groundwork-pwa/build";
import config from "../pwa.config.ts";

const root = resolve(import.meta.dir, "..");
const outDir = resolve(process.env.DASHBOARD_OUT ?? "dist");
const page = join(outDir, "index.html");

/**
 * The built files the page names, and those their scripts import, by name.
 * Just ask's `import(...)` counts too: it's a whole page that
 * `shell/start.ts` picks, and it has to start offline.
 */
const upFront = async () => {
  const html = await readFile(page, "utf8");

  const named = [
    ...html.matchAll(/(?:src|href)="\.?\/?([^"/]+\.(?:js|css|svg))"/g),
  ].flatMap((match) => match[1] ?? []);

  const found = new Set<string>();
  const queue = [...named];
  // A parser, as the minifier's `import{a}from"./b.js"` is easy to miss
  const scanner = new Bun.Transpiler({ loader: "js" });

  while (queue.length > 0) {
    const name = queue.pop() ?? "";

    if (found.has(name)) continue;

    found.add(name);

    if (!name.endsWith(".js")) continue;

    // Otherwise static imports only; an `import(...)` chunk loads on demand
    const script = await readFile(join(outDir, name), "utf8");

    for (const { kind, path } of scanner.scanImports(script)) {
      const onDemand = kind === "dynamic-import";

      if (path.startsWith(onDemand ? "./light-" : "./")) {
        queue.push(path.slice(2));
      }
    }
  }

  return [...found].toSorted();
};

await buildPwa(config, {
  outDir,
  worker: join(root, "src/sw.ts"),
  logo: join(root, "favicon.svg"),
  shell: await upFront(),
});

await writeFile(
  page,
  (await readFile(page, "utf8")).replace(
    "</title>",
    '</title>\n    <link rel="apple-touch-icon" href="icons/icon-192.png" />',
  ),
);
