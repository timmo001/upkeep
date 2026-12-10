/**
 * What a Shepherd fix says on GitHub once it lands. The agent ends with a
 * line for each numbered item it took up that a person or Copilot wrote:
 * resolve a thread the fix did what it asked, reply briefly to turn
 * something down, explain a different fix or answer a question, or give
 * evidence such as test results. Replies and resolving go as you, with the
 * worker's own GitHub access; evidence goes as the bot, through the server,
 * which alone holds its token. A fix that does what was asked gets no reply.
 */
import { PullRequest, Review } from "@timmo001/effect-gh";
import type { Domain } from "@upkeep/api";
import { Effect } from "effect";
import { reason } from "../Failure";
import * as RunLog from "../RunLog";

/** What the agent is told to end with, one line per item it took up. */
export const instructions = [
  "Then, for each numbered item a person or Copilot wrote (a review, thread or comment), one line saying what to do on GitHub once the fix lands:",
  "",
  "Item <n>: resolve (the fix does what it asked; nothing is said, and its thread is resolved)",
  "Item <n>: reply <a sentence or two> (only to turn it down, to explain a fix that differs from what was suggested, or to answer a question; plain words, posted as the person)",
  "Item <n>: evidence <what you ran and what it showed> (test results or other proof behind a reply, posted by timmo001-bot)",
  "",
  "Fix a Copilot finding only when it's a real bug in this pull request's own code. Turn the rest down with a reply line and a resolve line for the same item, so its thread closes.",
].join("\n");

// Each part stays on its own line, so a bare "resolve" never takes the next
const lineOf =
  /^Item[ \t]+(\d+)[ \t]*:[ \t]*(resolve|reply|evidence)\b[ \t:-]*(.*)$/gim;

/** The talk in what the agent said last, for the events it was given in order. */
export const parse = (
  said: string | null,
  events: ReadonlyArray<Domain.ShepherdEvent>,
): ReadonlyArray<Domain.ShepherdTalk> =>
  [...(said ?? "").matchAll(lineOf)].flatMap(
    (match): ReadonlyArray<Domain.ShepherdTalk> => {
      const event = events[Number(match[1]) - 1];
      const action = match[2]?.toLowerCase();
      const text = match[3]?.trim() ?? "";

      if (event === undefined) return [];

      if (action === "resolve")
        return [{ event: event.id, action: "resolve", text: null }];

      if ((action === "reply" || action === "evidence") && text !== "")
        return [{ event: event.id, action, text }];

      return [];
    },
  );

/** A review thread's node ID, from its event's key, `thread:<id>:<comment id>`. */
const threadOf = (event: Domain.ShepherdEvent) =>
  event.kind === "thread" ? (event.key.split(":")[1] ?? null) : null;

/** Posts a fix's evidence about one of its events as the bot, through the server. */
export type PostEvidence = (
  event: string,
  text: string,
) => Effect.Effect<string | null, unknown>;

/** Say on GitHub what a fix's talk says, each item on its own, so one failing leaves the rest. */
export const perform = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  events: ReadonlyArray<Domain.ShepherdEvent>,
  talk: ReadonlyArray<Domain.ShepherdTalk>,
  evidence: PostEvidence,
) {
  const byId = new Map(events.map((event) => [event.id, event]));

  for (const item of talk) {
    const event = byId.get(item.event);

    if (event === undefined || pr.number === null) continue;

    const thread = threadOf(event);

    const said = Effect.gen(function* () {
      switch (item.action) {
        case "resolve":
          if (thread !== null) {
            yield* Review.resolve({ threadId: thread });
            yield* RunLog.info(`Resolved the thread on ${event.title}`);
          }

          return;

        case "reply": {
          const text = item.text ?? "";

          if (thread !== null)
            yield* Review.reply({ threadId: thread, body: text });
          else
            yield* PullRequest.comment(pr.number ?? 0, {
              repository: pr.repo,
              body: event.author === null ? text : `@${event.author} ${text}`,
            });

          yield* RunLog.info(`Replied to ${event.title}`);

          return;
        }

        case "evidence": {
          const url = yield* evidence(event.id, item.text ?? "");

          yield* RunLog.info(
            url === null
              ? "The server has no bot token, so the evidence wasn't posted"
              : `Posted the evidence as the bot: ${url}`,
          );

          return;
        }
      }
    });

    yield* said.pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(
          `Couldn't ${item.action} on ${event.title}: ${reason(cause)}`,
        ),
      ),
    );
  }
});
