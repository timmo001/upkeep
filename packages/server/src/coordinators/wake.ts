/**
 * What wakes a coordinator for a message: the body with the message's id and
 * how to answer it, so an ask gets a `coordinators.reply` rather than an answer
 * in the session's own text, and a handover is accepted or declined on its id.
 */
import type { Message } from "@upkeep/api/coordinators/Schema";

export const wakeText = (
  message: Pick<Message, "id" | "kind" | "from" | "to" | "body">,
): string => {
  if (message.kind === "ask") {
    return [
      `Ask ${message.id} from ${message.from}: ${message.body}`,
      "",
      `Answer it with coordinators.reply({ message: "${message.id}", from: "${message.to}", body }), not in this session's text, so ${message.from} receives it.`,
    ].join("\n");
  }

  if (message.kind === "handover") {
    return [
      `Handover ${message.id} from ${message.from}: ${message.body}`,
      "",
      `Take it with coordinators.accept({ message: "${message.id}" }), or turn it down with coordinators.decline({ message: "${message.id}", by: "${message.to}", reason }).`,
    ].join("\n");
  }

  return message.body;
};
