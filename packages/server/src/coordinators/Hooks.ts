/**
 * The hooks that break the cycle between Coordinators and the services that
 * need it: Sessions wakes and starts coordinator sessions, and Wiki lists a
 * coordinator's pages, but both need Coordinators, so neither can be a
 * dependency of its layer. This is a registry the later parts fill in when
 * their layers build. Until then waking only logs, there are no pages and a
 * fresh session fails with `NoRunner`.
 */
import type { CoordinatorId, SessionId, WikiPath } from "@upkeep/api/ids";
import type { FreshSession } from "@upkeep/api/coordinators/Schema";
import * as Log from "@upkeep/api/log/Service";
import {
  type LinkFailed,
  NoRunner,
  type Session,
} from "@upkeep/api/sessions/Schema";
import { Context, Effect, Layer, Ref } from "effect";

export interface Wake {
  readonly coordinator: CoordinatorId;
  readonly reason: "handover" | "ask" | "reply";
  readonly message: string;
}

export interface StartFresh {
  readonly coordinator: CoordinatorId;
  readonly handover: string;
  readonly reason: FreshSession["reason"];
  readonly replaces?: SessionId;
}

interface SessionsImpl {
  readonly wake: (w: Wake) => Effect.Effect<void>;
  readonly startFresh: (
    s: StartFresh,
  ) => Effect.Effect<Session, NoRunner | LinkFailed>;
}

type WikiPages = (c: CoordinatorId) => Effect.Effect<ReadonlyArray<WikiPath>>;

export class CoordinatorHooks extends Context.Service<
  CoordinatorHooks,
  {
    readonly registerWiki: (pages: WikiPages) => Effect.Effect<void>;
    readonly registerSessions: (impl: SessionsImpl) => Effect.Effect<void>;
    readonly wikiPages: (
      c: CoordinatorId,
    ) => Effect.Effect<ReadonlyArray<WikiPath>>;
    readonly wake: (w: Wake) => Effect.Effect<void>;
    readonly startFresh: (
      s: StartFresh,
    ) => Effect.Effect<Session, NoRunner | LinkFailed>;
  }
>()("@upkeep/server/coordinators/Hooks") {}

export const layer = Layer.effect(
  CoordinatorHooks,
  Effect.gen(function* () {
    const log = yield* Log.Service;
    const wiki = yield* Ref.make<WikiPages | undefined>(undefined);
    const sessions = yield* Ref.make<SessionsImpl | undefined>(undefined);

    const wikiPages = Effect.fn("CoordinatorHooks.wikiPages")(function* (
      c: CoordinatorId,
    ) {
      const pages = yield* Ref.get(wiki);

      return pages ? yield* pages(c) : [];
    });

    const wake = Effect.fn("CoordinatorHooks.wake")(function* (w: Wake) {
      const impl = yield* Ref.get(sessions);

      if (impl) return yield* impl.wake(w);

      yield* log.append({
        kind: "system",
        text: `Couldn't wake ${w.coordinator}: sessions aren't running`,
        notable: true,
        level: "warn",
        coordinator: w.coordinator,
      });
    });

    const startFresh = Effect.fn("CoordinatorHooks.startFresh")(function* (
      s: StartFresh,
    ) {
      const impl = yield* Ref.get(sessions);

      if (impl) return yield* impl.startFresh(s);

      return yield* new NoRunner({});
    });

    return CoordinatorHooks.of({
      registerWiki: (pages) => Ref.set(wiki, pages),
      registerSessions: (impl) => Ref.set(sessions, impl),
      wikiPages,
      wake,
      startFresh,
    });
  }),
);
