/**
 * The explicit table from the names the rankings use to the OpenCode models
 * that serve them. It's written by hand on purpose: a ranking's name is only
 * ever matched exactly, never fuzzily, and a name the table doesn't have is
 * reported as unmapped rather than guessed at. A model has one row however
 * many providers serve it (Opus is on Copilot and on the Claude subscription).
 *
 * Add a row when a ranking names a model Upkeep can run, and read its names
 * off the source: LiveBench's `table.csv` model column, FrontierCode's model in
 * its page's data (the table it shows drops "Claude"), and Arena's
 * `model_name` without its trailing effort in brackets.
 */
import type { SourceId } from "@upkeep/api/infra/Recommendations";

export interface KnownModel {
  /** How it's written in the wiki and in Settings. */
  readonly name: string;
  /** LiveBench's name for it. */
  readonly livebench?: string;
  /** FrontierCode's name for it. */
  readonly frontiercode?: string;
  /** Arena's name for it, before the effort in brackets. */
  readonly arena?: string;
  /** Every OpenCode model that serves it, as `provider/id`, in the order to offer them. */
  readonly models: ReadonlyArray<string>;
}

export const known: ReadonlyArray<KnownModel> = [
  {
    name: "Claude Fable 5.2",
    livebench: "claude-fable-5.2",
    frontiercode: "Claude Fable 5.2",
    arena: "Claude Fable 5.2",
    models: ["claude-agent/claude-fable-5-2"],
  },
  {
    name: "Claude Fable 5.1",
    frontiercode: "Claude Fable 5.1",
    arena: "Claude Fable 5.1",
    models: ["claude-agent/claude-fable-5-1"],
  },
  {
    name: "Claude Opus 5.6",
    livebench: "claude-opus-5.6",
    frontiercode: "Claude Opus 5.6",
    models: ["github-copilot/claude-opus-5.6", "claude-agent/opus"],
  },
  // Replaced by 5.6, so no model is offered. The 5.5 rows stay so the rankings
  // that still list them aren't reported as unmapped names.
  {
    name: "Claude Opus 5.5",
    livebench: "claude-opus-5.5",
    frontiercode: "Claude Opus 5.5",
    arena: "Claude Opus 5.5",
    models: [],
  },
  {
    name: "Claude Sonnet 5.6",
    livebench: "claude-sonnet-5.6",
    frontiercode: "Claude Sonnet 5.6",
    models: ["github-copilot/claude-sonnet-5.6", "claude-agent/sonnet"],
  },
  {
    name: "Claude Sonnet 5.5",
    livebench: "claude-sonnet-5.5",
    frontiercode: "Claude Sonnet 5.5",
    arena: "Claude Sonnet 5.5",
    models: [],
  },
  {
    name: "Claude Haiku 5.5",
    livebench: "claude-haiku-5.5",
    frontiercode: "Claude Haiku 5.5",
    arena: "Claude Haiku 5.5",
    models: ["github-copilot/claude-haiku-5.5", "claude-agent/haiku"],
  },
  {
    name: "Gemini 4 Neon",
    livebench: "gemini-4-neon",
    frontiercode: "Gemini 4 Neon",
    arena: "Gemini 4 Neon",
    models: ["github-copilot/gemini-4-neon"],
  },
  {
    name: "Gemini 4 Carbon",
    livebench: "gemini-4-carbon",
    frontiercode: "Gemini 4 Carbon",
    arena: "Gemini 4 Carbon",
    models: ["github-copilot/gemini-4-carbon"],
  },
  {
    name: "Gemini 4 Hydrogen",
    livebench: "gemini-4-hydrogen",
    frontiercode: "Gemini 4 Hydrogen",
    arena: "Gemini 4 Hydrogen",
    models: ["github-copilot/gemini-4-hydrogen"],
  },
  {
    name: "Gemini Helium",
    livebench: "gemini-helium",
    frontiercode: "Gemini Helium",
    arena: "Gemini Helium",
    models: ["github-copilot/gemini-helium"],
  },
  {
    name: "GPT-6.3 Astra",
    livebench: "gpt-6.3-astra",
    frontiercode: "GPT-6.3 Astra",
    arena: "GPT-6.3 Astra",
    models: ["github-copilot/gpt-6.3-astra"],
  },
  {
    name: "GPT-6.2 Astra",
    frontiercode: "GPT-6.2 Astra",
    arena: "GPT-6.2 Astra",
    models: ["github-copilot/gpt-6.2-astra"],
  },
  {
    name: "GPT-6 Astra",
    frontiercode: "GPT-6 Astra",
    arena: "GPT-6 Astra",
    models: ["github-copilot/gpt-6-astra"],
  },
  {
    name: "Grok 4.7",
    livebench: "grok-4.7",
    frontiercode: "Grok 4.7",
    arena: "Grok 4.7",
    models: ["github-copilot/grok-4.7"],
  },
];

/** The efforts Arena writes in brackets after a model's name. */
const efforts = ["low", "medium", "high", "xhigh", "max"] as const;

/** An Arena name split into the model's name and its effort, when it ends in one. */
export const splitArena = (raw: string) => {
  const found = /^(?<name>.+?) \((?<effort>[^()]+)\)$/.exec(raw);
  const name = found?.groups?.["name"];
  const effort = found?.groups?.["effort"];

  return name !== undefined &&
    effort !== undefined &&
    efforts.some((each) => each === effort.toLowerCase())
    ? { name, effort }
    : { name: raw, effort: undefined };
};

/** The name a source uses for a model in the table, when it ranks it. */
export const nameFor = (source: SourceId, row: KnownModel) =>
  source === "livebench" || source === "frontiercode" ? row[source] : row.arena;

/** The row a ranking's name is for, when the table has it. */
export const knownFor = (source: SourceId, name: string) =>
  known.find((row) => nameFor(source, row) === name);
