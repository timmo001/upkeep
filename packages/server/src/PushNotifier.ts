/**
 * Decides what the phone is told and when: diffs Upkeep's state (what needs
 * you, coordinator tasks, OpenCode sessions on every machine and the paired
 * Plannotator Inboxes' waiting threads) against what it has already sent, and
 * sends urgent pushes, with answer-in-place buttons where a question is small,
 * and Live Updates for work in progress. What it has on the phone is kept in
 * the store, and a notification whose item has gone is taken back, even when
 * it went while the server was down. Each push has a kind, which goes only to
 * the devices whose notification settings have it on, and carries when that
 * device closes it. The diff is pure so Tear can drive it.
 */
import type {
  PushAction,
  PushClose,
  PushPayload,
} from "@timmo001/groundwork-pwa/push";
import { Domain, type Api } from "@upkeep/api";
import {
  Clock,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Struct,
} from "effect";
import { Chats } from "./Chat";
import { Inbox } from "./Inbox";
import { Push, type SendOptions } from "./Push";
import { Store, type StoredPushSubscription } from "./Store";

/**
 * One push to send: its payload, how urgently the push service delivers it,
 * and its kind, which each device's settings let through or not. A push that
 * takes notifications back has no kind, and reaches every phone.
 */
export interface Outgoing {
  readonly payload: PushPayload | PushClose;
  readonly urgency: "high" | "normal";
  readonly category: Domain.NotificationCategory | null;
}

/** A thread waiting on the person, with its detail once it has been read. */
export interface WaitingThread {
  readonly item: Api.InboxWaiting;
  readonly thread: Schema.Json | null;
}

/** Everything one pass looks at. */
export interface Snapshot {
  readonly needs: ReadonlyArray<Domain.NeedsYou>;
  readonly tasks: ReadonlyArray<Domain.Task>;
  readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
  /** Machines that couldn't be asked, so their sessions say nothing this pass. */
  readonly offline: ReadonlySet<string>;
  readonly waiting: ReadonlyArray<WaitingThread>;
  /** Inbox pairings that didn't answer, so their threads say nothing this pass. */
  readonly unanswered: ReadonlySet<string>;
}

/**
 * An urgent notification on the phone: what it was last sent for, and the
 * machine or Inbox it's about, whose silence doesn't take it back.
 */
export interface Shown {
  readonly keys: ReadonlySet<string>;
  readonly from: string | null;
}

/** What's on the phone. */
export interface Seen {
  /** Urgent notifications, by tag. */
  readonly shown: ReadonlyMap<string, Shown>;
  readonly tasks: ReadonlyMap<string, { title: string; digest: string }>;
  readonly workers: ReadonlyMap<
    string,
    { title: string; digest: string; machine: string }
  >;
}

export const emptySeen: Seen = {
  shown: new Map(),
  tasks: new Map(),
  workers: new Map(),
};

const SeenJson = Schema.fromJsonString(
  Schema.Struct({
    shown: Schema.Array(
      Schema.Struct({
        tag: Schema.String,
        keys: Schema.Array(Schema.String),
        from: Schema.NullOr(Schema.String),
      }),
    ),
    tasks: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        digest: Schema.String,
      }),
    ),
    workers: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        digest: Schema.String,
        machine: Schema.String,
      }),
    ),
  }),
);

const encodeSeenJson = Schema.encodeSync(SeenJson);
const decodeSeenJson = Schema.decodeUnknownOption(SeenJson);

/** What's on the phone, as the store keeps it. */
export const encodeSeen = (seen: Seen): string =>
  encodeSeenJson({
    shown: [...seen.shown].map(([tag, { keys, from }]) => ({
      tag,
      keys: [...keys],
      from,
    })),
    tasks: [...seen.tasks].map(([id, task]) => ({ id, ...task })),
    workers: [...seen.workers].map(([id, worker]) => ({ id, ...worker })),
  });

/** What's on the phone from the store, or none when it can't be read. */
export const decodeSeen = (text: string): Option.Option<Seen> =>
  decodeSeenJson(text).pipe(
    Option.map((json): Seen => ({
      shown: new Map(
        json.shown.map(({ tag, keys, from }) => [
          tag,
          { keys: new Set(keys), from },
        ]),
      ),
      tasks: new Map(
        json.tasks.map(({ id, title, digest }) => [id, { title, digest }]),
      ),
      workers: new Map(
        json.workers.map(({ id, title, digest, machine }) => [
          id,
          { title, digest, machine },
        ]),
      ),
    })),
  );

