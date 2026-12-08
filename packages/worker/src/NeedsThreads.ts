/**
 * Keeps a Plannotator Inbox thread for each Needs you item, on the worker
 * with `needs` in its settings. Once a minute it reads the items from the
 * server. A new one gets an agent of its own, briefed with the item, which
 * opens a thread the way the `interview` skill opens one, or replies in the
 * one a heal's agent already opened. Your reply there resumes that agent. A
 * settled item's thread is archived, and one that comes back resumes the
 * agent to say so in the same thread.
 */
import { Client, type Domain } from "@upkeep/api";
import { Clock, Effect, Option, Ref, Schedule, Schema } from "effect";
import { reason } from "./Failure";
import { runningHere, unreadReply } from "./InboxReplies";
import { createSession, signed } from "./jobs/agent";
import { run } from "./jobs/bump";
import { threadName } from "./jobs/fix";
import * as Settings from "./settings";

/** How long before an item whose agent opened no thread is tried again. */
const retryMillis = 60 * 60 * 1000;

/** A session's `upkeep://` link, carrying its directory and title as the dashboard's does. */
const link = (session: Domain.EntrySession) =>
  `upkeep://open/${encodeURIComponent(session.session)}?${new URLSearchParams({
    directory: session.directory,
    title: session.title,
  }).toString()}`;

/** A session's threads, newest activity first, as `read_thread` lists them. */
const Threads = Schema.fromJsonString(
  Schema.Struct({
    threads: Schema.Array(Schema.Struct({ thread_id: Schema.String })),
  }),
);

/** Whether the item is an agent waiting on a permission prompt. */
const isPrompt = (item: Domain.NeedsThread) =>
  item.key.startsWith("needs:permission:");

/** The item as the agent reads it, with what settles it. */
const brief = (item: Domain.NeedsThread) => {
  const { entry } = item;

  return [
    `- What: ${entry.title}`,
    ...(entry.detail === null ? [] : [`- Detail: ${entry.detail}`]),
    ...(entry.job === null ? [] : [`- Job: ${entry.job}`]),
    ...(entry.run === null
      ? []
      : [`- Run: ${entry.run} (read it with \`upkeep log ${entry.run}\`)`]),
    `- First raised ${new Date(entry.firstAt).toISOString()}, last ${new Date(entry.lastAt).toISOString()}${entry.count > 1 ? `, ${entry.count} times` : ""}`,
    ...(entry.session === null
      ? []
      : isPrompt(item)
        ? [
            `- An agent is waiting on a permission prompt in session ${entry.session.session}, in ${entry.session.directory} on ${entry.session.worker}. You can't answer it yourself: only ${entry.session.worker}'s OpenCode can, since the session is still running there.`,
            `- Open here link: ${link(entry.session)} (opens the session from any machine whose Herdr lists the machine ${entry.session.worker} runs on, in that machine's Herdr)`,
            `- On ${entry.session.worker} itself: \`opencode2 --session ${entry.session.session}\``,
          ]
        : [
            `- The agent that left it worked in session ${entry.session.session}, in ${entry.session.directory} on ${entry.session.worker}. They can open it with ${link(entry.session)}.`,
          ]),
  ].join("\n");
};

/**
 * How a permission prompt's message opens: with the way to answer it, so
 * nothing waits on a reply first, and one question after it.
 */
const prompting = (item: Domain.NeedsThread) =>
  isPrompt(item)
    ? [
        "This item is a permission prompt, which only the person can answer. Open your message with the Open here link and the `opencode2 --session` command from the item below, each as a plain line of its own they can click or copy, before the context. Don't ask whether to dismiss it or look at it first.",
        "Then ask one question only: whether to dismiss the item once they've answered the prompt themselves, or leave it. Upkeep dismisses it by itself once the prompt is answered or gone, so there's nothing to run when they choose to dismiss it. Don't use `upkeep dismiss` for it: a run it links is the one its agent works for, which answering the prompt doesn't settle.",
      ]
    : [];

/**
 * How a question reads, as the `interview` skill writes one: what each choice
 * means goes above the card, and the card itself stays short.
 */
