/**
 * Reading the rankings: a CSV with quoted fields, LiveBench's boards from its
 * table and categories (ranked on each task, models on one figure sharing a
 * rank, a file that isn't the shape it should be refused with what's wrong),
 * FrontierCode's board from its page's data (each model's best effort, dated
 * by the changelog), and Arena's rows collapsed to a model's best effort.
 */
import { expect, test } from "bun:test";
import { Result } from "effect";
import {
  arenaBoard,
  frontierCodeBoard,
  livebenchBoards,
  parseCsv,
  type Json,
} from "./rankings.ts";
import {
  arenaAgent,
  arenaWebdev,
  frontierCodePage,
  frontierCodeScores,
  livebenchCategories,
  livebenchCsv,
} from "./testing.ts";

const boards = () => {
  const found = livebenchBoards(livebenchCsv, livebenchCategories);

  expect(Result.isSuccess(found)).toBe(true);

  return Result.isSuccess(found) ? found.success : [];
};

test("a CSV reads quoted fields, doubled quotes and either line ending", () => {
  expect(parseCsv('a,"b,c","say ""hi"""\r\nd,e,f\n\n')).toEqual([
    ["a", "b,c", 'say "hi"'],
    ["d", "e", "f"],
  ]);
});

test("LiveBench gives a board for each task, ranked best first", () => {
  const found = boards();

  expect(found.map((board) => [board.source, board.task, board.of])).toEqual([
    ["livebench", "coding", 13],
    ["livebench", "long-agentic", 13],
    ["livebench", "research", 13],
    ["livebench", "reasoning", 13],
  ]);

  const coding = found.find((board) => board.task === "coding");

  expect(
    coding?.rows.slice(0, 4).map((row) => [row.name, row.value, row.rank]),
  ).toEqual([
    ["gpt-6.3-astra", 88.6, 1],
    ["gemini-4-carbon", 83.3, 2],
    ["claude-opus-5.5", 79.3, 3],
    ["claude-fable-5.2", 79.2, 4],
  ]);
});

test("models on one figure share a rank and the next is placed after them", () => {
  const found = livebenchBoards(
    "model,coding,long_agentic,research,reasoning\na,90,1,1,1\nb,80,1,1,1\nc,80,1,1,1\nd,70,1,1,1\n",
    {
      Coding: ["coding"],
      "Long Agentic": ["long_agentic"],
      Research: ["research"],
      Reasoning: ["reasoning"],
    },
  );

  expect(Result.isSuccess(found)).toBe(true);

  const coding = Result.isSuccess(found)
    ? found.success.find((board) => board.task === "coding")
    : undefined;

  expect(coding?.rows.map((row) => [row.name, row.rank])).toEqual([
    ["a", 1],
    ["b", 2],
    ["c", 2],
    ["d", 4],
  ]);
});

test("a category of several columns scores a model by their mean", () => {
  const found = livebenchBoards("model,x,y,r,s,t\na,60,80,1,1,1\n", {
    Coding: ["x", "y"],
    "Long Agentic": ["r"],
    Research: ["s"],
    Reasoning: ["t"],
  });

  const coding = Result.isSuccess(found)
    ? found.success.find((board) => board.task === "coding")
    : undefined;

  expect(coding?.rows[0]?.value).toBe(70);
});

test("a model with an empty cell in a category has no score on it, not a score of 0", () => {
  const found = livebenchBoards(
    "model,x,y,r,s,t\na,60,80,1,1,1\nb,,90,1,1,1\nc,50,,1,1,1\n",
    {
      Coding: ["x", "y"],
      "Long Agentic": ["r"],
      Research: ["s"],
      Reasoning: ["t"],
    },
  );

  const coding = Result.isSuccess(found)
    ? found.success.find((board) => board.task === "coding")
    : undefined;

  expect(coding?.rows.map((row) => row.name)).toEqual(["a"]);
  expect(coding?.of).toBe(1);
});

test("a table or categories that aren't the shape they should be are refused, saying what's wrong", () => {
  const refusal = (csv: string, categories: Json) => {
    const found = livebenchBoards(csv, categories);

    return Result.isFailure(found) ? found.failure : "accepted";
  };

  expect(refusal("name,coding\na,1\n", livebenchCategories)).toBe(
    "table.csv doesn't start with a model column",
  );

  const { Coding: _coding, ...withoutCoding } = livebenchCategories;

  expect(refusal(livebenchCsv, withoutCoding)).toBe(
    "categories.json has no Coding category",
  );

  expect(
    refusal(livebenchCsv, { ...livebenchCategories, Research: ["gone"] }),
  ).toBe("table.csv is missing a column of Research");

  expect(refusal(livebenchCsv, "nope")).toBe(
    "categories.json isn't a map of categories",
  );
});

test("FrontierCode gives a coding board of each model's best effort, out of 100, dated by its newest change", () => {
  const found = frontierCodeBoard(
    frontierCodePage(frontierCodeScores, ["Sep 30, 2026", "Dec 20, 2026"]),
  );

  expect(Result.isSuccess(found)).toBe(true);

  if (Result.isFailure(found)) return;

  const { date, board } = found.success;

  expect(date).toBe("2026-12-20");
  expect([board.source, board.task, board.of]).toEqual([
    "frontiercode",
    "coding",
    Object.keys(frontierCodeScores).length,
  ]);
  expect(board.rows.slice(0, 2)).toEqual([
    { name: "Claude Opus 5.6", value: 57.6, rank: 1, detail: "xhigh" },
    { name: "Claude Sonnet 5.6", value: 52.06, rank: 2, detail: "xhigh" },
  ]);

  // A model run at no effort says none
  expect(board.rows.at(-1)).toEqual({
    name: "SWE-1.6",
    value: 1.34,
    rank: board.of,
  });
});

test("a FrontierCode page that isn't the shape it should be is refused, saying what's wrong", () => {
  const refusal = (page: string) => {
    const found = frontierCodeBoard(page);

    return Result.isFailure(found) ? found.failure : "accepted";
  };

  expect(refusal("<html>Page not found</html>")).toBe(
    "the page doesn't carry its leaderboard's data",
  );

  // Scores out of 100 would be another measure than the one read
  expect(refusal(frontierCodePage({ a: { max: 57.6 } }))).toBe(
    "the leaderboard's data isn't a score per model and effort",
  );

  expect(refusal(frontierCodePage(frontierCodeScores, []))).toBe(
    "the page has no dated changelog",
  );

  expect(refusal(frontierCodePage({}))).toBe("the leaderboard has no scores");
});

test("an Arena model's rows for each effort collapse to its best, saying which", () => {
  const board = arenaBoard("arena-agent", arenaAgent);

  expect(board.task).toBe("long-agentic");
  expect(board.of).toBe(arenaAgent.length);

  expect(board.rows.filter((row) => row.name.startsWith("GPT-6.3"))).toEqual([
    { name: "GPT-6.3 Astra", value: 0.2937, rank: 2, detail: "Max" },
  ]);

  expect(board.rows.filter((row) => row.name === "Claude Opus 5.5")).toEqual([
    { name: "Claude Opus 5.5", value: 0.2755, rank: 3, detail: "Max" },
  ]);

  expect(board.rows.find((row) => row.name === "MiniMax-M4")).toEqual({
    name: "MiniMax-M4",
    value: 0.1,
    rank: 9,
  });
});

test("Arena's web development board is for coding", () => {
  expect(arenaBoard("arena-webdev", arenaWebdev).task).toBe("coding");
});
