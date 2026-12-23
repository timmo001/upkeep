/**
 * Where a permission's card links to: the chat of the agent that asked and
 * the Inbox thread about its work, at the addresses that open them from
 * another device. Pure.
 */

/** A chat's own query within Upkeep: a coordinator's, or one agent's. */
export const chatQuery = (coordinator: string, session?: string) =>
  `?${new URLSearchParams({ coordinator, ...(session !== undefined && { session }) }).toString()}`;

/** A chat at Upkeep's own address. */
export const remoteChat = (
  upkeepUrl: string,
  coordinator: string,
  session?: string,
) => new URL(chatQuery(coordinator, session), upkeepUrl).href;

/** A thread at the Inbox's full address, which has no `#` of its own. */
export const remoteThread = (inboxUrl: string, thread: string) =>
  `${inboxUrl}#thread=${thread}`;

/** An address as a markdown link in a table holds it: no bracket or pipe ends it early. */
const inLink = (url: string) =>
  url.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("|", "%7C");

/** `name`, already safe as markdown, as a link to `url`, or alone without one. */
export const linked = (name: string, url: string | undefined) =>
  url === undefined ? name : `[${name}](${inLink(url)})`;

/** A thread by name, then from another device when the Inbox has a full address. */
export const threadLinks = (
  name: string,
  thread: string,
  inboxUrl: string | undefined,
) =>
  `[${name}](#thread=${thread})${
    inboxUrl === undefined
      ? ""
      : ` \u00b7 ${linked("remote", remoteThread(inboxUrl, thread))}`
  }`;
