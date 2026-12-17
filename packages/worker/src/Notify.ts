/**
 * Tells you when something new needs you: once a minute the worker reads
 * Upkeep's status, the Attention page, coordinator tasks and the Inbox
 * threads waiting on you, and runs its
 * `notify` command for each item it hasn't seen, pointing at the item's
 * dashboard page. Nothing is said for green runs, and the first read after a
 * start only records what's there, so a restart doesn't repeat old
 * notifications. Someone else's pull request joining Shepherd is a question
 * instead, with a button for each setting and Remove, which stays until you
 * answer it here or elsewhere. Each item has a kind, which the worker's
 * `notify.categories` turns on or off as each device's settings do, and closes
 * itself once that kind's time runs out.
 */
import { Client, type Api, Domain } from "@upkeep/api";
import { Clock, Config, Effect, FiberMap, Option, Ref, Schema } from "effect";
import { reason } from "./Failure";
import { run } from "./jobs/bump";
import * as Prompts from "./Prompts";
import * as Settings from "./settings";

/** Something to tell you about: who it is, what it says and its page. */
export interface Told {
  /** Its identity, so the same item isn't told twice. */
  readonly key: string;
  readonly title: string;
  /** Its dashboard page, relative to the dashboard. */
  readonly path: string;
  /** Its kind, which the settings turn on or off. */
  readonly category: Domain.NotificationCategory;
}

/** What needs you on the status, to tell. */
export const fromStatus = (item: Domain.NeedsYou): Told => ({
  key: `${item.kind}:${item.path}:${item.title}`,
  title: item.title,
  path: item.path,
  category: "attention",
});

/** The signals that put an item in Needs you, as its notification says them. */
const why = new Set<Domain.SignalKind>([
  "review-requested",
  "changes-requested",
  "unresolved",
  "new-comment",
  "mentioned",
  "ready",
]);

/**
 * The Attention page's Needs you items, to tell. Hidden items wait until they
 * change, and work items are left out while it isn't work time, as the
 * worker last said, but still count as seen, so they don't all arrive at once
 * when work starts; the Attention page has them then.
 */
export const fromAttention = (page: Domain.Attention) => {
  const needs = page.items.filter(
    (item) => item.section === "needs-you" && !item.hidden,
  );

  return {
    seen: needs.map((item) => `attention:${item.url}`),
    tell: needs
      .filter((item) => !(item.work && page.workTime === false))
      .map((item): Told => {
        const signals = item.signals
          .filter((signal) => why.has(signal.kind))
          .map((signal) => Domain.signalLabel(signal.kind));

        const reasons = signals.length > 0 ? signals : ["needs decision"];
        const number = item.number === null ? "" : `#${item.number}`;

        return {
          key: `attention:${item.url}`,
          title: `${item.repo}${number}: ${item.title} (${reasons.join(", ")})`,
          path: "attention",
          category: "attention",
        };
      }),
  };
};

