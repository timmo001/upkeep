/**
 * Property tests of the `catch-up` rules over generated labels and bodies:
 * each tag's rules, `unknown` never outranking `fix`, and no `behaviour` or
 * `assigned` item meaning no edition. Plus the interests page reader and the
 * dabbling rule.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Match } from "effect";
import { dabbling } from "./dabble.ts";
import { areaOf, followed, parseAreas } from "./interests.ts";
import {
  breaking,
  counted,
  type Item,
  pictures,
  Plan,
  plan,
  sorted,
  type Tag,
  tagOf,
} from "./tags.ts";

const behaviourLabels = [
  "new-feature",
  "new-integration",
  "breaking-change",
  "deprecation",
] as const;

const fixLabels = ["bugfix", "cherry-picked"] as const;

const noise = [
  "integration: hue",
  "cla-signed",
  "small-pr",
  "core",
  "has-tests",
] as const;

const bodies = [
  "",
  "Some text",
  "- [x] Bugfix (non-breaking change which fixes an issue)",
  "- [x] New feature (which adds functionality)",
  "- [x] Breaking change (fix/feature causing existing functionality to break)",
  "## Breaking change\n\nThe option moved.\n\n## Proposed change\n\nx",
  "## Breaking change\n<!-- Nothing -->\n\n## Proposed change\n\nx",
  "- [ ] New feature\n- [ ] Breaking change",
] as const;

const labels = gen.array(gen.constantFrom(...noise), { maxLength: 4 });

const item = (extra: Partial<Item> = {}): Item => ({
  labels: [],
  body: "",
  author: "alice",
  bot: false,
  assigned: false,
  ...extra,
});

const quietBody = gen.constantFrom(bodies[0], bodies[1], bodies[6], bodies[7]);

propTest(
  "a behaviour label puts an item to behaviour unless it's assigned to him",
  property(
    labels,
    gen.constantFrom(...behaviourLabels),
    gen.bool(),
    gen.bool(),
    (rest, label, bot, assigned) => {
      expect(tagOf(item({ labels: [...rest, label], bot, assigned }))).toBe(
        assigned ? "assigned" : "behaviour",
      );
    },
  ),
);

propTest(
  "a ticked new feature or breaking change, or a written-up one, is behaviour; an empty or commented section isn't",
  property(gen.constantFrom(...bodies), labels, (body, rest) => {
    const tag = tagOf(item({ body, labels: rest }));
    const says = body === bodies[3] || body === bodies[4] || body === bodies[5];

    expect(tag === "behaviour").toBe(says);
    expect(breaking(body)).toBe(body === bodies[4] || body === bodies[5]);
  }),
);

propTest(
  "a fix label or ticked bugfix is a fix unless something skips or outranks it",
  property(labels, gen.constantFrom(...fixLabels), (rest, label) => {
    expect(tagOf(item({ labels: [...rest, label] }))).toBe("fix");
  }),
);

propTest(
  "a dependency, code-quality item, bot or sweep over many areas is skipped, never a fix",
  property(
    gen.constantFrom(...fixLabels),
    gen.constantFrom("dependency", "code-quality", "bot", "sweep"),
    (fix, why) => {
      const sweep = Array.from({ length: 9 }, (_, at) => `integration: x${at}`);

      const labels = Match.value(why).pipe(
        Match.when("sweep", () => sweep),
        Match.when("bot", () => []),
        Match.orElse((other) => [other]),
      );

      const tag = tagOf(
        item({
          labels: [fix, ...labels],
          bot: why === "bot",
        }),
      );

      expect(tag).toBe("skip");
    },
  ),
);

propTest(
  "an item matching nothing is unknown, which counts as a fix and never ranks above one",
  property(labels, quietBody, (rest, body) => {
    const tag = tagOf(item({ labels: rest, body }));

    expect(tag).toBe("unknown");
    expect(counted(tag)).toBe("fix");

    const order = sorted([{ tag: "unknown" }, { tag: "fix" }] as const);

    expect(order.map((each) => each.tag)).toEqual(["unknown", "fix"]);
    expect(sorted([{ tag: "fix" }, { tag: "unknown" }] as const)[0]?.tag).toBe(
      "fix",
    );
  }),
);

const tags = gen.constantFrom<Tag>(
  "assigned",
  "behaviour",
  "fix",
  "skip",
  "unknown",
);

propTest(
  "without a behaviour or assigned item there's no edition, only a quiet line counting the rest",
  property(gen.array(tags, { maxLength: 8 }), (all, cx) => {
    const result = plan(all);
    const worth = all.some((tag) => tag === "behaviour" || tag === "assigned");

    cx.collect(worth ? "edition" : "quiet");

    expect(result._tag).toBe(worth ? "Edition" : "Quiet");

    if (Plan.$is("Quiet")(result)) {
      const fixes = all.filter((tag) => counted(tag) === "fix").length;
      const skipped = all.filter((tag) => tag === "skip").length;

      expect(result.why).toBe(
        `quiet: ${fixes} ${fixes === 1 ? "fix" : "fixes"}, ${skipped} skipped`,
      );
    }
  }),
);

propTest(
  "sorting puts assigned first, then behaviour, then fixes, and skips last",
  property(gen.array(tags, { maxLength: 10 }), (all) => {
    const order = sorted(all.map((tag) => ({ tag })));
    const rank = { assigned: 0, behaviour: 1, fix: 2, skip: 3 } as const;

    expect(order).toHaveLength(all.length);

    for (let at = 1; at < order.length; at++)
      expect(rank[counted(order[at - 1]?.tag ?? "skip")]).toBeLessThanOrEqual(
        rank[counted(order[at]?.tag ?? "skip")],
      );
  }),
);

test("pictures come from the screenshots section only", () => {
  const body = [
    "![ignored](https://img.example/ignored.png)",
    "",
    "## Screenshots",
    "![before](https://img.example/a.png)",
    '<img width="10" src="https://img.example/b.png">',
    "",
    "## Other",
    "![after](https://img.example/c.png)",
  ].join("\n");

  expect(pictures(body)).toEqual([
    "https://img.example/a.png",
    "https://img.example/b.png",
  ]);
});

test("the interests page gives areas with their selectors", () => {
  const areas = parseAreas(
    [
      "# Interests",
      "## Voice",
      "- repos: home-assistant/core, home-assistant/intents",
      "- labels: integration: assist_pipeline, new-feature",
      "- blog: Voice",
      "## Frontend",
      "- repo: home-assistant/frontend",
      "- paths: src/panels",
    ].join("\n"),
  );

  expect(areas.map((area) => area.name)).toEqual(["Voice", "Frontend"]);
  expect(areas[0]?.labels).toEqual([
    "integration: assist_pipeline",
    "new-feature",
  ]);
  expect(areaOf(areas, "Home-Assistant/Frontend")?.name).toBe("Frontend");
  expect(followed(areas, [], undefined)).toHaveLength(2);
  expect(
    followed(areas, ["voice"], undefined).map((area) => area.name),
  ).toEqual(["Voice"]);
  expect(followed(areas, [], ["Frontend"]).map((area) => area.name)).toEqual([
    "Frontend",
  ]);
});

test("dabbling needs two things in an unfollowed repository, or a first pull request there", () => {
  const input = {
    followed: ["home-assistant/core"],
    known: new Set<string>(),
    recent: new Set<string>(),
  };

  expect(
    dabbling({
      ...input,
      activity: [
        { repo: "home-assistant/core", kind: "pull" },
        { repo: "home-assistant/core", kind: "pull" },
      ],
    }),
  ).toBeUndefined();
  expect(
    dabbling({
      ...input,
      activity: [
        { repo: "esphome/esphome", kind: "comment" },
        { repo: "esphome/esphome", kind: "review" },
      ],
    }),
  ).toEqual({ repo: "esphome/esphome", count: 2, why: "repeated" });
  expect(
    dabbling({ ...input, activity: [{ repo: "zigbee/z", kind: "pull" }] })?.why,
  ).toBe("first");
  expect(
    dabbling({
      ...input,
      known: new Set(["zigbee/z"]),
      activity: [{ repo: "zigbee/z", kind: "pull" }],
    }),
  ).toBeUndefined();
  expect(
    dabbling({
      ...input,
      recent: new Set(["esphome/esphome"]),
      activity: [
        { repo: "esphome/esphome", kind: "pull" },
        { repo: "esphome/esphome", kind: "pull" },
      ],
    }),
  ).toBeUndefined();
});
