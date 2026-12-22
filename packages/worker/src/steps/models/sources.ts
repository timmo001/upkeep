/**
 * Reading the rankings over HTTP: LiveBench 2.0's latest release, FrontierCode's
 * leaderboard and Arena's leaderboard dataset. Each read answers a board list
 * and the date the data is from, or a plain sentence saying what went wrong, so
 * one source being down or changing shape never stops the others or the daily
 * check.
 *
 * LiveBench publishes no index of its releases (their dates are in its
 * page's script), so the latest is found by asking for each day's
 * `categories.json` from today backwards until one answers. Cognition publishes
 * no JSON or CSV of FrontierCode, so its page is asked for as React Server
 * Components, which carries the leaderboard's data as plain JSON.
 */
import { Clock, Effect, Result, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  arenaBoard,
  frontierCodeBoard,
  livebenchBoards,
  type ArenaRow,
  type Board,
} from "./rankings.ts";

export const livebenchUrl = "https://livebench.ai";

export const frontierCodeUrl = "https://cognition.com/frontiercode";

export const arenaUrl =
  "https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset";

const arenaApi = "https://datasets-server.huggingface.co/filter";

const dataset = "lmarena-ai/leaderboard-dataset";

const day = 24 * 60 * 60 * 1000;

/** How far back from today a LiveBench release is looked for. */
const searchDays = 120;

const timeout = "30 seconds";

export interface Read {
  /** The date the data is from. */
  readonly date: string;
  readonly boards: ReadonlyArray<Board>;
}

const dayKey = (now: number, back: number) =>
  new Date(now - back * day).toISOString().slice(0, 10);

const described = (what: string) => (error: { readonly message: string }) =>
  `${what}: ${error.message.split("\n")[0] ?? error.message}`;

/** The newest date from today back that LiveBench has a release for. */
const latestLivebench = Effect.fn("model-check.livebench-latest")(function* (
  http: HttpClient.HttpClient,
  now: number,
) {
  for (let back = 0; back <= searchDays; back++) {
    const date = dayKey(now, back);

    const response = yield* http
      .execute(
        HttpClientRequest.head(
          `${livebenchUrl}/data/${date.replaceAll("-", "")}/categories.json`,
        ),
      )
      .pipe(
        Effect.timeout(timeout),
        Effect.mapError(described("LiveBench didn't answer")),
      );

    if (response.status === 200) return date;

    if (response.status !== 404)
      return yield* Effect.fail(`LiveBench answered ${response.status}`);
  }

  return yield* Effect.fail(
    `LiveBench has no release in the last ${searchDays} days`,
  );
});

export const readLivebench = Effect.fn("model-check.livebench")(function* () {
  const http = yield* HttpClient.HttpClient;
  const now = yield* Clock.currentTimeMillis;
  const date = yield* latestLivebench(http, now);
  const base = `${livebenchUrl}/data/${date.replaceAll("-", "")}`;

  const get = (file: string) =>
    http
      .execute(HttpClientRequest.get(`${base}/${file}`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeout(timeout),
        Effect.mapError(described(`LiveBench ${date} ${file}`)),
      );

  const csv = yield* get("table.csv").pipe(
    Effect.flatMap((response) =>
      response.text.pipe(Effect.mapError(described("LiveBench table.csv"))),
    ),
  );

  const categories = yield* get("categories.json").pipe(
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.mapError(described("LiveBench categories.json")),
      ),
    ),
  );

  const boards = livebenchBoards(csv, categories);

  if (Result.isFailure(boards))
    return yield* Effect.fail(`LiveBench ${date}: ${boards.failure}`);

  return { date, boards: boards.success } satisfies Read;
});

export const readFrontierCode = Effect.fn("model-check.frontiercode")(
  function* () {
    const http = yield* HttpClient.HttpClient;

    const page = yield* http
      .execute(
        HttpClientRequest.get(frontierCodeUrl).pipe(
          HttpClientRequest.setHeader("rsc", "1"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(timeout),
        Effect.mapError(described("FrontierCode")),
      );

    const read = frontierCodeBoard(page);

    if (Result.isFailure(read))
      return yield* Effect.fail(`FrontierCode: ${read.failure}`);

    return {
      date: read.success.date,
      boards: [read.success.board],
    } satisfies Read;
  },
);

const Page = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      row: Schema.Struct({
        model_name: Schema.NonEmptyString,
        score: Schema.optionalKey(Schema.Finite),
        rating: Schema.optionalKey(Schema.Finite),
        rank: Schema.Int,
        leaderboard_publish_date: Schema.NonEmptyString,
      }),
    }),
  ),
  num_rows_total: Schema.Int,
});

const pageLength = 100;

/** The most pages of a split read, in case a split grows past reason. */
const maxPages = 20;

/** One split of Arena's dataset, its overall rows only, as a board. */
export const readArena = Effect.fn("model-check.arena")(function* (
  config: "agent" | "webdev",
) {
  const http = yield* HttpClient.HttpClient;
  const rows: Array<ArenaRow> = [];
  let date = "";
  let total = 0;

  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams([
      ["dataset", dataset],
      ["config", config],
      ["split", "latest"],
      ["where", `"category"='overall'`],
      ["offset", String(page * pageLength)],
      ["length", String(pageLength)],
    ]);

    const found = yield* http
      .execute(HttpClientRequest.get(`${arenaApi}?${query}`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Page)),
        Effect.timeout(timeout),
        Effect.mapError(described(`Arena ${config}`)),
      );

    total = found.num_rows_total;

    for (const { row } of found.rows) {
      const value = row.score ?? row.rating;

      if (value === undefined)
        return yield* Effect.fail(
          `Arena ${config} has a row with neither a score nor a rating`,
        );

      rows.push({ name: row.model_name, value, rank: row.rank });

      if (row.leaderboard_publish_date > date)
        date = row.leaderboard_publish_date;
    }

    if (found.rows.length < pageLength || rows.length >= total) break;
  }

  if (rows.length === 0)
    return yield* Effect.fail(`Arena ${config} has no overall rows`);

  return {
    date,
    boards: [arenaBoard(`arena-${config}`, rows)],
  } satisfies Read;
});
