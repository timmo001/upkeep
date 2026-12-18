/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * Infra and the Log so far. `Secrets` is the caller's: real random bytes in
 * the binary, Effect's `Random` under Tear.
 */
import { Layer } from "effect";
import * as Log from "../log/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";

export const layer = infra.pipe(Layer.provideMerge(Log.layerSql));