const permissionThreadPrefix = "Permission prompts: ";

const sessionLink = (machine: string, session: string) =>
  `?session=${encodeURIComponent(session)}&machine=${encodeURIComponent(machine)}`;

const clip = (text: string, length = 300) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

/** Whether an Inbox thread is the one the worker posts beside a permission prompt. */
export const isPermissionThread = (item: Api.InboxWaiting) =>
  item.subject.startsWith(permissionThreadPrefix);

const inboxTag = (item: Api.InboxWaiting) =>
  `inbox:${item.pairing}:${item.thread}`;

export const inboxKey = (item: Api.InboxWaiting) =>
  `${inboxTag(item)}:${item.lastAt}`;

export const promptKey = (prompt: { worker: string; id: string }) =>
  `prompt:${prompt.worker}:${prompt.id}`;

type Prompt = NonNullable<Domain.NeedsYou["prompt"]>;

const answerPrompt = (prompt: Prompt, decision: Domain.PromptDecision) => ({
  path: "api/status/prompts/answer",
  body: {
    worker: prompt.worker,
    session: prompt.session,
    id: prompt.id,
    decision,
  },
});

/** The push for a permission prompt, with Allow, Always (when saved) and Reject. */
export const promptPayload = (
  prompt: Prompt,
): PushPayload & { readonly tag: string } => {
  const parts = [
    clip(prompt.command ?? Domain.promptWants(prompt)),
    prompt.where,
    prompt.exposure,
  ].filter((part): part is string => part !== null && part.trim() !== "");

  return {
    title: prompt.title ?? "Permission prompt",
    body: clip(parts.join(" · ")),
    tone: "warning",
    level: "alert",
    tag: promptKey(prompt),
    link: sessionLink(prompt.worker, prompt.session),
    actions: [
      { title: "Allow", request: answerPrompt(prompt, "once") },
      ...(prompt.savesAlways
        ? [{ title: "Always", request: answerPrompt(prompt, "always") }]
        : []),
      { title: "Reject", request: answerPrompt(prompt, "reject") },
    ],
  };
};

const ThreadDetail = Schema.Struct({
  thread: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        questions: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              key: Schema.String,
              kind: Schema.String,
              prompt: Schema.String,
              state: Schema.String,
              message_id: Schema.optionalKey(Schema.String),
              choices: Schema.optionalKey(Schema.Array(Schema.Unknown)),
            }),
          ),
        ),
      }),
    ),
  }),
});

const decodeThreadDetail = Schema.decodeUnknownOption(ThreadDetail);

interface OpenQuestion {
  readonly messageId: string;
  readonly key: string;
  readonly kind: string;
  readonly prompt: string;
  readonly labels: ReadonlyArray<string> | null;
}

/** The questions in a thread that still wait for an answer, oldest first. */
export const openQuestions = (
  thread: Schema.Json | null,
): ReadonlyArray<OpenQuestion> => {
  if (thread === null) return [];

  const decoded = decodeThreadDetail(thread);

  if (Option.isNone(decoded)) return [];

  return decoded.value.thread.messages.flatMap((message) =>
    (message.questions ?? [])
      .filter(
        (question) =>
          question.kind !== "action" &&
          (question.state === "open" || question.state === "picked"),
      )
      .map((question) => ({
        messageId: question.message_id ?? message.id,
        key: question.key,
        kind: question.kind,
        prompt: question.prompt,
        labels: Option.match(decodePlainChoices(question.choices ?? []), {
          onNone: () => null,
          onSome: (choices) => choices.map((each) => each.label),
        }),
      })),
  );
};

/** A text choice, which may carry notes but no picture. */
const PlainChoice = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  recommended: Schema.optionalKey(Schema.Boolean),
  settled: Schema.optionalKey(Schema.Boolean),
  pros: Schema.optionalKey(Schema.Array(Schema.String)),
  cons: Schema.optionalKey(Schema.Array(Schema.String)),
});

const decodePlainChoices = Schema.decodeUnknownOption(
  Schema.Array(PlainChoice),
  { onExcessProperty: "error" },
);

