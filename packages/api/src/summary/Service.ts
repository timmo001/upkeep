/**
 * The pushes the Daily summary is made from: what runs push, recorded as it
 * lands, what sessions add, and the webhooks' pushes by runs. The server
 * implements it in `server/src/summary/`.
 */
import { Context, type Effect } from "effect";
import type { Add, Landed, Pushed, Since } from "./Schema.ts";

export interface Interface {
  readonly add: (input: Add) => Effect.Effect<void>;
  readonly record: (input: Landed) => Effect.Effect<void>;
  readonly since: (input: Since) => Effect.Effect<Pushed>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/summary/Service",
) {}
