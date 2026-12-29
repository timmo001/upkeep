/**
 * Everything the server answers over RPC, as one group behind the
 * `Authenticated` middleware. The dashboard, CLI and plugin call it over the
 * server's RPC route; workers call the same group over their channel.
 */
import { RpcGroup } from "effect/rpc";
import { Authenticated } from "./auth.ts";
import { Rpcs as Automations } from "./automations/Rpc.ts";
import { Rpcs as Checks } from "./checks/Rpc.ts";
import { Rpcs as Coordinators } from "./coordinators/Rpc.ts";
import { Rpcs as GitHub } from "./github/Rpc.ts";
import { Rpcs as Held } from "./held/Rpc.ts";
import { Rpcs as Inbox } from "./inbox/Rpc.ts";
import { Rpcs as Infra } from "./infra/Rpc.ts";
import { Rpcs as Live } from "./live/Rpc.ts";
import { Rpcs as Log } from "./log/Rpc.ts";
import { Rpcs as Machines } from "./machines/Rpc.ts";
import { Rpcs as Moves } from "./moves/Rpc.ts";
import { Rpcs as Notifier } from "./notifier/Rpc.ts";
import { Rpcs as Requests } from "./requests/Rpc.ts";
import { Rpcs as Runs } from "./runs/Rpc.ts";
import { Rpcs as Sessions } from "./sessions/Rpc.ts";
import { Rpcs as Summary } from "./summary/Rpc.ts";
import { Rpcs as Wiki } from "./wiki/Rpc.ts";
import { Rpcs as Work } from "./work/Rpc.ts";

export class ServerRpcs extends RpcGroup.make()
  .merge(
    Coordinators,
    Work,
    Sessions,
    Moves,
    Machines,
    Automations,
    Runs,
    Held,
    Log,
    Live,
    Checks,
    Wiki,
    Inbox,
    GitHub,
    Notifier,
    Infra,
    Requests,
    Summary,
  )
  .middleware(Authenticated) {}
