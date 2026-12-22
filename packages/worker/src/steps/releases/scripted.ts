/**
 * A GitHub API a test scripts by hand, for the step tests that check what a
 * step asks and keeps rather than model it: each request is recorded and
 * answered by the test's own handler, served to the real `@timmo001/effect-gh`
 * client as an `HttpClient`, and answered 304 for a validator it handed out.
 * It reuses the `releases` stand-ins' layers, so a step runs over the real
 * step state and server services on a test clock.
 */
import type { Options } from "@upkeep/server/runs/testing";
import { Effect, type Layer, Option, Schema } from "effect";
import {
  HttpClient,
  Headers,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { type Current, CurrentRun } from "../../runtime/Steps.ts";
import { type Fake, layer, newFake, run } from "./testing.ts";

/** What a step asked GitHub. */
export interface Asked {
  readonly method: string;
  /** The path, decoded. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly etag: string | undefined;
  readonly since: string | undefined;
}

/** What the test answers. A 304 has no body; `text` is sent as it is, for a file. */
export interface Reply {
  readonly status?: number;
  readonly body?: Schema.Json;
  readonly text?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export const notFound: Reply = { status: 404, body: { message: "Not Found" } };

export const notModified: Reply = { status: 304 };

const respond = (
  request: HttpClientRequest.HttpClientRequest,
  reply: Reply,
) => {
  const status = reply.status ?? 200;

  return Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(
        status === 304
          ? null
          : (reply.text ?? JSON.stringify(reply.body ?? null)),
        {
          status,
          headers: { "content-type": "application/json", ...reply.headers },
        },
      ),
    ),
  );
};

/** A stand-in GitHub for the `releases` layers, and every request it was asked. */
export const scripted = (handle: (asked: Asked) => Reply) => {
  const seen: Array<Asked> = [];

  const client = HttpClient.make((request, url) => {
    const asked: Asked = {
      method: request.method,
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      etag: Option.getOrUndefined(
        Headers.get(request.headers, "if-none-match"),
      ),
      since: Option.getOrUndefined(
        Headers.get(request.headers, "if-modified-since"),
      ),
    };

    seen.push(asked);

    return respond(request, handle(asked));
  });

  const fake: Fake = Object.assign(newFake(), { client });

  return { fake, seen };
};

type Services = Layer.Success<ReturnType<typeof layer>>;

/** A step's `Current`, as the `releases` stand-in has it, for another step or another firing. */
export const currentOf = (
  step: Current["step"],
  over: Partial<Pick<Current, "fired" | "hold">> = {},
): Current => Object.assign(run(), { step }, over);

/**
 * Runs a step effect over the stand-in GitHub and the real runtime services,
 * each call on a fresh store. A test set on a given day starts its clock there
 * with `options.now`: moving it there later runs every timer pass in between.
 */
export const execute = <A, E>(
  fake: Fake,
  step: Current["step"],
  effect: Effect.Effect<A, E, Services | CurrentRun>,
  over: Partial<Pick<Current, "fired" | "hold">> = {},
  options: Options = {},
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentRun, currentOf(step, over)),
      Effect.provide(layer(fake, options)),
    ),
  );