const asking =
  "Write each question the way the `interview` skill does: what's being decided, then each choice under a plain heading of its own with a line or two on what it means, above the `:::question` block. In the block, keep each choice's label to a few words with nothing after it, put your recommendation only on the `Recommended:` line, the same words as its label, with the reason on a `Why:` line, and don't repeat it in the question.";

/** What settles an item, for the agent to do once they've decided. */
const settling = [
  "Look things up before you ask: `upkeep status`, `upkeep runs`, `upkeep log <run>` and `upkeep jobs`, or Upkeep's MCP tools.",
  "Settle it only as they decide, with `upkeep unpark <job>`, `upkeep run <job>` or `upkeep dismiss <run>`. Upkeep archives the thread by itself once the item no longer needs them.",
  "Don't change any files in this folder, and don't commit or push here.",
].join(" ");

/** What a new item's agent is told. */
const openPrompt = (item: Domain.NeedsThread) =>
  [
    "Upkeep has something that needs the person, and you're the agent that settles it with them in the Plannotator Inbox. Nobody asked you in a chat: you start the conversation.",
    "Load the `plannotator` and `interview` skills. Open the way `interview` says: they read it cold, away from the terminal, so say that Upkeep raised it and why, what happened, where it stands and what they can do.",
    `First list this project's threads (read_thread with no id and asked_by "anyone") for one about the same work, such as one the agent that left it already opened. If there is one, reply in it with that context instead of opening another. Otherwise start a new thread once you've read what happened. ${threadName} Upkeep's own title for the item, below, often doesn't say enough on its own.`,
    "Ask one decision at a time, then end your turn. Upkeep resumes this session when they answer.",
    ...prompting(item),
    asking,
    settling,
    "",
    "The item:",
    brief(item),
  ].join("\n");

/** What the agent is told when the person replies. */
const replyPrompt = [
  "The person has answered you in the Plannotator Inbox, and Upkeep resumed this session for you to carry on.",
  "Load the `plannotator` skill and read your thread for their reply.",
  "Do what they decided, reply in the same thread with what you did, and ask the next decision there if one is left, then end your turn.",
  asking,
  settling,
].join(" ");

/** What the agent is told when its item comes back after it settled. */
const backPrompt = (item: Domain.NeedsThread) =>
  [
    "The item this session settled with the person has come back, so Upkeep resumed you.",
    "Load the `plannotator` skill and post in the same thread, which Upkeep has archived: say it's back, what's new since, and what they can do, asking as before. Then end your turn.",
    ...prompting(item),
    asking,
    settling,
    "",
    "The item now:",
    brief(item),
  ].join("\n");

/** Run the agent in its session in the background, for at most its time. */
const work = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  prompt: string,
  minutes: number,
  directory: string,
  title: string,
) {
  const options = { cwd: directory, trusted: "" };

  return yield* run(
    opencode,
    // Nobody is there to answer a permission prompt; denied ones stay denied
    [
      "run",
      "--auto",
      "--session",
      session,
      "--title",
      title,
      yield* signed(opencode, session, prompt, options),
    ],
    options,
  ).pipe(Effect.timeout(`${minutes} minutes`));
});

/** The newest thread the session wrote in, if it wrote in one. */
const newestThread = (session: string, project: string) =>
  run(
    "plannotator",
    [
      "inbox",
      "call",
      "--session",
      session,
      "read_thread",
      JSON.stringify({ project_path: project, include_resolved: true }),
    ],
    { cwd: project, trusted: "" },
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Threads)),
    Effect.map(({ threads }) => Option.fromNullishOr(threads[0]?.thread_id)),
  );

/** Archive a thread as the session that keeps it. */
const archive = (session: string | null, thread: string, project: string) =>
  run(
    "plannotator",
    [
      "inbox",
      "call",
      ...(session === null ? [] : ["--session", session]),
      "resolve_message",
      JSON.stringify({ message_id: thread }),
    ],
    { cwd: project, trusted: "" },
  );