const replyAction = (path: string, body: Schema.JsonObject): PushAction => ({
  title: "Reply",
  reply: { placeholder: "Write a reply", field: "text" },
  request: { path, body },
});

/**
 * The buttons an Inbox thread's notification answers in place with: the
 * choices of one small single-choice question, a reply for one text question
 * or a plain message, and none when it's too big for a notification.
 */
export const inboxActions = (
  item: Api.InboxWaiting,
  thread: Schema.Json | null,
): ReadonlyArray<PushAction> => {
  const path = `api/inbox/pairings/${encodeURIComponent(item.pairing)}/quick-answer`;
  const questions = openQuestions(thread);

  if (questions.length === 0)
    return [replyAction(path, { thread: item.thread })];

  const [question] = questions;

  if (questions.length > 1 || question === undefined) return [];

  const target = {
    thread: item.thread,
    messageId: question.messageId,
    questionKey: question.key,
  };

  if (question.kind === "text") return [replyAction(path, target)];

  if (question.kind === "multi" || question.kind === "action") return [];

  const { labels } = question;

  if (labels === null || labels.length < 1 || labels.length > 3) return [];

  const choices = labels.map((label): PushAction => ({
    title: label,
    request: { path, body: { ...target, choice: label } },
  }));

  return labels.length <= 2 ? [...choices, replyAction(path, target)] : choices;
};

const inboxPayload = (
  waiting: WaitingThread,
): PushPayload & { readonly tag: string } => {
  const { item, thread } = waiting;
  const [question] = openQuestions(thread);
  const body = question?.prompt ?? item.preview ?? undefined;
  const actions = inboxActions(item, thread);

  return {
    title: item.subject,
    ...(body !== undefined && body.trim() !== "" && { body: clip(body) }),
    tone: "accent",
    level: "alert",
    tag: inboxTag(item),
    link: `threads/${item.thread}`,
    ...(actions.length > 0 && { actions }),
  };
};

/**
 * An Inbox thread's kind: a question answered from the notification's
 * buttons, or any other thread waiting on you, such as a plain message or a
 * question too big for a notification.
 */
export const inboxCategory = (
  waiting: WaitingThread,
): Domain.NotificationCategory =>
  openQuestions(waiting.thread).length > 0 &&
  inboxActions(waiting.item, waiting.thread).length > 0
    ? "questions"
    : "inboxMessages";

const isWorkerSession = (session: Api.ChatSessionSummary) =>
  !session.isCoordinator && !session.archived && session.title.trim() !== "";

export interface Diff {
  readonly seen: Seen;
  readonly sends: ReadonlyArray<Outgoing>;
}

/**
 * What to send for the state of things now, against what was sent before:
 * each new or changed item once, and one push that takes back the urgent
 * notifications whose items have all gone, unless they came from a machine
 * or Inbox that couldn't be asked. Urgent pushes are never for Attention
 * items, and Live Updates never for Upkeep's own job runs.
 */
