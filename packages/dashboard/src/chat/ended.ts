/** What the chat makes of a session that has ended. */
import { whoEnded } from "@upkeep/api/sessions/ended";
import type { Session } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import { capitalised } from "../sessions/title.ts";

/** What an ended session was when its messages were read: carried on or moved since, it reads differently. */
export const endedAs = (
  session: Pick<Session, "state" | "endedAt" | "machine">,
) =>
  session.state === "ended" && session.endedAt !== undefined
    ? `${session.machine} ${DateTime.formatIso(session.endedAt)}`
    : undefined;

/** Whether what's held, read when it was `read`, is still all the session wrote. */
export const heldWhole = (
  read: string | undefined,
  session: Pick<Session, "state" | "endedAt" | "machine">,
) => read !== undefined && read === endedAs(session);

/** "at 18:45" today; another day's says the day too, and another year's the year. */
const at = (when: Date, now: Date) => {
  const time = when.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (when.toDateString() === now.toDateString()) return `at ${time}`;

  const day = when.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(when.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  });

  return `on ${day} at ${time}`;
};

/** What the banner says of who ended it, when and why. */
export const endedLine = (
  session: Pick<Session, "role" | "endedAt" | "ended"> | undefined,
  now: Date,
) => {
  const it = session?.role === "coordinator" ? "this session" : "this agent";

  if (session?.endedAt === undefined) return `${capitalised(it)} has ended.`;

  const { ended } = session;
  const who = ended === undefined ? `${it} ended` : whoEnded(ended, it);
  // An agent writes its own reason, so it may close the sentence itself
  const reason = ended?.reason?.replace(/\.+$/, "");

  return `${capitalised(who)} ${at(DateTime.toDate(session.endedAt), now)}${reason ? `: ${reason}` : ""}.`;
};
