/**
 * What the coordinator's tools and the watcher ask of another machine's
 * Upkeep worker about the headless workers it runs: a call to one of its
 * worker operations, and the events that may change their states. Both go
 * down the machine's channel to its worker, which answers from its own
 * OpenCode and checkouts; the server only carries them.
 */
import { Api, Channel } from "@upkeep/api";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { HttpClientRequest } from "effect/http";
import { OpenCodes } from "./OpenCodes";

const offline = (message: string) =>
  new Api.MachineUnavailable({ message, offline: true });

const EventData = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    data: Schema.optionalKey(
      Schema.Struct({ sessionID: Schema.optionalKey(Schema.String) }),
    ),
  }),
);

const decodeEvent = Schema.decodeUnknownOption(EventData);

/**
 * Carry one worker operation to `machine` and bring back its answer. A
 * machine that isn't connected, or whose worker is too old to know the
 * operation, fails with why.
 */
export const call = Effect.fn("Machines.call")(function* (
  machine: string,
  op: string,
  body: string,
) {
  const opencodes = yield* OpenCodes;

  const client = yield* opencodes
    .worker(machine)
    .pipe(Effect.mapError((error) => offline(error.message)));

  const response = yield* HttpClientRequest.post(
    `${Channel.workersPrefix}/${op}`,
  ).pipe(
    HttpClientRequest.bodyText(body, "application/json"),
    client.execute,
    Effect.flatMap((each) => each.text),
    // Any answer at all means it's connected: an older worker passes the call
    // on to its OpenCode, which refuses it
    Effect.mapError((error) =>
      error.response === undefined
        ? offline(`${machine} didn't answer: ${error.message}`)
        : new Api.MachineUnavailable({
            message: `${machine}'s Upkeep is too old to run workers (it answered ${error.response.status}); update it there`,
            offline: false,
          }),
    ),
  );

  return { body: response };
});

/**
 * The events on `machine` that may change its headless workers' states, as
 * they happen: `Connected` once they flow, then one per event with its
 * session. The stream ends when the machine goes offline.
 */
export const events = (machine: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const opencodes = yield* OpenCodes;
      const client = yield* opencodes.worker(machine);

      const response = yield* client.get("/api/event", {
        urlParams: Channel.workerEventTypes.map(
          (type) => ["types", type] as const,
        ),
      });

      const connected: Api.MachineEvent = { type: "Connected", session: null };

      return Stream.make(connected).pipe(
        Stream.concat(
          response.stream.pipe(
            Stream.decodeText(),
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.filterMap((event) =>
              Option.match(decodeEvent(event.data), {
                onNone: () => Result.failVoid,
                onSome: (decoded) =>
                  decoded.type === "server.connected"
                    ? Result.failVoid
                    : Result.succeed<Api.MachineEvent>({
                        type: decoded.type,
                        session: decoded.data?.sessionID ?? null,
                      }),
              }),
            ),
          ),
        ),
      );
    }),
  ).pipe(
    Stream.catchCause((cause) =>
      Stream.fromEffect(
        Effect.logDebug(`${machine}'s events stopped`, cause),
      ).pipe(Stream.drain),
    ),
  );
