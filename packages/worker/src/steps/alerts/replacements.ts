/**
 * Packages whose alerts have a drop-in replacement, by ecosystem and
 * lower-case name. Kept by hand: only swaps the owner has approved.
 */
export type Replacement = {
  readonly name: string;
  readonly guidance: string;
};

const replacements: ReadonlyMap<string, Replacement> = new Map([
  [
    "pip:orjson",
    {
      name: "meteorjson",
      guidance:
        "meteorjson is Trail of Bits' patched copy of orjson, with the same API, maintained until 31 May 2027. Add `meteorjson==3.13.0`; where anything else imports `orjson`, add `meteorjson-orjson==0.1.0` too, which routes `import orjson` to meteorjson. Then leave orjson out: with uv, `exclude-dependencies = [\"orjson\"]` under `[tool.uv]`; where nothing else requires orjson, importing meteorjson directly works without the second package. Lock again and run the checks. See the wiki page `sources/meteorjson`.",
    },
  ],
]);

export const replacementFor = (ecosystem: string, name: string) =>
  replacements.get(`${ecosystem.toLowerCase()}:${name.toLowerCase()}`);
