/**
 * Tells you in the Plannotator Inbox about each Needs you item only you can
 * settle, on the worker with `needs` in its settings: an agent waiting on a
 * permission prompt, a job that keeps failing on one machine, or a heal that
 * left something for you with no agent asking about it. Once a minute it reads
 * the items from the server, and posts one line for each new one, with a link
 * to its session or its dashboard page and no question. The line's thread is
 * archived once the item settles, and one that comes back gets a new line.
 * Parked jobs and failed runs stay on the dashboard: they retry by
 * themselves.
 */
import { Client, Domain } from "@upkeep/api";
import { Clock, Effect, Ref, Schedule } from "effect";
import { reason } from "./Failure";
import * as InboxTell from "./InboxTell";
import { run } from "./jobs/bump";
import * as Notify from "./Notify";
import * as Settings from "./settings";

/** How long before an item whose line couldn't be posted is tried again. */
const retryMillis = 60 * 60 * 1000;

/**
 * Whether only you can settle the item: a permission prompt, a machine's job
 * that keeps failing, or a heal that left a fix or a question with no agent
 * of its own asking it.
 */
export const isYours = (item: Domain.NeedsThread) =>
  item.key.startsWith("needs:permission:") ||
  item.key.startsWith("needs:machine:") ||
  (/^needs:heal:.+:(ask|fix)$/.test(item.key) && item.entry.session === null);

/** The item's line: its title, then where to settle it. */
export const lineOf = (item: Domain.NeedsThread, page: string | null) => {
  const { entry } = item;

  const session =
    entry.session === null
      ? null
      : `session \`${entry.session.session}\` on ${entry.session.worker}`;

  const link = page === null ? null : `[Open it in Upkeep](${page})`;

  const base =
    link !== null && session !== null
      ? `${link} (${session})`
      : (link ?? session);

  const where =
    base !== null && item.key.startsWith("needs:permission:")
      ? `${base} to answer it`
      : base;

  return `**${entry.title}**${where === null ? "" : ` · ${where}`}`;
};

/** Archive an item's thread. */
const archive = (thread: string, project: string) =>
  run(
    "plannotator",
    [
      "inbox",
      "call",
      "resolve_message",
      JSON.stringify({ message_id: thread }),
    ],
    { cwd: project, trusted: "" },
  );

/** Follow the Needs you items and their lines, until the worker stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  // When an item's line last couldn't be posted
  const missed = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const check = Effect.gen(function* () {
    const settings = yield* Settings.load();

    if (settings.needs === undefined) return;

    const project = InboxTell.projectOf(settings);
    const now = yield* Clock.currentTimeMillis;

    const post = Effect.fnUntraced(function* (item: Domain.NeedsThread) {
      const { entry } = item;

      const page = yield* Notify.dashboardPage(
        entry.run !== null
          ? `runs/${encodeURIComponent(entry.run)}`
          : entry.job !== null
            ? `jobs/${encodeURIComponent(entry.job)}`
            : "",
      );

      const sent = yield* InboxTell.send({
        project_path: project,
        body: lineOf(item, page),
        idempotency_key: `upkeep-needs-${entry.id}-${entry.lastAt}`,
        thread: `Upkeep: ${entry.title.slice(0, 80)}`,
        subject: entry.title.slice(0, 120),
      });

      yield* client.work.needsThread({
        params: { id: entry.id },
        payload: { thread: sent.thread_id, session: null, directory: project },
      });
      yield* Effect.logInfo(`Told you in the Inbox: ${entry.title}`);
    });

    for (const item of yield* client.work.needsThreads()) {
      const id = item.entry.id;

      if (item.settled) {
        if (item.thread === null || item.archived) continue;

        yield* archive(item.thread, item.directory ?? project);
        yield* client.work.needsArchived({
          params: { id },
          payload: { archived: true },
        });

        continue;
      }

      // A new item, or one back since its line was archived
      if (!isYours(item) || (item.thread !== null && !item.archived)) continue;

      const last = (yield* Ref.get(missed)).get(id);

      if (last !== undefined && now - last < retryMillis) continue;

      yield* post(item).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Ref.update(missed, (before) => new Map(before).set(id, now));
            yield* Effect.logWarning(
              `Couldn't tell you about "${item.entry.title}" in the Inbox; trying again in an hour: ${reason(cause)}`,
            );
          }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't check the Needs you items for the Inbox: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
});
