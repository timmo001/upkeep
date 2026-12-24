/** A session's whole transcript as a Markdown file, for `/export`. */
import type { SessionId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { DateTime, Effect } from "effect";
import { save } from "./files.ts";
import { noteOf } from "./parts.ts";

const perPage = 100;

/** Every page of a session's transcript, oldest message first. */
const whole = Effect.fnUntraced(function* (session: SessionId) {
  const sessions = yield* SessionsService.Service;
  const messages = new Map<string, TranscriptMessage>();
  let before: string | undefined;

  // Pages come newest first, and so do the messages in each
  do {
    const page = yield* sessions.transcript({
      session,
      limit: perPage,
      ...(before !== undefined && { before }),
    });

    for (const message of page.messages) messages.set(message.id, message);

    before = page.next === before ? undefined : page.next;
  } while (before !== undefined);

  return [...messages.values()].toReversed();
});

/** A message's text as Copy and Export give it, with a line naming its skills. */
export const textWithSkills = ({ text, skills }: TranscriptMessage) => {
  if (skills === undefined || skills.length === 0) return text;

  const line = `Skills: ${skills.map((skill) => `\`${skill.name}\``).join(", ")}`;

  return text === "" ? line : `${text}\n\n${line}`;
};

export const markdownOf = (
  title: string,
  name: string,
  messages: ReadonlyArray<TranscriptMessage>,
) => {
  const who = { user: "You", assistant: name, system: "System" };

  return [
    `# ${title}`,
    ...messages.flatMap((message) => {
      // A note is its one line, not all it brought with it
      const text =
        message.role === "system"
          ? (noteOf(message.id, message.text)[0]?.summary ?? "")
          : textWithSkills(message).trim();

      return text === ""
        ? []
        : [
            `## ${who[message.role]} (${DateTime.formatLocal(message.at, {
              dateStyle: "medium",
              timeStyle: "short",
              locale: "en-GB",
            })})\n\n${text}`,
          ];
    }),
    "",
  ].join("\n\n");
};

/** Reads the transcript and saves it under the session's title. */
export const exportSession = (
  session: SessionId,
  title: string,
  name: string,
) =>
  whole(session).pipe(
    Effect.flatMap((messages) =>
      Effect.tryPromise(() => {
        const file = {
          name: `${
            title
              .toLowerCase()
              .replaceAll(/[^a-z0-9]+/g, "-")
              .replaceAll(/^-|-$/g, "") || "transcript"
          }.md`,
          mime: "text/markdown",
        };

        return save(
          file,
          new Blob([markdownOf(title, name, messages)], { type: file.mime }),
        );
      }),
    ),
  );