export const diff = (seen: Seen, snapshot: Snapshot): Diff => {
  const sends: Array<Outgoing> = [];
  const shown = new Map<string, Shown>();

  // Several items can share a tag, such as skill changes, and the phone shows
  // the latest; the tag stays up while any of them is still there
  const urgent = (
    key: string,
    payload: PushPayload & { readonly tag: string },
    category: Domain.NotificationCategory,
    from: string | null = null,
  ) => {
    const now = shown.get(payload.tag);

    if (now?.keys.has(key) === true) return;

    shown.set(payload.tag, {
      keys: new Set([...(now?.keys ?? []), key]),
      from,
    });

    if (seen.shown.get(payload.tag)?.keys.has(key) === true) return;

    sends.push({ payload, urgency: "high", category });
  };

  const prompts = snapshot.needs.flatMap((item) =>
    item.prompt === undefined ? [] : [item.prompt],
  );

  for (const item of snapshot.needs) {
    if (item.prompt !== undefined || item.title.trim() === "") continue;

    urgent(
      `needs:${item.kind}:${item.path}:${item.at}`,
      {
        title: item.title,
        tone: "warning",
        level: "alert",
        tag: `needs:${item.kind}:${item.path}`,
        ...(item.path !== "" && { link: item.path }),
      },
      "attention",
    );
  }

  for (const prompt of prompts)
    urgent(promptKey(prompt), promptPayload(prompt), "prompts");

  for (const task of snapshot.tasks) {
    if (task.state !== "needs-you" || task.title.trim() === "") continue;

    urgent(
      `task:${task.id}:${task.updatedAt}`,
      {
        title: task.title,
        ...(task.summary !== null &&
          task.summary.trim() !== "" && { body: clip(task.summary) }),
        tone: "warning",
        level: "alert",
        tag: `task:${task.id}`,
        link: `tasks/${task.id}`,
      },
      "needsYouTasks",
    );
  }

  for (const session of snapshot.sessions) {
    if (
      session.state !== "blocked" ||
      session.title.trim() === "" ||
      session.archived ||
      prompts.some(
        (prompt) =>
          prompt.worker === session.machine && prompt.session === session.id,
      )
    )
      continue;

    urgent(
      `blocked:${session.machine}:${session.id}:${session.stateSince}`,
      {
        title: session.title,
        body:
          session.taskTitle === null
            ? "Waiting on a question"
            : `Task: ${session.taskTitle}`,
        tone: "warning",
        level: "alert",
        tag: `blocked:${session.machine}:${session.id}`,
        link: sessionLink(session.machine, session.id),
      },
      "blockedSessions",
      `machine:${session.machine}`,
    );
  }

  for (const waiting of snapshot.waiting) {
    if (isPermissionThread(waiting.item)) continue;

    urgent(
      inboxKey(waiting.item),
      inboxPayload(waiting),
      inboxCategory(waiting),
      `inbox:${waiting.item.pairing}`,
    );
  }

  const quiet = new Set([
    ...[...snapshot.offline].map((machine) => `machine:${machine}`),
    ...[...snapshot.unanswered].map((pairing) => `inbox:${pairing}`),
  ]);

  const close: Array<string> = [];

  for (const [tag, before] of seen.shown) {
    if (shown.has(tag)) continue;

    // A machine or Inbox that couldn't be asked says nothing, so its
    // notifications stay until it answers
    if (before.from !== null && quiet.has(before.from)) {
      shown.set(tag, before);
      continue;
    }

    close.push(tag);
  }

  if (close.length > 0)
    sends.push({ payload: { close }, urgency: "normal", category: null });

  const tasks = new Map<string, { title: string; digest: string }>();

  for (const task of snapshot.tasks) {
    if (task.state !== "working" || task.title.trim() === "") continue;

    const body = task.summary?.trim() ? task.summary : undefined;
    const digest = `${task.title}\n${body ?? ""}`;
    const before = seen.tasks.get(task.id);

    tasks.set(task.id, { title: task.title, digest });

    if (before?.digest === digest) continue;

    sends.push({
      urgency: "normal",
      category: "runningTasks",
      payload: {
        title: task.title,
        ...(body !== undefined && { body: clip(body) }),
        link: `tasks/${task.id}`,
        ongoing: {
          id: `task:${task.id}`,
          status: "Working",
          started: task.createdAt,
        },
      },
    });
  }

  for (const [id, before] of seen.tasks) {
    if (tasks.has(id)) continue;

    const task = snapshot.tasks.find((each) => each.id === id);

    sends.push({
      urgency: "normal",
      category: "runningTasks",
      payload: {
        title: before.title,
        ongoing: {
          id: `task:${id}`,
          status: task?.state ?? "removed",
          done: true,
          cancel: true,
        },
      },
    });
  }

  const workers = new Map<
    string,
    { title: string; digest: string; machine: string }
  >();

  for (const session of snapshot.sessions) {
    if (session.state !== "working" || !isWorkerSession(session)) continue;

    const id = `worker:${session.machine}:${session.id}`;

    const body = session.taskTitle
      ? `Task: ${session.taskTitle}`
      : session.repo;

    const digest = `${session.title}\n${body ?? ""}`;

    workers.set(id, { title: session.title, digest, machine: session.machine });

    if (seen.workers.get(id)?.digest === digest) continue;

    sends.push({
      urgency: "normal",
      category: "runningWorkers",
      payload: {
        title: session.title,
        ...(body !== null && body !== undefined && { body }),
        link: sessionLink(session.machine, session.id),
        ongoing: { id, status: "Working", started: session.stateSince },
      },
    });
  }

  for (const [id, before] of seen.workers) {
    if (workers.has(id)) continue;

    // A machine that couldn't be asked says nothing, so its work isn't ended
    if (snapshot.offline.has(before.machine)) {
      workers.set(id, before);
      continue;
    }

    sends.push({
      urgency: "normal",
      category: "runningWorkers",
      payload: {
        title: before.title,
        ongoing: { id, status: "Done", done: true, cancel: true },
      },
    });
  }

  return { seen: { shown, tasks, workers }, sends };
};

