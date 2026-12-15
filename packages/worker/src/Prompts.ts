/**
 * Watches this machine's OpenCode for agents stuck on a permission prompt.
 * Every 15 seconds the worker asks the background service, found from its
 * registration file, for the prompts waiting in each place it has loaded.
 * Once one has waited a minute, so a prompt answered at once never shows,
 * the worker tells the server, which shows it as needing you until it's
 * answered. It sends the whole set each time it changes, so a prompt answered
 * or lost to a restart clears, and a machine without OpenCode sends none.
 * The watcher reads the same prompts to mark a worker blocked.
 */
import { Client, type Domain } from "@upkeep/api";
import { Clock, Effect, Option, Ref, Schedule, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import * as Watch from "./workers/Watch";

/** How long a prompt waits before it counts as needing you. */
const patience = 60_000;

const Session = Schema.Struct({
  data: Schema.Struct({ title: Schema.optionalKey(Schema.String) }),
});

/**
 * The prompts that have waited past `patience`, given when each was first
 * seen, which is kept to the ones still waiting. None when OpenCode isn't
 * running here.
 */
const waiting = Effect.fnUntraced(function* (
  seen: Ref.Ref<ReadonlyMap<string, number>>,
) {
  const service = yield* Watch.openCodeService;

  if (Option.isNone(service)) {
    yield* Ref.set(seen, new Map());

    return [];
  }

  const { client } = service.value;
  const requests = yield* Watch.permissionRequests(client);
  const now = yield* Clock.currentTimeMillis;

  const firstSeen = yield* Ref.updateAndGet(
    seen,
    (before) =>
      new Map(
        requests.map((request) => [request.id, before.get(request.id) ?? now]),
      ),
  );

  return yield* Effect.forEach(
    requests.filter(
      (request) => now - (firstSeen.get(request.id) ?? now) >= patience,
    ),
    (request): Effect.Effect<Domain.PermissionPrompt> =>
      client.get(`/api/session/${request.sessionID}`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Session)),
        Effect.map(({ data }) => data.title ?? null),
        Effect.orElseSucceed(() => null),
        Effect.map((title) => ({
          id: request.id,
          session: request.sessionID,
          title,
          directory: request.directory,
          action: request.action,
          resources: request.resources,
        })),
      ),
    { concurrency: 4 },
  );
});

/** Tell the server about the prompts left waiting, following them until the worker stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;
  const seen = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  // The prompts the server last took, so an unchanged set isn't sent again
  const sent = yield* Ref.make(Option.none<string>());

  const check = Effect.gen(function* () {
    const prompts = yield* waiting(seen);

    const ids = prompts
      .map((prompt) => prompt.id)
      .toSorted()
      .join(",");

    if (Option.contains(yield* Ref.get(sent), ids)) return;

    yield* client.work.putPrompts({ payload: { prompts } });
    yield* Ref.set(sent, Option.some(ids));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't check OpenCode's permission prompts", cause),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("15 seconds")));
});
