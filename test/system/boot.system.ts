/**
 * The harness's own check: the server and both workers boot, and the
 * server's store has the baseline's generation marker. The area suites
 * (`runs`, `agents`, `steps`) build on this from wave 2.
 */
import { choice, expect, test } from "@anomaly/tear/mbt";
import { schemaGeneration } from "@upkeep/api/infra/Schema";
import { decodeServer, hosts, links, services } from "./harness.ts";

type Act = { env: { kind: "advance"; by: { ms: number } } };

export default test<Act>({
  id: "boot",
  maxSteps: 1,
  hosts: hosts(),
  services,
  links,
  // One step, so the check runs once everything has booted
  choices: () => [choice<Act>({ env: { kind: "advance", by: { ms: 1 } } })],
  check(w) {
    const server = decodeServer(w.snapshots["server"]);

    expect(server.generation, "baseline-generation").toEqual(schemaGeneration);
  },
});
