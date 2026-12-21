/**
 * The Pull requests sheet's way to the server: plain HTTP under
 * `/api/pull-requests` with the page's token as the bearer (no RPC, so no
 * protocol change). Each call decodes its answer, and a refusal throws a
 * `Refused` carrying the server's reason and status. The change feed is
 * server-sent events read off a `fetch` stream, because an `EventSource` can't
 * send a bearer header.
 */
import { bearer } from "@upkeep/api/protocol";
import {
  ActionResult,
  changesPath,
  commentPath,
  detailPath,
  hidePath,
  markReadPath,
  mergePath,
  PullRequestChange,
  PullRequestDetailState,
  PullRequestItem,
  PullRequestList,
  pullRequestsPath,
  refreshPath,
  type CommentRequest,
  type HideRequest,
  type MarkReadRequest,
  type MergeRequest,
  type ReviewRequest,
  reviewPath,
} from "@upkeep/api/pull-requests";
import { Option, Schema } from "effect";

export interface Server {
  readonly base: string;
  readonly token: string;
}

/** A call the server refused or couldn't answer. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ error: Schema.String }),
);

const reasonOf = async (reply: Response) => {
  const refusal = await reply.json().then(
    (body: Schema.Json) => decodeRefusal(body),
    () => Option.none(),
  );

  return Option.isSome(refusal)
    ? refusal.value.error
    : `The server answered ${reply.status}`;
};

const send = async (
  server: Server,
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
) => {
  let reply: Response;

  const headers = new Headers(init.headers);

  headers.set("authorization", bearer(server.token));

  if (init.body !== undefined) headers.set("content-type", "application/json");

  const request: RequestInit = {
    ...init,
    headers,
    cache: "no-store",
  };

  if (signal !== undefined) request.signal = signal;

  try {
    reply = await fetch(new URL(path, server.base), request);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;

    throw new Refused(0, "The server didn't answer.");
  }

  if (!reply.ok) throw new Refused(reply.status, await reasonOf(reply));

  return reply.json();
};

type Body =
  HideRequest | ReviewRequest | MergeRequest | CommentRequest | MarkReadRequest;

const post = (server: Server, path: string, body: Body) =>
  send(server, path, { method: "POST", body: JSON.stringify(body) });

export const fetchList = async (server: Server) =>
  Schema.decodeUnknownSync(PullRequestList)(
    await send(server, pullRequestsPath),
  );

/** Collects again; the server holds to its own interval unless `force`. */
export const refreshList = async (server: Server, force: boolean) =>
  Schema.decodeUnknownSync(PullRequestList)(
    await send(server, `${refreshPath}${force ? "?force=1" : ""}`, {
      method: "POST",
    }),
  );

export const fetchDetail = async (
  server: Server,
  url: string,
  fresh: boolean,
  signal?: AbortSignal,
) => {
  const query = new URLSearchParams({ url });

  if (fresh) query.set("fresh", "1");

  return Schema.decodeUnknownSync(PullRequestDetailState)(
    await send(server, `${detailPath}?${query}`, {}, signal),
  );
};

export const hideItem = async (server: Server, request: HideRequest) =>
  Schema.decodeUnknownSync(Schema.NullOr(PullRequestItem))(
    await post(server, hidePath, request),
  );

const acted = async (server: Server, path: string, body: Body) =>
  Schema.decodeUnknownSync(ActionResult)(await post(server, path, body));

export const reviewItem = (server: Server, request: ReviewRequest) =>
  acted(server, reviewPath, request);

export const mergeItem = (server: Server, request: MergeRequest) =>
  acted(server, mergePath, request);

export const commentOn = (server: Server, request: CommentRequest) =>
  acted(server, commentPath, request);

export const markRead = (server: Server, request: MarkReadRequest) =>
  acted(server, markReadPath, request);

/** One server-sent event: its name and its data. */
export interface Sent {
  readonly event: string;
  readonly data: string;
}

export interface Parsed {
  readonly events: ReadonlyArray<Sent>;
  readonly rest: string;
}

/** The events in `buffer` plus a new `chunk`, and what is left over of one still arriving. */
export const parseEvents = (buffer: string, chunk: string): Parsed => {
  const blocks = `${buffer}${chunk}`.replaceAll("\r\n", "\n").split("\n\n");
  const rest = blocks.pop() ?? "";

  const events = blocks.flatMap((block) => {
    let event = "message";
    const data: Array<string> = [];

    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;

      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }

    return data.length === 0 ? [] : [{ event, data: data.join("\n") }];
  });

  return { events, rest };
};

const decodeChange = Schema.decodeUnknownSync(PullRequestChange);

/**
 * Follows the change feed until it ends or `signal` aborts, handing each
 * change to `onChange`. It throws when the feed can't be opened or drops, so
 * the caller can open it again.
 */
export const followChanges = async (
  server: Server,
  onChange: (change: PullRequestChange) => void,
  signal: AbortSignal,
) => {
  let reply: Response;

  try {
    reply = await fetch(new URL(changesPath, server.base), {
      headers: { authorization: bearer(server.token) },
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (signal.aborted) return;

    throw error;
  }

  if (!reply.ok || reply.body === null)
    throw new Refused(reply.status, await reasonOf(reply));

  const reader = reply.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) return;

      const parsed = parseEvents(rest, value);

      rest = parsed.rest;

      for (const sent of parsed.events)
        if (sent.event === "change")
          onChange(decodeChange(JSON.parse(sent.data)));
    }
  } catch (error) {
    if (signal.aborted) return;

    throw error;
  } finally {
    void reader.cancel().catch(() => {});
  }
};