/** The coordinator's tasks waiting on you, to tell. */
export const fromTasks = (
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<Told> =>
  tasks.flatMap((task): ReadonlyArray<Told> => {
    if (task.state !== "needs-you") return [];

    const summary = task.summary?.trim() ?? "";

    return [
      {
        key: `task:${task.id}`,
        title:
          summary === ""
            ? `Task needs you: ${task.title}`
            : `Task needs you: ${task.title} (${summary})`,
        path: `tasks/${encodeURIComponent(task.id)}`,
        category: "needsYouTasks",
      },
    ];
  });

/**
 * Inbox threads waiting on you, to tell. A new message in a waiting thread is
 * told again, as it's a new thing to answer. Told here, a thread has no
 * buttons, so it's one of the other Inbox messages.
 */
export const fromInbox = (
  waiting: ReadonlyArray<Api.InboxWaiting>,
): ReadonlyArray<Told> =>
  waiting.map((thread) => ({
    key: `inbox:${thread.pairing}:${thread.thread}:${thread.lastAt}`,
    title: `Inbox needs you: ${thread.subject}`,
    path: `threads/${encodeURIComponent(thread.thread)}`,
    category: "inboxMessages",
  }));

/** The items in `now` that weren't in `before`. */
export const fresh = (before: ReadonlySet<string>, now: ReadonlyArray<Told>) =>
  now.filter((item) => !before.has(item.key));

/** A command's arguments with `{title}` and `{url}` filled in. */
export const fill = (
  command: ReadonlyArray<string>,
  item: Told,
  dashboard: string,
) =>
  command.map((arg) =>
    arg
      .replaceAll("{title}", item.title)
      .replaceAll("{url}", `${dashboard.replace(/\/+$/, "")}/${item.path}`),
  );

/** How each kind is set: the worker's own `notify.categories`, else the defaults. */
export const rulesOf = (notify: Settings.Notify) =>
  notify.categories ?? Domain.defaultNotificationSettings;

const isExpireArg = (arg: string) =>
  arg === "-t" || arg.startsWith("--expire-time");

/**
 * A command's arguments with `{expire}` (milliseconds) and `{expireSeconds}`
 * filled in from a close time in minutes. `notify-send` without either, or
 * an expire time of its own, gets `--expire-time` after its name.
 */
export const withExpiry = (
  args: ReadonlyArray<string>,
  closeMinutes: number,
): ReadonlyArray<string> => {
  const ms = closeMinutes * 60_000;

  const placed = args.some(
    (arg) => arg.includes("{expire}") || arg.includes("{expireSeconds}"),
  );

  const filled = args.map((arg) =>
    arg
      .replaceAll("{expireSeconds}", String(ms / 1000))
      .replaceAll("{expire}", String(ms)),
  );

  const [program = "", ...rest] = filled;

  return placed ||
    program.split("/").at(-1) !== "notify-send" ||
    rest.some(isExpireArg)
    ? filled
    : [program, `--expire-time=${ms}`, ...rest];
};

/**
 * Where the dashboard's pages are: `dashboard`, `notify.dashboard`,
 * `$UPKEEP_DASHBOARD_URL`, else the server's address.
 */
export const dashboardOf = (settings: Settings.Settings) =>
  settings.dashboard !== undefined
    ? Effect.succeed(settings.dashboard)
    : settings.notify?.dashboard !== undefined
      ? Effect.succeed(settings.notify.dashboard)
      : Config.String("UPKEEP_DASHBOARD_URL").pipe(
          Config.orElse(() => Config.String("UPKEEP_SERVER")),
          Config.withDefault(""),
        );

/** A dashboard page's address, such as `runs/<id>`, or null with no dashboard set. */
export const dashboardPage = Effect.fnUntraced(function* (page: string) {
  const dashboard = yield* dashboardOf(yield* Settings.load());

  return dashboard === ""
    ? null
    : `${dashboard.replace(/\/+$/, "")}/${page.replace(/^\/+/, "")}`;
});

/** A button on a question, as the ask command gets it. */
export interface Action {
  readonly key: string;
  readonly label: string;
}

/** The buttons for someone else's pull request joining Shepherd. */
export const shepherdActions: ReadonlyArray<Action> = [
  { key: "hands-off", label: "Hands-off" },
  { key: "light", label: "Light" },
  { key: "standard", label: "Standard" },
  { key: "strict", label: "Strict" },
  { key: "remove", label: "Remove" },
];

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Union([Domain.ShepherdSetting, Schema.Literal("remove")]),
);

/** Someone else's pull request, as its question says it. */
export const shepherdQuestion = (
  pr: Domain.ShepherdPr,
): Told & { readonly body: string } => {
  const name =
    pr.number === null ? `${pr.repo} ${pr.branch}` : `${pr.repo}#${pr.number}`;

  return {
    key: `shepherd:${pr.id}`,
    title: `Shepherd: ${name}${pr.title === null ? "" : ` ${pr.title}`}`,
    body: "Someone else's pull request you pushed to. Shepherd looks after it at Strict until you pick a setting, or remove it.",
    path: "shepherd",
    // Told once with no buttons, it's a Needs you item; asked, a question
    category: "attention",
  };
};

/**
 * The ask command's arguments: `{title}`, `{body}` and `{url}` filled in,
 * and an argument that's exactly `{actions}` replaced by `action` for each
 * button.
 */
export const fillAsk = (
  ask: {
    readonly command: ReadonlyArray<string>;
    readonly action: ReadonlyArray<string>;
  },
  question: {
    readonly title: string;
    readonly body: string;
    readonly path: string;
  },
  actions: ReadonlyArray<Action>,
  dashboard: string,
) =>
  ask.command.flatMap((arg) =>
    arg === "{actions}"
      ? actions.flatMap((action) =>
          ask.action.map((part) =>
            part
              .replaceAll("{key}", action.key)
              .replaceAll("{label}", action.label),
          ),
        )
      : [
          arg
            .replaceAll("{title}", question.title)
            .replaceAll("{body}", question.body)
            .replaceAll(
              "{url}",
              `${dashboard.replace(/\/+$/, "")}/${question.path}`,
            ),
        ],
  );

/**
 * What a permission prompt's notification says, and where its buttons are
 * answered: the agent and what it wants in the title, then what it runs,
 * where, how far it reaches and why, a line each.
 */
