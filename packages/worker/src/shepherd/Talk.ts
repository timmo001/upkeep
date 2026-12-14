/**
 * What a Shepherd fix says on GitHub once it lands. The agent ends with a
 * line for each numbered item it took up that a person or Copilot wrote:
 * resolve a thread the fix did what it asked, or reply briefly to turn
 * something down, explain a different fix or answer a question. Both go as
 * you, with the worker's own GitHub access. A fix that does what was asked
 * gets no reply, and test results never go on GitHub: CI shows them, and
 * the fix's own Evidence line keeps them on the run and in the Inbox.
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
  "",
  "Never reply with test results or what you ran, even when the item asks for them: CI shows them, and your Evidence line keeps them for the person.",
  "Fix a Copilot finding only when it's a real bug in this pull request's own code. Turn the rest down with a reply line and a resolve line for the same item, so its thread closes.",
].join("\n");

// Each part stays on its own line, so a bare "resolve" never takes the next
const lineOf = /^Item[ \t]+(\d+)[ \t]*:[ \t]*(resolve|reply)\b[ \t:-]*(.*)$/gim;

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

      if (action === "reply" && text !== "")
        return [{ event: event.id, action, text }];

      return [];
    },
  );

/** A review thread's node ID, from its event's key, `thread:<id>:<comment id>`. */
const threadOf = (event: Domain.ShepherdEvent) =>
  event.kind === "thread" ? (event.key.split(":")[1] ?? null) : null;

/** Say on GitHub what a fix's talk says, each item on its own, so one failing leaves the rest. */
export const perform = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  events: ReadonlyArray<Domain.ShepherdEvent>,
  talk: ReadonlyArray<Domain.ShepherdTalk>,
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

        // Only an older worker's fix kept these, and they're never posted
        case "evidence":
          return;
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
