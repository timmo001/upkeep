/**
 * Property tests of the pure routing plan over generated thread and sent
 * message states: a reply with a held question always tries Held first;
 * nothing without a link goes anywhere but General; the targets keep the
 * order Held, session, work, coordinator, General; and General is always the
 * last resort, so no reply has nowhere to go.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import {
  aboutOf,
  plan,
  type RouteState,
  type SentRef,
  Target,
} from "./route.ts";

const sentSpec = gen.record({
  n: gen.int({ min: 0, max: 3 }),
  held: gen.option(gen.constantFrom("held_a", "held_b")),
  session: gen.option(gen.constantFrom("ses_a", "ses_b")),
  coordinator: gen.option(gen.constantFrom("upkeep", "kestrel")),
});

const stateSpec = gen.record({
  work: gen.option(gen.constantFrom("work_a", "work_b")),
  session: gen.option(gen.constantFrom("ses_t", "ses_u")),
  coordinator: gen.option(gen.constantFrom("machines", "groundwork")),
  /** Which of `open`, if any, the reply answers; -1 for none. */
  answers: gen.int({ min: -1, max: 3 }),
  answeredPlain: gen.bool(),
  open: gen.array(sentSpec, { maxLength: 3 }),
});

interface SentSpec {
  readonly n: number;
  readonly held: string | null | undefined;
  readonly session: string | null | undefined;
  readonly coordinator: string | null | undefined;
}

const asSent = (spec: SentSpec): SentRef => ({
  message: InboxMessageId.make(`msg_${spec.n}`),
  held: spec.held == null ? undefined : HeldId.make(spec.held),
  session: spec.session == null ? undefined : SessionId.make(spec.session),
  coordinator:
    spec.coordinator == null ? undefined : CoordinatorId.make(spec.coordinator),
});

const asState = (raw: {
  readonly work: string | null | undefined;
  readonly session: string | null | undefined;
  readonly coordinator: string | null | undefined;
  readonly answers: number;
  readonly answeredPlain: boolean;
  readonly open: ReadonlyArray<SentSpec>;
}): RouteState => {
  const open = raw.open.map(asSent);

  return {
    thread: {
      work: raw.work == null ? undefined : WorkId.make(raw.work),
      session: raw.session == null ? undefined : SessionId.make(raw.session),
      coordinator:
        raw.coordinator == null
          ? undefined
          : CoordinatorId.make(raw.coordinator),
    },
    answered: raw.answeredPlain
      ? { message: InboxMessageId.make("msg_plain") }
      : open[raw.answers],
    open,
  };
};

const rank = (target: Target) =>
  Target.match(target, {
    Held: () => 0,
    Session: () => 1,
    Work: () => 2,
    Coordinator: () => 3,
    General: () => 4,
  });

propTest(
  "a reply with a held question always tries Held first",
  property(stateSpec, (raw) => {
    const state = asState(raw);
    const targets = plan(state);
    const about = aboutOf(state);

    if (about?.held === undefined) {
      expect(targets.map(rank)).not.toContain(0);

      return;
    }

    expect(targets[0]).toEqual(
      Target.cases.Held.make({ held: about.held, message: about.message }),
    );
  }),
);

propTest(
  "nothing without a link goes anywhere but General",
  property(stateSpec, (raw) => {
    const bare: RouteState = {
      thread: {},
      answered: raw.answeredPlain
        ? { message: InboxMessageId.make("msg_plain") }
        : undefined,
      open: raw.open.map((spec): SentRef => ({
        message: InboxMessageId.make(`msg_${spec.n}`),
      })),
    };

    expect(plan(bare)).toEqual([Target.cases.General.make({})]);
  }),
);

propTest(
  "whoever wrote the message comes before the thread's links, unless Upkeep sent it",
  property(stateSpec, (raw) => {
    const state = asState(raw);
    const session = SessionId.make("ses_asker");
    const coordinator = CoordinatorId.make("asker");
    const today = plan(state);
    const asked = plan({ ...state, asker: { session, coordinator } });

    if (state.answered !== undefined) {
      expect(asked).toEqual(today);

      return;
    }

    const held = today.filter(Target.guards.Held);

    expect(asked).toEqual([
      ...held,
      Target.cases.Session.make({ session }),
      Target.cases.Coordinator.make({ coordinator }),
      ...today.slice(held.length),
    ]);
  }),
);

propTest(
  "the targets keep their order and always end on General",
  property(stateSpec, (raw) => {
    const ranks = plan(asState(raw)).map(rank);

    expect(ranks).toEqual(ranks.toSorted((a, b) => a - b));
    expect(new Set(ranks).size).toBe(ranks.length);
    expect(ranks.at(-1)).toBe(4);
  }),
);

propTest(
  "the thread's links decide when no question is in play",
  property(stateSpec, (raw) => {
    const state = asState({
      ...raw,
      answers: -1,
      answeredPlain: false,
      open: [],
    });

    const ranks = plan(state).map(rank);

    expect(ranks.includes(1)).toBe(state.thread.session !== undefined);
    expect(ranks.includes(2)).toBe(state.thread.work !== undefined);
    expect(ranks.includes(3)).toBe(state.thread.coordinator !== undefined);
  }),
);