/** Follow the Needs you items and their threads, until the worker stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  // The items with an agent at work now, the reply each was last resumed
  // for, and when an item's agent last opened no thread
  const running = yield* Ref.make<ReadonlySet<string>>(new Set());
  const handled = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const missed = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const done = (id: string) =>
    Ref.update(running, (ids) => {
      const left = new Set(ids);

      left.delete(id);

      return left;
    });

  const check = Effect.gen(function* () {
    const settings = yield* Settings.load();
    const needs = settings.needs;

    if (needs === undefined) return;

    const agent = needs.agent ?? settings.heal?.agents?.[0];

    if (agent === undefined) {
      return yield* Effect.logWarning(
        "needs is set, but there's no needs.agent or heal.agents to run its agents",
      );
    }

    const opencode = settings.heal?.opencode ?? "opencode2";
    const minutes = needs.sessionMinutes ?? 15;
    const project = needs.project ?? settings.assist?.project ?? process.cwd();
    const now = yield* Clock.currentTimeMillis;

    const open = Effect.fnUntraced(function* (item: Domain.NeedsThread) {
      const title = `Upkeep: ${item.entry.title.slice(0, 80)}`;
      const options = { cwd: project, trusted: "" };

      // An agent that fails or opens nothing isn't started again for an hour
      yield* Ref.update(missed, (before) =>
        new Map(before).set(item.entry.id, now),
      );

      const session = yield* createSession(opencode, agent, options);

      yield* Effect.logInfo(
        `Opening an Inbox thread for "${item.entry.title}" in session ${session}`,
      );

      yield* work(opencode, session, openPrompt(item), minutes, project, title);

      const thread = yield* newestThread(session, project);

      if (Option.isNone(thread)) {
        return yield* Effect.logWarning(
          `The agent for "${item.entry.title}" opened no Inbox thread; trying again in an hour`,
        );
      }

      yield* client.work.needsThread({
        params: { id: item.entry.id },
        payload: { thread: thread.value, session, directory: project },
      });
    });

    const resume = Effect.fnUntraced(function* (
      item: Domain.NeedsThread,
      session: string,
      prompt: string,
    ) {
      yield* work(
        opencode,
        session,
        prompt,
        minutes,
        item.directory ?? project,
        `Upkeep: ${item.entry.title.slice(0, 80)}`,
      );
    });

    // Each item's agent runs beside the checks, as it can take its whole time
    const beside = <R>(
      id: string,
      effect: Effect.Effect<unknown, unknown, R>,
    ) =>
      Effect.gen(function* () {
        yield* Ref.update(running, (ids) => new Set(ids).add(id));
        yield* Effect.forkScoped(
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `The agent for Needs you item ${id} stopped: ${reason(cause)}`,
              ),
            ),
            Effect.ensuring(done(id)),
          ),
        );
      });

    const items = yield* client.work.needsThreads();

    for (const item of items) {
      const id = item.entry.id;

      if ((yield* Ref.get(running)).has(id)) continue;

      if (item.settled) {
        if (item.thread === null || item.archived) continue;

        yield* archive(item.session, item.thread, item.directory ?? project);
        yield* client.work.needsArchived({
          params: { id },
          payload: { archived: true },
        });
        yield* Effect.logInfo(
          `Archived the Inbox thread for "${item.entry.title}"`,
        );

        continue;
      }

      if (item.thread === null || item.session === null) {
        const last = (yield* Ref.get(missed)).get(id);

        if (last !== undefined && now - last < retryMillis) continue;

        yield* beside(id, open(item));

        continue;
      }

      const session = item.session;

      if (item.archived) {
        yield* client.work.needsArchived({
          params: { id },
          payload: { archived: false },
        });
        yield* beside(id, resume(item, session, backPrompt(item)));

        continue;
      }

      const reply = yield* unreadReply(session, item.directory ?? project);

      if (
        Option.isNone(reply) ||
        (yield* Ref.get(handled)).get(id) === reply.value
      )
        continue;

      // You may have opened it yourself, and it reads your reply there
      if (yield* runningHere(session)) continue;

      yield* Ref.update(handled, (before) =>
        new Map(before).set(id, reply.value),
      );
      yield* beside(id, resume(item, session, replyPrompt));
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't check the Inbox threads of Needs you items: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
}).pipe(Effect.scoped);
