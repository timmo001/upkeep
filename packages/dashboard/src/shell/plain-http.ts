/**
 * The page's plain HTTP calls beside its RPC (the Pull requests sheet and the
 * right column use them, so neither adds to the protocol): the page's token as
 * the bearer, JSON answers, and a refusal thrown as a `Refused` carrying the
 * server's reason and status.
 */
import { bearer } from "@upkeep/api/protocol";
import { Option, Schema } from "effect";
import { storedToken, tokenKey } from "./remote.ts";

export interface Server {
  readonly base: string;
  readonly token: string;
}

/** Where to call and as whom: the server the page talks to and the token it is paired with, once it has both. */
export const serverOf = (base: string | undefined): Server | undefined => {
  const token = storedToken(localStorage.getItem(tokenKey));

  return base === undefined || token === undefined
    ? undefined
    : { base, token };
};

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
  Schema.Union([
    Schema.Struct({ error: Schema.String }),
    // The requests routes' refusals, which Home Assistant reads too
    Schema.Struct({ message: Schema.String }),
  ]),
);

export const reasonOf = async (reply: Response) => {
  const refusal = await reply.json().then(
    (body: Schema.Json) => decodeRefusal(body),
    () => Option.none(),
  );

  if (Option.isNone(refusal)) return `The server answered ${reply.status}`;

  return "error" in refusal.value ? refusal.value.error : refusal.value.message;
};

/** A call's answer as it came, for one that isn't JSON; a body is JSON unless its headers say otherwise. */
export const call = async (
  server: Server,
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
) => {
  let reply: Response;

  const headers = new Headers(init.headers);

  headers.set("authorization", bearer(server.token));

  if (init.body !== undefined && !headers.has("content-type"))
    headers.set("content-type", "application/json");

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

  return reply;
};

export const send = async (
  server: Server,
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
) => (await call(server, path, init, signal)).json();
