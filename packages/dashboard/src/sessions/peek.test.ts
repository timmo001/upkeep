/**
 * Properties of an agent's popover facts: always the five, in the order the
 * concept has them (with a Repository fact between Doing and Role when the
 * repository list finds one); the state reads with how long once that is a minute or
 * more; and what only the session's own record knows reads "…" until it
 * arrives, then reads that record.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, SessionId } from "@upkeep/api/ids";
import type { Repository } from "@upkeep/api/repositories";
import { peekFacts } from "./peek.ts";
import { chipOf } from "./nav.ts";
import type { Row } from "./tree.ts";

const row = (state: string, since: number, until?: string): Row => ({
  id: SessionId.make("ses_peek"),
  title: "Builder: peek",
  role: "builder",
  state,
  until,
  coordinator: CoordinatorId.make("upkeep"),
  work: undefined,
  parent: undefined,
  unowned: false,
  directory: undefined,
  since,
  stateSince: since,
});

const labels = ["State", "Doing", "Role", "Machine", "Model"];

const apps: Repository = {
  name: "Apps",
  path: "/work/apps",
  slug: "acme/apps",
  aliases: [],
};

const states = gen.constantFrom("running", "waiting", "idle", "compacting");

const minutes = gen.constantFrom(1, 5, 59);

propTest(
  "the facts are the five in order, and the record's three read … until it arrives",
  property(states, (state) => {
    const facts = peekFacts(row(state, 0), undefined, 0);

    expect(facts.map((fact) => fact.label)).toEqual(labels);
    expect(facts.map((fact) => fact.value)).toEqual([
      state,
      "…",
      "builder",
      "…",
      "…",
    ]);
  }),
);

propTest(
  "the state carries how long once that is a minute, whatever the state, and what it waits on",
  property(states, minutes, (state, minute) => {
    const now = minute * 60_000;

    expect(peekFacts(row(state, 0), undefined, now)[0]?.value).toBe(
      `${state} for ${minute}m`,
    );

    expect(
      peekFacts(row(state, 0, "your answer"), undefined, now)[0]?.value,
    ).toBe(`${state} for ${minute}m: your answer`);
  }),
);

propTest(
  "a found repository is a Repository fact between Doing and Role, and none adds nothing",
  property(states, (state) => {
    const found = peekFacts(row(state, 0), undefined, 0, apps);

    expect(found.map((fact) => fact.label)).toEqual([
      "State",
      "Doing",
      "Repository",
      "Role",
      "Machine",
      "Model",
    ]);

    expect(found[2]?.value).toBe("Apps");

    expect(
      peekFacts(row(state, 0), undefined, 0).map((fact) => fact.label),
    ).toEqual(labels);
  }),
);

propTest(
  "the tool and the context used are facts only when the session reports them, the tool only while it runs",
  property(states, gen.int({ min: 0, max: 100 }), (state, pct) => {
    const at = { ...row(state, 0), activity: "shell", contextPct: pct };
    const labels = peekFacts(at, undefined, 0).map((fact) => fact.label);

    expect(labels.includes("Tool")).toBe(state === "running");
    expect(
      peekFacts(at, undefined, 0).find((fact) => fact.label === "Context")
        ?.value,
    ).toBe(`${pct}% used`);

    expect(
      peekFacts(row(state, 0), undefined, 0).some(
        (fact) => fact.label === "Tool" || fact.label === "Context",
      ),
    ).toBe(false);
  }),
);

propTest(
  "a running row chip names its tool after how long it has run, and no other state's does",
  property(states, (state) => {
    const chip = chipOf(
      { ...row(state, 0), activity: "shell" },
      0,
      60_000,
    ).chip;

    expect(chip).toBe(
      state === "running" ? "running 1m · shell" : `${state} 1m`,
    );
  }),
);

propTest(
  "a row's clock counts from when its state began, so a new turn starts it again, and not from when the session started",
  property(states, minutes, (state, minute) => {
    const hours = 3 * 3_600_000;
    const now = hours + minute * 60_000;
    const turn = { ...row(state, 0), stateSince: hours };

    expect(chipOf(turn, 0, now).chip).toBe(`${state} ${minute}m`);
    expect(peekFacts(turn, undefined, now)[0]?.value).toBe(
      `${state} for ${minute}m`,
    );
    expect(chipOf({ ...turn, stateSince: now }, 0, now).chip).toBe(state);
  }),
);
