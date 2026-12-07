/**
 * Search of the wiki by meaning, through QMD (https://github.com/tobi/qmd)
 * running beside the server on its own machine: keyword and vector search over
 * the wiki's collection, re-ranked by a local model. QMD has no auth of its
 * own, so it listens on localhost and the server passes searches through,
 * behind its own. Without `$UPKEEP_QMD_URL`, search by meaning is unavailable.
 */
import { Api, type Domain } from "@upkeep/api";
import {
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

/** How long a search may take; the first after a start loads the models. */
const timeout = Duration.minutes(2);

const QueryResults = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      title: Schema.optionalKey(Schema.NullOr(Schema.String)),
      snippet: Schema.optionalKey(Schema.NullOr(Schema.String)),
      score: Schema.optionalKey(Schema.Number),
    }),
  ),
});

/** A page's path in the wiki from QMD's `qmd://<collection>/<path>.md`. */
export const pathOf = (file: string, collection: string) =>
  file.replace(`qmd://${collection}/`, "").replace(/\.md$/, "");

/**
 * QMD's snippet without its diff-style header and line numbers, such as
 * `3: @@ -2,4 @@ (1 before, 88 after)`.
 */
export const snippetOf = (snippet: string) =>
  snippet
    .split("\n")
    .map((line) => line.replace(/^\d+: /, ""))
    .filter((line) => !line.startsWith("@@") && line.trim() !== "")
    .join("\n");

export class Qmd extends Context.Service<
  Qmd,
  {
    /**
     * The pages closest to what `text` means, best first, as paths in the
     * wiki with their snippets. Fails when there's no QMD or it can't answer.
     */
    readonly search: (
      text: string,
    ) => Effect.Effect<
      ReadonlyArray<Omit<Domain.WikiHit, "kind">>,
      Api.MeaningUnavailable
    >;
  }
>()("@upkeep/server/Qmd") {
  static readonly none = Layer.succeed(
    Qmd,
    Qmd.of({
      search: () =>
        Effect.fail(
          new Api.MeaningUnavailable({
            message: "This server has no QMD: set UPKEEP_QMD_URL",
          }),
        ),
    }),
  );

  /** QMD's HTTP server at `$UPKEEP_QMD_URL`, its `wiki` collection or `$UPKEEP_QMD_COLLECTION`. */
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const url = yield* Config.option(Config.String("UPKEEP_QMD_URL"));

      const collection = yield* Config.String("UPKEEP_QMD_COLLECTION").pipe(
        Config.withDefault("wiki"),
      );

      if (Option.isNone(url)) return Qmd.none;

      yield* Effect.logInfo(
        `Searching the wiki by meaning through QMD at ${url.value}`,
      );

      return Layer.effect(
        Qmd,
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;

          return Qmd.of({
            search: (text) =>
              HttpClientRequest.post(
                `${url.value.replace(/\/$/, "")}/query`,
              ).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  searches: [
                    { type: "lex", query: text },
                    { type: "vec", query: text },
                  ],
                  collections: [collection],
                  limit: 20,
                }),
                http.execute,
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap(HttpClientResponse.schemaBodyJson(QueryResults)),
                Effect.timeout(timeout),
                Effect.map(({ results }) =>
                  results.map((result) => ({
                    path: pathOf(result.file, collection),
                    title: result.title ?? pathOf(result.file, collection),
                    snippet: snippetOf(result.snippet ?? ""),
                  })),
                ),
                Effect.mapError(
                  (cause) =>
                    new Api.MeaningUnavailable({
                      message: `QMD couldn't answer: ${String(cause)}`,
                    }),
                ),
              ),
          });
        }),
      );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