/**
 * What's there at the very first look, with nothing kept from before,
 * learned without telling anyone, so the phone isn't flooded with old news.
 */
export const seed = (snapshot: Snapshot): Seen =>
  diff(emptySeen, snapshot).seen;

/**
 * How a push is delivered. The push service keeps trying an urgent push for
 * an hour, a Live Update's progress for two minutes, as a later one replaces
 * it, and whatever takes a notification back for a day, as a missed one leaves
 * it up. A close goes to the phone app only: a browser shows its own "updated
 * in the background" notice for a push that leaves nothing on screen.
 */
export const deliveryOf = ({ payload, urgency }: Outgoing): SendOptions =>
  "close" in payload
    ? { urgency, ttl: 86_400, platforms: ["android"] }
    : {
        urgency,
        ttl:
          payload.ongoing?.cancel === true
            ? 86_400
            : urgency === "high"
              ? 3600
              : 120,
      };

/** A device with push, and what it's notified about. */
export interface Device {
  readonly client: string;
  readonly platform: StoredPushSubscription["client"]["platform"];
  readonly settings: Domain.NotificationSettings;
}

/** A push as it goes out: what it carries, and how and to whom it's sent. */
export interface Addressed {
  readonly payload: PushPayload | PushClose;
  readonly options: SendOptions;
}

const minuteMs = 60_000;

const expiring = (payload: PushPayload, expires: number): PushPayload =>
  Struct.assign(payload, {
    data: { ...payload.data, expires: String(expires) },
  });

/**
 * Who gets a push, and when it closes itself on each. A kind goes only to the
 * devices that have it on, carrying in `data.expires` (Unix milliseconds)
 * when that device's close time runs out, which the phone app times it out
 * by and the browser closes it by; devices with the same close time share one
 * push, which the push service gives up on once it would arrive expired. A
 * Live Update that ends goes to the devices that have its kind on and every
 * phone, where ending one that isn't there shows nothing, already expired, so
 * it closes at once rather than waiting on a timer. A push that takes
 * notifications back goes to every phone.
 */
export const addressed = (
  outgoing: Outgoing,
  devices: ReadonlyArray<Device>,
  now: number,
): ReadonlyArray<Addressed> => {
  const { payload, category } = outgoing;
  const options = deliveryOf(outgoing);

  if ("close" in payload || category === null) return [{ payload, options }];

  if (payload.ongoing?.cancel === true) {
    const clients = devices.flatMap((device) =>
      device.settings[category].on || device.platform === "android"
        ? [device.client]
        : [],
    );

    return clients.length === 0
      ? []
      : [{ payload: expiring(payload, now), options: { ...options, clients } }];
  }

  const byClose = new Map<number, Array<string>>();

  for (const { client, settings } of devices) {
    const rule = settings[category];

    if (rule.on)
      byClose.set(rule.closeMinutes, [
        ...(byClose.get(rule.closeMinutes) ?? []),
        client,
      ]);
  }

  return [...byClose].map(([minutes, clients]) => ({
    payload: expiring(payload, now + minutes * minuteMs),
    options: {
      ...options,
      ttl: Math.min(options.ttl ?? minutes * 60, minutes * 60),
      clients,
    },
  }));
};

/** The parts of the server's state a pass reads, as the store announces them. */
const topics: ReadonlySet<string> = new Set([
  "inbox",
  "tasks",
  "plannotator",
  "sessions",
  "workers",
  "runs",
  "skills",
  "releases",
]);

const tickEvery = Duration.seconds(15);
const settle = Duration.millis(300);

/**
 * Sends the phone what needs you and what's under way, and takes back what
 * no longer does. What's on the phone is kept in the store, so a restart
 * neither repeats a push nor misses taking one back; with nothing kept, the
 * first look only learns what's there. `status` is Upkeep's one status, as
 * `Server.status` gives it.
 */
