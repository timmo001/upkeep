/**
 * Properties of what the header's Expand all goes by: whether anything in a
 * group of work is still folded, over the setting, a turn still at work and
 * the rows opened or shut by hand.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Work } from "./parts.ts";
import { groupOf } from "./turns.ts";
import type { WorkView } from "./work.ts";

// The work's rows are custom elements, so loading them needs a page; it's
// taken away again so the other tests run without one
GlobalRegistrator.register();

const { allOpen, foldKeys } = await import("./work.ts");

await GlobalRegistrator.unregister();

const thought = (key: string, text: string): Work => ({
  kind: "thought",
  key,
  text,
  startedAt: 0,
  endedAt: 1,
});

const tool = (key: string, output: string): Work => ({
  kind: "tool",
  key,
  name: "read",
  tool: "read",
  state: "done",
  summary: "Read a file",
  place: "",
  changes: undefined,
  startedAt: 0,
  endedAt: 1,
  input: {},
  meta: {},
  output: { text: output, images: [] },
  error: undefined,
  cut: false,
});

const itemsGen = gen.array(
  gen.record({ thinks: gen.bool(), detail: gen.bool() }),
  { minLength: 1, maxLength: 5 },
);

const groupFrom = (all: ReadonlyArray<{ thinks: boolean; detail: boolean }>) =>
  groupOf(
    all.map(({ thinks, detail }, index) =>
      thinks
        ? thought(`k${index}`, detail ? "hmm" : "")
        : tool(`k${index}`, detail ? "ok" : ""),
    ),
  );

const view = (
  display: WorkView["display"],
  live: boolean,
  chosen: ReadonlyMap<string, boolean> = new Map(),
): WorkView => ({
  display,
  live,
  open: (key, fallback) => chosen.get(key) ?? fallback,
  toggled: () => undefined,
  openPicture: () => undefined,
  whole: (tool) => ({ tool }),
});

propTest(
  "with Expanded and nothing shut by hand, nothing is folded",
  property(itemsGen, gen.bool(), (all, live) => {
    expect(allOpen(groupFrom(all), view("expanded", live))).toBe(true);
  }),
);

propTest(
  "hidden work is always folded",
  property(itemsGen, gen.bool(), (all, live) => {
    expect(allOpen(groupFrom(all), view("hidden", live))).toBe(false);
  }),
);

propTest(
  "shutting a row with something to show folds the group, and a row with nothing never does",
  property(itemsGen, gen.int(0, 5), (all, picked) => {
    const group = groupFrom(all);
    const keys = foldKeys(group);
    const at = picked % keys.length;
    const shut = view("expanded", false, new Map([[keys[at] ?? "", false]]));
    const [only] = all;
    const alone = all.length === 1 && only?.thinks === true;

    // The first key is the group's own row, unless it is one thought's
    const shows = alone
      ? only.detail
      : at === 0 || all[at - 1]?.detail === true;

    expect(allOpen(group, shut)).toBe(!shows);
  }),
);

propTest(
  "opening every row by hand leaves nothing folded",
  property(itemsGen, gen.bool(), (all, live) => {
    const group = groupFrom(all);
    const chosen = new Map(foldKeys(group).map((key) => [key, true]));

    expect(allOpen(group, view("collapsed", live, chosen))).toBe(true);
  }),
);
