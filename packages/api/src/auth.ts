/**
 * Who is calling. Every RPC to the server passes the `Authenticated`
 * middleware, which verifies the caller's token (from the connection's
 * login, made on the WebSocket upgrade or the HTTP request) and provides
 * `CurrentCaller` to the handler. A handler refuses a scope that may not
 * call it, and checks a worker's `machine` fields against its login.
 */
import { Context } from "effect";
import { RpcMiddleware } from "effect/rpc";
import { type Caller, Unauthorized } from "./infra/Schema.ts";

export class CurrentCaller extends Context.Service<CurrentCaller, Caller>()(
  "@upkeep/api/auth/CurrentCaller",
) {}

export class Authenticated extends RpcMiddleware.Service<
  Authenticated,
  { provides: CurrentCaller }
>()("@upkeep/api/auth/Authenticated", { error: Unauthorized }) {}