export const promptQuestion = (
  prompt: NonNullable<Domain.NeedsYou["prompt"]>,
): Told & { readonly body: string } => ({
  key: `permission:${prompt.worker}:${prompt.id}`,
  title: `${prompt.title ?? "An agent"} wants ${Domain.promptWants(prompt)}`,
  body: [
    ...(prompt.command === null ? [] : [`Runs: ${prompt.command}`]),
    prompt.where === null
      ? `In ${prompt.directory} on ${prompt.worker}`
      : `Where: ${prompt.where}, on ${prompt.worker}`,
    ...(prompt.exposure === null ? [] : [prompt.exposure]),
    ...(prompt.reason === null ? [] : [`Why: ${prompt.reason}`]),
  ].join("\n"),
  path: "",
  category: "prompts",
});

/** The buttons for a permission prompt; Always is saved for its project only, and left out when nothing is saved. */
export const promptActions = (
  prompt: NonNullable<Domain.NeedsYou["prompt"]>,
): ReadonlyArray<Action> => {
  const choices = Prompts.choicesFor(
    Prompts.projectOf(prompt.directory),
    prompt.savesAlways,
  );

  return [
    { key: "once", label: choices.once },
    ...(choices.always === null
      ? []
      : [{ key: "always", label: choices.always }]),
    { key: "reject", label: choices.deny },
  ];
};

const decodePrompt = Schema.decodeUnknownOption(Domain.PromptDecision);

/**
 * Run the ask command, waiting for a button. Stopped, as when its question is
 * answered elsewhere or the worker stops, it gets SIGINT: `notify-send --wait`
 * closes its notification on that, but leaves it up when it's terminated.
 */
export const askRun = (program: string, args: ReadonlyArray<string>) =>
  run(program, args, {
    cwd: process.cwd(),
    trusted: "",
    killSignal: "SIGINT",
  });

/** How long a question closed without an answer waits before it's asked again. */
const askAgainMs = 30 * 60_000;

/**
 * Whether a question closed itself, as it stayed up for its whole close time,
 * give or take a few seconds, rather than being closed by you.
 */
export const expired = (
  startedAt: number,
  closedAt: number,
  closeMinutes: number,
) => closedAt - startedAt >= closeMinutes * 60_000 - 5_000;

/** The four polling sources `collector` deduplicates across passes. */
export interface CollectorSources {
  readonly status: Effect.Effect<
    { readonly needs: ReadonlyArray<Domain.NeedsYou> },
    unknown
  >;
  readonly attention: Effect.Effect<Domain.Attention, unknown>;
  readonly tasks: Effect.Effect<ReadonlyArray<Domain.Task>, unknown>;
  readonly inboxWaiting: Effect.Effect<
    ReadonlyArray<Api.InboxWaiting>,
    unknown
  >;
}

/**
 * Stateful collector for `status`, `attention`, `tasks` and `inbox`
 * notifications: records what's there on the first read (no restart spam),
 * returns only newly arrived items on later reads, and keeps prior state when
 * a source temporarily fails.
 */
