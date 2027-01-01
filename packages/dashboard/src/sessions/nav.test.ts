/**
 * Properties of the left column's labels: a title loses its leading
 * "<prefix>: " only when the prefix names the coordinator it is listed under
 * (id or name, any case, ignoring spaces and hyphens), another prefix stays,
 * the first letter is capitalised either way, and a label is never empty.
 * `capitalised` changes nothing but that letter.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { Schema } from "effect";
import { shown, stateWords } from "./nav.ts";
import { capitalised } from "./title.ts";

const coordinator = (id: string, name: string) =>
  Schema.decodeUnknownSync(Coordinator)({
    id,
    name,
    state: "active",
    description: "",
    remit: { repos: [], ownerGlobs: [], paths: [], machines: [], topics: [] },
  });

const upkeep = coordinator("upkeep", "Upkeep");
const homeAssistant = coordinator("home-assistant", "Home Assistant");

const rest = gen.constantFrom(
  "failed runs get a fix",
  "a proper chat composer",
);

const capital = (text: string) => capitalised(text);

test("a start given a machine says it's starting there, not that it waits for one", () => {
  const until = "Starting on Station.";

  expect(stateWords({ state: "starting", queued: true, until })).toBe(
    "starting on Station",
  );
  expect(
    stateWords({
      state: "waiting",
      queued: true,
      until: "Waiting for a machine with room",
    }),
  ).toBe("waiting for a machine");
  expect(stateWords({ state: "starting" })).toBe("starting");
});

propTest(
  "the coordinator's own name or id is dropped from the front of a title, and the rest starts with a capital",
  property(rest, (text) => {
    for (const prefix of ["upkeep", "Upkeep", "UPKEEP"])
      expect(shown(`${prefix}: ${text}`, upkeep)).toBe(capital(text));

    for (const prefix of [
      "home-assistant",
      "Home Assistant",
      "home assistant",
      "HomeAssistant",
    ])
      expect(shown(`${prefix}: ${text}`, homeAssistant)).toBe(capital(text));
  }),
);

propTest(
  "another prefix, or none, keeps the whole title, capitalised",
  property(rest, (text) => {
    expect(shown(`frontend: ${text}`, homeAssistant)).toBe(`Frontend: ${text}`);

    expect(shown(`upkeep: ${text}`, homeAssistant)).toBe(`Upkeep: ${text}`);
    expect(shown(text, upkeep)).toBe(capital(text));
    expect(shown(`${text}: upkeep`, upkeep)).toBe(`${capital(text)}: upkeep`);
  }),
);

propTest(
  "nothing left after the prefix keeps the full title, so a label is never empty",
  property(gen.constantFrom("upkeep:", "upkeep: ", "Upkeep:  "), (title) => {
    expect(shown(title, upkeep)).toBe(capital(title));
    expect(shown(title, upkeep)).not.toBe("");
  }),
);

propTest(
  "capitalising changes only the first letter, and nothing that isn't a lower case letter",
  property(rest, (text) => {
    expect(capitalised(text)).toBe(
      text.charAt(0).toUpperCase() + text.slice(1),
    );

    expect(capitalised(capitalised(text))).toBe(capitalised(text));
    expect(capitalised("")).toBe("");
    expect(capitalised("1 run")).toBe("1 run");
    expect(capitalised("Upkeep: x")).toBe("Upkeep: x");
  }),
);
