/**
 * Moves' `layerSql` over Sessions' real `layerSql` and its stand-in workers,
 * which record every pack, unpack and stop in order. The tests and the Tear
 * model share it.
 */
import { Layer } from "effect";
import { layer as sessionsLayer } from "../sessions/testing.ts";
import { layerSql } from "./Sql.ts";

export { Fixture } from "../sessions/testing.ts";

export const layer = layerSql.pipe(Layer.provideMerge(sessionsLayer()));
