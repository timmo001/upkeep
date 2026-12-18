/**
 * The dashboard's way to the server: every service's `layerRemote` over
 * Effect RPC on HTTP at `rpcPath`, with the NDJSON serialization so streams
 * arrive as they're written, and the page's token as the bearer. Areas run
 * their calls on the one `ManagedRuntime` the shell provides in
 * `remoteContext`, never one of their own.
 */
import * as Automations from "@upkeep/api/automations/Rpc";
import * as Checks from "@upkeep/api/checks/Rpc";
import * as Coordinators from "@upkeep/api/coordinators/Rpc";
import * as GitHub from "@upkeep/api/github/Rpc";
import * as Held from "@upkeep/api/held/Rpc";
import * as Inbox from "@upkeep/api/inbox/Rpc";
import * as Infra from "@upkeep/api/infra/Rpc";
import * as Live from "@upkeep/api/live/Rpc";
import * as Log from "@upkeep/api/log/Rpc";
import * as Machines from "@upkeep/api/machines/Rpc";
import * as Notifier from "@upkeep/api/notifier/Rpc";
import { rpcPath } from "@upkeep/api/protocol";
import * as Runs from "@upkeep/api/runs/Rpc";
import * as Sessions from "@upkeep/api/sessions/Rpc";
import * as Wiki from "@upkeep/api/wiki/Rpc";
import * as Work from "@upkeep/api/work/Rpc";
import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";

/** Where the page keeps its token once it's paired. */
export const tokenKey = "upkeep.token";

const services = Layer.mergeAll(
  Automations.layerRemote,
  Checks.layerRemote,
  Coordinators.layerRemote,
  GitHub.layerRemote,
  Held.layerRemote,
  Inbox.layerRemote,
  Infra.layerRemote,
  Live.layerRemote,
  Log.layerRemote,
  Machines.layerRemote,
  Notifier.layerRemote,
  Runs.layerRemote,
  Sessions.layerRemote,
  Wiki.layerRemote,
  Work.layerRemote,
);

/** Every service, answered by the server at `server` with `token`. */
export const remote = (server: string, token: string) =>
  ManagedRuntime.make(
    services.pipe(
      Layer.provide(
        RpcClient.layerProtocolHttp({
          url: new URL(rpcPath, server).href,
          transformClient: HttpClient.mapRequest(
            HttpClientRequest.bearerToken(token),
          ),
        }),
      ),
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(FetchHttpClient.layer),
    ),
  );

export type Remote = ReturnType<typeof remote>;
