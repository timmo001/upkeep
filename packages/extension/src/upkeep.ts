/**
 * What the popup and the background share: which pages an assist can start
 * from, and the one way to Upkeep, its native messaging host, which queues
 * the run with the CLI's own server and token so the browser never holds one.
 */
import { Domain } from "@upkeep/api";
import { Schema } from "effect";

/** The native messaging host `upkeep extension setup` registers. */
export const HOST_NAME = "dev.timmo.upkeep";

/** A request the host answers, as `upkeep native-host` reads it. */
export type Request =
  | { readonly type: "status" }
  | {
      readonly type: "assist";
      readonly url: string;
      readonly ask: string;
      readonly evidence?: ReadonlyArray<Domain.AssistEvidence>;
      readonly agent?: string;
    };

/** The run an assist request queued, or the one already going for its URL. */
export interface QueuedRun {
  readonly id: string;
  readonly state: string;
  readonly href: string;
}

/** The host's reply: the queued run for an assist, nothing more for a status. */
export type Reply =
  | { readonly ok: true; readonly run?: QueuedRun }
  | { readonly ok: false; readonly error: string };

/** An issue or pull request a page or link is on, as an assist takes it, or none. */
export const assistTarget = (url: string | undefined) => {
  if (url === undefined) return undefined;

  const target = Domain.assistUrlOf(url);

  return Schema.is(Domain.AssistUrl)(target) ? target : undefined;
};

/** Whether an assist target is a pull request, which screenshots and tests need. */
export const isPullRequest = (url: string) => url.includes("/pull/");

/** `owner/repo#12` for an issue or pull request URL. */
export const shortName = (url: string) => {
  const [, owner = "", repo = "", , number = ""] = new URL(url).pathname.split(
    "/",
  );

  return `${owner}/${repo}#${number}`;
};

/** Ask the host, failing with its own words when it says no. */
export const sendToUpkeep = async (request: Request) => {
  const reply: Reply | undefined = await chrome.runtime.sendNativeMessage(
    HOST_NAME,
    request,
  );

  if (reply === undefined)
    throw new Error(
      "Upkeep's native host didn't answer: run upkeep extension setup",
    );

  if (!reply.ok) throw new Error(reply.error);

  return reply;
};

/** Where the right-click menu leaves the link it was used on, for the popup. */
export const pendingTarget = "upkeep.target";
