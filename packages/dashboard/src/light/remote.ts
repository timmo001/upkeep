/**
 * Just ask's way to the server: only the services it calls, so a light phone
 * loads nothing of the dashboard's others.
 */
import * as Infra from "@upkeep/api/infra/Rpc";
import * as Requests from "@upkeep/api/requests/Rpc";
import { Layer } from "effect";
import { connect } from "../shell/connection.ts";
import type { Transport } from "../shell/contexts.ts";

const services = Layer.mergeAll(Infra.layerRemote, Requests.layerRemote);

export const remote = (server: string, token: string, transport?: Transport) =>
  connect(services, server, token, transport);

export type Remote = ReturnType<typeof remote>;
