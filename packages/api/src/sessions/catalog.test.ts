/**
 * What a chat's box offers: the commands a coordinator leaves out or renames
 * and what a project chat keeps, MCP prompts grouped under their server, and
 * the skills an agent's permission rules deny.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { chatOf, chats, forChat, mayUse, skillsRefusal } from "./catalog.ts";
import type { Listed } from "./Schema.ts";

const coordinatorHides = [
  "init",
  "review",
  "commit",
  "commit-push",
  "plannotator-review",
  "plan",
  "fork",
  "undo",
  "redo",
];

const listed: Listed = {
  commands: [
    ...coordinatorHides.map((name) => ({ name })),
    { name: "automation", description: "Schedule a job" },
    { name: "goal" },
    { name: "spook:Spook" },
  ],
  skills: [{ id: "testing", name: "testing" }],
  agents: [{ id: "build", name: "build", mode: "primary" }],
  references: [{ name: "dotfiles", path: "/dotfiles" }],
};

test("a coordinator leaves out what misfires there, and a project chat keeps it", () => {
  const coordinator = forChat(chats.coordinator, listed, true);

  expect(coordinator.commands).toEqual([
    {
      name: "automation",
      title: "OpenCode automation",
      description: "Schedule a job",
    },
    { name: "goal" },
    { name: "spook:Spook", server: "spook" },
  ]);
  expect(coordinator.skills).toEqual(listed.skills);
  expect(coordinator.agents).toEqual([]);
  expect(coordinator.references).toEqual([]);
  expect(coordinator.actions).toEqual(["compact", "fresh", "rename", "export"]);
  // With nothing running there is no session to compact, rename or export
  expect(forChat(chats.coordinator, listed, false).actions).toEqual(["fresh"]);

  const project = forChat(chatOf("builder"), listed, true);

  expect(project.commands.map((command) => command.name)).toEqual(
    listed.commands.map((command) => command.name),
  );
  expect(project.commands.at(-1)).toEqual({
    name: "spook:Spook",
    server: "spook",
  });
  expect(project.agents).toEqual(listed.agents);
  expect(project.references).toEqual(listed.references);
  expect(project.actions).toEqual([]);
  expect(chatOf("coordinator")).toBe(chats.coordinator);
});

test("skills go only with a send whose catalogue lists them, and are never dropped", () => {
  expect(skillsRefusal(listed, ["testing"])).toBeUndefined();
  expect(skillsRefusal(listed, ["testing", "browser"])).toBe(
    "Skills this session can't use: browser.",
  );
  expect(skillsRefusal(undefined, ["testing"])).toBeString();
  expect(skillsRefusal(undefined, [])).toBeUndefined();
});

test("a skill is refused only when the last rule matching it denies it", () => {
  const rules = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "skill", resource: "home-*", effect: "deny" },
    { action: "skill", resource: "home-assistant", effect: "ask" },
    { action: "bash", resource: "testing", effect: "deny" },
  ];

  expect(mayUse(rules, "testing")).toBe(true);
  expect(mayUse(rules, "home-network")).toBe(false);
  expect(mayUse(rules, "home-assistant")).toBe(true);
  expect(
    mayUse([{ action: "*", resource: "*", effect: "deny" }], "testing"),
  ).toBe(false);
  expect(mayUse([], "testing")).toBe(true);
});

propTest(
  "a rule naming a skill decides it over every rule before it",
  property(
    gen.tuple(
      gen.array(
        gen.record({
          action: gen.constantFrom("*", "skill", "bash"),
          resource: gen.constantFrom("*", "a*", "a.b", "?b", "other"),
          effect: gen.constantFrom("allow", "ask", "deny"),
        }),
        { minLength: 0, maxLength: 6 },
      ),
      gen.constantFrom("a.b", "ab", "a(b)", "[x]", "a b"),
      gen.constantFrom("allow", "deny"),
    ),
    ([rules, skill, effect]) => {
      expect(
        mayUse([...rules, { action: "skill", resource: skill, effect }], skill),
      ).toBe(effect !== "deny");
    },
  ),
);
