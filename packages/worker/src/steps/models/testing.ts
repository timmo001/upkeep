/**
 * Fixtures for the model check's tests: the rankings as the sources publish
 * them (a trimmed copy of LiveBench's 16 December 2026 release and of Arena's
 * 18 December leaderboards), and the models OpenCode serves on a machine that
 * runs the default profiles.
 */
import type { Served } from "./recommend.ts";

export const livebenchCsv = `model,long_agentic,reasoning,coding,browser,data_analysis,research,design
claude-fable-5.2,82.9,88.8,79.2,86.9,81.5,94.5,86.5
claude-haiku-5.5,47.9,82.4,68.8,69.5,53.1,84.3,79.7
claude-opus-5.5,72.8,92.2,79.3,88.4,80.3,88.9,84.5
claude-sonnet-5.5,62.5,91.6,68.7,89.3,59.5,88.0,81.3
ergo-1.0,43.9,87.7,65.6,0.0,79.1,81.7,72.9
gemini-4-carbon,71.8,90.6,83.3,80.0,86.5,92.5,80.8
gemini-4-hydrogen,61.8,88.6,68.6,77.1,83.2,86.8,77.8
gemini-4-neon,82.6,89.6,79.0,95.6,85.3,94.5,81.7
gemini-helium,72.0,90.2,73.8,96.1,81.9,91.4,76.0
gpt-6.2-sol,63.6,90.6,77.8,88.2,81.1,90.1,83.8
gpt-6.3-astra,74.4,90.1,88.6,96.6,82.9,86.8,84.8
grok-4.7,45.3,82.7,50.3,49.3,76.9,89.5,75.4
kimi-k3.1-pro,38.7,91.1,51.0,75.9,79.1,82.1,76.3
`;

export const livebenchCategories = {
  "Long Agentic": ["long_agentic"],
  Reasoning: ["reasoning"],
  Coding: ["coding"],
  Browser: ["browser"],
  "Data Analysis": ["data_analysis"],
  Research: ["research"],
  Design: ["design"],
  _overall_weights: { "Long Agentic": 2.0, Coding: 1.5, Design: 1.5 },
};

export interface ArenaFixture {
  readonly name: string;
  readonly value: number;
  readonly rank: number;
}

export const arenaAgent: ReadonlyArray<ArenaFixture> = [
  { name: "Claude Fable 5.2 (Max)", value: 0.3463, rank: 1 },
  { name: "GPT-6.3 Astra (Max)", value: 0.2937, rank: 2 },
  { name: "Claude Opus 5.5 (Max)", value: 0.2755, rank: 3 },
  { name: "Gemini 4 Neon (xHigh)", value: 0.24, rank: 4 },
  { name: "Gemini 4 Carbon (High)", value: 0.2122, rank: 5 },
  { name: "GPT-6.3 Astra (Medium)", value: 0.2102, rank: 6 },
  { name: "Claude Sonnet 5.5 (Max)", value: 0.18, rank: 7 },
  { name: "Claude Opus 5.5 (High)", value: 0.18, rank: 8 },
  { name: "MiniMax-M4", value: 0.1, rank: 9 },
];

export const arenaWebdev: ReadonlyArray<ArenaFixture> = [
  { name: "GPT-6.3 Astra (Max)", value: 1942.4, rank: 1 },
  { name: "Claude Opus 5.5 (Max)", value: 1818.7, rank: 2 },
  { name: "Claude Fable 5.2 (xHigh)", value: 1817.7, rank: 3 },
  { name: "GPT-6.2 Astra (Max)", value: 1776.9, rank: 4 },
  { name: "Claude Sonnet 5.5 (xHigh)", value: 1771.1, rank: 5 },
  { name: "Gemini 4 Neon (xHigh)", value: 1759.1, rank: 7 },
  { name: "MAI-Code-2.1", value: 1740, rank: 13 },
];

/** A page of Arena's datasets server for one split, as it answers a filter. */
export const arenaPage = (
  field: "score" | "rating",
  rows: ReadonlyArray<ArenaFixture>,
  date = "2026-12-18",
) => ({
  rows: rows.map((row, index) => ({
    row_idx: index,
    row: {
      model_name: row.name,
      [field]: row.value,
      rank: row.rank,
      category: "overall",
      leaderboard_publish_date: date,
    },
  })),
  num_rows_total: rows.length,
});

/** The models a machine serves, the default profiles' among them, with a retired one. */
export const served: ReadonlyArray<Served> = [
  { model: "github-copilot/claude-opus-5.5", context: 432_000 },
  { model: "github-copilot/claude-sonnet-5.5", context: 432_000 },
  { model: "github-copilot/claude-sonnet-5.6", context: 432_000 },
  { model: "github-copilot/claude-haiku-5.5", context: 1_000_000 },
  { model: "github-copilot/gemini-4-neon", context: 1_048_576 },
  { model: "github-copilot/gemini-4-carbon", context: 1_000_000 },
  { model: "github-copilot/gemini-helium", context: 1_048_576 },
  { model: "github-copilot/gpt-6.3-astra", context: 1_050_000 },
  { model: "claude-agent/opus", context: 432_000 },
  { model: "claude-agent/claude-fable-5-2", context: 432_000 },
  { model: "claude-agent/fable", status: "deprecated", context: 432_000 },
];
