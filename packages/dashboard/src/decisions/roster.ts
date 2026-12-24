/**
 * The coordinators' names and the handovers they haven't read, followed once
 * per view, one row at a time: the Needs-you column and the Decisions sheet
 * both list handovers beside the held items, so both follow them here rather
 * than each keeping its own copy of the same stream.
 */
import {
  CoordinatorChange,
  type Message,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import { Effect, Fiber, Stream } from "effect";
import type { ReactiveController, ReactiveControllerHost } from "lit";
import { follow, type Following, stop } from "../live/support.ts";
import type { Remote } from "../shell/remote.ts";

/** A handover a coordinator hasn't read. */
export const isHandover = (message: Message) =>
  message.kind === "handover" && !message.read && message.state === "open";

export class Roster implements ReactiveController {
  names: ReadonlyMap<CoordinatorId, string> = new Map();
  retired: ReadonlySet<CoordinatorId> = new Set();
  handovers: ReadonlyArray<Message> = [];

  private following: Following | undefined;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  hostDisconnected() {
    this.stop();
  }

  stop() {
    stop(this.following);
    this.following = undefined;
  }

  nameOf = (id: CoordinatorId) => this.names.get(id) ?? id;
  stateOf = (id: CoordinatorId) =>
    this.retired.has(id) ? "retired" : "active";

  /** The names and unread handovers, then each change to them; a dropped stream is followed again. */
  start(remote: Remote) {
    this.stop();
    this.following = follow(remote, this.watch(), () => undefined);
  }

  private set(
    change: Partial<Pick<Roster, "names" | "retired" | "handovers">>,
  ) {
    Object.assign(this, change);
    this.host.requestUpdate();
  }

  private watch() {
    const changed = (change: CoordinatorChange) =>
      CoordinatorChange.match(change, {
        Coordinator: ({ coordinator }) => {
          const retired = new Set(this.retired);

          if (coordinator.state === "retired") retired.add(coordinator.id);
          else retired.delete(coordinator.id);

          this.set({
            names: new Map(this.names).set(coordinator.id, coordinator.name),
            retired,
          });
        },
        Message: ({ message }) => {
          const at = this.handovers.findIndex((each) => each.id === message.id);

          if (!isHandover(message)) {
            if (at !== -1)
              this.set({
                handovers: this.handovers.filter((_, i) => i !== at),
              });

            return;
          }

          this.set({
            handovers:
              at === -1
                ? [message, ...this.handovers]
                : this.handovers.with(at, message),
          });
        },
      });

    return Effect.gen({ self: this }, function* () {
      const coordinators = yield* Coordinators.Service;

      const following = yield* Effect.forkScoped(
        coordinators
          .changes()
          .pipe(
            Stream.runForEach((change) => Effect.sync(() => changed(change))),
          ),
        { startImmediately: true },
      );

      const list = yield* coordinators.list();

      const unread = yield* Effect.forEach(
        list.filter((each) => each.state === "active"),
        (each) =>
          coordinators
            .messages({ coordinator: each.id, unreadOnly: true })
            .pipe(Effect.orElseSucceed((): ReadonlyArray<Message> => [])),
        { concurrency: "unbounded" },
      );

      this.set({
        names: new Map(list.map((each) => [each.id, each.name])),
        retired: new Set(
          list.flatMap((each) => (each.state === "retired" ? [each.id] : [])),
        ),
        handovers: unread.flat().filter(isHandover),
      });

      yield* Fiber.join(following);
    });
  }
}
