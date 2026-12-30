/**
 * Properties of the Settings search: any setting is found by its own label,
 * whatever the case, and a result always holds every word searched; and the
 * searches people make land in the section that holds the setting.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { find, sectionIds, sections, settingsOf } from "./sections.ts";

const coordinators = [
  { id: "general", name: "General", description: "Everything else.\nMore." },
  { id: "upkeep", name: "Upkeep", description: "This project." },
];

const all = settingsOf(coordinators, false);
const inApp = settingsOf(coordinators, true);

const sectionOf = (query: string) =>
  find(query, all).map((setting) => setting.section);

propTest(
  "a setting is found by its own label in any case",
  property(
    gen.record({
      at: gen.int({ min: 0, max: all.length - 1 }),
      upper: gen.bool(),
    }),
    ({ at, upper }) => {
      const setting = all[at];

      if (setting === undefined) return false;

      const query = upper
        ? setting.label.toUpperCase()
        : setting.label.toLowerCase();

      return find(query, all).some((found) => found.id === setting.id);
    },
  ),
);

propTest(
  "every result holds every word searched, and nothing is repeated",
  property(
    gen.array(
      gen.constantFrom("work", "time", "backup", "model", "push", "x", "zzz"),
      { minLength: 1, maxLength: 3 },
    ),
    (words) => {
      const found = find(words.join(" "), all);

      return (
        new Set(found.map((setting) => setting.id)).size === found.length &&
        found.every((setting) =>
          words.every((word) =>
            `${setting.label} ${setting.help}`.toLowerCase().includes(word),
          ),
        )
      );
    },
  ),
);

test("a search of nothing finds nothing", () => {
  expect(find("", all)).toEqual([]);
  expect(find("   ", all)).toEqual([]);
});

test("every setting is in a section, once", () => {
  expect(new Set(all.map((setting) => setting.id)).size).toBe(all.length);
  expect(all.every((setting) => sectionIds.includes(setting.section))).toBe(
    true,
  );
  expect(Object.keys(sections)).toEqual([...sectionIds]);
});

test("the searches people make land in the section that holds the setting", () => {
  expect(sectionOf("backup")).toContain("backups");
  expect(find("backup now", all)[0]?.section).toBe("backups");
  expect(find("work time", all)[0]?.section).toBe("times");
  expect(find("decision check", all)[0]).toMatchObject({
    id: "check-on",
    section: "times",
  });
  expect(sectionOf("pairing")).toEqual(["access"]);
  expect(find("stream", all)[0]?.section).toBe("chat");

  for (const query of ["desktop", "laptop", "computer", "pop-up"])
    expect(find(query, all).map((setting) => setting.id)).toContain(
      "desktop-popups",
    );
});

test("a coordinator is found by name, and says which to pick", () => {
  expect(
    find("upkeep", all).find((s) => s.id === "coordinator-upkeep"),
  ).toEqual(
    expect.objectContaining({ section: "coordinators", coordinator: "upkeep" }),
  );
});

test("the app has its address and phone notifications, a browser its own subscribe", () => {
  expect(find("address", inApp)[0]?.section).toBe("notifications");
  expect(inApp.some((setting) => setting.id === "phone-push")).toBe(true);
  expect(all.some((setting) => setting.id === "phone-push")).toBe(false);
  expect(all.some((setting) => setting.id === "subscribe-here")).toBe(true);
});