export const layer = (status: Effect.Effect<Domain.Status, never, Store>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* Store;
      const push = yield* Push;
      const inbox = yield* Inbox;
      const chats = yield* Chats;
      const changes = yield* store.subscribe;

      const kept = yield* store.pushSeen().pipe(
        Effect.map(Option.flatMap(decodeSeen)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't read what's on the phone", cause).pipe(
            Effect.as(Option.none<Seen>()),
          ),
        ),
      );

      const seen = yield* Ref.make(kept);
      const saved = yield* Ref.make(Option.map(kept, encodeSeen));

      const read = (before: Option.Option<Seen>) =>
        Effect.gen(function* () {
          const { needs } = yield* status.pipe(
            Effect.provideService(Store, store),
          );

          const tasks = yield* store.tasks().pipe(Effect.orDie);
          const listed = yield* chats.listAllSessions({});
          const { threads, unanswered } = yield* inbox.waiting;

          // A thread's detail is read only to send it, which the first look doesn't
          const sent = (item: Api.InboxWaiting) =>
            Option.match(before, {
              onNone: () => true,
              onSome: (value) =>
                value.shown.get(inboxTag(item))?.keys.has(inboxKey(item)) ===
                true,
            });

          const waiting = yield* Effect.forEach(
            threads,
            (item) =>
              sent(item) || isPermissionThread(item)
                ? Effect.succeed({ item, thread: null })
                : inbox
                    .read(
                      item.pairing,
                      `/threads/${encodeURIComponent(item.thread)}`,
                    )
                    .pipe(
                      Effect.map((thread) => ({ item, thread })),
                      Effect.orElseSucceed(() => ({ item, thread: null })),
                    ),
            { concurrency: 4 },
          );

          return {
            needs,
            tasks,
            sessions: listed.sessions,
            offline: new Set(
              listed.machines
                .filter((machine) => !machine.online)
                .map((machine) => machine.machine),
            ),
            waiting,
            unanswered,
          } satisfies Snapshot;
        });

      const pass = Effect.gen(function* () {
        const before = yield* Ref.get(seen);
        const snapshot = yield* read(before);

        const next = Option.match(before, {
          onNone: () => ({ seen: seed(snapshot), sends: [] }),
          onSome: (value) => diff(value, snapshot),
        });

        yield* Ref.set(seen, Option.some(next.seen));

        if (next.sends.length > 0) {
          const subscriptions = yield* push.subscriptions;
          const settings = yield* store.notificationSettings();
          const now = yield* Clock.currentTimeMillis;

          const devices = subscriptions.map(({ client }): Device => ({
            client: client.id,
            platform: client.platform,
            settings:
              settings.get(client.id) ?? Domain.defaultNotificationSettings,
          }));

          yield* Effect.forEach(
            next.sends.flatMap((outgoing) => addressed(outgoing, devices, now)),
            ({ payload, options }) => push.send(payload, options),
            { discard: true },
          );
        }

        // Kept once sent, so a restart between the two repeats a push rather
        // than missing one
        const text = encodeSeen(next.seen);

        if (Option.getOrUndefined(yield* Ref.get(saved)) === text) return;

        yield* store.setPushSeen(text);
        yield* Ref.set(saved, Option.some(text));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't work out what to push", cause),
        ),
      );

      // Waits for a change that matters or the next tick, whichever is first
      const nextChange = Effect.gen(function* () {
        const deadline =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(tickEvery);

        while (true) {
          const now = yield* Clock.currentTimeMillis;

          if (now >= deadline) return;

          const batch = yield* PubSub.takeAll(changes).pipe(
            Effect.timeoutOption(Duration.millis(deadline - now)),
          );

          if (Option.isNone(batch)) return;

          if (batch.value.some((change) => topics.has(change.topic))) {
            yield* Effect.sleep(settle);
            // Bursty writes coalesce into this one pass
            yield* PubSub.takeAll(changes).pipe(
              Effect.timeoutOption(Duration.millis(1)),
            );

            return;
          }
        }
      });

      yield* Effect.gen(function* () {
        yield* pass;

        while (true) {
          yield* nextChange;
          yield* pass;
        }
      }).pipe(Effect.forkScoped);
    }),
  );

export const PushNotifier = { layer };
