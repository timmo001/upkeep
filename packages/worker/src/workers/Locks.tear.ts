/**
 * A Tear model of how a check-in judges workers queued on a shared `flock`
 * lock (`Locks.lockVerdict`). Workers join the queue, the first in line takes
 * the lock when it's free, its command runs under its own `timeout` or none,
 * goes quiet or busy, and finishes. A waiter is never stuck and is told its
 * true place in the queue. The holder is stuck only past its own timeout or
 * while using no CPU, and its holding time counts from when it took the lock,
 * never from when it started waiting. A session in no queue is left to the
 * usual check-in.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { lockVerdict, type LockQueue } from "./Locks";
import type { CheckInVerdict } from "./Watch";

type Who = "a" | "b" | "c";

type Op =
  | { op: "join"; who: Who }
  | { op: "take"; boundMinutes: number | null }
  | { op: "finish" }
  | { op: "setBusy"; busy: boolean }
  | { op: "advance"; ms: number };

const everyone: ReadonlyArray<Who> = ["a", "b", "c"];
const path = "/tmp/opencode/upkeep-tear-browser.lock";
const folderOf = (who: Who) => `/worktrees/worker-${who}`;

interface Holder {
  readonly who: Who;
  readonly joinedAt: number;
  readonly takenAt: number;
  readonly boundMillis: number | null;
}

interface App {
  now: number;
  /** Waiting, in the order they joined, with when each joined. */
  waiting: Array<{ readonly who: Who; readonly joinedAt: number }>;
  holder: Holder | null;
  busy: boolean;
}

interface Seen {
  readonly who: Who;
  readonly verdict: CheckInVerdict | null;
}

interface Snap {
  readonly now: number;
  readonly waiting: ReadonlyArray<Who>;
  readonly holder: Holder | null;
  readonly busy: boolean;
  readonly seen: ReadonlyArray<Seen>;
}

/** The queue as `readLocks` reads it from /proc. */
const queueOf = (app: App): LockQueue => ({
  path,
  holder:
    app.holder === null
      ? null
      : {
          folder: folderOf(app.holder.who),
          since: app.holder.takenAt,
          boundMillis: app.holder.boundMillis,
          busy: app.busy,
        },
  waiters: app.waiting.map((waiter) => ({
    folder: folderOf(waiter.who),
    since: waiter.joinedAt,
    boundMillis: null,
    busy: false,
  })),
});

const lock = host<App, Op, null, Snap>({
  open: () => ({ now: 1_000_000, waiting: [], holder: null, busy: true }),
  act: (app, a) => {
    switch (a.op) {
      case "join":
        if (
          app.holder?.who !== a.who &&
          !app.waiting.some((waiter) => waiter.who === a.who)
        )
          app.waiting.push({ who: a.who, joinedAt: app.now });

        return null;

      case "take": {
        const next = app.waiting.shift();

        if (app.holder === null && next !== undefined) {
          app.holder = {
            who: next.who,
            joinedAt: next.joinedAt,
            takenAt: app.now,
            boundMillis:
              a.boundMinutes === null ? null : a.boundMinutes * 60_000,
          };
          app.busy = true;
        } else if (next !== undefined) {
          app.waiting.unshift(next);
        }

        return null;
      }

      case "finish":
        app.holder = null;

        return null;

      case "setBusy":
        app.busy = a.busy;

        return null;

      case "advance":
        app.now += a.ms;

        return null;
    }
  },
  observe: (app) => ({
    now: app.now,
    waiting: app.waiting.map((waiter) => waiter.who),
    holder: app.holder,
    busy: app.busy,
    seen: everyone.map((who) => ({
      who,
      verdict: lockVerdict([queueOf(app)], folderOf(who), app.now),
    })),
  }),
});

const minutes = (millis: number) => Math.max(0, Math.round(millis / 60_000));

export default test<Op, null, { lock: typeof lock }>({
  id: "worker-check-in-locks",
  maxSteps: 30,
  hosts: { lock },
  state: () => null,
  choices(): Choice<Op>[] {
    return [
      ...everyone.map((who) => choice<Op>({ op: "join", who }, 2)),
      choice<Op>({ op: "take", boundMinutes: 4 }, 2),
      choice<Op>({ op: "take", boundMinutes: null }),
      choice<Op>({ op: "finish" }),
      choice<Op>({ op: "setBusy", busy: false }),
      choice<Op>({ op: "setBusy", busy: true }),
      choice<Op>({ op: "advance", ms: 60_000 }, 2),
      choice<Op>({ op: "advance", ms: 3 * 60_000 }),
    ];
  },
  act(w, a) {
    w.hosts.lock.send(a);
  },
  check(w) {
    const snap = w.snapshots.lock;

    for (const { who, verdict } of snap.seen) {
      const place = snap.waiting.indexOf(who);

      // A queued waiter is waiting, never stuck, and told its true place
      if (place !== -1) {
        assert(
          verdict !== null && !verdict.stuck,
          "queued-waiter-never-stuck",
          `waiter ${who} got ${JSON.stringify(verdict)}`,
        );
        assert(
          verdict?.status.includes(
            `${place + 1} of ${snap.waiting.length} in the queue`,
          ) === true,
          "waiter-told-its-place",
          `waiter ${who} at ${place + 1} of ${snap.waiting.length} told ${verdict?.status}`,
        );
      } else if (snap.holder?.who === who) {
        const held = snap.now - snap.holder.takenAt;
        const bound = snap.holder.boundMillis;
        const stalled = (bound !== null && held > bound) || !snap.busy;

        // The holder is stuck only past its own timeout or using no CPU
        assert(
          verdict?.stuck === stalled,
          "holder-stuck-only-when-stalled",
          `holder ${who} held ${held}ms (bound ${bound}, busy ${snap.busy}) got ${JSON.stringify(verdict)}`,
        );

        // Holding counts from taking the lock, not from joining the queue
        assert(
          verdict?.status.includes(`for ${minutes(held)} min`) === true,
          "holding-time-from-taking-the-lock",
          `holder ${who} took it ${minutes(held)} min ago (joined ${minutes(snap.now - snap.holder.joinedAt)} min ago): ${verdict?.status}`,
        );
      } else {
        assert(
          verdict === null,
          "outside-the-queue-left-alone",
          `${who} isn't queued but got ${JSON.stringify(verdict)}`,
        );
      }
    }
  },
});
