/**
 * What the service worker needs to answer a held item from a notification's
 * button (release-17: 3k). A worker can't read the page's `localStorage`, so
 * the page keeps its server and token in a cache of their own each time it
 * connects, and the worker reads them back and calls `held.answer` over HTTP
 * as the dashboard would. The cache goes when the page signs out and is
 * rewritten when the stored token changes in another tab, so it never holds a
 * token the page doesn't. An item that was answered elsewhere meanwhile
 * counts as answered; anything else that goes wrong is reported as failed, so
 * the worker opens the dashboard at the item instead.
 */
import * as Held from "@upkeep/api/held/Rpc";
import * as HeldService from "@upkeep/api/held/Service";
import { HeldId } from "@upkeep/api/ids";
import { Effect, Layer, Option, Schema } from "effect";
import { overHttp } from "./http.ts";

const cacheName = "upkeep-worker-session";
const sessionKey = "/worker-session";

const Session = Schema.Struct({ server: Schema.String, token: Schema.String });

type Session = typeof Session.Type;

const decodeSession = Schema.decodeUnknownOption(Session);

/** The page keeps what the worker answers with; a page without a cache keeps nothing. */
export const keepWorkerSession = (server: string, token: string) =>
  typeof caches === "undefined"
    ? Promise.resolve()
    : caches
        .open(cacheName)
        .then((cache) =>
          cache.put(
            sessionKey,
            new Response(JSON.stringify({ server, token } satisfies Session)),
          ),
        )
        .catch(() => undefined);

/** Takes back what the page kept, for a token that's gone: the worker then answers nothing and opens the dashboard instead. */
export const forgetWorkerSession = () =>
  typeof caches === "undefined"
    ? Promise.resolve()
    : caches
        .delete(cacheName)
        .then(() => undefined)
        .catch(() => undefined);

/** Keeps the session for the token the page now holds, or takes it back when there's none. */
export const syncWorkerSession = (server: string, token: string | undefined) =>
  token === undefined
    ? forgetWorkerSession()
    : keepWorkerSession(server, token);

/** What the page last kept, when it kept anything. */
export const workerSession = () =>
  caches
    .open(cacheName)
    .then((cache) => cache.match(sessionKey))
    .then((response) => response?.json())
    .then((stored) => Option.getOrUndefined(decodeSession(stored)))
    .catch(() => undefined);

/** The answer a notification's button carries in its `request.body`. */
export const Answer = Schema.Struct({
  held: HeldId,
  choice: Schema.NonEmptyString,
});

export const decodeAnswer = Schema.decodeUnknownOption(Answer);

/** Answers the item as the dashboard, and says whether it's now answered. */
export const answerInPlace = (
  session: Session,
  answer: typeof Answer.Type,
): Promise<"answered" | "failed"> =>
  Effect.flatMap(HeldService.Service, (held) =>
    held.answer({ ...answer, from: "dashboard" }),
  ).pipe(
    Effect.as("answered" as const),
    Effect.catchTag(["AlreadyAnswered", "HeldClosed"], () =>
      Effect.succeed("answered" as const),
    ),
    Effect.catchCause(() => Effect.succeed("failed" as const)),
    Effect.provide(
      Held.layerRemote.pipe(
        Layer.provide(overHttp(session.server, session.token)),
      ),
    ),
    Effect.runPromise,
  );
