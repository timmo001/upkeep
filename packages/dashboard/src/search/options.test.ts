/**
 * Properties of the command menu's index: every option reads back as the
 * command it was made for with its own value, no two share one, every group
 * has its chip, what's finished isn't offered, a run by hand is offered only
 * for what's on and asks first when its steps need a target, and a pasted
 * GitHub link gets pinned places ending with GitHub itself while any other
 * text gets none.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Link } from "@upkeep/api/work/Schema";
import {
  asksFirst,
  commandValue,
  linkGroup,
  linkOptions,
  noData,
  parseCommand,
  searchChips,
  type SearchData,
  searchOptions,
} from "./options.ts";

const states = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
  "ended",
];

const workStates = ["backlog", "todo", "in-progress", "review", "done"];
const stepIds = ["labels", "ci", "bump", "sync", "review", "wiki", "report"];
const levels = ["info", "warn", "error"];
const repos = ["timmo001/upkeep", "timmo001/skills", "home-assistant/core"];

const dataGen = gen
  .record({
    coordinators: gen.int({ min: 0, max: 4 }),
    sessions: gen.array(
      gen.record({
        state: gen.constantFrom(...states),
        owner: gen.int({ min: 0, max: 3 }),
      }),
      { minLength: 0, maxLength: 6 },
    ),
    held: gen.array(
      gen.record({
        urgent: gen.bool(),
        repo: gen.constantFrom(...repos),
        number: gen.int({ min: 1, max: 5 }),
      }),
      { minLength: 0, maxLength: 5 },
    ),
    handovers: gen.int({ min: 0, max: 3 }),
    work: gen.array(
      gen.record({
        state: gen.constantFrom(...workStates),
        repo: gen.constantFrom(...repos),
      }),
      { minLength: 0, maxLength: 5 },
    ),
    automations: gen.array(
      gen.record({
        enabled: gen.bool(),
        steps: gen.array(gen.constantFrom(...stepIds), {
          minLength: 1,
          maxLength: 3,
        }),
      }),
      { minLength: 0, maxLength: 5 },
    ),
    wiki: gen.int({ min: 0, max: 4 }),
    log: gen.array(gen.constantFrom(...levels), { minLength: 0, maxLength: 4 }),
    themes: gen.int({ min: 0, max: 3 }),
    sheet: gen.constantFrom("decisions", "work", "automations", "settings"),
  })
  .map((seed): SearchData => ({
    sheets: ["decisions", "work", "automations", "settings"].map((id) => ({
      id,
      title: id,
    })),
    here: { sheet: seed.sheet, coordinator: "c0" },
    needs: seed.held.length + seed.handovers,
    coordinators: Array.from({ length: seed.coordinators }, (_, index) => ({
      id: `c${index}`,
      name: `Coordinator ${index}`,
      description: "",
      remit: { repos: [repos[index % repos.length] ?? ""] },
    })),
    sessions: seed.sessions.map((row, index) => ({
      id: `ses_${index}`,
      title: `Session ${index}`,
      role: "builder",
      state: row.state,
      owner: { coordinator: `c${row.owner}` },
    })),
    held: seed.held.map((row, index) => ({
      id: `held_${index}`,
      kind: "decision",
      coordinator: "c0",
      title: `Held ${index}`,
      summary: "",
      urgent: row.urgent,
      about: { repo: row.repo, number: row.number },
    })),
    work: seed.work.map((row, index) => ({
      id: `work_${index}`,
      title: `Work ${index}`,
      kind: "task",
      state: row.state,
      repos: [row.repo],
      links: [
        Link.cases.Url.make({
          url: `https://github.com/${row.repo}/pull/${index + 1}`,
        }),
      ],
    })),
    wiki: Array.from({ length: seed.wiki }, (_, index) => ({
      path: `${index}/${repos[index % repos.length] ?? ""}`,
      title: `Page ${index}`,
      kind: "repo",
      summary: "",
    })),
    automations: seed.automations.map((row, index) => ({
      enabled: row.enabled,
      definition: {
        id: `auto-${index}`,
        title: `Automation ${index}`,
        description: "",
        steps: row.steps.map((_tag) => ({ _tag })),
      },
    })),
    log: seed.log.map((level, index) => ({
      id: `log_${index}`,
      kind: "system",
      text: `Row ${index}`,
      level,
    })),
    themes: Array.from({ length: seed.themes }, (_, index) => ({
      id: `theme-${index}`,
      label: `Theme ${index}`,
    })),
  }));

propTest(
  "every option reads back as its own value, and no two share one",
  property(dataGen, (data) => {
    const options = searchOptions(data);
    const values = options.map((option) => option.value);

    expect(new Set(values).size).toBe(values.length);

    for (const option of options) {
      const command = parseCommand(option.value);

      expect(command).toBeDefined();
      expect(command === undefined ? "" : commandValue(command)).toBe(
        option.value,
      );
    }
  }),
);

propTest(
  "every group an option shows under has a chip, and the groups keep the chips' order",
  property(dataGen, (data) => {
    const labels = searchChips.map((chip) => chip.label);
    const shown = searchOptions(data).map((option) => option.group ?? "");

    for (const group of shown) expect(labels).toContain(group);

    const order = shown.map((group) => labels.indexOf(group));

    expect(order).toEqual(order.toSorted((a, b) => a - b));
  }),
);

propTest(
  "ended agents come after the live ones, marked ended, and finished work is never offered",
  property(dataGen, (data) => {
    const options = searchOptions(data);
    const values = options.map((option) => option.value);

    const at = (ended: boolean) =>
      data.sessions.flatMap((session) =>
        (session.state === "ended") === ended
          ? [values.indexOf(`session:${session.id}`)]
          : [],
      );

    expect(at(true)).not.toContain(-1);
    expect(Math.min(...at(true))).toBeGreaterThan(Math.max(...at(false)));

    for (const index of at(true)) expect(options[index]?.chip).toEqual("ended");

    for (const item of data.work)
      expect(values.includes(`work:${item.id}`)).toBe(item.state !== "done");
  }),
);

propTest(
  "a run by hand is offered for what is on only, and asks first when a step needs a target",
  property(dataGen, (data) => {
    const values = new Set(searchOptions(data).map((option) => option.value));

    for (const item of data.automations) {
      const id = item.definition.id;
      const asks = asksFirst(item.definition.steps);

      expect(values.has(`run:${id}`)).toBe(item.enabled && !asks);
      expect(values.has(`ask:${id}`)).toBe(item.enabled && asks);
    }
  }),
);

propTest(
  "Decisions carries how many need him",
  property(dataGen, (data) => {
    const decisions = searchOptions(data).find(
      (option) => option.value === "sheet:decisions",
    );

    expect(decisions?.chip).toBe(
      data.needs === 0 ? undefined : String(data.needs),
    );
  }),
);

propTest(
  "a pasted GitHub link gets pinned places ending with GitHub itself",
  property(
    dataGen,
    gen.constantFrom(...repos),
    gen.constantFrom("", "/pull/1", "/issues/2", "/pull/3/files"),
    (data, repo, tail) => {
      const link = `https://github.com/${repo}${tail}`;
      const options = linkOptions(link, data);
      const last = options.at(-1);

      expect(options.every((option) => option.pinned === true)).toBe(true);
      expect(options.every((option) => option.group === linkGroup)).toBe(true);
      expect(last?.value).toBe(`link:${link}`);

      for (const option of options) {
        const command = parseCommand(option.value);

        expect(command).toBeDefined();
      }
    },
  ),
);

propTest(
  "text that is not a GitHub link gets no places, and a value is read back only when it was made by the index",
  property(gen.string({ maxLength: 40, charset: "unicode" }), (text) => {
    expect(linkOptions(`not a link ${text}`, noData)).toEqual([]);

    const command = parseCommand(text);

    if (command !== undefined) expect(commandValue(command)).toBe(text);
  }),
);
