/**
 * `upkeep pair <code>`: completes a pairing the dashboard or another CLI
 * started, with a plain `POST` to `pairingPaths.complete` (a new machine has
 * no token), and saves the token it's given to `upkeep/client.json`.
 */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread -- the saved file and the environment are read as plain JSON and strings */
import { CompletePairing, IssuedToken } from "@upkeep/api/infra/Schema";
import { pairingPaths } from "@upkeep/api/protocol";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { saveFile } from "./connection.ts";

export class PairingRefused extends Schema.TaggedError<PairingRefused>()(
  "PairingRefused",
  { status: Schema.Int, message: Schema.String },
) {}

const decodeIssued = Schema.decodeUnknownEffect(
  Schema.toCodecJson(IssuedToken),
);

const encodeCompletion = Schema.encodeEffect(
  Schema.toCodecJson(CompletePairing),
);

export const pair = Effect.fn("pair")(function* (input: {
  readonly server: string;
  readonly code: string;
  readonly name: string;
}) {
  const http = yield* HttpClient.HttpClient;

  const body = yield* encodeCompletion({ code: input.code, name: input.name });

  const response = yield* HttpClientRequest.post(
    new URL(pairingPaths.complete, input.server).href,
  ).pipe(HttpClientRequest.bodyJson(body), Effect.flatMap(http.execute));

  if (response.status !== 200) {
    const reply = yield* response.json.pipe(Effect.orElseSucceed(() => ({})));

    return yield* new PairingRefused({
      status: response.status,
      message:
        typeof reply === "object" &&
        reply !== null &&
        "error" in reply &&
        typeof reply.error === "string"
          ? reply.error
          : `The server answered ${response.status}`,
    });
  }

  const issued = yield* decodeIssued(yield* response.json);

  const saved = yield* saveFile({
    server: input.server,
    token: issued.secret,
    scope: issued.token.scope,
    ...(issued.token.machine === undefined
      ? {}
      : { machine: issued.token.machine }),
  });

  return { issued, saved };
});
