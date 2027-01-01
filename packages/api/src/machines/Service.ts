/**
 * The Machines service: connected workers, their capabilities and where work
 * is placed. `hello` is the server side of a worker's handshake, called on
 * each new connection with the machine its login named. The server
 * implements it in `server/src/machines/`, beside the channel's server end.
 */
import { Context, type Effect, type Stream } from "effect";
import type { MachineId } from "../ids.ts";
import type {
  Hello,
  Machine,
  MachineLoad,
  MachineNotFound,
  MachineRef,
  NoMachine,
  PlaceRequest,
  ProtocolMismatch,
  SetName,
  SetPlacement,
  Welcome,
  WrongMachine,
} from "./Schema.ts";

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Machine>>;
  readonly get: (input: MachineRef) => Effect.Effect<Machine, MachineNotFound>;
  /** Records the connection; refuses another protocol, or a hello naming another machine than its login. */
  readonly hello: (
    input: Hello,
  ) => Effect.Effect<Welcome, ProtocolMismatch | WrongMachine>;
  readonly setPlacement: (
    input: SetPlacement,
  ) => Effect.Effect<Machine, MachineNotFound>;
  /** Sets or clears the name people see for a machine. */
  readonly setName: (input: SetName) => Effect.Effect<Machine, MachineNotFound>;
  /**
   * Picks a connected machine for a run's step or a session. `live` counts
   * each machine's live sessions; a call over RPC has none, and no options.
   */
  readonly place: (
    input: PlaceRequest,
    live?: ReadonlyMap<MachineId, number>,
    options?: PlaceOptions,
  ) => Effect.Effect<MachineId, NoMachine>;
  /** Gives back a reservation whose session didn't start; nothing from anywhere but the server. */
  readonly release: (machine: MachineId) => Effect.Effect<void>;
  /** Forgets a machine that has gone for good. */
  readonly forget: (input: MachineRef) => Effect.Effect<void, MachineNotFound>;
  /** Takes the calling machine's load; nothing from anywhere but its own worker's channel. */
  readonly reportLoad: (input: MachineLoad) => Effect.Effect<void>;
  /** Every machine, at once and then whenever something a page shows changes. */
  readonly changes: () => Stream.Stream<ReadonlyArray<Machine>>;
}

export interface PlaceOptions {
  /** A session is about to start there, so it counts against the machine for a while. */
  readonly reserve?: boolean;
  /** For a question that starts no work: any capable machine, however loaded or held back. */
  readonly anyLoad?: boolean;
  /** The agents at work or starting on each machine: one at its limit takes no more. Left out, no limit applies. */
  readonly atWork?: ReadonlyMap<MachineId, number>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/machines/Service",
) {}
