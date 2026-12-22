/**
 * Pure: the words for a session nobody owns. It names a linked session with no
 * title after its folder, and asks who looks after it saying which session,
 * on which machine, in which folder and since when.
 */
import { DateTime } from "effect";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const home = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;

/** The folder with its home directory as `~`. */
export const shortFolder = (directory: string) =>
  directory.replace(/(?<=.)\/+$/, "").replace(home, "~");

/** What a linked session with no title is called until it gets one. */
export const folderTitle = (directory: string) => {
  const folder = shortFolder(directory);

  return folder === "~"
    ? "Session in your home folder"
    : `Session in ${folder.split("/").at(-1) || folder}`;
};

const two = (value: number) => String(value).padStart(2, "0");

/** `17:56 on Tue 22 Dec`, in the server's zone. */
const startedAtText = (at: DateTime.Utc, zone: DateTime.TimeZone) => {
  const parts = DateTime.toParts(DateTime.setZone(at, zone));

  return `${two(parts.hour)}:${two(parts.minute)} on ${days[parts.weekDay]} ${parts.day} ${months[parts.month - 1]}`;
};

export const unownedTitle = (session: string) =>
  `Who looks after "${session}"?`;

export const unownedSummary = (input: {
  /** The machine's shown name. */
  readonly machine: string;
  readonly directory: string;
  readonly startedAt: DateTime.Utc;
  readonly zone: DateTime.TimeZone;
}) =>
  `Started in OpenCode on ${input.machine} in ${shortFolder(input.directory)}, at ${startedAtText(input.startedAt, input.zone)}. No coordinator's work or repository claims it, so your choice decides which coordinator watches it and gets its reports.`;
