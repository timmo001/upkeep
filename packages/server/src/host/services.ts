/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: Infra's `layerSql` over the store. `Secrets` is
 * the caller's: real random bytes in the binary, Effect's `Random` under
 * Tear. Until S4's Log `layerSql` merges, `Log` is a stand-in that only
 * appends to the process log; the integrator replaces it at that merge.
 */
import * as Log from "@upkeep/api/log/Service";
import { Entry } from "@upkeep/api/log/Schema";
import { DateTime, Effect, Layer, Schema } from "effect";
import { layerSql } from "../settings/Sql.ts";
import { newId } from "../store/ids.ts";

const decodeEntry = Schema.decodeUnknownEffect(Entry);

const logPending = Layer.mock(Log.Service)({
  append: Effect.fn("Log.append")(function* ({ key: _key, at, ...fields }) {
    yield* Effect.logInfo(fields.text);

    return yield* decodeEntry({
      ...fields,
      id: yield* newId("log"),
      at: DateTime.formatIso(at ?? (yield* DateTime.now)),
    }).pipe(Effect.orDie);
  }),
});

export const layer = layerSql.pipe(Layer.provide(logPending));
