/**
 * A project's logo from its checkout, as `data:` addresses, so a private
 * repository's logo never has an address of its own. Only an image that is
 * inside the checkout once links are followed, by extension and by content,
 * and small: anything else is no logo, said once in the server's log. A file
 * is read again when its time or size changes.
 */
import type { Logo } from "@upkeep/api/marks";
import { Effect, FileSystem, Option, Path } from "effect";

export const mostBytes = 256 * 1024;

/** The logo's files by themselves, light and dark, best first. */
const found = [
  ["docs/public/logo-light.svg", "docs/public/logo-dark.svg"],
  ["docs/public/favicon.svg"],
] as const;

const starts = (bytes: Uint8Array, magic: ReadonlyArray<number>, at = 0) =>
  magic.every((byte, index) => bytes[at + index] === byte);

const ascii = (text: string) => [...new TextEncoder().encode(text)];

/** Whatever may come before an SVG's own element. */
const prolog =
  /^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^[>]*(?:\[[^\]]*\])?[^>]*>)/;

const isSvg = (bytes: Uint8Array) => {
  let text = new TextDecoder().decode(bytes);

  // One piece at a time: a repeated group would backtrack over many comments
  for (let match = prolog.exec(text); match; match = prolog.exec(text))
    text = text.slice(match[0].length);

  return /^<svg[\s/>]/.test(text);
};

const kinds = new Map([
  [".svg", { type: "image/svg+xml", is: isSvg }],
  [
    ".png",
    {
      type: "image/png",
      is: (bytes: Uint8Array) =>
        starts(bytes, [137, 80, 78, 71, 13, 10, 26, 10]),
    },
  ],
  [
    ".webp",
    {
      type: "image/webp",
      is: (bytes: Uint8Array) =>
        starts(bytes, ascii("RIFF")) && starts(bytes, ascii("WEBP"), 8),
    },
  ],
  [
    ".ico",
    {
      type: "image/x-icon",
      is: (bytes: Uint8Array) => starts(bytes, [0, 0, 1, 0]),
    },
  ],
]);

interface Read {
  /** The file's time and size when it was read. */
  readonly stamp: string;
  readonly data?: string;
  readonly problem?: string;
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const read = new Map<string, Read>();
  /** What was last said about each file, so each problem is logged once. */
  const said = new Map<string, string | undefined>();

  /** One image in a checkout. `wanted` is one a setting names, whose absence is worth saying. */
  const image = Effect.fnUntraced(function* (
    checkout: string,
    relative: string,
    wanted: boolean,
  ) {
    const asked = path.resolve(checkout, relative);

    const looked: Read = yield* Effect.gen(function* () {
      const root = yield* fs.realPath(checkout);
      const file = yield* fs.realPath(asked);
      const inside = path.relative(root, file);

      if (inside === ".." || inside.startsWith(`..${path.sep}`))
        return { stamp: "", problem: "it leaves the checkout" };

      const info = yield* fs.stat(file);
      const kind = kinds.get(path.extname(asked).toLowerCase());

      if (kind === undefined || info.type !== "File")
        return { stamp: "", problem: "it isn't an SVG, PNG, WebP or ICO" };

      if (Number(info.size) > mostBytes)
        return { stamp: "", problem: "it's over 256 KB" };

      const stamp = `${file} ${info.size} ${Option.getOrUndefined(info.mtime)?.getTime()}`;
      const before = read.get(asked);

      if (before?.stamp === stamp) return before;

      const bytes = yield* fs.readFile(file);

      return kind.is(bytes)
        ? {
            stamp,
            data: `data:${kind.type};base64,${Buffer.from(bytes).toString("base64")}`,
          }
        : { stamp, problem: "its content is no image of that kind" };
    }).pipe(
      // A default that was never there is no problem; one that was served is
      Effect.orElseSucceed((): Read =>
        wanted || read.get(asked)?.data !== undefined || said.get(asked)
          ? { stamp: "", problem: "it can't be read" }
          : { stamp: "" },
      ),
    );

    read.set(asked, looked);

    if (looked.problem !== undefined && said.get(asked) !== looked.problem)
      yield* Effect.logWarning(`No logo from ${asked}: ${looked.problem}`);

    said.set(asked, looked.problem);

    return looked.data;
  });

  /** A checkout's logo: the image a setting names, else the ones found by themselves. */
  return Effect.fnUntraced(function* (
    checkout: string,
    named: string | undefined,
  ) {
    const pairs: ReadonlyArray<ReadonlyArray<string>> =
      named === undefined ? found : [[named]];

    for (const pair of pairs) {
      const [light, dark = light] = yield* Effect.forEach(pair, (relative) =>
        image(checkout, relative, named !== undefined),
      );

      const either = light ?? dark;

      if (either !== undefined)
        return { light: either, dark: dark ?? either } satisfies Logo;
    }

    return undefined;
  });
});
