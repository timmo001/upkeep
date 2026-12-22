/**
 * The dashboard's way to the server: every service's `layerRemote` over
 * `connection.ts`. Areas run their calls on the one `ManagedRuntime` the shell
 * provides in `remoteContext`, never one of their own.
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
import * as Moves from "@upkeep/api/moves/Rpc";
import * as Notifier from "@upkeep/api/notifier/Rpc";
import * as Requests from "@upkeep/api/requests/Rpc";
import * as Runs from "@upkeep/api/runs/Rpc";
import * as Sessions from "@upkeep/api/sessions/Rpc";
import * as Wiki from "@upkeep/api/wiki/Rpc";
import * as Work from "@upkeep/api/work/Rpc";
import { Layer } from "effect";
import { connect } from "./connection.ts";
import type { Transport } from "./contexts.ts";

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
  Moves.layerRemote,
  Notifier.layerRemote,
  Requests.layerRemote,
  Runs.layerRemote,
  Sessions.layerRemote,
  Wiki.layerRemote,
  Work.layerRemote,
);

/** Every service, answered by the server at `server` with `token`. */
export const remote = (server: string, token: string, transport?: Transport) =>
  connect(services, server, token, transport);

export type Remote = ReturnType<typeof remote>;
