/**
 * What "Ask coordinator" asks the server: which coordinators there are, with
 * the one the item's repository routes to as `coordinators.route` says, and
 * the message put to the one picked, exactly as typing it in its chat would.
 */
import type * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, type RepoSlug } from "@upkeep/api/ids";
import type * as Sessions from "@upkeep/api/sessions/Service";
import { Effect } from "effect";
import { sayOrStart } from "../chat/deliver.ts";
import { sendTimeout } from "../chat/outbox.ts";
import { shareCoordinators } from "../shell/share.ts";
import type { Home } from "../shell/order.ts";

const general = CoordinatorId.make("general");

const answerBy = "10 seconds";

export interface Choices {
  readonly coordinators: ReadonlyArray<{
    readonly id: CoordinatorId;
    readonly name: string;
  }>;
  readonly suggested: CoordinatorId;
}

/** What's offered when nothing else can be known. */
export const generalOnly: Choices = {
  coordinators: [{ id: general, name: "General" }],
  suggested: general,
};

/** The active coordinators and the suggested one: General when nothing routes or the server can't say. */
export const choicesFor = (
  coordinators: Pick<Coordinators.Interface, "list" | "route">,
  repo: RepoSlug,
  home: Home,
): Effect.Effect<Choices> =>
  Effect.all(
    [
      coordinators.list().pipe(
        Effect.map((list) => shareCoordinators(list, home)),
        Effect.timeout(answerBy),
        Effect.catchCause(() => Effect.succeed([])),
      ),
      coordinators.route({ repo }).pipe(
        Effect.map((routed) => routed.coordinator),
        Effect.timeout(answerBy),
        Effect.catchCause(() => Effect.succeed(general)),
      ),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.map(([listed, routed]) => ({
      coordinators: listed.length === 0 ? generalOnly.coordinators : listed,
      suggested: listed.some((each) => each.id === routed) ? routed : general,
    })),
  );

export interface Deps {
  readonly get: Coordinators.Interface["get"];
  /** Only that it started matters, not the session it answers with. */
  readonly freshSession: (
    ...input: Parameters<Coordinators.Interface["freshSession"]>
  ) => Effect.Effect<
    unknown,
    Effect.Error<ReturnType<Coordinators.Interface["freshSession"]>>
  >;
  readonly say: Sessions.Interface["say"];
}

/** Says `text` to a coordinator, reading its session now, not when it was picked. */
export const send = (
  deps: Deps,
  message: {
    readonly to: CoordinatorId;
    readonly text: string;
    readonly key: string;
  },
) =>
  deps.get({ coordinator: message.to }).pipe(
    Effect.flatMap((coordinator) =>
      sayOrStart(
        coordinator.session,
        (session) =>
          deps.say({ key: message.key, session, text: message.text }),
        deps.freshSession({
          coordinator: message.to,
          handover: message.text,
          reason: "by-hand",
        }),
      ),
    ),
    Effect.timeout(sendTimeout),
  );
