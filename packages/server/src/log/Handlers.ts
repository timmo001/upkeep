/**
 * The Log service's RPC handlers: each tag checks the caller's scope, then
 * calls `Log.Service`. Reading is open to every scope; appending and keeping
 * raw logs to workers, the plugin and the CLI (server services call the
 * service directly); rolling up to the dashboard, CLI, plugin and workers, and
 * pruning to those but the plugin.
 */
import { type Interface, Service } from "@upkeep/api/log/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const writers = requireScope("worker", "plugin", "cli");
const operators = requireScope("dashboard", "cli", "worker");
const operatorsAndAgents = requireScope("dashboard", "cli", "plugin", "worker");

const using = <A>(build: (log: Interface) => A) =>
  Effect.gen(function* () {
    return build(yield* Service);
  });

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "log.append",
    using((log) => (input) => Effect.andThen(writers, log.append(input))),
  ),
  ServerRpcs.toLayerHandler(
    "log.read",
    using((log) => log.read),
  ),
  ServerRpcs.toLayerHandler(
    "log.day",
    using((log) => log.day),
  ),
  ServerRpcs.toLayerHandler(
    "log.rollUp",
    using(
      (log) => (input) => Effect.andThen(operatorsAndAgents, log.rollUp(input)),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "log.keepRaw",
    using((log) => (input) => Effect.andThen(writers, log.keepRaw(input))),
  ),
  ServerRpcs.toLayerHandler(
    "log.raw",
    using((log) => log.raw),
  ),
  ServerRpcs.toLayerHandler(
    "log.prune",
    using((log) => () => Effect.andThen(operators, log.prune())),
  ),
  ServerRpcs.toLayerHandler(
    "log.report",
    using((log) => log.report),
  ),
  ServerRpcs.toLayerHandler(
    "log.reports",
    using((log) => log.reports),
  ),
  ServerRpcs.toLayerHandler(
    "log.tail",
    using((log) => log.tail),
  ),
  ServerRpcs.toLayerHandler(
    "log.search",
    using((log) => log.search),
  ),
);
