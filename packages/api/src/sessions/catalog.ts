/**
 * Pure: what a chat's box offers out of what OpenCode lists for its folder.
 * OpenCode lists every skill it finds, and only its permission rules say
 * which of them an agent may use; and much of what it lists misfires for a
 * coordinator, which works in an empty scratch folder and takes its persona
 * from Upkeep's brief. Both are decided here.
 */
import type { Catalog, Listed, Role, UpkeepAction } from "./Schema.ts";

export interface ChatRules {
  /** Commands left out. `/fork`, `/undo` and `/redo` are OpenCode's apps' own, and hidden should a server ever list them. */
  readonly hidden: ReadonlyArray<string>;
  /** Commands a menu calls by another name. */
  readonly titles: Readonly<Record<string, string>>;
  /** Whether agents are offered, to switch to or to mention. */
  readonly agents: boolean;
  /** Whether the folder's files are, through its references. */
  readonly references: boolean;
  /** Upkeep's own actions while a session runs, and while none does. */
  readonly actions: {
    readonly running: ReadonlyArray<UpkeepAction>;
    readonly idle: ReadonlyArray<UpkeepAction>;
  };
}

/** What each kind of chat keeps, in one table. */
export const chats: Readonly<Record<"coordinator" | "project", ChatRules>> = {
  coordinator: {
    hidden: [
      "init",
      "review",
      "commit",
      "commit-push",
      "plannotator-review",
      "plan",
      "fork",
      "undo",
      "redo",
    ],
    // Upkeep has Automations of its own beside this one
    titles: { automation: "OpenCode automation" },
    agents: false,
    references: false,
    actions: {
      running: ["compact", "fresh", "rename", "export"],
      idle: ["fresh"],
    },
  },
  project: {
    hidden: [],
    titles: {},
    agents: true,
    references: true,
    actions: { running: [], idle: [] },
  },
};

export const chatOf = (role: Role) =>
  role === "coordinator" ? chats.coordinator : chats.project;

/** The server of an MCP prompt, which OpenCode names `<server>:<prompt>`. */
const serverOf = (name: string) => {
  const at = name.indexOf(":");

  return at > 0 ? name.slice(0, at) : undefined;
};

export const forChat = (
  chat: ChatRules,
  listed: Listed,
  running: boolean,
): Catalog => ({
  commands: listed.commands.flatMap((command) => {
    if (chat.hidden.includes(command.name)) return [];

    const title = chat.titles[command.name];
    const server = serverOf(command.name);

    return [
      {
        ...command,
        ...(title !== undefined && { title }),
        ...(server !== undefined && { server }),
      },
    ];
  }),
  skills: listed.skills,
  agents: chat.agents ? listed.agents : [],
  references: chat.references ? listed.references : [],
  actions: running ? chat.actions.running : chat.actions.idle,
});

/**
 * Why a send can't attach `skills`, given what its session's catalogue
 * returned, or nothing when the catalogue couldn't be read. Skills reach a
 * session only from there, so none is ever dropped without a word.
 */
export const skillsRefusal = (
  listed: Pick<Listed, "skills"> | undefined,
  skills: ReadonlyArray<string>,
) => {
  if (skills.length === 0) return undefined;

  if (listed === undefined)
    return "Skills can't be attached: what this session offers couldn't be read.";

  const missing = skills.filter(
    (skill) => !listed.skills.some((each) => each.id === skill),
  );

  return missing.length === 0
    ? undefined
    : `Skills this session can't use: ${missing.join(", ")}.`;
};

export interface Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: string;
}

/** OpenCode's wildcard: `*` any run of characters, `?` one, and a trailing ` *` may be left off. */
const matches = (input: string, pattern: string) => {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");

  const optional = escaped.endsWith(" .*")
    ? `${escaped.slice(0, -3)}( .*)?`
    : escaped;

  return new RegExp(`^${optional}$`, "s").test(input);
};

/** Whether rules let a skill be used: the last one that matches it decides, and only `deny` refuses. */
export const mayUse = (rules: ReadonlyArray<Rule>, skill: string) =>
  rules.findLast(
    (rule) => matches("skill", rule.action) && matches(skill, rule.resource),
  )?.effect !== "deny";
