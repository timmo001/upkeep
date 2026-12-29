/**
 * The merged server group keeps every domain's RPCs: a tag two domains share
 * would silently replace one of them.
 */
import { expect, test } from "bun:test";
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
import { ServerRpcs } from "./server.ts";
import { Rpcs as Sessions } from "./sessions/Rpc.ts";
import { Rpcs as Summary } from "./summary/Rpc.ts";
import { Rpcs as Wiki } from "./wiki/Rpc.ts";
import { Rpcs as Work } from "./work/Rpc.ts";

const groups = {
  automations: Automations,
  checks: Checks,
  coordinators: Coordinators,
  github: GitHub,
  held: Held,
  inbox: Inbox,
  infra: Infra,
  live: Live,
  log: Log,
  machines: Machines,
  moves: Moves,
  notifier: Notifier,
  requests: Requests,
  runs: Runs,
  sessions: Sessions,
  summary: Summary,
  wiki: Wiki,
  work: Work,
};

test("every domain's RPCs are in the server group, under the domain's prefix", () => {
  const tags = Object.entries(groups).flatMap(([domain, group]) =>
    [...group.requests.keys()].map((tag) => {
      expect(tag.startsWith(`${domain}.`)).toBe(true);

      return tag;
    }),
  );

  expect(new Set(tags).size).toBe(tags.length);
  expect([...ServerRpcs.requests.keys()].toSorted()).toEqual(tags.toSorted());
});
