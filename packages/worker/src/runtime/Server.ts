/**
 * The worker's end of `ServerRpcs`. `ServerClient` is the raw client, whose
 * transport failures stay typed (`RpcClientError`), for the runtime's own
 * calls (hello, claim, heartbeat, progress, finish), which retry them.
 * `layerServerServices` is every domain's `layerRemote` over the same
 * protocol, for steps, where a dropped link is a defect. They share the one
 * protocol: Effect RPC's request ids are global, so clients don't collide.
 */
import { layerRemote as automations } from "@upkeep/api/automations/Rpc";
import { layerRemote as checks } from "@upkeep/api/checks/Rpc";
import { layerRemote as coordinators } from "@upkeep/api/coordinators/Rpc";
import { layerRemote as github } from "@upkeep/api/github/Rpc";
import { layerRemote as held } from "@upkeep/api/held/Rpc";
import { layerRemote as inbox } from "@upkeep/api/inbox/Rpc";
import { layerRemote as infra } from "@upkeep/api/infra/Rpc";
import { layerRemote as live } from "@upkeep/api/live/Rpc";
import { layerRemote as log } from "@upkeep/api/log/Rpc";
import { layerRemote as machines } from "@upkeep/api/machines/Rpc";
import { layerRemote as notifier } from "@upkeep/api/notifier/Rpc";
import { layerRemote as runs } from "@upkeep/api/runs/Rpc";
import { ServerRpcs } from "@upkeep/api/server";
import { layerRemote as sessions } from "@upkeep/api/sessions/Rpc";
import { layerRemote as summary } from "@upkeep/api/summary/Rpc";
import { layerRemote as wiki } from "@upkeep/api/wiki/Rpc";
import { layerRemote as work } from "@upkeep/api/work/Rpc";
import { Context, Layer } from "effect";
import { RpcClient } from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";

export class ServerClient extends Context.Service<
  ServerClient,
  RpcClient.FromGroup<typeof ServerRpcs, RpcClientError>
>()("@upkeep/worker/runtime/Server/ServerClient") {}

/** The raw client over whichever `RpcClient.Protocol` the link provides. */
export const layerClient = Layer.effect(
  ServerClient,
  RpcClient.make(ServerRpcs),
);

/** Every domain's remote service, for the steps. */
export const layerServerServices = Layer.mergeAll(
  automations,
  checks,
  coordinators,
  github,
  held,
  inbox,
  infra,
  live,
  log,
  machines,
  notifier,
  runs,
  sessions,
  summary,
  wiki,
  work,
);

export type ServerServices = Layer.Success<typeof layerServerServices>;
