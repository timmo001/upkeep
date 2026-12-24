/**
 * The CLI's one way to the server: `ServerRpcs` over HTTP at `rpcPath` with
 * the NDJSON serialization and the token as the bearer, called by tag so the
 * ops table drives every command and the plugin's tools. A transport failure
 * comes back as `RpcClientError`, which `retrying` retries with the same key
 * so a dropped link never applies a change twice; nothing else is retried.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop-effect/no-manual-tag-comparison -- the client calls any operation by its tag, so payloads and replies are generic until the op's schema decodes them */
import { rpcPath } from "@upkeep/api/protocol";
import { ServerRpcs } from "@upkeep/api/server";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Predicate,
  Random,
  Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import type { Operation } from "./ops/table.ts";

/** Anything a call fails with: a typed failure of the operation, `Unauthorized` or `RpcClientError`. */
export interface CallError {
  readonly _tag: string;
  readonly message?: string;
}

export class Api extends Context.Service<
  Api,
  {
    readonly call: (
      op: Operation,
      payload: unknown,
    ) => Effect.Effect<unknown, CallError>;
    readonly follow: (
      op: Operation,
      payload: unknown,
    ) => Stream.Stream<unknown, CallError>;
  }
>()("@upkeep/cli/Api") {}

export interface Connection {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  readonly token: Redacted.Redacted;
  /** The HTTP client the calls go through, `fetch` unless a test drops a link. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
}

/** Bun's fetch drops a request that's been silent for minutes, and a start on a busy machine is: the caller would start it again. */
const noIdleTimeout: globalThis.RequestInit & { readonly timeout: false } = {
  timeout: false,
};

/** Callers in the group's client, by tag: typed per tag there, looked up by name here. */
type Caller<Out> = (payload: unknown) => Out;

const isCaller = <Out>(found: unknown): found is Caller<Out> =>
  Predicate.isFunction(found);

export class ConnectionInvalid extends Schema.TaggedError<ConnectionInvalid>()(
  "ConnectionInvalid",
  { message: Schema.String },
) {}

const build = (connection: Connection, url: string) =>
  Layer.effect(
    Api,
    Effect.gen(function* () {
      const client = yield* RpcClient.make(ServerRpcs);

      const callers: ReadonlyMap<string, unknown> = new Map(
        Object.entries(client),
      );

      // The operation's own schemas type what a caller returns
      const raw = <Out>(op: Operation): Caller<Out> => {
        const found = callers.get(op.tag);

        if (!isCaller<Out>(found)) throw new Error(`No client for ${op.tag}`);

        return found;
      };

      return Api.of({
        call: (op, payload) =>
          raw<Effect.Effect<unknown, CallError>>(op)(payload),
        follow: (op, payload) =>
          raw<Stream.Stream<unknown, CallError>>(op)(payload),
      });
    }),
  ).pipe(
    Layer.provide(
      RpcClient.layerProtocolHttp({
        url,
        transformClient: (http) =>
          http.pipe(
            HttpClient.mapRequest(
              HttpClientRequest.bearerToken(Redacted.value(connection.token)),
            ),
            HttpClient.transform((response) =>
              Effect.provideService(
                response,
                FetchHttpClient.RequestInit,
                noIdleTimeout,
              ),
            ),
          ),
      }),
    ),
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(connection.http ?? FetchHttpClient.layer),
  );

/** The CLI's client for a server and token; an address that isn't a URL is a `ConnectionInvalid`, not a throw. */
export const layer = (connection: Connection) =>
  Layer.unwrap(
    Effect.try({
      try: () => new URL(rpcPath, connection.server).href,
      catch: () =>
        new ConnectionInvalid({
          message: `${connection.server} isn't a server address`,
        }),
    }).pipe(Effect.map((url) => build(connection, url))),
  );

/** A key for one call, from the Clock and Random so a replay draws the same. */
export const newKey = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const tail = yield* Random.nextIntBetween(0, 2 ** 31 - 1);

  return `cli-${now.toString(36)}-${tail.toString(36)}`;
});

export const isTransport = (error: CallError) =>
  error._tag === "RpcClientError";

export interface Retrying {
  /** How many times to retry a call that failed to reach the server. */
  readonly retries: number;
  readonly delay?: Duration.Input;
}

/** Retries only a call that never got an answer: its key makes that safe. */
export const retrying =
  (options: Retrying) =>
  <A, R>(call: Effect.Effect<A, CallError, R>) =>
    options.retries <= 0
      ? call
      : call.pipe(
          Effect.retry({
            while: isTransport,
            times: options.retries,
            schedule: Schedule.spaced(options.delay ?? "200 millis"),
          }),
        );