export const collector = (sources: CollectorSources) =>
  Effect.gen(function* () {
    const statusSeen = yield* Ref.make<Option.Option<ReadonlySet<string>>>(
      Option.none(),
    );

    const attentionSeen = yield* Ref.make<Option.Option<ReadonlySet<string>>>(
      Option.none(),
    );

    const tasksSeen = yield* Ref.make<Option.Option<ReadonlySet<string>>>(
      Option.none(),
    );

    const inboxSeen = yield* Ref.make<Option.Option<ReadonlySet<string>>>(
      Option.none(),
    );

    /** What's new since the last read of one source, recording what's there. */
    const since = Effect.fnUntraced(function* (
      seen: Ref.Ref<Option.Option<ReadonlySet<string>>>,
      keys: ReadonlyArray<string>,
      tell: ReadonlyArray<Told>,
    ) {
      const before = yield* Ref.getAndSet(seen, Option.some(new Set(keys)));

      return Option.match(before, {
        onNone: (): ReadonlyArray<Told> => [],
        onSome: (value) => fresh(value, tell),
      });
    });

    const fromStatusNow = sources.status.pipe(
      Effect.flatMap((status) => {
        // A permission prompt is asked with buttons, or told once, by `make`
        const told = status.needs
          .filter((item) => item.prompt === undefined)
          .map(fromStatus);

        return since(
          statusSeen,
          told.map((item) => item.key),
          told,
        );
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't check what needs you", cause).pipe(
          Effect.as([]),
        ),
      ),
    );

    // A server older than the Attention page, or one with nothing collected
    // yet, leaves this quiet without stopping the status's notifications
    const fromAttentionNow = sources.attention.pipe(
      Effect.flatMap((page) => {
        const { seen, tell } = fromAttention(page);

        return since(attentionSeen, seen, tell);
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't check the Attention page", cause).pipe(
          Effect.as([]),
        ),
      ),
    );

    // A server older than coordinator tasks leaves this quiet without stopping
    // the other notifications
    const fromTasksNow = sources.tasks.pipe(
      Effect.flatMap((tasks) => {
        const told = fromTasks(tasks);

        return since(
          tasksSeen,
          told.map((item) => item.key),
          told,
        );
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't check coordinator tasks", cause).pipe(
          Effect.as([]),
        ),
      ),
    );

    // A server older than the Inbox's waiting threads leaves this quiet without
    // stopping the other notifications
    const fromInboxNow = sources.inboxWaiting.pipe(
      Effect.flatMap((waiting) => {
        const told = fromInbox(waiting);

        return since(
          inboxSeen,
          told.map((item) => item.key),
          told,
        );
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug(
          "Couldn't check the Inbox's waiting threads",
          cause,
        ).pipe(Effect.as([])),
      ),
    );

    return Effect.gen(function* () {
      return [
        ...(yield* fromStatusNow),
        ...(yield* fromAttentionNow),
        ...(yield* fromTasksNow),
        ...(yield* fromInboxNow),
      ];
    });
  });

/** A check to repeat: read the status and tell you what's new since the last one. */
export const make = Effect.gen(function* () {
  const client = yield* Client;

  const collect = yield* collector({
    status: client.work.status(),
    attention: client.work.attentionPage(),
    tasks: client.work.tasks(),
    inboxWaiting: client.work.inboxWaiting(),
  });

  // Each question waits on its own until you answer it, beside the checks
  const asking = yield* FiberMap.make<string>();
  const asked = yield* Ref.make<ReadonlySet<string>>(new Set());
  const closedAt = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const promptsAsked = yield* Ref.make<ReadonlySet<string>>(new Set());

  /**
   * A question closed without an answer: asked again later when you closed
   * it, and never again once it closed itself as its time ran out.
   */
  const closedWithout = (
    key: string,
    startedAt: number,
    closeMinutes: number,
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Ref.update(closedAt, (before) =>
          new Map(before).set(
            key,
            expired(startedAt, now, closeMinutes)
              ? Number.POSITIVE_INFINITY
              : now,
          ),
        ),
      ),
    );

  /**
   * Ask about someone else's pull request until you press a button, then
   * send the answer. Closed without one, it's asked again later.
   */
  const askShepherd = (
    ask: NonNullable<Settings.Notify["ask"]>,
    pr: Domain.ShepherdPr,
    dashboard: string,
    closeMinutes: number,
  ) =>
    Effect.gen(function* () {
      const question = shepherdQuestion(pr);

      const [program = "", ...args] = withExpiry(
        fillAsk(ask, question, shepherdActions, dashboard),
        closeMinutes,
      );

      const startedAt = yield* Clock.currentTimeMillis;
      const pressed = yield* askRun(program, args);

      const answer = decodeAnswer(pressed.trim());

      if (Option.isNone(answer))
        return yield* closedWithout(pr.id, startedAt, closeMinutes);

      yield* client.work.shepherdAnswer({
        params: { id: pr.id },
        payload: { answer: answer.value },
      });
      yield* Effect.logInfo(
        `Shepherd: you picked ${answer.value} for ${question.title}`,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Couldn't ask you about ${pr.repo}: ${reason(cause)}`,
        ).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            Ref.update(closedAt, (before) => new Map(before).set(pr.id, now)),
          ),
        ),
      ),
    );

  /**
   * Someone else's pull requests waiting for a setting: each asked about with
   * buttons when the settings have an ask command and questions on, else told
   * once as a Needs you item. One answered elsewhere stops being asked.
   */
  const shepherdNow = (notify: Settings.Notify, dashboard: string) =>
    Effect.gen(function* () {
      const waiting = (yield* client.work.shepherd()).prs.filter(
        (pr) => pr.confirm,
      );

      const ids = new Set(waiting.map((pr) => pr.id));
      const before = yield* Ref.get(asked);

      for (const id of before)
        if (!ids.has(id)) yield* FiberMap.remove(asking, id);

      yield* Ref.set(asked, ids);

      if (notify.ask === undefined) {
        // Told once each, without the first-read quiet, since each needs you
        return waiting
          .filter((pr) => !before.has(pr.id))
          .map((pr) => shepherdQuestion(pr));
      }

      const rule = rulesOf(notify).questions;

      if (!rule.on) return [];

      const now = yield* Clock.currentTimeMillis;
      const closed = yield* Ref.get(closedAt);

      for (const pr of waiting) {
        if (yield* FiberMap.has(asking, pr.id)) continue;

        if (now - (closed.get(pr.id) ?? 0) < askAgainMs) continue;

        yield* FiberMap.run(
          asking,
          pr.id,
          askShepherd(notify.ask, pr, dashboard, rule.closeMinutes),
          { onlyIfMissing: true },
        );
      }

      return [];
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't check Shepherd's pull requests", cause).pipe(
          Effect.as([]),
        ),
      ),
    );

  /**
   * The permission prompts waiting on you: each asked about with Allow once,
   * Always and Deny when the settings have an ask command, else told once.
   * One answered elsewhere stops being asked, which closes its question.
   */
  const promptsNow = (notify: Settings.Notify, dashboard: string) =>
    Effect.gen(function* () {
      const waiting = (yield* client.work.status()).needs.flatMap((item) =>
        item.prompt === undefined ? [] : [item.prompt],
      );

      const keyed = waiting.map(
        (prompt) => [promptQuestion(prompt).key, prompt] as const,
      );

      const ids = new Set(keyed.map(([key]) => key));
      const before = yield* Ref.get(promptsAsked);

      for (const key of before)
        if (!ids.has(key)) yield* FiberMap.remove(asking, key);

      yield* Ref.set(promptsAsked, ids);

      if (notify.ask === undefined)
        return keyed
          .filter(([key]) => !before.has(key))
          .map(([, prompt]) => promptQuestion(prompt));

      const rule = rulesOf(notify).prompts;

      if (!rule.on) return [];

      const now = yield* Clock.currentTimeMillis;
      const closed = yield* Ref.get(closedAt);

      for (const [key, prompt] of keyed) {
        if (yield* FiberMap.has(asking, key)) continue;

        if (now - (closed.get(key) ?? 0) < askAgainMs) continue;

        yield* FiberMap.run(
          asking,
          key,
          askPrompt(notify.ask, prompt, dashboard, rule.closeMinutes),
          { onlyIfMissing: true },
        );
      }

      return [];
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't check the permission prompts", cause).pipe(
          Effect.as([]),
        ),
      ),
    );

  /** Ask about one prompt until you press a button, then answer it. */
  const askPrompt = (
    ask: NonNullable<Settings.Notify["ask"]>,
    prompt: NonNullable<Domain.NeedsYou["prompt"]>,
    dashboard: string,
    closeMinutes: number,
  ) =>
    Effect.gen(function* () {
      const question = promptQuestion(prompt);

      const [program = "", ...args] = withExpiry(
        fillAsk(ask, question, promptActions(prompt), dashboard),
        closeMinutes,
      );

      const startedAt = yield* Clock.currentTimeMillis;
      const pressed = yield* askRun(program, args);

      const decision = decodePrompt(pressed.trim());

      if (Option.isNone(decision))
        return yield* closedWithout(question.key, startedAt, closeMinutes);

      yield* client.work.answerPrompt({
        payload: {
          worker: prompt.worker,
          session: prompt.session,
          id: prompt.id,
          decision: decision.value,
        },
      });
      yield* Effect.logInfo(
        `Permission: you picked ${decision.value} for ${question.title}`,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Couldn't ask you about ${prompt.id}: ${reason(cause)}`,
        ).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            Ref.update(closedAt, (before) =>
              new Map(before).set(promptQuestion(prompt).key, now),
            ),
          ),
        ),
      ),
    );

  return Effect.gen(function* () {
    const settings = yield* Settings.load();

    if (settings.notify === undefined) return;

    const notify = settings.notify;
    const rules = rulesOf(notify);

    const dashboard = yield* dashboardOf(settings);

    // What's off is still read, so it counts as seen and doesn't all arrive
    // once it's turned on
    const told = [
      ...(yield* collect),
      ...(yield* shepherdNow(notify, dashboard)),
      ...(yield* promptsNow(notify, dashboard)),
    ].filter((item) => rules[item.category].on);

    if (told.length === 0) return;

    for (const item of told) {
      const [program = "", ...args] = withExpiry(
        fill(notify.command, item, dashboard),
        rules[item.category].closeMinutes,
      );

      yield* run(program, args, { cwd: process.cwd(), trusted: "" }).pipe(
        Effect.andThen(Effect.logInfo(`Told you: ${item.title}`)),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't tell you ${item.title}: ${reason(cause)}`,
          ),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't check what needs you", cause),
    ),
  );
});
