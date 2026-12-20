/**
 * The Log service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import { SearchQuery } from "../search.ts";
import {
  Day,
  DayFeed,
  Entry,
  NewEntry,
  Page,
  Pruned,
  RawLog,
  RawLogGone,
  RawRef,
  Read,
  Report,
  ReportList,
  ReportNotFound,
  ReportRef,
  Reports,
  Rollup,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("log.append", { payload: NewEntry, success: Entry }),
  Rpc.make("log.read", { payload: Read, success: Page }),
  Rpc.make("log.day", { payload: Day, success: DayFeed }),
  Rpc.make("log.rollUp", { payload: Day, success: Schema.Array(Rollup) }),
  Rpc.make("log.keepRaw", { payload: RawLog }),
  Rpc.make("log.raw", { payload: RawRef, success: RawLog, error: RawLogGone }),
  Rpc.make("log.prune", { success: Pruned }),
  Rpc.make("log.report", {
    payload: ReportRef,
    success: Report,
    error: ReportNotFound,
  }),
  Rpc.make("log.reports", {
    payload: Reports,
    success: ReportList,
  }),
  Rpc.make("log.tail", { payload: Read, success: Entry, stream: true }),
  Rpc.make("log.search", {
    payload: SearchQuery,
    success: Schema.Array(Entry),
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      append: (input) => call(client["log.append"](input)),
      read: (input) => call(client["log.read"](input)),
      day: (input) => call(client["log.day"](input)),
      rollUp: (input) => call(client["log.rollUp"](input)),
      keepRaw: (input) => call(client["log.keepRaw"](input)),
      raw: (input) => call(client["log.raw"](input)),
      prune: () => call(client["log.prune"]()),
      report: (input) => call(client["log.report"](input)),
      reports: (input) => call(client["log.reports"](input)),
      tail: (input) => stream(client["log.tail"](input)),
      search: (input) => call(client["log.search"](input)),
    });
  }),
);
