/**
 * What a plain HTTP route asks of its caller, as `scope.ts` does for an RPC:
 * a missing or unknown token is a 401 and another kind's a 403, each with its
 * reason under `message`. A stream a token opened ends once that token is
 * gone.
 */
import * as Infra from "@upkeep/api/infra/Service";
import type { Caller, TokenScope } from "@upkeep/api/infra/Schema";
import { authHeader } from "@upkeep/api/protocol";
import { Effect, Option, Schedule, Stream } from "effect";
import { Headers, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authenticate } from "./Authenticated.ts";

export const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ message }, { status });

const authorization = Effect.map(
  Effect.service(HttpServerRequest.HttpServerRequest),
  (request) => Option.getOrUndefined(Headers.get(request.headers, authHeader)),
);

/** What `answer` gives the request's caller, when its token is one of these kinds. */
export const answerFor = <E, R>(
  scopes: ReadonlyArray<TokenScope>,
  answer: (
    caller: Caller,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  authorization.pipe(
    Effect.flatMap(authenticate),
    Effect.matchEffect({
      onFailure: (error) => Effect.succeed(refused(401, error.message)),
      onSuccess: (caller) =>
        scopes.includes(caller.scope)
          ? answer(caller)
          : Effect.succeed(
              refused(403, `A ${caller.scope} token can't do this`),
            ),
    }),
  );

/**
 * `stream`, ended once the token that asked for it is gone, however it was
 * revoked, or has been made another kind. It's looked up again as often as a
 * stream sends its keep-alive.
 */
export const whileTokenKept = <A, E, R>(
  caller: Caller,
  stream: Stream.Stream<A, E, R>,
) =>
  Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const header = yield* authorization;

    const gone = authenticate(header).pipe(
      Effect.filterOrFail((now) => now.scope === caller.scope),
      Effect.repeat(Schedule.spaced("25 seconds")),
      Effect.ignore,
      Effect.provideService(Infra.Service, infra),
    );

    return Stream.interruptWhen(stream, gone);
  });
