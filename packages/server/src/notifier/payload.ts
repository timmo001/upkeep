/**
 * What a push says and who gets it, as pure functions: a device's categories
 * (a device with none stored gets every group but `live`, which is opt-in), the
 * group a held item belongs to, the payload of a notification, of a
 * take-back and of a Live Update, and what the running work adds up to.
 * Payloads are `@timmo001/groundwork-pwa/push`'s, so the service worker and
 * the Android shell read them as they read any app's.
 */
import type { HeldKind } from "@upkeep/api/held/Schema";
import type { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import type { Category, Notification } from "@upkeep/api/notifier/Schema";
import type { PushClose, PushPayload } from "@timmo001/groundwork-pwa/push";
import { DateTime, Duration, Match } from "effect";

/** What a device that never chose gets: everything but Live Updates, which it opts into. */
export const defaultCategories: ReadonlyArray<Category> = [
  "permissions",
  "decisions",
  "failures",
  "reports",
];

/** A notification with no category goes to every device. */
export const wants = (
  categories: ReadonlyArray<Category>,
  category: Category | undefined,
) => category === undefined || categories.includes(category);

export const categoryOfHeld = (kind: HeldKind): Category => {
  switch (kind) {
    case "permission":
      return "permissions";
    case "failure":
      return "failures";
    case "decision":
    case "review":
    case "output":
    case "wiki-change":
    case "unowned-session":
    case "asks-you":
    case "landing":
      return "decisions";
  }
};

/** How long a push stays worth showing: a prompt blocks an agent, so it goes stale sooner than a decision. */
export const worthShowingFor = (category: Category) =>
  category === "permissions" ? Duration.minutes(30) : Duration.hours(12);

/** The RPC the service worker calls to answer a held item from a button. */
export const answerTag = "held.answer";

const defaultTtl = Duration.hours(24);

/** How long the push service may hold a push for an offline device: until it expires, else a day. */
export const ttlSeconds = (notification: Notification, now: DateTime.Utc) =>
  notification.expires === undefined
    ? Duration.toSeconds(defaultTtl)
    : Math.max(
        0,
        Math.ceil(
          (DateTime.toEpochMillis(notification.expires) -
            DateTime.toEpochMillis(now)) /
            1000,
        ),
      );

/**
 * The notification as the service worker and the Android shell show it.
 * `expires` is when it closes, in Unix milliseconds: the shell reads it at the
 * top, the service worker in `data`, since the browser keeps only that with a
 * shown notification. Each action carries the answer sent in place, and falls
 * back to opening `link` when it can't.
 */
export const payloadOf = (notification: Notification) => {
  const link = notification.url ?? "./";
  const held = notification.held;

  const expires =
    notification.expires === undefined
      ? undefined
      : DateTime.toEpochMillis(notification.expires);

  const data = {
    ...(held !== undefined && { held }),
    ...(expires !== undefined && { expires: String(expires) }),
  } satisfies Record<string, string>;

  const actions =
    held === undefined || notification.actions === undefined
      ? []
      : notification.actions.map((action) => ({
          title: action.label,
          link,
          request: {
            path: answerTag,
            body: { held, choice: action.id },
          },
        }));

  return JSON.stringify({
    title: notification.title,
    body: notification.body,
    link,
    tag: notification.key,
    level: notification.urgent || notification.active ? "alert" : "passive",
    ...(expires !== undefined && { expires }),
    ...(actions.length > 0 && { actions }),
    ...(Object.keys(data).length > 0 && { data }),
  } satisfies PushPayload);
};

/** A push that takes the notification with this tag back, which shows nothing of its own. */
export const closePayload = (tag: string) =>
  JSON.stringify({ close: [tag] } satisfies PushClose);

/** The tag every Live Update shares, so each replaces the last. */
export const liveTag = "live";

export const keyOf = (item: LiveItem) =>
  Match.value(item).pipe(
    Match.tagsExhaustive({
      Session: (each) => `session:${each.session}`,
      Run: (each) => `run:${each.run}`,
      Check: (each) => `check:${each.check}`,
    }),
  );

/** A snapshot, then each change after it, applied in order, is the later snapshot. */
export const applyLive = (
  items: ReadonlyMap<string, LiveItem>,
  change: LiveChange,
): ReadonlyMap<string, LiveItem> => {
  const next = new Map(items);

  Match.value(change).pipe(
    Match.tagsExhaustive({
      Upsert: (each) => next.set(keyOf(each.item), each.item),
      Remove: (each) => next.delete(each.key),
    }),
  );

  return next;
};

/** What kind of work an item is while it's going now (a run on a step, an agent running or compacting); queued runs and idle agents and checks aren't. */
const workingAs = (item: LiveItem) =>
  Match.value(item).pipe(
    Match.tagsExhaustive({
      Run: (run) => (run.step !== undefined ? "run" : undefined),
      Session: (session) =>
        session.state === "running" || session.state === "compacting"
          ? "agent"
          : undefined,
      Check: () => undefined,
    }),
  );

export interface Running {
  readonly status: string;
  /** When the oldest of it began, in Unix milliseconds. */
  readonly started: number;
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** The agents and runs working now, and when the oldest of them began. */
export const countWorking = (items: Iterable<LiveItem>) => {
  let agents = 0;
  let runs = 0;
  let started = Number.POSITIVE_INFINITY;

  for (const item of items) {
    const kind = workingAs(item);

    if (kind === undefined) continue;

    if (kind === "agent") agents += 1;
    else runs += 1;

    started = Math.min(started, DateTime.toEpochMillis(item.since));
  }

  return { agents, runs, started };
};

/** What the running work adds up to in a line, or nothing when it's idle. */
export const runningOf = (items: Iterable<LiveItem>): Running | undefined => {
  const { agents, runs, started } = countWorking(items);

  if (agents + runs === 0) return undefined;

  const parts = [
    ...(agents > 0 ? [plural(agents, "agent", "agents")] : []),
    ...(runs > 0 ? [plural(runs, "run", "runs")] : []),
  ];

  return { status: `${parts.join(" and ")} working`, started };
};

/** The Live Update for running work: one notification that replaces itself and stays until it's closed. */
export const livePayload = (running: Running) =>
  JSON.stringify({
    title: "Upkeep",
    level: "passive",
    tag: liveTag,
    ongoing: {
      id: liveTag,
      status: running.status,
      started: running.started,
    },
  } satisfies PushPayload);
