import { expect, test } from "bun:test";
import { Effect, Layer, Logger, References } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { requestLog } from "./requestLog.ts";

test("only a request that fails or takes over a second is logged, and a long-lived WebSocket isn't", async () => {
  const lines: Array<string> = [];

  const capture = Logger.layer([
    Logger.make(({ fiber }) => {
      const { "http.url": url } = fiber.getRef(
        References.CurrentLogAnnotations,
      );

      lines.push(String(url));
    }),
  ]);

  const answer = (path: `/${string}`, status: number, after = 0) =>
    HttpRouter.add(
      "GET",
      path,
      Effect.sleep(after).pipe(Effect.as(HttpServerResponse.empty({ status }))),
    );

  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(
      answer("/fine", 200),
      answer("/missing", 404),
      answer("/broken", 500),
      answer("/slow", 200, 1100),
      answer("/socket", 200, 1100),
      HttpRouter.add("GET", "/dies", Effect.die("boom")),
    ).pipe(Layer.provideMerge(capture)),
    { disableLogger: true, middleware: requestLog },
  );

  const ask = (path: string, headers: Record<string, string> = {}) =>
    app.handler(new Request(`http://upkeep${path}`, { headers }));

  await Promise.all([
    ask("/fine"),
    ask("/missing"),
    ask("/broken"),
    ask("/slow"),
    ask("/socket", { upgrade: "websocket" }),
    ask("/dies"),
  ]);
  await app.dispose();

  expect(lines.toSorted()).toEqual(["/broken", "/dies", "/slow"]);
});
